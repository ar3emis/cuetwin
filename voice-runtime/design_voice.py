"""Local Qwen3-TTS VoiceDesign worker used by the VoiceStudio backend.

The ``--serve`` mode intentionally stays alive after the model is loaded.  The
desktop app starts it in the background, so opening Prompt Design never pays a
second multi-minute model-load cost.
"""

import argparse
import json
import os
import sys
import traceback
from pathlib import Path


MODEL_ID = "Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign"
MODEL_REVISION = "5ecdb67327fd37bb2e042aab12ff7391903235d3"


def download(model_dir: Path):
    from huggingface_hub import snapshot_download
    snapshot_download(repo_id=MODEL_ID, revision=MODEL_REVISION, local_dir=str(model_dir))


def load_model(model_dir: Path):
    import torch
    from qwen_tts import Qwen3TTSModel

    cuda = os.environ.get('CUDA_VISIBLE_DEVICES') != '' and torch.cuda.is_available() and torch.cuda.device_count() > 0
    total_gb = torch.cuda.get_device_properties(0).total_memory / (1024 ** 3) if cuda else 0
    bf16 = cuda and hasattr(torch.cuda, "is_bf16_supported") and torch.cuda.is_bf16_supported()
    dtype = (torch.bfloat16 if (bf16 and total_gb >= 8) else torch.float16) if cuda else torch.float32
    return Qwen3TTSModel.from_pretrained(
        str(model_dir), device_map="cuda:0" if cuda else "cpu", dtype=dtype,
        attn_implementation="sdpa", local_files_only=True,
    )


def token_budget(text: str) -> int:
    """Keep a short reusable reference from wandering into a long render."""
    words = max(1, len(text.split()))
    # Qwen's VoiceDesign model is 12 Hz.  This leaves ample headroom for
    # natural pauses while capping accidental no-EOS runs far below 2,048.
    return max(96, min(144, 36 + words * 6))


def generate_with_model(model, out: Path, text: str, description: str):
    import soundfile as sf

    wavs, sr = model.generate_voice_design(
        text=text, language="English", instruct=description,
        max_new_tokens=token_budget(text),
    )
    out.parent.mkdir(parents=True, exist_ok=True)
    sf.write(str(out), wavs[0], sr)


def generate(model_dir: Path, out: Path, text: str, description: str):
    generate_with_model(load_model(model_dir), out, text, description)


def emit(payload: dict):
    print(json.dumps(payload, ensure_ascii=False), file=sys.stdout, flush=True)


def serve(model_dir: Path) -> int:
    """JSON-lines protocol: preload once, then render one request at a time."""
    try:
        model = load_model(model_dir)
        emit({"event": "ready"})
    except Exception as exc:
        emit({"event": "error", "error": str(exc)[:500]})
        return 1

    for raw in sys.stdin:
        request_id = ""
        try:
            request = json.loads(raw)
            request_id = str(request.get("id", ""))
            if request.get("op") == "shutdown":
                emit({"id": request_id, "ok": True, "event": "stopped"})
                return 0
            if request.get("op") != "generate":
                raise ValueError("unknown local design request")
            generate_with_model(
                model,
                Path(str(request["out"])),
                str(request["text"]),
                str(request["description"]),
            )
            emit({"id": request_id, "ok": True})
        except Exception as exc:
            # stdout is reserved for protocol responses.  The concise error
            # reaches the app; traceback remains in the worker log via stderr.
            traceback.print_exc(file=sys.stderr)
            emit({"id": request_id, "ok": False, "error": str(exc)[:500]})
    return 0


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", required=True)
    ap.add_argument("--download", action="store_true")
    ap.add_argument("--out")
    ap.add_argument("--text")
    ap.add_argument("--description")
    ap.add_argument("--serve", action="store_true")
    args = ap.parse_args()
    model_dir = Path(args.model)
    if args.download:
        download(model_dir)
    elif args.serve:
        raise SystemExit(serve(model_dir))
    else:
        if not args.out or not args.text or not args.description:
            ap.error("--out, --text and --description are required")
        generate(model_dir, Path(args.out), args.text, args.description)
