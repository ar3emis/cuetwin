"""Persistent local prompt-to-voice design backed by Qwen3-TTS VoiceDesign."""

import json
import queue
import shutil
import subprocess
import threading
import time
import uuid
from pathlib import Path

import voices as vlib

ROOT = Path(__file__).resolve().parent.parent
VENV = ROOT / "qwenvenv"
PYTHON = VENV / "Scripts" / "python.exe"
MODEL_DIR = ROOT / "models" / "Qwen3-TTS-12Hz-1.7B-VoiceDesign"
SCRIPT = ROOT / "design_voice.py"
WORK = ROOT / "training"
LOG_DIR = ROOT / "logs"

_install = {"status": "missing", "stage": "", "detail": "", "pct": 0,
            "error": None}
_worker = {"status": "cold", "detail": "Waiting for app startup", "error": None,
           "started": None}
_install_thread = None
_worker_proc: subprocess.Popen | None = None
_worker_log = None
_worker_ready = threading.Event()
_pending: dict[str, queue.Queue] = {}
_jobs: dict[str, dict] = {}
_lock = threading.RLock()


def _package_ready() -> bool:
    return PYTHON.exists() and (VENV / "Lib" / "site-packages" / "qwen_tts").is_dir()


def _model_ready() -> bool:
    return (MODEL_DIR / "model.safetensors").exists()


def runtime_status() -> dict:
    with _lock:
        install_state = dict(_install)
        worker_state = dict(_worker)
    installed = _package_ready()
    model_ready = _model_ready()
    if install_state["status"] in ("installing", "error"):
        state = install_state
    elif not installed or not model_ready:
        state = {**install_state, "status": "missing", "detail": "", "pct": 0}
    elif worker_state["status"] == "ready":
        state = {**install_state, "status": "ready", "stage": "ready",
                 "detail": "Local design model is preloaded", "pct": 100, "error": None}
    elif worker_state["status"] == "error":
        state = {**install_state, "status": "error", "stage": "warmup",
                 "detail": worker_state["detail"], "pct": 0,
                 "error": worker_state["error"]}
    else:
        state = {**install_state, "status": "warming", "stage": "warmup",
                 "detail": worker_state["detail"] or "Preloading local design model",
                 "pct": 15, "error": None}
    return {**state, "installed": installed, "model_ready": model_ready,
            "model_gb": 4.5, "worker_status": worker_state["status"]}


def _set_install(**fields):
    with _lock:
        _install.update(fields)


def _set_worker(**fields):
    with _lock:
        _worker.update(fields)


def _run_install(cmd, stage, detail, pct):
    _set_install(stage=stage, detail=detail, pct=pct)
    LOG_DIR.mkdir(exist_ok=True)
    with open(LOG_DIR / "qwen-install.log", "a", encoding="utf-8", errors="replace") as log:
        result = subprocess.run(cmd, cwd=str(ROOT), stdout=log, stderr=subprocess.STDOUT,
                                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    if result.returncode:
        raise RuntimeError(f"{stage} failed — see qwen-install.log")


def _install_worker():
    try:
        _set_install(status="installing", error=None, pct=2,
                     stage="environment", detail="Creating isolated local runtime")
        if not PYTHON.exists():
            backend_py = ROOT / "backend" / "venv" / "Scripts" / "python.exe"
            _run_install([str(backend_py), "-m", "venv", str(VENV)],
                         "environment", "Creating isolated local runtime", 8)
        # Runtime setup already selects CPU/CUDA wheels. Never replace working
        # CPU wheels with CUDA just because the user opens Voice Design.
        if not _package_ready():
            try:
                gpu = subprocess.run(['nvidia-smi', '--query-gpu=name', '--format=csv,noheader'],
                                     capture_output=True, text=True, timeout=5,
                                     creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
                target = 'cu124' if gpu.returncode == 0 and gpu.stdout.strip() else 'cpu'
            except (OSError, subprocess.TimeoutExpired):
                target = 'cpu'
            _run_install([str(PYTHON), "-m", "pip", "install", "--disable-pip-version-check",
                          f"torch==2.6.0+{target}", f"torchaudio==2.6.0+{target}",
                          "--index-url", f"https://download.pytorch.org/whl/{target}"],
                         "runtime", "Installing local speech runtime", 18)
        _run_install([str(PYTHON), "-m", "pip", "install", "--disable-pip-version-check",
                      "qwen-tts==0.1.1"],
                     "runtime", "Installing Qwen voice-design runtime", 42)
        MODEL_DIR.mkdir(parents=True, exist_ok=True)
        _run_install([str(PYTHON), str(SCRIPT), "--download", "--model", str(MODEL_DIR)],
                     "model", "Downloading the 4.5 GB local voice model", 55)
        _set_install(status="ready", stage="ready", detail="Preloading local voice design",
                     pct=100, error=None)
        warmup()
    except Exception as exc:
        _set_install(status="error", error=str(exc)[:300], detail="", pct=0)


def install() -> dict:
    global _install_thread
    with _lock:
        if not (_install_thread and _install_thread.is_alive()):
            _install_thread = threading.Thread(target=_install_worker, daemon=True)
            _install_thread.start()
    return runtime_status()


def _deliver_response(payload: dict):
    request_id = str(payload.get("id", ""))
    if not request_id:
        return
    with _lock:
        waiting = _pending.get(request_id)
    if waiting:
        waiting.put(payload)


def _read_worker(proc: subprocess.Popen):
    global _worker_proc, _worker_log
    try:
        assert proc.stdout is not None
        for raw in proc.stdout:
            line = raw.strip()
            if not line:
                continue
            try:
                payload = json.loads(line)
            except json.JSONDecodeError:
                # Third-party libraries occasionally write a warning to stdout.
                continue
            if payload.get("event") == "ready":
                _worker_ready.set()
                _set_worker(status="ready", detail="Local design model is preloaded", error=None)
            elif payload.get("event") == "error" and not payload.get("id"):
                _worker_ready.clear()
                _set_worker(status="error", detail="Local model preload failed",
                            error=str(payload.get("error") or "unknown worker error")[:500])
            else:
                _deliver_response(payload)
    finally:
        exit_code = proc.poll()
        with _lock:
            active = _worker_proc is proc
            if active:
                _worker_proc = None
                _worker_ready.clear()
                if _worker.get("status") not in ("paused", "error"):
                    _worker.update(status="error", detail="Local design worker stopped",
                                   error=f"worker exited ({exit_code if exit_code is not None else 'unknown'})")
            if _worker_log is not None:
                try:
                    _worker_log.close()
                except OSError:
                    pass
                _worker_log = None


def _start_worker_locked():
    global _worker_proc, _worker_log
    if _worker_proc and _worker_proc.poll() is None:
        return
    if not _package_ready() or not _model_ready():
        return
    LOG_DIR.mkdir(exist_ok=True)
    _worker_ready.clear()
    _worker.update(status="warming", detail="Preloading local design model", error=None,
                   started=time.time())
    try:
        _worker_log = open(LOG_DIR / "qwen-worker.log", "a", encoding="utf-8", errors="replace")
        _worker_log.write(f"\n--- launched {time.strftime('%Y-%m-%dT%H:%M:%S')} ---\n")
        _worker_log.flush()
        _worker_proc = subprocess.Popen(
            [str(PYTHON), str(SCRIPT), "--serve", "--model", str(MODEL_DIR)],
            cwd=str(ROOT), stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=_worker_log,
            text=True, encoding="utf-8", errors="replace", bufsize=1,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        threading.Thread(target=_read_worker, args=(_worker_proc,), daemon=True).start()
    except Exception as exc:
        _worker_ready.clear()
        _worker.update(status="error", detail="Could not start local design worker",
                       error=str(exc)[:500])
        if _worker_log is not None:
            _worker_log.close()
            _worker_log = None
        _worker_proc = None


def warmup() -> dict:
    """Start the resident Qwen worker as soon as LuminaCut starts."""
    if _package_ready() and _model_ready():
        with _lock:
            _start_worker_locked()
    return runtime_status()


def _await_worker(timeout: float = 240.0):
    warmup()
    if _worker_ready.wait(timeout):
        return
    with _lock:
        message = _worker.get("error") or _worker.get("detail") or "local model is still warming"
    raise RuntimeError(message)


def unload(force: bool = False) -> dict:
    """Free the Qwen GPU process before an Audio voice engine takes over."""
    global _worker_proc
    if not force and is_active():
        raise RuntimeError("cannot pause the local design model while a voice is being designed")
    with _lock:
        proc = _worker_proc
        _worker_proc = None
        _worker_ready.clear()
        _worker.update(status="paused", detail="Paused while an Audio voice is active", error=None)
        waiting = list(_pending.values())
        _pending.clear()
    for response in waiting:
        response.put({"ok": False, "error": "Local design worker was paused"})
    if proc and proc.poll() is None:
        try:
            assert proc.stdin is not None
            proc.stdin.write(json.dumps({"id": uuid.uuid4().hex, "op": "shutdown"}) + "\n")
            proc.stdin.flush()
            proc.wait(timeout=1.0)
        except Exception:
            # Windows venv launchers can leave their child interpreter alive;
            # kill only this worker's verified process tree in that case.
            subprocess.run(["taskkill.exe", "/PID", str(proc.pid), "/T", "/F"],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                           creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    return runtime_status()


def shutdown():
    unload(force=True)


def _set_job(vid, **fields):
    with _lock:
        if vid in _jobs:
            _jobs[vid].update(fields)


def all_status() -> dict:
    with _lock:
        return {k: dict(v) for k, v in _jobs.items()}


def status(vid: str) -> dict | None:
    with _lock:
        return dict(_jobs[vid]) if vid in _jobs else None


def is_active() -> bool:
    with _lock:
        return any(j["status"] in ("queued", "running") for j in _jobs.values())


def has_pending() -> bool:
    with _lock:
        return any(j["status"] in ("queued", "running", "paused") for j in _jobs.values())


def _job_status(vid: str) -> str:
    with _lock:
        return str((_jobs.get(vid) or {}).get("status") or "")


def _should_stop(vid: str) -> bool:
    return _job_status(vid) in ("paused", "cancelled")


def _usable_reference(path: Path) -> bool:
    try:
        import wave
        with wave.open(str(path), "rb") as audio:
            return audio.getframerate() > 0 and audio.getnframes() >= audio.getframerate() // 2
    except (OSError, wave.Error):
        return False


def _publish_reference(vid: str, name: str, description: str, sample_text: str, out: Path) -> bool:
    with _lock:
        if _should_stop(vid):
            return False
        target = vlib.voice_dir(vid)
        target.mkdir(parents=True, exist_ok=True)
        shutil.copy2(out, target / "reference.wav")
        (target / "reference.txt").write_text(sample_text.strip(), encoding="utf-8")
        house = vid in vlib.catalog_by_id()
        vlib.write(vid, name=name, engine="f5", mode="designed", status="ready",
                   description=description.strip(), design_prompt=description.strip(),
                   sample_text=sample_text.strip(), error=None,
                   preset=house, owner=None if house else vlib.local_account())
    return True


def recover_incomplete() -> list[str]:
    """Publish usable references that finished after their old job timeout."""
    recovered = []
    for voice in vlib.list_voices():
        if voice.get("mode") != "designed":
            continue
        if voice.get("ready"):
            if voice.get("error") and _usable_reference(vlib.voice_dir(voice["id"]) / "reference.wav"):
                vlib.write(voice["id"], status="ready", error=None)
            continue
        info = vlib.read(voice["id"])
        if not info or not info.get("sample_text"):
            continue
        out = WORK / f"design-{voice['id']}" / "reference.wav"
        if not _usable_reference(out):
            continue
        try:
            if _publish_reference(voice["id"], info.get("name") or voice["id"],
                                  info.get("description") or info.get("design_prompt") or "",
                                  info["sample_text"], out):
                recovered.append(voice["id"])
        except OSError:
            continue
    return recovered


def pause_for_audio() -> dict:
    """Yield the GPU to an existing saved voice without losing the design job."""
    with _lock:
        paused = [vid for vid, job in _jobs.items()
                  if job.get("status") in ("queued", "running")]
        for vid in paused:
            _jobs[vid].update(status="paused", stage="design",
                              detail="Paused while an existing voice generates audio",
                              error=None)
    # Mark jobs paused before unloading so their worker thread treats the
    # interrupted render as a cooperative pause, not a failed voice.
    unload()
    return {"paused": bool(paused), "voices": paused, "runtime": runtime_status()}


def resume() -> dict:
    """Restart work that was paused for an existing voice preview/generation."""
    with _lock:
        jobs = [dict(job) for job in _jobs.values() if job.get("status") == "paused"]
        for job in jobs:
            _jobs[job["id"]].update(status="queued", stage="design",
                                      detail="Resuming local voice design", error=None)
    if not jobs:
        return {"resumed": False, "voices": [], "runtime": runtime_status()}
    warmup()
    for job in jobs:
        threading.Thread(target=_design_worker,
                         args=(job["id"], job["name"], job["description"], job["sample_text"]),
                         daemon=True).start()
    return {"resumed": True, "voices": [job["id"] for job in jobs],
            "runtime": runtime_status()}


def cancel(vid: str) -> bool:
    """Cancel and discard only an unfinished prompt-designed voice."""
    with _lock:
        job = _jobs.get(vid)
        if not job or job.get("status") not in ("queued", "running", "paused"):
            return False
        was_active = job.get("status") in ("queued", "running")
        job.update(status="cancelled", stage="cancelled", detail="Cancelled", error=None,
                   finished=time.time())
    if was_active:
        unload(force=True)
    shutil.rmtree(WORK / f"design-{vid}", ignore_errors=True)
    vlib.delete(vid)
    if was_active:
        warmup()
    return True


def _render(out: Path, text: str, description: str):
    _await_worker()
    request_id = uuid.uuid4().hex
    response: queue.Queue = queue.Queue(maxsize=1)
    with _lock:
        proc = _worker_proc
        if not proc or proc.poll() is not None or proc.stdin is None:
            raise RuntimeError("local design worker is unavailable")
        _pending[request_id] = response
        try:
            proc.stdin.write(json.dumps({
                "id": request_id, "op": "generate", "out": str(out),
                "text": text, "description": description,
            }) + "\n")
            proc.stdin.flush()
        except Exception:
            _pending.pop(request_id, None)
            raise
    try:
        result = response.get(timeout=480)
    except queue.Empty as exc:
        raise RuntimeError("local voice design exceeded eight minutes") from exc
    finally:
        with _lock:
            _pending.pop(request_id, None)
    if not result.get("ok"):
        raise RuntimeError(str(result.get("error") or "local voice design failed"))


def _design_worker(vid: str, name: str, description: str, sample_text: str):
    work = WORK / f"design-{vid}"
    out = work / "reference.wav"
    try:
        if _should_stop(vid):
            return
        work.mkdir(parents=True, exist_ok=True)
        if not _worker_ready.is_set():
            _set_job(vid, status="running", stage="design",
                     detail="Finishing background local model preload", pct=15)
        else:
            _set_job(vid, status="running", stage="design",
                     detail="Designing reusable voice reference", pct=55)
        _render(out, sample_text, description)
        if _should_stop(vid):
            return
        _set_job(vid, status="running", stage="design",
                 detail="Designing reusable voice reference", pct=78)
        if not out.exists():
            raise RuntimeError("local design worker returned no reference audio")

        _set_job(vid, stage="publish", detail="Saving reusable preset", pct=92)
        if not _publish_reference(vid, name, description, sample_text, out):
            return
        _set_job(vid, status="done", stage="done", detail="ready", pct=100,
                 finished=time.time())
    except Exception as exc:
        if _should_stop(vid):
            return
        if _usable_reference(out):
            try:
                if _publish_reference(vid, name, description, sample_text, out):
                    _set_job(vid, status="done", stage="done", detail="ready", pct=100,
                             finished=time.time())
                    return
            except OSError:
                pass
        msg = str(exc)
        vlib.write(vid, name=name, engine="f5", mode="designed",
                   status="failed", description=description.strip(), error=msg[:300])
        _set_job(vid, status="error", error=msg[:300], detail="", finished=time.time())


def start(name: str, description: str, sample_text: str) -> dict:
    status_now = runtime_status()["status"]
    if status_now == "missing":
        raise RuntimeError("install the local voice-design model first")
    if status_now == "error":
        raise RuntimeError(runtime_status().get("error") or "local design model failed to preload")
    if has_pending():
        raise RuntimeError("another voice is already being designed")
    vid = vlib.slugify(name)
    if vlib.read(vid):
        vid = f"{vid}-{int(time.time()) % 10000}"
    with _lock:
        _jobs[vid] = {"id": vid, "name": name, "description": description.strip(),
                      "sample_text": sample_text.strip(), "status": "queued",
                      "stage": "design", "stages": ["design", "publish"],
                      "detail": "Using preloaded local design model", "pct": 5.0, "error": None}
    house = vid in vlib.catalog_by_id()
    vlib.write(vid, name=name, engine="f5", mode="designed", status="designing",
               description=description.strip(), design_prompt=description.strip(),
               sample_text=sample_text.strip(),
               preset=house, owner=None if house else vlib.local_account())
    threading.Thread(target=_design_worker, args=(vid, name, description, sample_text),
                     daemon=True).start()
    return {"id": vid, "name": name}
