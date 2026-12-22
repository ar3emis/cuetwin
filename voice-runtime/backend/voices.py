"""Voice library.

Each trained voice is a folder under voices/ holding its fine-tuned checkpoint,
the reference clip that anchors delivery, and a small manifest:

    voices/
      sameek/
        voice.json          name, engine, status, training stats
        model.pt            fine-tuned checkpoint
        vocab.txt           character vocabulary for that checkpoint
        reference.wav       clip the model is prompted with
        reference.txt       its transcript

Keeping each voice self-contained means adding one is a directory drop, and a
half-finished training run can't corrupt a voice that already works.
"""

import json
import os
import re
import shutil
import time
import hashlib
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
VOICES_DIR = ROOT / "voices"
VOICES_DIR.mkdir(exist_ok=True)

CATALOG_PATH = VOICES_DIR / "presets.json"
PROTECTED_PRO_IDS = {"sameek", "shamik"}


def local_account() -> str:
    """Account id for user-created voices until Stripe/website attach.

    House presets have no owner. Custom designs and professional clones
    stay on this id so they do not leak into every install.
    """
    return os.environ.get("DOPPELCUT_ACCOUNT", "sameek")


def load_catalog() -> list[dict]:
    if not CATALOG_PATH.exists():
        return []
    try:
        data = json.loads(CATALOG_PATH.read_text(encoding="utf-8-sig"))
    except json.JSONDecodeError as exc:
        print(f"[voices] presets.json is not valid JSON: {exc}", flush=True)
        return []
    return [v for v in (data.get("voices") or []) if isinstance(v, dict) and v.get("id")]


def catalog_by_id() -> dict[str, dict]:
    return {str(v["id"]): v for v in load_catalog()}


def is_preset(vid: str) -> bool:
    return vid in catalog_by_id()


def annotate(info: dict) -> dict:
    """Mark house presets vs account-owned custom/pro clones."""
    vid = info.get("id") or ""
    cat = catalog_by_id().get(vid)
    if cat:
        info["preset"] = True
        info["owner"] = None
        for key in ("gender", "origin", "accent", "description"):
            if cat.get(key) and not info.get(key):
                info[key] = cat[key]
        return info
    info.setdefault("preset", False)
    if info.get("preset"):
        info["owner"] = None
        return info
    if vid in PROTECTED_PRO_IDS or info.get("mode") in ("professional", "designed", "instant", "trained"):
        info.setdefault("owner", local_account())
    else:
        info.setdefault("owner", None)
    return info

TRAINED_REQUIRED = ("model.pt", "vocab.txt", "reference.wav", "reference.txt")
REFERENCE_REQUIRED = ("reference.wav", "reference.txt")
_quality_cache = {}


def quality_assets_ready(directory: Path) -> bool:
    """A passing receipt applies only to the assets that were actually checked."""
    try:
        report_path = directory / 'quality.json'
        report = json.loads(report_path.read_text(encoding='utf-8-sig'))
        if report.get('version') != 1 or report.get('status') != 'passed' or not report.get('assets'):
            return False
        files = [(directory / name, digest) for name, digest in report['assets'].items()]
        for path, _ in files:
            path.resolve().relative_to(directory.resolve())
        stamp = (report_path.stat().st_mtime_ns, tuple((str(p), p.stat().st_mtime_ns, p.stat().st_size) for p, _ in files))
        cached = _quality_cache.get(str(directory))
        if cached and cached[0] == stamp:
            return cached[1]
        valid = all(hashlib.sha256(path.read_bytes()).hexdigest() == digest for path, digest in files)
        _quality_cache[str(directory)] = (stamp, valid)
        return valid
    except (OSError, ValueError, KeyError, TypeError):
        return False


def slugify(name: str) -> str:
    s = re.sub(r"[^a-zA-Z0-9]+", "-", name.strip().lower()).strip("-")
    return s or "voice"


def voice_dir(vid: str) -> Path:
    return VOICES_DIR / Path(vid).name


def read(vid: str) -> dict | None:
    d = voice_dir(vid)
    meta = d / "voice.json"
    if not meta.exists():
        return None
    try:
        # utf-8-sig, not utf-8: anything that rewrites voice.json from PowerShell
        # leaves a BOM, plain utf-8 then raises, and the voice silently drops out
        # of the library — the app reports "no trained voice" with a perfectly
        # good model sitting on disk.
        info = json.loads(meta.read_text(encoding="utf-8-sig"))
    except json.JSONDecodeError as exc:
        print(f"[voices] {d.name}/voice.json is not valid JSON: {exc}", flush=True)
        return None
    info["id"] = d.name
    # GPT-SoVITS and Qwen3-TTS voices carry no per-voice checkpoint: the
    # SoVITS weights live under gptsovits/, and Qwen3 clones from the
    # reference clip (plus an optional qwen3.json profile) alone.
    required = (REFERENCE_REQUIRED
                if info.get("mode") in ("instant", "designed")
                or str(info.get("engine") or "").lower() in ("gptsovits", "qwen3")
                else TRAINED_REQUIRED)
    info["ready"] = (info.get('status') not in ('failed', 'training', 'preparing', 'cancelled')
                     and all((d / f).exists() for f in required))
    if info.get('quality_gate_version'):
        info['ready'] = info['ready'] and info.get('status') == 'ready' and quality_assets_ready(d)
        if info.get('status') == 'ready' and not info['ready']:
            info['error'] = 'Voice files changed or quality validation is missing. This voice needs revalidation.'
    return annotate(info)


def write(vid: str, **fields) -> dict:
    d = voice_dir(vid)
    d.mkdir(parents=True, exist_ok=True)
    meta = d / "voice.json"
    info = {}
    if meta.exists():
        try:
            info = json.loads(meta.read_text(encoding="utf-8-sig"))
        except json.JSONDecodeError:
            info = {}
    info.update(fields)
    info.setdefault("created", time.time())
    info["updated"] = time.time()
    meta.write_text(json.dumps(info, indent=1), encoding="utf-8")
    return read(vid)


def list_voices() -> list[dict]:
    out = []
    seen = set()
    for d in sorted(VOICES_DIR.iterdir()):
        if d.is_dir():
            info = read(d.name)
            if info:
                out.append(info)
                seen.add(d.name)
    # House presets that have not been rendered yet still appear in the library.
    for vid, cat in catalog_by_id().items():
        if vid in seen:
            continue
        out.append(annotate({
            **cat,
            "id": vid,
            "preset": True,
            "owner": None,
            "ready": False,
            "status": "catalog",
            "engine": cat.get("engine") or "f5",
            "mode": cat.get("mode") or "designed",
        }))
    # Ready voices first, house presets next, then newest custom work.
    out.sort(key=lambda v: (not v.get("ready"), not v.get("preset"), -v.get("created", 0)))
    return out


def delete(vid: str) -> bool:
    d = voice_dir(vid)
    if not d.is_dir():
        return False
    shutil.rmtree(d)
    return True


def default_voice() -> dict | None:
    ready = [v for v in list_voices() if v.get("ready")]
    # Sameek is the established, quality-checked house voice. New presets must
    # not silently replace it as the default just because they are newer.
    return next((v for v in ready if v["id"] == "sameek"), ready[0] if ready else None)
