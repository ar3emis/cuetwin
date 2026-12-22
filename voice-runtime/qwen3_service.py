"""Qwen3-TTS voice-clone inference service for VoiceStudio / Doppelcut.

Runs in qwenvenv (qwen-tts + torch cu124) on 127.0.0.1:9882 and is proxied by
backend/server.py the same way f5_service.py is. One resident model
(Qwen3-TTS-12Hz-1.7B-Base), one lock, reference prompts cached per voice.

A voice's clone profile lives in voices/<id>/qwen3.json:

    {"ref_wav": "...", "ref_text": "...", "params": {"temperature": 0.7, ...}}

Without it the voice's reference.wav / reference.txt pair is used.
"""
import os
import sys

if sys.platform == "win32":
    import subprocess
    _NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
    _Popen = subprocess.Popen
    class _HiddenPopen(_Popen):
        def __init__(self, *args, **kwargs):
            kwargs["creationflags"] = kwargs.get("creationflags", 0) | _NO_WINDOW
            super().__init__(*args, **kwargs)
    subprocess.Popen = _HiddenPopen

import multiprocessing

# See backend/server.py: multiprocessing.spawn on this machine's venvs resolves
# the worker interpreter to the base install; pin it before numpy/torch import.
def _multiprocessing_executable():
    exe = sys.executable
    if sys.platform == "win32" and exe.lower().endswith("python.exe"):
        alt = exe[:-10] + "pythonw.exe"
        if os.path.isfile(alt):
            return alt
    return exe

multiprocessing.set_executable(_multiprocessing_executable())

import argparse  # noqa: E402
import asyncio  # noqa: E402
import base64  # noqa: E402
import io  # noqa: E402
from functools import partial  # noqa: E402
import json  # noqa: E402
import random  # noqa: E402
import re  # noqa: E402
import threading  # noqa: E402
import time  # noqa: E402
from pathlib import Path  # noqa: E402

import numpy as np  # noqa: E402
import soundfile as sf  # noqa: E402
import torch  # noqa: E402
import uvicorn  # noqa: E402
from fastapi import FastAPI, HTTPException, Request, Depends  # noqa: E402
from fastapi.responses import Response  # noqa: E402
from starlette.concurrency import run_in_threadpool  # noqa: E402

# Same leveling helpers the backend uses. Without them this service returned
# raw model level (-16 to -17 LUFS) with a hard 0.98 peak clip while the
# backend path landed at -20 LUFS / -3 dBTP, so the identical voice and
# settings produced takes 3-4 dB apart depending on which path handled them.
try:  # noqa: E402
    sys.path.insert(0, str(Path(__file__).resolve().parent / "backend"))
    from voice_level import comfortable_voice_level  # noqa: E402
except Exception:  # noqa: BLE001 - engine still runs without the helper
    comfortable_voice_level = None

VOICE_TAKE_LUFS = -20.0
from pydantic import BaseModel  # noqa: E402

# Match the validated local launch settings: excessive CPU threads stall
# the small operations between autoregressive GPU steps.
GPU_INFERENCE_THREADS = min(4, torch.get_num_threads())
# A CPU-resident model does the matrix math itself, and four threads starved
# it: measured on the 24-core Ultra 9 285K, 8 threads took 46 s for one
# sentence (17 s of it waveform decode), 16 threads 30 s (decode 5 s). The old
# fallback ran at four and timed out. Leave cores for the editor and the UI.
CPU_INFERENCE_THREADS = max(GPU_INFERENCE_THREADS, min(16, (os.cpu_count() or 8) - 4))
torch.set_num_threads(GPU_INFERENCE_THREADS)
torch.set_num_interop_threads(min(2, torch.get_num_interop_threads()))

ROOT = Path(__file__).resolve().parent
MODEL_DIR = ROOT / "models" / "Qwen3-TTS-12Hz-1.7B-Base"
VOICES = ROOT / "voices"
_BACKEND = ROOT / "backend"
if str(_BACKEND) not in sys.path:
    sys.path.insert(0, str(_BACKEND))
from qwen_delivery import (  # noqa: E402
    REF_SILENCE_S,
    GPU_CONTENTION_FRAME_S,
    GpuContended,
    icl_cut_samples,
    token_budget,
    resolve_clone_temperature,
    generation_deadline,
    render_request,
    check_render_request,
)
import cuetwin_authorization as voice_auth  # noqa: E402


def cuda_available():
    # Some Windows CUDA wheels report is_available=True after devices have
    # been hidden, then throw Invalid device id during startup. Honor the
    # explicit CPU setting and check the visible count before any GPU work.
    if 'CUDA_VISIBLE_DEVICES' in os.environ and not os.environ['CUDA_VISIBLE_DEVICES'].strip():
        return False
    try:
        return torch.cuda.is_available() and torch.cuda.device_count() > 0
    except (RuntimeError, AssertionError):
        return False

# CUDA must be touched before FastAPI() is instantiated (see backend/server.py
# for the IOCP / first-touch hang this avoids).
if cuda_available():
    torch.cuda.get_device_name(0)

app = FastAPI(title="VoiceStudio Qwen3-TTS")


async def authorize_synthesis(request: Request):
    await voice_auth.require_generation(request)

_model = None
_model_lock = threading.Lock()
_gen_lock = threading.Lock()
_handoff_reserved = False
_prompt_cache: dict = {}
_adapter_modules = None
_adapter_identity = None
_adapter_speaker = None
_adapter_shape = None  # (rank, alpha) of the LoRA layers currently installed
_state = {"status": "cold", "loaded_at": None, "error": None}

# Sampling defaults for cloning a narrator. The checkpoint ships 0.9/50/1.0,
# which is tuned for expressive variety; narration wants tighter sampling so
# names and consonant clusters land the same way every take.
DEFAULT_PARAMS = {
    "temperature": 0.58,
    "top_k": 28,
    "top_p": 0.86,
    "repetition_penalty": 1.08,
}


# Roughly what one extra sequence's activations cost during decode, measured by
# walking the batch size up on this card until throughput per item stopped
# improving. Deliberately generous: overestimating costs a smaller batch, while
# underestimating costs a spill that is an order of magnitude worse.
VRAM_PER_ITEM_GB = 0.55
VRAM_HEADROOM_GB = 1.2
# The float32 waveform decoder has much larger transient allocations than
# token generation. On a shared GPU, WDDM can spill those into system RAM
# instead of raising OOM, turning a short sentence into minutes of paging.
CODEC_HEADROOM_GB = 3.0
CODEC_CPU_HEADROOM_GB = 1.0
CODEC_LOW_MEMORY_FRAMES = 32
MODEL_CUDA_HEADROOM_GB = 6.0
TALKER_CPU_HEADROOM_GB = 0.75
# After a take had to leave a busy card, stay on CPU at least this long, so a
# narration does not pay a model reload plus slow first frames on every line
# while the other app renders. A card still busy after that is rechecked
# every GPU_RECHECK_S.
GPU_CONTENTION_COOLDOWN_S = 600
GPU_RECHECK_S = 120
GPU_BUSY_PERCENT = 60
_gpu_contended_until = 0.0


def driver_gpu_load() -> tuple[float, int] | None:
    """(free GB, busy %) for the whole card from the driver; None when unreadable.

    CUDA's own counter is a per-process WDDM budget: a worker holding no VRAM
    read 15.8 of 17.2 GB free while nvidia-smi showed 5.7 GB in use by other
    apps. Right after a CPU fallback released the model, that blind reading
    sent it straight back to an Unreal-filled card (2026-10-20: CUDA loads of
    329 s and 902 s, then 180 s timeouts). ~90 ms per call.
    """
    import subprocess
    try:
        out = subprocess.run(['nvidia-smi', '--query-gpu=memory.used,memory.total,utilization.gpu',
                              '--format=csv,noheader,nounits'], capture_output=True, text=True, timeout=5)
        used, total, busy = (float(v) for v in out.stdout.splitlines()[0].split(','))
        return (total - used) / 1024, int(busy)
    except (OSError, ValueError, IndexError, subprocess.SubprocessError):
        return None


def card_idle_for_voice() -> bool:
    """Other apps leave room to load and decode on the card. Unreadable counts as yes."""
    load = driver_gpu_load()
    return load is None or (load[0] >= MODEL_CUDA_HEADROOM_GB and load[1] < GPU_BUSY_PERCENT)


def reload_target(model) -> tuple[str | None, float | None]:
    """Where the resident model must be reloaded before a take, or None to keep it.

    CUDA -> CPU when even one sequence cannot fit beside other apps, since
    driver paging turns a take into minutes. CPU -> CUDA once the card has room
    for a fresh load again (the same bar get_model sets). The two thresholds
    are far apart - 0.75 GB with the model resident, 6 GB without it - so a
    card hovering near either one never flips the model back and forth.
    A CPU model holds no VRAM, so its CUDA counter cannot see other apps; the
    driver's whole-card numbers decide, and not before a contention cooldown
    (leave_contended_gpu) has passed.
    """
    global _gpu_contended_until
    on_cuda = str(model.device).startswith('cuda')
    if not on_cuda and not cuda_available():
        return None, None
    try:
        available = usable_vram_gb()
    except (RuntimeError, AssertionError):
        return None, None
    if on_cuda:
        return ('cpu' if available < TALKER_CPU_HEADROOM_GB else None), available
    if available < MODEL_CUDA_HEADROOM_GB or time.monotonic() < _gpu_contended_until:
        return None, available
    if not card_idle_for_voice():
        _gpu_contended_until = time.monotonic() + GPU_RECHECK_S
        return None, available
    _gpu_contended_until = 0.0
    return 'cuda:0', available


def leave_contended_gpu(reason: Exception):
    """Reload on CPU after a take decoded slower than the CPU would. Holds _gen_lock."""
    global _gpu_contended_until
    _gpu_contended_until = time.monotonic() + GPU_CONTENTION_COOLDOWN_S
    log(f'{reason}: reloading the voice model on CPU for at least {GPU_CONTENTION_COOLDOWN_S // 60} min')
    model = get_model(device='cpu', replace=True)
    _state['device_reason'] = 'Another app is keeping the GPU busy; using CPU for speech until it frees up'
    return model


def inference_model():
    """The resident model on the device the card can hold right now.

    Called holding _gen_lock, before a take builds its prompt, so a reload
    never lands under a running batch. A reload replaces the model object:
    use the one returned here, never a reference taken before this call.

    Switching devices reloads instead of calling .to(): transformers' Mimi
    codebook caches its centroids in a plain attribute (MimiEuclideanCodebook
    ._embed) that Module.to() never moves. The 2026-09-28 CPU fallback left
    them on CUDA, and every clone prompt after it failed with "X1 and X2 must
    have the same device type" until someone called /unload by hand.
    """
    target, available = reload_target(get_model())
    if target == 'cpu':
        log(f'{available:.2f} GB usable: reloading the voice model on CPU to avoid GPU paging')
        get_model(device='cpu', replace=True)
        _state['device_reason'] = 'Shared GPU memory is full; using CPU for speech until it frees up'
    elif target is not None:
        log(f'{available:.1f} GB usable: reloading the voice model on {target}')
        get_model(device=target, replace=True)
    model = get_model()
    restore_cuda_decoder(model)
    ensure_codec_headroom(model)
    return model


def ensure_codec_headroom(model) -> None:
    """Offload waveform decoding under severe pressure, holding _gen_lock.

    Keep it on CPU until restore_cuda_decoder sees real room again, so rerolls
    under pressure do not move weights back and forth on every attempt.
    Keep the reference encoder on GPU so voice conditioning does not change.
    """
    tokenizer = model.model.speech_tokenizer
    if not str(tokenizer.device).startswith('cuda') or getattr(tokenizer, '_cuetwin_cpu_decode', False):
        return
    try:
        available = usable_vram_gb()
    except (RuntimeError, AssertionError):
        return
    if available >= CODEC_CPU_HEADROOM_GB:
        return
    tokenizer.model.decoder.to('cpu')
    tokenizer._cuetwin_cpu_decode = True
    torch.cuda.empty_cache()
    log(f'{available:.1f} GB usable: waveform decoder moved to CPU; reference encoder and talker stay on GPU')


def restore_cuda_decoder(model) -> None:
    """Undo ensure_codec_headroom once decoding fits on the card again.

    A plain .to() is safe here, unlike for the whole model: the decoder's
    codebooks recompute their centroids from parameters on every call.
    """
    tokenizer = model.model.speech_tokenizer
    if not getattr(tokenizer, '_cuetwin_cpu_decode', False) or not str(tokenizer.device).startswith('cuda'):
        return
    try:
        available = usable_vram_gb()
    except (RuntimeError, AssertionError):
        return
    if available < CODEC_HEADROOM_GB:
        return
    tokenizer.model.decoder.to(tokenizer.device)
    tokenizer._cuetwin_cpu_decode = False
    log(f'{available:.1f} GB usable: waveform decoder back on {tokenizer.device}')


def decode_waveforms(tokenizer, encoded):
    """Bound CUDA waveform allocations using the codec's causal chunking API."""
    if getattr(tokenizer, '_cuetwin_cpu_decode', False):
        original_device = tokenizer.device
        tokenizer.device = torch.device('cpu')
        _state['last_decode_chunk_frames'] = 300
        try:
            return tokenizer.decode(encoded)
        finally:
            tokenizer.device = original_device
    chunk_frames = 300
    if str(tokenizer.device).startswith('cuda'):
        try:
            if usable_vram_gb() < CODEC_HEADROOM_GB:
                chunk_frames = CODEC_LOW_MEMORY_FRAMES
        except (RuntimeError, AssertionError):
            pass
    _state['last_decode_chunk_frames'] = chunk_frames
    if chunk_frames == 300:
        return tokenizer.decode(encoded)
    decoder = tokenizer.model.decoder
    original = decoder.chunked_decode
    config = getattr(getattr(tokenizer.model, 'config', None), 'decoder_config', None)
    context_frames = max(25, int(getattr(config, 'sliding_window', 25) or 25))
    # Retain the decoder's full attention window at the more frequent joins;
    # the SDK discards that overlap without shortening the returned waveform.
    decoder.chunked_decode = partial(original, chunk_size=chunk_frames, left_context_size=context_frames)
    try:
        return tokenizer.decode(encoded)
    finally:
        decoder.chunked_decode = original


def usable_vram_gb() -> float:
    """Memory a batch can actually use.

    Not just `mem_get_info`: that reports free *device* memory, which excludes
    everything PyTorch has already reserved in its caching allocator — and the
    allocator hands that straight back for the next batch. Reading device-free
    alone reported "0.0 GB free" on an otherwise idle card after a few takes and
    collapsed every batch to a single item, undoing the whole speed-up.
    """
    free_b, _total = torch.cuda.mem_get_info()
    cached_but_idle = torch.cuda.memory_reserved() - torch.cuda.memory_allocated()
    return (free_b + cached_but_idle) / 1e9


def release_idle_vram() -> None:
    """Give cached-but-unused blocks back when the card is tight.

    PyTorch keeps freed blocks for reuse, which is right on a card it owns and
    wrong on one it shares: the blocks count against every other process, and
    against the next batch's own headroom.
    """
    try:
        if usable_vram_gb() < VRAM_TIGHT_GB:
            torch.cuda.empty_cache()
    except Exception:
        pass


"""
Hand cached-but-unused blocks back once the worker has been idle for a moment.

PyTorch's allocator keeps every block a batch ever touched, and on this card
that is 4-5 GB sitting idle between takes. The chat model has to load next to
this worker (Ollama, qwen3.5:9b, ~5.6 GB on GPU), and with the idle cache
still held its load stalled past Ollama's start-up timeout - measured 2026-09-18,
"timed out waiting for llama-server to start" with 6.6 GB free and this
process's reserved-but-idle memory making up the difference. release_idle_vram
only frees when the card is already tight, which is after the damage is done.

Two seconds of idle before releasing keeps a burst of back-to-back jobs (a
batched script) from paying a re-allocation on every take; a job that starts
inside the window cancels the release and its own completion reschedules it.
"""
IDLE_RELEASE_SECONDS = 2.0
_idle_release_timer: "threading.Timer | None" = None


def _release_when_idle() -> None:
    global _idle_release_timer
    _idle_release_timer = None
    # Never touch the allocator under a running batch. If a job holds the lock,
    # skip - that job's completion schedules the next release.
    if not _gen_lock.acquire(blocking=False):
        return
    try:
        if cuda_available():
            torch.cuda.empty_cache()
    except Exception:
        pass
    finally:
        _gen_lock.release()


def schedule_idle_release() -> None:
    global _idle_release_timer
    if _idle_release_timer is not None:
        _idle_release_timer.cancel()
    timer = threading.Timer(IDLE_RELEASE_SECONDS, _release_when_idle)
    timer.daemon = True
    _idle_release_timer = timer
    timer.start()


def safe_batch(requested: int) -> int:
    """How many sequences will fit alongside whatever else is on the card."""
    want = max(1, int(requested))
    if not cuda_available() or (_model is not None and not str(_model.device).startswith('cuda')):
        return 1
    try:
        release_idle_vram()
        free_gb = usable_vram_gb()
    except Exception:
        return want
    room = int((free_gb - VRAM_HEADROOM_GB) / VRAM_PER_ITEM_GB)
    fits = max(1, min(want, room, _batch_cap))
    if fits < want:
        log(f"{free_gb:.1f} GB usable and a learned cap of {_batch_cap}, "
            f"so batching {fits} at a time instead of {want}")
    return fits


# Learned from how batches actually perform on this card, right now. Starts
# optimistic and comes down the first time a batch is slow.
_batch_cap = 8
# Best compute-seconds per second of generated audio seen, the yardstick.
#
# Per ITEM was the wrong unit and quietly disabled batching altogether. A take
# costs time in proportion to how much audio it is: a one-clause chunk is ~3 s
# of audio, a full sentence ~17 s, and the same healthy card renders those at
# very different seconds-per-item. Measured on this machine, a normal 2-chunk
# batch ran 47 s -> 23.5 s per item, which tripped ABSOLUTE_SLOW_PER_ITEM (6.0)
# and halved the cap; recovery then required a batch at <= 1.5x the best rate
# ever seen (5.07 s, set by a batch of short chunks), which a normal-length
# chunk can never reach. So the cap fell to 1 on the first real job and stayed
# there - the log shows exactly that, "11.4 GB usable and a learned cap of 1".
# Per second of audio the figure is stable across chunk lengths, so a jump
# really does mean the card started spilling.
_best_rate = None
# A batch running this much worse than the best rate means it no longer fits and
# the driver is spilling. 3x is well outside normal variation between batches.
SPILL_FACTOR = 3.0
# Compute seconds per second of audio past which the card is spilling on any
# hardware this model runs on at all. Needed because a relative test cannot
# catch a first batch that was already slow: that rate becomes the baseline and
# everything looks fine. This model renders at roughly 1-3x on a warm 4080, so
# 12x is far outside anything a healthy card produces.
ABSOLUTE_SLOW_PER_AUDIO_SECOND = 12.0
# Below this, hand cached-but-unused blocks back to the driver before the next
# batch. Our own allocator holding freed memory is what tips a shared card over.
VRAM_TIGHT_GB = 3.0


def note_batch_rate(count: int, seconds: float, audio_seconds: float = 0.0) -> None:
    """Learn from a finished batch.

    `audio_seconds` is how much speech the batch produced. Without it there is
    no length-invariant way to tell a slow card from a long sentence, so a
    batch that cannot report it teaches us nothing and is skipped rather than
    allowed to ratchet the cap down.
    """
    global _batch_cap, _best_rate
    if count < 1 or seconds <= 0 or audio_seconds <= 0:
        return
    rate = seconds / audio_seconds
    if _best_rate is None or rate < _best_rate:
        _best_rate = rate
    if count > 1 and rate > ABSOLUTE_SLOW_PER_AUDIO_SECOND:
        _batch_cap = max(1, count // 2)
        log(f"{rate:.1f}x realtime is far past what this model costs when it "
            f"fits — dropping the batch to {_batch_cap}")
    elif count > 1 and rate > _best_rate * SPILL_FACTOR:
        _batch_cap = max(1, count // 2)
        log(f"{rate:.1f}x realtime against a best of {_best_rate:.1f}x — "
            f"the card is spilling, dropping the batch to {_batch_cap}")
    elif count >= _batch_cap and rate <= _best_rate * 1.5 and _batch_cap < 8:
        _batch_cap = min(8, _batch_cap + 1)
        log(f"batches are running clean again, trying {_batch_cap} at a time")


def generate_with_fallback(model, texts, language, items, max_new, params):
    """Run a batch, halving it if the card refuses.

    safe_batch is an estimate of activation size; this is the ground truth.
    Falling back costs one wasted attempt, far cheaper than the spill that
    happens when a batch only just fails to fit — measured, a batch one step too
    large ran slower than doing the same work one item at a time.
    """
    group = list(texts)
    while True:
        try:
            return generate_clone_natural(
                model, group, language[:len(group)], items, max_new, params)
        except torch.cuda.OutOfMemoryError:
            if len(group) == 1:
                raise
            torch.cuda.empty_cache()
            group = group[:max(1, len(group) // 2)]
            log(f"out of memory, retrying with {len(group)} at a time")


def log(msg: str) -> None:
    print(f"[qwen3 {time.strftime('%H:%M:%S')}] {msg}", flush=True)


def _drop_model_locked() -> None:
    """Forget the model and everything built on it. Caller holds _model_lock."""
    global _model, _adapter_modules, _adapter_identity, _adapter_speaker, _adapter_shape
    import gc
    _prompt_cache.clear()
    _adapter_modules = _adapter_identity = _adapter_speaker = _adapter_shape = None
    _model = None
    gc.collect()
    if cuda_available():
        torch.cuda.empty_cache()
    _state.update(status='cold', loaded_at=None, error=None)


def get_model(device=None, replace=False):
    """The resident model, loaded on first use.

    `device` forces where a load goes; by default it is CUDA when the card has
    MODEL_CUDA_HEADROOM_GB usable. `replace` drops the resident model first,
    the way /unload does, inside the same lock so no other load slips between.
    """
    global _model
    with _model_lock:
        if _handoff_reserved:
            raise HTTPException(409, 'Voice worker is releasing memory for CueTwin AI; retry after that reply finishes')
        if replace and _model is not None:
            _drop_model_locked()
        if _model is None:
            from qwen_tts import Qwen3TTSModel
            _state["status"] = "loading"
            t0 = time.time()
            if device is not None:
                cuda = str(device).startswith('cuda')
            else:
                cuda = cuda_available()
                if cuda:
                    try:
                        # Before the first load the CUDA counter is blind to
                        # other apps (see driver_gpu_load).
                        cuda = usable_vram_gb() >= MODEL_CUDA_HEADROOM_GB and card_idle_for_voice()
                    except (RuntimeError, AssertionError):
                        pass
            device = "cuda:0" if cuda else "cpu"
            dtype = (torch.bfloat16 if torch.cuda.is_bf16_supported() else torch.float16) if cuda else torch.float32
            _model = Qwen3TTSModel.from_pretrained(
                str(MODEL_DIR), device_map=device, dtype=dtype,
                attn_implementation="sdpa", local_files_only=True,
            )
            # Autoregressive inference can use bf16, but waveform synthesis
            # should not quantize each audio sample to bf16's 7-bit mantissa.
            # Keep the reference encoder unchanged so cached/trained codes agree.
            _model.model.speech_tokenizer.model.decoder.float()
            torch.set_num_threads(GPU_INFERENCE_THREADS if cuda else CPU_INFERENCE_THREADS)
            _state.update(status="ready", loaded_at=time.time(), error=None)
            _state['device_reason'] = None if cuda else 'Using CPU for speech; GPU unavailable or memory is full'
            log(f"model loaded in {time.time() - t0:.1f}s ({device}, {dtype})")
        return _model


def resolve_profile(voice: str) -> dict:
    d = VOICES / Path(voice).name
    prof = d / "qwen3.json"
    if prof.exists():
        p = json.loads(prof.read_text(encoding="utf-8-sig"))
        wav = Path(p["ref_wav"])
        if not wav.is_absolute():
            wav = d / wav
        text = p.get("ref_text")
        if not text and p.get("ref_txt"):
            text = Path(p["ref_txt"]).read_text(encoding="utf-8-sig").strip()
        expressive_ref = p.get("expression_ref_wav")
        if expressive_ref:
            expressive_ref = Path(expressive_ref)
            if not expressive_ref.is_absolute():
                expressive_ref = d / expressive_ref
        return {"ref_wav": str(wav), "ref_text": text or "",
                "expression_ref_wav": str(expressive_ref) if expressive_ref else None,
                "expression_ref_text": p.get("expression_ref_text") or "",
                "params": {**DEFAULT_PARAMS, **(p.get("params") or {})},
                "x_vector_only": bool(p.get("x_vector_only", False)),
                # Brand names the model misreads from their spelling: written
                # form -> the spelling it reads correctly ("Flova" -> "Flowva").
                "respell": dict(p.get("respell") or {}),
                "adapter": {**(p.get("adapter") or {}), "voice_dir": str(d)}}
    wav, txt = d / "reference.wav", d / "reference.txt"
    if not wav.exists():
        raise HTTPException(404, f"voice '{voice}' has no reference clip")
    return {"ref_wav": str(wav),
            "ref_text": txt.read_text(encoding="utf-8-sig").strip() if txt.exists() else "",
            "params": dict(DEFAULT_PARAMS), "x_vector_only": not txt.exists(), "respell": {}}


def load_ref_audio(path: str):
    x, sr = sf.read(path, dtype="float32", always_2d=False)
    if x.ndim > 1:
        x = x.mean(axis=1)
    # Preserve a short pause after the complete reference utterance. Echoing
    # reference words is a generation defect, not a decoder-boundary error.
    x = trim_edges(x, sr, keep_ms=40)
    tail = np.zeros(int(sr * REF_SILENCE_S), dtype=np.float32)
    return np.concatenate([x, tail]).astype(np.float32), sr


def get_prompt(ref_wav: str, ref_text: str, x_vector_only: bool):
    # Keyed by the file's identity AND its contents. The app swaps a voice's
    # reference by replacing qwen3_ref.wav in place, so a path-only key would
    # keep serving the previous clip's prompt until the service restarted —
    # the voice would appear not to change at all.
    try:
        st = Path(ref_wav).stat()
        stamp = (st.st_size, st.st_mtime_ns)
    except OSError:
        stamp = (0, 0)
    key = (str(Path(ref_wav).resolve()), ref_text, bool(x_vector_only), stamp)
    items = _prompt_cache.get(key)
    if items is None:
        model = get_model()
        audio = load_ref_audio(ref_wav)
        items = model.create_voice_clone_prompt(
            ref_audio=audio, ref_text=(None if x_vector_only else ref_text),
            x_vector_only_mode=bool(x_vector_only))
        _prompt_cache[key] = items
        secs = len(audio[0]) / audio[1]
        log(f"built clone prompt for {Path(ref_wav).name} ({secs:.1f}s, icl={not x_vector_only})")
    return items


def voice_prompt(prof, ref_wav, ref_text, xvec, reference_override=False, adapter_icl=None):
    """Select a trained speaker without changing any other saved voice."""
    global _adapter_modules, _adapter_identity, _adapter_speaker, _adapter_shape
    adapter = prof.get("adapter") or {}
    adapter_icl = bool(adapter.get("reference_conditioning", False) if adapter_icl is None else adapter_icl)
    configured = bool(adapter.get("enabled", True) and adapter.get("weights"))
    if adapter_icl and (not configured or xvec or not ref_text.strip()):
        raise HTTPException(400, "Trained reference conditioning needs an enabled adapter, reference transcript, and x_vector_only=false")
    enabled = configured and (not reference_override or adapter_icl)
    if not enabled:
        for module in (_adapter_modules or {}).values():
            module.enabled = False
        return get_prompt(ref_wav, ref_text, xvec)

    from safetensors.torch import load_file
    from qwen_adapter import VoiceLoRA, install, load_adapter
    from qwen_tts.inference.qwen3_tts_model import VoiceClonePromptItem
    directory = Path(adapter["voice_dir"])
    weights = directory / adapter["weights"]
    speaker_file = directory / adapter["speaker"]
    identity = (str(weights.resolve()), weights.stat().st_mtime_ns,
                str(speaker_file.resolve()), speaker_file.stat().st_mtime_ns)
    # Each trained voice records the LoRA size it was trained with; a voice of
    # another size swaps the layers instead of failing to load its weights.
    shape = (int(adapter.get("rank", 8)), float(adapter.get("alpha", 16)))
    if _adapter_modules is not None and shape != _adapter_shape:
        # Put the original Linear layers back. Done here rather than through a
        # qwen_adapter helper: staging updates this file on its own.
        talker = get_model().model.talker
        for name, module in list(talker.named_modules()):
            if isinstance(module, VoiceLoRA):
                parent, leaf = name.rsplit(".", 1)
                setattr(talker.get_submodule(parent), leaf, module.base)
        _adapter_modules = _adapter_identity = None
    if _adapter_modules is None:
        _adapter_modules = install(get_model().model, rank=shape[0], alpha=shape[1])
        _adapter_shape = shape
    if identity != _adapter_identity:
        state = load_file(str(weights), device="cpu")
        speaker = load_file(str(speaker_file), device="cpu")["speaker"]
        if speaker.ndim != 1 or not torch.isfinite(speaker).all():
            raise ValueError("Invalid trained speaker embedding")
        load_adapter(_adapter_modules, state)
        _adapter_speaker = speaker
        _adapter_identity = identity
        log(f"loaded voice adaptation {weights.name}")
    for module in _adapter_modules.values():
        module.enabled = True
    if adapter_icl:
        # Retain the real recording's acoustic/text context. Keep cached prompts
        # untouched so a later original-reference request cannot inherit this speaker.
        return [VoiceClonePromptItem(ref_code=p.ref_code, ref_spk_embedding=_adapter_speaker,
                                     x_vector_only_mode=False, icl_mode=True, ref_text=p.ref_text)
                for p in get_prompt(ref_wav, ref_text, False)]
    return [VoiceClonePromptItem(ref_code=None, ref_spk_embedding=_adapter_speaker,
                                x_vector_only_mode=True, icl_mode=False, ref_text=None)]


_ABBR = re.compile(r"(?:\b(?:[A-Z]\.){2,}|\b(?:Mr|Mrs|Ms|Dr|vs|etc|e\.g|i\.e)\.)$", re.I)


def split_sentences(text: str) -> list[str]:
    text = re.sub(r"\s+", " ", text.strip())
    if not text:
        return []
    # Latin sentence ends need a following opener; CJK sentence punctuation is
    # itself an unambiguous boundary and commonly has no following space.
    parts, start = [], 0
    boundary = r"(?:[.!?]+[\"')\]]*\s+(?=[A-Z0-9\"'(\[])|[。！？]+[\"'）】》」』]*)"
    for m in re.finditer(boundary, text):
        end = m.end()
        cand = text[start:end].strip()
        if _ABBR.search(cand) and not cand.endswith(("!", "?")):
            continue
        parts.append(cand)
        start = end
    tail = text[start:].strip()
    if tail:
        parts.append(tail)
    return parts


def pack_chunks(text: str, max_chars: int) -> list[str]:
    """Whole sentences per chunk, packed up to max_chars. Long sentences split
    at the last comma before the cap, then on a word boundary."""
    out: list[str] = []
    for para in re.split(r"\n\s*\n|\n", text.strip()):
        para = para.strip()
        if not para:
            continue
        cur = ""
        for s in split_sentences(para):
            while len(s) > max_chars:
                cut = s.rfind(",", 0, max_chars)
                if cut < max_chars // 2:
                    cut = s.rfind(" ", 0, max_chars)
                if cut <= 0:
                    cut = max_chars
                head, s = s[:cut + 1].strip(), s[cut + 1:].strip()
                if cur:
                    out.append(cur)
                    cur = ""
                out.append(head)
            if cur and len(cur) + 1 + len(s) > max_chars:
                out.append(cur)
                cur = s
            else:
                cur = f"{cur} {s}".strip()
        if cur:
            out.append(cur)
    return out


def trim_edges(x: np.ndarray, sr: int, floor_db: float = -45.0, keep_ms: int = 60) -> np.ndarray:
    if x.size == 0:
        return x
    hop = max(1, int(sr * 0.01))
    n = len(x) // hop
    if n < 2:
        return x
    frames = np.abs(x[:n * hop]).reshape(n, hop).max(axis=1)
    peak = frames.max()
    if peak <= 0:
        return x
    loud = np.flatnonzero(20 * np.log10(frames / peak + 1e-12) > floor_db)
    if loud.size == 0:
        return x
    keep = int(sr * keep_ms / 1000)
    a = max(0, loud[0] * hop - keep)
    b = min(len(x), (loud[-1] + 1) * hop + keep)
    return x[a:b]


def generate_clone_natural(model, texts, languages, items, max_new, params):
    """Decode with the full reference and the tokenizer's actual sample hop."""
    texts = list(texts)
    languages = list(languages)
    prompt_items = list(items)
    if len(prompt_items) == 1 and len(texts) > 1:
        prompt_items = prompt_items * len(texts)
    if len(prompt_items) != len(texts):
        raise ValueError(f"Batch size mismatch: prompt={len(prompt_items)}, text={len(texts)}")
    if len(languages) == 1 and len(texts) > 1:
        languages = languages * len(texts)
    input_ids = model._tokenize_texts([model._build_assistant_text(t) for t in texts])
    ref_ids = []
    for item in prompt_items:
        ref_text = item.ref_text
        if ref_text is None or ref_text == "":
            ref_ids.append(None)
        else:
            ref_ids.append(model._tokenize_texts([model._build_ref_text(ref_text)])[0])
    gen_kwargs = model._merge_generate_kwargs(max_new_tokens=max_new, **params)
    prompt = model._prompt_items_to_voice_clone_prompt(prompt_items)
    t_generate = time.monotonic()
    on_cuda = str(model.device).startswith('cuda')
    with generation_deadline(model.model.talker, contention_frame_s=GPU_CONTENTION_FRAME_S if on_cuda else None):
        talker_codes_list, _ = model.model.generate(
            input_ids=input_ids,
            ref_ids=ref_ids,
            voice_clone_prompt=prompt,
            languages=languages,
            non_streaming_mode=True,
            **gen_kwargs,
        )
    _state['last_token_seconds'] = round(time.monotonic() - t_generate, 2)
    # The Qwen wrapper drops EOS from returned codes and otherwise returns an
    # unfinished stream at its token limit. Never decode that as a valid take.
    if any(len(codes) >= max_new - 1 for codes in talker_codes_list):
        raise RuntimeError("Voice generation reached its token limit before a complete ending. No partial take was saved.")
    encoded = []
    cuts = []
    ref_codes = prompt.get("ref_code") or []
    for i, codes in enumerate(talker_codes_list):
        ref = ref_codes[i] if i < len(ref_codes) else None
        if ref is not None:
            ref = ref.to(codes.device)
            # The causal decoder needs preceding speech context. Replacing
            # that with only silence changes the generated waveform itself.
            encoded.append({"audio_codes": torch.cat([ref, codes], dim=0)})
            cuts.append(int(ref.shape[0]))
        else:
            encoded.append({"audio_codes": codes})
            cuts.append(0)
    t_decode = time.monotonic()
    # Another app may have claimed VRAM while the talker was generating.
    ensure_codec_headroom(model)
    wavs, sr = decode_waveforms(model.model.speech_tokenizer, encoded)
    _state['last_decode_seconds'] = round(time.monotonic() - t_decode, 2)
    if not wavs or len(wavs) != len(encoded):
        raise RuntimeError("Voice model returned an invalid chunk count")
    samples_per_frame = model.model.speech_tokenizer.get_decode_upsample_rate()
    out = []
    for wav, cut_frames in zip(wavs, cuts):
        audio = np.asarray(wav, dtype=np.float32)
        if cut_frames:
            audio = audio[icl_cut_samples(cut_frames, len(audio), samples_per_frame):]
        out.append(audio)
    return out, sr


def quiet_edge_samples(audio: np.ndarray, sr: int, head: bool) -> int:
    """Count only very quiet edge samples; never trim a spoken ending."""
    hop = max(1, round(sr * 0.01))
    frames = len(audio) // hop
    if not frames:
        return 0
    samples = audio if head else audio[::-1]
    peaks = np.max(np.abs(samples[:frames * hop]).reshape(frames, hop), axis=1)
    threshold = float(np.max(np.abs(audio))) * 0.001
    active = np.flatnonzero(peaks > threshold)
    return int(active[0] * hop) if active.size else len(audio)


def join_pieces(pieces: list[np.ndarray], sr: int, gap_ms: int) -> np.ndarray:
    """A requested gap includes the model's existing silence on both sides."""
    parts = [pieces[0]]
    for previous, current in zip(pieces, pieces[1:]):
        existing = quiet_edge_samples(previous, sr, False) + quiet_edge_samples(current, sr, True)
        missing = max(0, round(sr * max(0, gap_ms) / 1000) - existing)
        if missing:
            parts.append(np.zeros(missing, dtype=np.float32))
        parts.append(current)
    return np.concatenate(parts)


class TTSRequest(BaseModel):
    text: str
    voice: str = "sameek"
    ref_wav: str | None = None
    ref_text: str | None = None
    x_vector_only: bool | None = None
    adapter_icl: bool | None = None
    language: str = "English"
    seed: int | None = None
    temperature: float | None = None
    top_k: int | None = None
    top_p: float | None = None
    repetition_penalty: float | None = None
    max_new_tokens: int | None = None
    split: bool = True
    max_chars: int = 230
    gap_ms: int = 320
    batch: int = 1
    respell: dict[str, str] | None = None


def soften_qwen_respell(dst: str) -> str:
    """Stop Qwen reading phonetic hints as letter names.

    All-caps 2-3 letter tokens are spoken A-W, so 'AW-toe' came out 'A W to'
    instead of 'auto'. Fold them to mixed case before the model sees them.
    """
    return re.sub(r"\b[A-Z]{2,3}\b", lambda m: m.group(0)[0] + m.group(0)[1:].lower(), dst)


def apply_respell(text: str, table: dict) -> str:
    """Whole-word, case-insensitive replacement; keeps a leading capital.

    Longer keys first so "Gaussian-splat" wins over "Gaussian".
    """
    items = sorted((table or {}).items(), key=lambda kv: len(str(kv[0] or "")), reverse=True)
    for src, dst in items:
        if not src or not dst:
            continue
        dst = str(dst)
        # Legacy syllable hints such as Unreal -> Un-real can make Qwen
        # spell the prefix as letter names. Keep unchanged words intact.
        if "-" in dst and dst.replace("-", "").casefold() == str(src).casefold():
            dst = str(src)
        dst = soften_qwen_respell(dst)
        def sub(m, dst=dst):
            w = m.group(0)
            return dst[0].upper() + dst[1:] if w[0].isupper() and dst[0].islower() else dst
        text = re.sub(r"\b" + re.escape(src) + r"\b", sub, text, flags=re.I)
    return text


def synthesize(req: TTSRequest) -> tuple[np.ndarray, int, dict]:
    prof = resolve_profile(req.voice)
    expressive = req.adapter_icl is True and not req.ref_wav and prof.get("expression_ref_wav")
    ref_wav = req.ref_wav or (prof["expression_ref_wav"] if expressive else prof["ref_wav"])
    ref_text = req.ref_text if req.ref_text is not None else (prof["expression_ref_text"] if expressive else prof["ref_text"])
    xvec = prof["x_vector_only"] if req.x_vector_only is None else bool(req.x_vector_only)
    if not xvec and not ref_text:
        raise HTTPException(400, "ICL cloning needs ref_text; set x_vector_only=true to clone from timbre alone")
    params = dict(prof["params"])
    params["temperature"] = resolve_clone_temperature(req.temperature, prof)
    for k in ("top_k", "top_p", "repetition_penalty"):
        v = getattr(req, k)
        if v is not None:
            params[k] = v

    model = inference_model()
    items = voice_prompt(prof, ref_wav, ref_text, xvec, reference_override=bool(req.ref_wav),
                         adapter_icl=req.adapter_icl)
    respell = {**prof.get("respell", {}), **(req.respell or {})}
    text = apply_respell(req.text, respell) if respell else req.text
    chunks = pack_chunks(text, req.max_chars) if req.split else [text.strip()]
    if not chunks:
        raise HTTPException(400, "empty text")

    if req.seed is not None:
        torch.manual_seed(req.seed)
        random.seed(req.seed)
        np.random.seed(req.seed % (2 ** 32))

    pieces, sr, t0 = [], 24000, time.time()
    step = safe_batch(req.batch)
    i = 0
    while i < len(chunks):
        batch = chunks[i:i + step]
        max_new = req.max_new_tokens or max(token_budget(c) for c in batch)
        # non_streaming_mode=True: the default False only *simulates*
        # streaming text input and lets the speaking rate drift toward one
        # fixed pace regardless of the reference (Qwen3-TTS PR 362 measured
        # +16.7% drift vs 0.0%). Narration must keep the reference's pace.
        _t = time.time()
        try:
            wavs, sr = generate_with_fallback(
                model, batch, [req.language] * len(batch), items, max_new, params)
        except GpuContended as exc:
            # Rerender this batch on CPU; a CPU model never raises this.
            model = leave_contended_gpu(exc)
            items = voice_prompt(prof, ref_wav, ref_text, xvec, reference_override=bool(req.ref_wav),
                                 adapter_icl=req.adapter_icl)
            step = safe_batch(req.batch)
            continue
        if not wavs or len(wavs) > len(batch):
            raise RuntimeError("Voice model returned an invalid chunk count")
        note_batch_rate(len(wavs), time.time() - _t,
                        sum(len(w) for w in wavs) / float(sr or 24000))
        for w in wavs:
            pieces.append(trim_edges(np.asarray(w, dtype=np.float32), sr, floor_db=-60.0, keep_ms=240))
        # An OOM retry can shrink the batch. Advance only past rendered text.
        i += len(wavs)
    out = join_pieces(pieces, sr, req.gap_ms)
    if comfortable_voice_level is not None and out.size:
        # One absolute spoken level plus the -3 dBTP guard, matching the
        # backend so both paths ship the same take.
        out = comfortable_voice_level(np.asarray(out, dtype=np.float32), sr, target_lufs=VOICE_TAKE_LUFS)
    else:
        peak = float(np.max(np.abs(out))) if out.size else 0.0
        if peak > 0.89:
            out = out * (0.89 / peak)
    meta = {"chunks": chunks, "gen_time": round(time.time() - t0, 2),
            "seconds": round(len(out) / sr, 2), "params": params,
            "ref_wav": ref_wav, "icl": items[0].icl_mode,
            "adapted": bool(_adapter_modules and any(m.enabled for m in _adapter_modules.values()))}
    return out.astype(np.float32), sr, meta


@app.get("/health")
def health():
    model = _model
    tokenizer = model.model.speech_tokenizer if model is not None else None
    try:
        usable = round(usable_vram_gb(), 1)
    except Exception:
        usable = None
    # allocated vs reserved is the number to watch: the gap is what this
    # process holds without using, and what the chat model cannot have.
    try:
        allocated = round(torch.cuda.memory_allocated() / 1e9, 2) if cuda_available() else None
        reserved = round(torch.cuda.memory_reserved() / 1e9, 2) if cuda_available() else None
    except Exception:
        allocated = reserved = None
    return {"status": "ok", "engine": "qwen3-tts", "model": MODEL_DIR.name,
            "cuetwin_authorization": voice_auth.AUTH_VERSION,
            "worker": _state["status"], "cuda": cuda_available(),
            "busy": _gen_lock.locked(),
            "inference_device": str(model.device) if model else None,
            "device_reason": _state.get('device_reason'),
            "gpu_contention_cooldown_s": max(0, round(_gpu_contended_until - time.monotonic())),
            "batch_cap": _batch_cap, "usable_vram_gb": usable,
            "allocated_gb": allocated, "reserved_gb": reserved,
            "waveform_decoder_dtype": str(next(tokenizer.model.decoder.parameters()).dtype) if tokenizer else None,
            "codec_device": ('cpu' if getattr(tokenizer, '_cuetwin_cpu_decode', False) else str(tokenizer.device)) if tokenizer else None,
            "last_token_seconds": _state.get('last_token_seconds'),
            "last_decode_seconds": _state.get('last_decode_seconds'),
            "last_decode_chunk_frames": _state.get('last_decode_chunk_frames'),
            "decode_samples_per_frame": tokenizer.get_decode_upsample_rate() if tokenizer else None,
            "seconds_per_item": round(_best_rate, 2) if _best_rate else None}


@app.post("/warm")
def warm():
    get_model()
    return {"status": _state["status"]}


@app.post('/unload')
def unload(handoff: bool = False):
    """Release inference allocations before a local training process takes the GPU."""
    global _handoff_reserved
    if not _gen_lock.acquire(blocking=False):
        raise HTTPException(409, 'Voice generation is still running')
    try:
        with _model_lock:
            # Keep new generations/warmups out until the owning app stops this
            # idle worker. Ordinary model release does not create a reservation.
            if handoff:
                _handoff_reserved = True
            _drop_model_locked()
        return {'ok': True, 'handoff': _handoff_reserved}
    finally:
        _gen_lock.release()


@app.get("/profile/{voice}")
def profile(voice: str):
    p = resolve_profile(voice)
    return {**p, "exists": Path(p["ref_wav"]).exists()}


def _run(req: TTSRequest):
    try:
        with _gen_lock:
            check_render_request()
            try:
                return synthesize(req)
            except HTTPException:
                raise
            except Exception as exc:  # surface the real error to the caller
                import traceback
                traceback.print_exc()
                raise HTTPException(500, f"qwen3 tts failed: {exc}"[:500])
    finally:
        schedule_idle_release()


async def run_connected(request: Request, work):
    """Stop disconnected/timed-out clients from leaving renders in the queue."""
    cancelled = threading.Event()
    raw_deadline = request.headers.get('X-CueTwin-Deadline')
    try:
        seconds = min(900.0, max(0.0, float(raw_deadline) - time.time())) if raw_deadline else 900.0
    except (TypeError, ValueError):
        raise HTTPException(400, 'Invalid voice request deadline')

    def guarded():
        with render_request(seconds, cancelled):
            return work()

    task = asyncio.create_task(run_in_threadpool(guarded))
    try:
        while not task.done():
            await asyncio.wait({task}, timeout=0.1)
            if await request.is_disconnected():
                cancelled.set()
        return await task
    except TimeoutError as exc:
        raise HTTPException(504, str(exc)) from exc
    finally:
        cancelled.set()


@app.post("/tts", dependencies=[Depends(authorize_synthesis)])
async def tts(req: TTSRequest, request: Request):
    audio, sr, meta = await run_connected(request, lambda: _run(req))
    buf = io.BytesIO()
    sf.write(buf, audio, sr, format="WAV", subtype="PCM_16")
    headers = {"X-Gen-Time": str(meta["gen_time"]), "X-Chunks": str(len(meta["chunks"])),
               "X-Seconds": str(meta["seconds"])}
    return Response(content=buf.getvalue(), media_type="audio/wav", headers=headers)


class BatchRequest(BaseModel):
    """Several chunks rendered in one pass, returned separately."""
    chunks: list[str]
    voice: str = "sameek"
    ref_wav: str | None = None
    ref_text: str | None = None
    x_vector_only: bool | None = None
    adapter_icl: bool | None = None
    language: str = "English"
    seed: int | None = None
    temperature: float | None = None
    top_k: int | None = None
    top_p: float | None = None
    repetition_penalty: float | None = None
    max_new_tokens: int | None = None
    # Same-sentence retries may batch; different sentences must not.
    batch: int = 1


def encode_batch_pcm16(audio: np.ndarray, sr: int) -> tuple[str, dict]:
    """Apply the single-request peak headroom before integer WAV encoding."""
    audio = np.asarray(audio, dtype=np.float32)
    if audio.ndim != 1 or not audio.size or not np.isfinite(audio).all():
        raise ValueError("Batch audio must contain finite mono samples")
    raw_peak = float(np.max(np.abs(audio)))
    gain = min(1.0, 0.98 / raw_peak) if raw_peak else 1.0
    encoded = audio * gain if gain < 1.0 else audio
    buf = io.BytesIO()
    sf.write(buf, encoded, sr, format="WAV", subtype="PCM_16")
    return base64.b64encode(buf.getvalue()).decode("ascii"), {
        "raw_peak": raw_peak, "pre_export_gain": gain,
        "export_peak": float(np.max(np.abs(encoded))),
        "sample_rate": sr, "samples": len(audio), "subtype": "PCM_16",
        "finite_samples_verified": True,
    }


def _run_batch(req: BatchRequest):
    """Render every chunk in as few passes as possible.

    Each chunk comes back as its own base64 wav, because the caller verifies and
    re-rolls per sentence. Batching only changes how the work is scheduled on the
    GPU, not what is produced: a chunk's audio is identical either way for a
    given seed.
    """
    chunks = [c for c in (req.chunks or []) if c and c.strip()]
    if not chunks:
        raise HTTPException(400, "no chunks")

    with _gen_lock:
        check_render_request()
        prof = resolve_profile(req.voice)
        expressive = req.adapter_icl is True and not req.ref_wav and prof.get("expression_ref_wav")
        ref_wav = req.ref_wav or (prof["expression_ref_wav"] if expressive else prof["ref_wav"])
        ref_text = req.ref_text if req.ref_text is not None else (prof["expression_ref_text"] if expressive else prof["ref_text"])
        xvec = prof["x_vector_only"] if req.x_vector_only is None else bool(req.x_vector_only)
        params = dict(prof["params"])
        params["temperature"] = resolve_clone_temperature(req.temperature, prof)
        for k in ("top_k", "top_p", "repetition_penalty"):
            v = getattr(req, k)
            if v is not None:
                params[k] = v
        respell = prof.get("respell", {})

        model = inference_model()
        items = voice_prompt(prof, ref_wav, ref_text, xvec, reference_override=bool(req.ref_wav),
                             adapter_icl=req.adapter_icl)
        if req.seed is not None:
            torch.manual_seed(req.seed)
            random.seed(req.seed)
            np.random.seed(req.seed % (2 ** 32))

        spoken = [apply_respell(c, respell) if respell else c for c in chunks]
        out = []
        sr = 24000
        t0 = time.time()
        step = safe_batch(req.batch)
        i = 0
        while i < len(spoken):
            group = spoken[i:i + step]
            max_new = req.max_new_tokens or max(token_budget(c) for c in group)
            _t = time.time()
            try:
                wavs, sr = generate_with_fallback(
                    model, group, [req.language] * len(group), items, max_new, params)
            except GpuContended as exc:
                model = leave_contended_gpu(exc)
                items = voice_prompt(prof, ref_wav, ref_text, xvec, reference_override=bool(req.ref_wav),
                                     adapter_icl=req.adapter_icl)
                step = safe_batch(req.batch)
                continue
            if not wavs or len(wavs) > len(group):
                raise RuntimeError("Voice model returned an invalid chunk count")
            note_batch_rate(len(wavs), time.time() - _t,
                            sum(len(w) for w in wavs) / float(sr or 24000))
            for w in wavs:
                out.append(trim_edges(np.asarray(w, dtype=np.float32), sr, floor_db=-60.0, keep_ms=240))
            i += len(wavs)
        gen_time = round(time.time() - t0, 2)
    schedule_idle_release()

    audio, audio_encoding = [], []
    for w in out:
        encoded, encoding = encode_batch_pcm16(w, sr)
        audio.append(encoded)
        audio_encoding.append(encoding)
    return {
        "sample_rate": sr,
        "gen_time": gen_time,
        "seconds": round(sum(len(w) for w in out) / sr, 2),
        "audio": audio,
        "audio_encoding": audio_encoding,
    }


@app.post("/tts_batch", dependencies=[Depends(authorize_synthesis)])
async def tts_batch(req: BatchRequest, request: Request):
    try:
        return await run_connected(request, lambda: _run_batch(req))
    finally:
        schedule_idle_release()


@app.post("/tts_json", dependencies=[Depends(authorize_synthesis)])
async def tts_json(req: TTSRequest, request: Request):
    """Same as /tts but writes the wav and returns its path plus metadata, so
    the benchmark can inspect chunking and timing."""
    audio, sr, meta = await run_connected(request, lambda: _run(req))
    out_dir = ROOT / "output" / "qwen3"
    out_dir.mkdir(parents=True, exist_ok=True)
    name = f"{time.strftime('%Y%m%d_%H%M%S')}_{random.randrange(1 << 20):05x}.wav"
    sf.write(str(out_dir / name), audio, sr, subtype="PCM_16")
    return {"file": str(out_dir / name), **meta}


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("-p", "--port", type=int, default=9882)
    ap.add_argument("--warm", action="store_true", help="load the model before serving")
    args = ap.parse_args()
    if sys.platform == "win32":
        import asyncio
        asyncio.set_event_loop_policy(asyncio.WindowsSelectorEventLoopPolicy())
    if args.warm:
        get_model()
    uvicorn.run(app, host="127.0.0.1", port=args.port, log_level="warning", loop="none")
