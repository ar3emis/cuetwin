"""Train a new voice from uploaded audio, in the background.

Same pipeline that produced the first voice, wrapped so the app can drive it:

    extract  pull audio out of whatever was uploaded (video included)
    denoise  DeepFilterNet3, downmix to mono
    slice    split on silence, hard-capped length
    asr      transcribe each slice
    train    fine-tune F5-TTS
    export   publish into the voice library

Each stage reports progress so the UI can show something real rather than a
spinner. Only one training run at a time — it wants the whole GPU.
"""

import json
import re
import shutil
import subprocess
import threading
import time
import sys
import uuid
import os
from pathlib import Path

import voices as vlib
import clone_pipeline

ROOT = Path(__file__).resolve().parent.parent
WORK = ROOT / "training"
F5_PY = ROOT / "f5venv" / "Scripts" / "python.exe"
BACKEND_PY = ROOT / "backend" / "venv" / "Scripts" / "python.exe"
ASR_PY = (ROOT / "gptsovits" / "GPT-SoVITS-v2pro-20250604" / "runtime" / "python.exe")

MEDIA_EXT = {".wav", ".mp3", ".flac", ".m4a", ".aac", ".ogg", ".opus", ".wma",
             ".mp4", ".mov", ".mkv", ".avi", ".webm", ".m4v"}

STAGES = clone_pipeline.STAGES
INSTANT_STAGES = ["extract", "asr", "publish"]

_jobs: dict[str, dict] = {}
_lock = threading.Lock()


def is_active(vid: str | None = None) -> bool:
    with _lock:
        for k, j in _jobs.items():
            if j["status"] in ("queued", "running") and (vid is None or k == vid):
                return True
    return False


def status(vid: str) -> dict | None:
    with _lock:
        j = _jobs.get(vid)
        return dict(j) if j else None


def all_status() -> dict:
    with _lock:
        return {k: dict(v) for k, v in _jobs.items()}


def cancel(vid: str) -> bool:
    with _lock:
        j = _jobs.get(vid)
        if not j or j["status"] not in ("queued", "running"):
            return False
        j["cancelled"] = True
        p = j.get("proc")
        if p and p.poll() is None:
            if os.name == 'nt':
                subprocess.run(['taskkill', '/PID', str(p.pid), '/T', '/F'], capture_output=True,
                               creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0), timeout=15)
            else:
                p.terminate()
        return True


def shutdown():
    for vid in list(_jobs):
        cancel(vid)


def recover_incomplete():
    for path in WORK.glob('*/job.json'):
        try:
            job = json.loads(path.read_text(encoding='utf-8-sig'))
            vid = job['id']
            if path.parent.name != vid or not vlib.read(vid):
                continue
            if job['status'] in ('queued', 'running'):
                message = 'Voice creation was interrupted. Existing voices were preserved. Start a new clone to retry.'
                job.update(status='error', error=message, detail=message)
                vlib.write(vid, status='failed', error=message)
            job['proc'] = None
            _jobs[vid] = job
        except (OSError, ValueError, KeyError):
            continue


def _set(vid, **fields):
    with _lock:
        if vid in _jobs:
            _jobs[vid].update(fields)
            snapshot = {k:v for k,v in _jobs[vid].items() if k != 'proc'}
            clone_pipeline.write_json(WORK / vid / 'job.json', snapshot)


def _cancelled(vid) -> bool:
    with _lock:
        return bool(_jobs.get(vid, {}).get("cancelled"))


def _run(vid, cmd, cwd, stage, parse=None):
    """Run a stage, streaming its output so progress can be surfaced."""
    if _cancelled(vid):
        raise RuntimeError('cancelled')
    _set(vid, stage=stage, detail="")
    p = subprocess.Popen(cmd, cwd=str(cwd), stdout=subprocess.PIPE,
                         stderr=subprocess.STDOUT, text=True,
                         encoding="utf-8", errors="replace", bufsize=1,
                         creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    with _lock:
        _jobs[vid]["proc"] = p
    log = WORK / vid / f"{stage}.log"
    log.parent.mkdir(parents=True, exist_ok=True)
    tail = []
    with open(log, "a", encoding="utf-8", errors="replace") as fh:
        fh.write(f'\n--- stage started {time.time()} ---\n')
        for line in p.stdout:
            tail = (tail + [line.strip()])[-6:]
            fh.write(line)
            fh.flush()
            if parse:
                info = parse(line)
                if info:
                    _set(vid, **info)
    rc = p.wait()
    with _lock:
        _jobs[vid]["proc"] = None
    if _cancelled(vid):
        raise RuntimeError("cancelled")
    if rc != 0:
        reason = next((line.partition(': ')[2] for line in reversed(tail) if line.startswith(('RuntimeError:', 'ValueError:'))), '')
        raise RuntimeError(reason or f"{stage} failed ({rc}) — see {log}")


def _ffmpeg() -> str | None:
    for c in ("ffmpeg", str(ROOT / "gptsovits" / "GPT-SoVITS-v2pro-20250604" / "ffmpeg.exe")):
        if shutil.which(c) or Path(c).exists():
            return c
    return None


def _extract(vid, sources, raw_dir):
    """Normalise every upload to a mono 32k wav the rest of the pipeline expects."""
    raw_dir.mkdir(parents=True, exist_ok=True)
    ff = _ffmpeg()
    done = 0
    for i, src in enumerate(sources):
        if _cancelled(vid):
            raise RuntimeError("cancelled")
        src = Path(src)
        out = raw_dir / f"{i:03d}_{vlib.slugify(src.stem)}.wav"
        if src.suffix.lower() == ".wav":
            shutil.copy2(src, out)
        else:
            if not ff:
                raise RuntimeError("ffmpeg not found — needed for non-wav uploads")
            subprocess.run([ff, "-y", "-i", str(src), "-vn", "-ac", "1",
                            "-ar", "32000", str(out)],
                           check=True, capture_output=True,
                           creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        done += 1
        _set(vid, detail=f"{done}/{len(sources)} files")
    return done


def _worker(vid, name, sources):
    work = WORK / vid
    raw = work / "raw"
    den = work / "denoised"
    try:
        _set(vid, status="running", started=time.time())

        # 1. extract -------------------------------------------------------
        n = _extract(vid, sources, raw)
        if n == 0:
            raise RuntimeError("no usable audio in the upload")

        # 2. denoise -------------------------------------------------------
        _run(vid, [str(BACKEND_PY), "-u", str(ROOT / "denoise_dir.py"),
                   "--in", str(raw), "--out", str(den)],
             ROOT, "denoise",
             parse=lambda l: {"detail": l.strip()[:90]} if "->" in l else None)

        # 3+4. slice and transcribe ---------------------------------------
        ds = work / "dataset"
        _run(vid, [str(BACKEND_PY), "-u", str(ROOT / "prepare_dataset.py"),
                   "--in", str(den), "--out", str(ds), "--no-asr"],
             ROOT, "slice",
             parse=lambda l: {"detail": l.strip()[:90]} if "segments" in l else None)

        def asr_progress(line):
            m = re.search(r"(\d+)/(\d+)", line)
            if m:
                a, b = int(m.group(1)), int(m.group(2))
                return {"detail": f"{a}/{b} segments", "pct": round(100 * a / b, 1)}
            return None

        _run(vid, [str(ASR_PY), "-u", str(ROOT / "prepare_dataset.py"),
                   "--in", str(den), "--out", str(ds), "--asr-only"],
             ROOT, "asr", parse=asr_progress)

        # 5. train ---------------------------------------------------------
        def train_progress(line):
            m = re.search(r"Epoch (\d+)/(\d+).*?(\d+)/(\d+)\s*\[.*?update=(\d+)", line)
            if m:
                ep, eps, step, steps, upd = (int(x) for x in m.groups())
                return {"detail": f"epoch {ep}/{eps} · update {upd}",
                        "pct": round(100 * ((ep - 1) * steps + step) / (eps * steps), 2),
                        "updates": upd}
            return None

        _run(vid, [str(F5_PY), "-u", str(ROOT / "train_f5.py"), "all",
                   "--voice", vid, "--dataset", str(ds)],
             ROOT, "train", parse=train_progress)

        # 6. export --------------------------------------------------------
        # finetune_cli writes under the f5_tts package, keyed by dataset name.
        f5_lib = ROOT / "f5venv" / "Lib"
        _run(vid, [str(F5_PY), "-u", str(ROOT / "export_voice.py"),
                   "--id", vid, "--name", name,
                   "--ckpt", str(f5_lib / "ckpts" / vid / "model_last.pt"),
                   "--vocab", str(f5_lib / "data" / f"{vid}_char" / "vocab.txt"),
                   "--ref-json", str(ds / "reference.json")],
             ROOT, "export")

        # Drop the cached model so the new checkpoint is what actually serves.
        try:
            import requests as _http
            _http.post(f"http://127.0.0.1:9881/reload/{vid}", timeout=5)
        except Exception:
            pass

        vlib.write(vid, name=name, engine="f5", mode="professional", status="ready",
                   preset=False, owner=vlib.local_account())
        _set(vid, status="done", stage="done", pct=100,
             detail="ready", finished=time.time())

    except Exception as exc:
        msg = str(exc)
        vlib.write(vid, name=name, status="failed", error=msg[:300])
        _set(vid, status="cancelled" if msg == "cancelled" else "error",
             error=msg[:300], finished=time.time())


def _instant_worker(vid, name, sources):
    work = WORK / vid
    try:
        _set(vid, status="running", started=time.time(), detail="Reading saved samples")
        _extract(vid, sources, work / "raw")
        _run(vid, [str(BACKEND_PY), "-u", str(ROOT / "backend/qwen_reference.py"), str(work)],
             ROOT, "asr", parse=lambda line: {"detail": line.strip()[:180], "pct": 50})
        if _cancelled(vid):
            raise RuntimeError("cancelled")
        ref = json.loads((work / "reference.json").read_text(encoding="utf-8"))
        target = vlib.voice_dir(vid)
        target.mkdir(parents=True, exist_ok=True)
        shutil.copy2(work / "reference.wav", target / "reference.wav")
        (target / "reference.txt").write_text(ref["text"], encoding="utf-8")
        supported = {"en", "zh", "de", "it", "pt", "es", "ja", "ko", "fr", "ru"}
        import chatterbox_clone
        engine = "chatterbox" if ref["language"] not in supported and ref["language"] in chatterbox_clone.LANGUAGES else "qwen3"
        if engine == "chatterbox" and not chatterbox_clone.installed():
            raise RuntimeError("Multilingual model weights are missing. Your samples are saved; install the model then choose Clone saved samples.")
        # Unsupported reference languages can still supply speaker timbre.
        (target / "qwen3.json").write_text(json.dumps({
            "ref_wav": "reference.wav", "ref_text": ref["text"],
            "x_vector_only": ref["language"] not in supported,
            "reference_language": ref["language"], "language": "Auto",
            "params": {"temperature": 0.78, "top_k": 40, "top_p": 0.92, "repetition_penalty": 1.05},
            "delivery": {"target_words_per_second": 0, "preserve_expression": True},
        }, ensure_ascii=False, indent=2), encoding="utf-8")
        vlib.write(vid, name=name, engine=engine, mode="instant", status="ready",
                   reference_language=ref["language"], source_files=sources, error=None,
                   description="Multilingual reference clone from your saved recordings. No fine-tuning or new recording required.",
                   preset=False, owner=vlib.local_account())
        _set(vid, status="done", stage="done", pct=100, detail="Reference clone ready", finished=time.time())
    except Exception as exc:
        msg = str(exc)
        vlib.write(vid, name=name, engine="qwen3", mode="instant", status="failed", error=msg[:300])
        _set(vid, status="cancelled" if msg == "cancelled" else "error", error=msg[:300], finished=time.time())


def saved_sources(vid):
    work = WORK / Path(vid).name
    info = vlib.read(vid) or {}
    sources = [p for p in info.get("source_files", []) if Path(p).is_file()]
    return sources or [str(p) for p in sorted((work / "raw").glob("*.wav"))]


def _legacy_instant_worker(vid, name, sources):
    """Build a reusable zero-shot preset from the best uploaded sentence."""
    work = WORK / vid
    raw = work / "raw"
    den = work / "denoised"
    ds = work / "dataset"
    try:
        _set(vid, status="running", started=time.time())
        if _extract(vid, sources, raw) == 0:
            raise RuntimeError("no usable audio in the upload")

        _run(vid, [str(BACKEND_PY), "-u", str(ROOT / "denoise_dir.py"),
                   "--in", str(raw), "--out", str(den)],
             ROOT, "denoise",
             parse=lambda l: {"detail": l.strip()[:90]} if "->" in l else None)
        _run(vid, [str(BACKEND_PY), "-u", str(ROOT / "prepare_dataset.py"),
                   "--in", str(den), "--out", str(ds), "--no-asr"],
             ROOT, "slice",
             parse=lambda l: {"detail": l.strip()[:90]} if "segments" in l else None)

        def asr_progress(line):
            m = re.search(r"(\d+)/(\d+)", line)
            if not m:
                return None
            a, b = int(m.group(1)), int(m.group(2))
            return {"detail": f"{a}/{b} segments", "pct": round(100 * a / b, 1)}

        _run(vid, [str(ASR_PY), "-u", str(ROOT / "prepare_dataset.py"),
                   "--in", str(den), "--out", str(ds), "--asr-only"],
             ROOT, "asr", parse=asr_progress)

        _set(vid, stage="publish", detail="Saving preset", pct=95)
        ref = json.loads((ds / "reference.json").read_text(encoding="utf-8"))
        target = vlib.voice_dir(vid)
        target.mkdir(parents=True, exist_ok=True)
        shutil.copy2(ref["audio"], target / "reference.wav")
        (target / "reference.txt").write_text(ref["text"].strip(), encoding="utf-8")
        vlib.write(vid, name=name, engine="f5", mode="instant", status="ready",
                   description=f"Instant clone from {len(sources)} source file(s)",
                   preset=False, owner=vlib.local_account())
        _set(vid, status="done", stage="done", pct=100,
             detail="ready", finished=time.time())
    except Exception as exc:
        msg = str(exc)
        vlib.write(vid, name=name, engine="f5", mode="instant",
                   status="failed", error=msg[:300])
        _set(vid, status="cancelled" if msg == "cancelled" else "error",
             error=msg[:300], finished=time.time())


def _available_id(name: str) -> str:
    vid = vlib.slugify(name)
    if vlib.read(vid):
        vid = f"{vid}-{uuid.uuid4().hex[:10]}"
    return vid


def start(name: str, sources: list[str]) -> dict:
    clone_pipeline.preflight()
    with _lock:
        if any(j['status'] in ('queued', 'running') for j in _jobs.values()):
            raise RuntimeError("another voice is already training")
        vid = _available_id(name)
        _jobs[vid] = {"id": vid, "name": name, "status": "queued",
                      "stage": "extract", "stages": STAGES, "detail": "",
                      "pct": 0.0, "files": len(sources), "error": None,
                      "proc": None, "cancelled": False}
    vlib.write(vid, name=name, engine="qwen3", mode="professional", status="training",
               preset=False, owner=vlib.local_account(), quality_gate_version=1,
               quality={'status':'pending'})
    threading.Thread(target=clone_pipeline.worker, args=(vid, name, sources, sys.modules[__name__]), daemon=True).start()
    return {"id": vid, "name": name}


def start_improve(voice_id: str, additions: list[str]) -> dict:
    """Train with the saved originals plus new recordings; keep the live voice ready."""
    current = vlib.read(voice_id)
    if not current or not current.get('ready') or current.get('engine') != 'qwen3':
        raise RuntimeError('Choose a ready local trained voice to improve')
    manifest = vlib.voice_dir(voice_id) / 'training_sources.json'
    if not manifest.is_file():
        raise RuntimeError('Original training sources are not saved for this voice')
    prior = json.loads(manifest.read_text(encoding='utf-8-sig')).get('sources') or []
    pending_manifest = vlib.voice_dir(voice_id) / 'pending_original_recordings.json'
    pending = (json.loads(pending_manifest.read_text(encoding='utf-8-sig')).get('recordings') or []
               if pending_manifest.is_file() else [])
    sources = list(dict.fromkeys(str(Path(row['audio']).resolve()) for row in prior
                                 if isinstance(row, dict) and Path(row.get('audio', '')).is_file()))
    sources += [str(Path(row['audio']).resolve()) for row in pending
                if isinstance(row, dict) and Path(row.get('audio', '')).is_file()
                and str(Path(row['audio']).resolve()) not in sources]
    sources += [str(Path(path).resolve()) for path in additions
                if str(Path(path).resolve()) not in sources]
    if not pending and not additions:
        raise RuntimeError('Add an original recording to improve this voice')
    rows_by_path = {str(Path(row['audio']).resolve()): row for row in [*prior, *pending]
                    if isinstance(row, dict) and row.get('audio')}
    source_rows = [rows_by_path.get(path, {'audio': path}) for path in sources]
    clone_pipeline.preflight()
    with _lock:
        if any(j['status'] in ('queued', 'running') for j in _jobs.values()):
            raise RuntimeError('another voice is already training')
        candidate = f'{voice_id}-update-{uuid.uuid4().hex[:8]}'
        _jobs[candidate] = {'id': candidate, 'name': current['name'], 'target_voice': voice_id,
                            'source_files': sources, 'source_rows': source_rows,
                            'status': 'queued', 'stage': 'extract',
                            'stages': STAGES, 'detail': '', 'pct': 0.0, 'files': len(sources),
                            'error': None, 'proc': None, 'cancelled': False}
    vlib.write(candidate, name=current['name'], engine='qwen3', mode='professional',
               status='training', archived=True, owner=vlib.local_account(),
               quality_gate_version=1, quality={'status': 'pending'})
    threading.Thread(target=clone_pipeline.worker,
                     args=(candidate, current['name'], sources, sys.modules[__name__]),
                     daemon=True).start()
    return {'id': voice_id, 'name': current['name']}


def promote_voice(candidate: str) -> None:
    """Install a passed update as a version of the existing voice, without moving its ID."""
    job = status(candidate) or {}
    voice_id = job.get('target_voice')
    if not voice_id:
        return
    source = vlib.voice_dir(candidate)
    target = vlib.voice_dir(voice_id)
    profile = json.loads((source / 'qwen3.json').read_text(encoding='utf-8-sig'))
    quality = json.loads((source / 'quality.json').read_text(encoding='utf-8-sig'))
    if quality.get('status') != 'passed' or not profile.get('adapter'):
        raise RuntimeError('The trained update did not pass validation')
    original = json.loads((target / 'qwen3.json').read_text(encoding='utf-8-sig'))
    version = target / 'versions' / candidate
    version.mkdir(parents=True, exist_ok=True)
    for name in ('reference.wav', 'reference.txt', 'preview.wav'):
        if (source / name).is_file():
            shutil.copy2(source / name, version / name)
    shutil.copytree(source / 'adaptation', version / 'adaptation', dirs_exist_ok=True)
    if (source / 'identity_refs').is_dir():
        shutil.copytree(source / 'identity_refs', version / 'identity_refs', dirs_exist_ok=True)
    profile['ref_wav'] = f'versions/{candidate}/reference.wav'
    profile['adapter']['weights'] = f'versions/{candidate}/adaptation/adapter.safetensors'
    profile['adapter']['speaker'] = f'versions/{candidate}/adaptation/speaker.safetensors'
    for key in ('expression_ref_wav', 'expression_ref_text', 'respell'):
        if original.get(key):
            profile[key] = original[key]
    from clone_quality import fingerprint, write_json
    old_profile = (target / 'qwen3.json').read_bytes()
    old_quality = (target / 'quality.json').read_bytes() if (target / 'quality.json').is_file() else None
    try:
        write_json(target / 'qwen3.json', profile)
        assets = ['qwen3.json', f'versions/{candidate}/reference.wav',
                  f'versions/{candidate}/adaptation/adapter.safetensors',
                  f'versions/{candidate}/adaptation/speaker.safetensors']
        quality['assets'] = {name: fingerprint(target / name) for name in assets}
        write_json(target / 'quality.json', quality)
        if not vlib.quality_assets_ready(target):
            raise RuntimeError('Installed voice files failed receipt verification')
        shutil.copy2(source / 'preview.wav', target / 'preview.wav')
        write_json(target / 'training_sources.json', {'version': 1, 'sources': job['source_rows']})
        adapter = profile['adapter']
        vlib.write(voice_id, status='ready', quality_gate_version=1,
                   active_training_version=candidate,
                   qwen_training={'clips': adapter.get('training_clips'),
                                  'minutes': adapter.get('training_minutes'),
                                  'rank': adapter.get('rank')},
                   quality={'status': 'passed', 'candidate': quality['candidate'],
                            'report': str(target / 'quality.json'),
                            'summary': 'Automatic checks passed; listen to the result for subjective quality.'})
        pending_path = target / 'pending_original_recordings.json'
        if pending_path.is_file():
            pending_data = json.loads(pending_path.read_text(encoding='utf-8-sig'))
            used = set(job['source_files'])
            remaining = [row for row in pending_data.get('recordings', [])
                         if str(Path(row['audio']).resolve()) not in used]
            pending_data['recordings'] = remaining
            write_json(pending_path, pending_data)
            vlib.write(voice_id, pending_recordings=len(remaining))
        vlib.write(candidate, archived=True)
    except Exception:
        (target / 'qwen3.json').write_bytes(old_profile)
        if old_quality is None:
            (target / 'quality.json').unlink(missing_ok=True)
        else:
            (target / 'quality.json').write_bytes(old_quality)
        raise


def start_instant(name: str, sources: list[str]) -> dict:
    if is_active():
        raise RuntimeError("another voice is already being prepared")
    vid = _available_id(name)
    with _lock:
        _jobs[vid] = {"id": vid, "name": name, "status": "queued",
                      "stage": "extract", "stages": INSTANT_STAGES,
                      "detail": "", "pct": 0.0, "files": len(sources),
                      "error": None, "proc": None, "cancelled": False}
    vlib.write(vid, name=name, engine="qwen3", mode="instant", status="preparing", source_files=sources,
               preset=False, owner=vlib.local_account())
    threading.Thread(target=_instant_worker, args=(vid, name, sources), daemon=True).start()
    return {"id": vid, "name": name}
