"""Delivery helpers for local Qwen3 voice cloning.

Kept free of torch/FastAPI so tests can import this without loading the GPU
runtime. The synthesizer and job server call these to:

  * budget enough codec tokens that words are not crushed together
  * cut the ICL reference prefix on codec-frame boundaries (not a waveform ratio)
  * reject leftover reference speech, stacked Whisper words, and rushed reads
  * honor a speaker's utterance length instead of packing until the GPU is busy
"""
from __future__ import annotations

import math
import re
import time
import threading
from collections import deque
from contextlib import contextmanager

REF_SILENCE_S = 0.75
# The nominal "12Hz" codec is actually 12.5 frames/s (1920 samples at 24 kHz).
# The previous 12 tokens/word cap was tight once special tokens and a cold
# decode preamble are counted, and the leftover budget is what compressed
# several words onto the same frames (heard as overlap / rush).
TOKEN_OVERHEAD = 96
TOKENS_PER_WORD = 20
TOKEN_BUDGET_MAX = 2048

_request = threading.local()


def check_render_request():
    context = getattr(_request, 'context', None)
    if context is None:
        return
    deadline, cancelled = context
    if cancelled.is_set():
        raise TimeoutError('Voice request cancelled; abandoned audio was discarded.')
    if time.monotonic() >= deadline:
        raise TimeoutError('Voice request deadline expired; abandoned audio was discarded.')


@contextmanager
def render_request(seconds, cancelled):
    previous = getattr(_request, 'context', None)
    _request.context = (time.monotonic() + max(0, seconds), cancelled)
    try:
        check_render_request()
        yield
        check_render_request()
    finally:
        _request.context = previous


# One talker step is one codec frame (80 ms of speech). A healthy RTX 4080
# runs 0.145 s per frame; the 16-thread CPU path 0.44 s. Another app keeping
# the card busy (an Unreal editor rendering at 100%, 13-15 GB of 16 used) made
# every one of a frame's ~16 small forwards wait for a GPU time slice: 2+ s
# per frame, so a 9-word line hit the 180 s cutoff on 2026-10-20 and 10-22
# with "free" VRAM and a freshly loaded model. Slower than this on the GPU
# means the CPU path finishes first.
GPU_CONTENTION_FRAME_S = 0.75
GPU_CONTENTION_GRACE_S = 8.0
GPU_CONTENTION_WINDOW = 8


class GpuContended(RuntimeError):
    """The talker is decoding slower on a shared GPU than the CPU path would."""


@contextmanager
def generation_deadline(talker, seconds=180, contention_frame_s=None):
    """Interrupt runaway decoding between model steps; never return partial audio.

    Qwen's wrapper drops Transformers stopping_criteria/max_time kwargs, so
    check the deadline on the actual talker forward calls instead. With
    contention_frame_s, also give up early once recent frames average slower
    than that, so the caller can rerender on CPU instead of waiting out the
    deadline.
    """
    started = time.monotonic()
    deadline = started + seconds
    frames = deque(maxlen=GPU_CONTENTION_WINDOW + 1)

    def check(*_args):
        check_render_request()
        if time.monotonic() >= deadline:
            raise TimeoutError(f"Voice generation exceeded {seconds}s for one sentence. No partial take was saved.")

    def step(*_args):
        check()
        if not contention_frame_s:
            return
        now = time.monotonic()
        frames.append(now)
        if now - started < GPU_CONTENTION_GRACE_S or len(frames) < 3:
            return
        per_frame = (frames[-1] - frames[0]) / (len(frames) - 1)
        if per_frame > contention_frame_s:
            raise GpuContended(f"GPU decoding at {per_frame:.2f}s per frame; another app is keeping the card busy")

    handle = talker.register_forward_pre_hook(step)
    try:
        check()
        yield
        check()
    finally:
        handle.remove()


def token_budget(text: str) -> int:
    words = max(1, len(str(text or "").split()))
    return int(min(TOKEN_BUDGET_MAX, TOKEN_OVERHEAD + words * TOKENS_PER_WORD))


def icl_cut_samples(ref_frames: int, wav_len: int, samples_per_frame: int) -> int:
    """Cut the reference using the codec's configured hop, never its name."""
    if int(samples_per_frame) <= 0:
        raise ValueError('Codec sample hop must be positive')
    cut = max(0, int(ref_frames)) * int(samples_per_frame)
    return max(0, min(int(wav_len), cut))


def stacked_word_count(words, overlap_s: float = 0.04) -> int:
    """Whisper word spans that occupy the same time — heard as stacking."""
    n = 0
    prev_end = None
    for w in words or []:
        start = _stamp(w, "start")
        end = _stamp(w, "end")
        if start is None or end is None or end <= start:
            continue
        if prev_end is not None and prev_end > start + overlap_s:
            n += 1
        prev_end = end if prev_end is None else max(prev_end, end)
    return n


def rushed_word_count(words, min_letters: int = 5, max_ms: float = 70.0) -> int:
    """Content words Whisper timed shorter than a single phone cluster."""
    n = 0
    for w in words or []:
        token = re.sub(r"[^A-Za-z']", "", str(_word_text(w)))
        if len(token) < min_letters:
            continue
        start = _stamp(w, "start")
        end = _stamp(w, "end")
        if start is None or end is None or end <= start:
            continue
        if (end - start) * 1000.0 < max_ms:
            n += 1
    return n


def rushed_pace_deviation(rate: float, target: float = 3.60, native: bool = False) -> float:
    """How far a take is from the speaker's rate.

    Native Qwen delivery must not be pulled toward a corpus average — only
    genuinely fast reads are a defect. Other engines still penalize both
    directions so a dragging SoVITS chunk can be re-rolled.
    """
    rate = float(rate)
    target = float(target)
    if native:
        return max(0.0, rate - target)
    return abs(rate - target)


def utterance_word_limit(requested, lo: int = 8, hi: int = 40) -> int:
    """Honor the voice profile's packing cap. 0 means no word limit."""
    try:
        n = int(requested or 0)
    except (TypeError, ValueError):
        return 0
    if n <= 0:
        return 0
    return max(int(lo), min(int(hi), n))


# Qwen3-TTS ships 0.9; narration used 0.5–0.55 which is the GPS/robotic read.
# 0.78 restored melody but wandered on brand names and accent. The voice
# profile is the source of truth. App leftovers 0.5 / 0.55 / 0.78 mean
# "use this voice's sampling", not an intentional per-take setting.
NATURAL_CLONE_TEMPERATURE = 0.58
LEGACY_FLAT_TEMPERATURES = (0.5, 0.55, 0.78)


def profile_temperature(profile=None) -> float:
    try:
        value = float(((profile or {}).get("params") or {}).get("temperature", NATURAL_CLONE_TEMPERATURE))
    except (TypeError, ValueError):
        return NATURAL_CLONE_TEMPERATURE
    if not math.isfinite(value):
        return NATURAL_CLONE_TEMPERATURE
    return min(max(value, 0.3), 1.0)


def resolve_clone_temperature(requested, profile=None) -> float:
    """Map leftover robotic defaults onto the voice's own sampling."""
    native = profile_temperature(profile)
    try:
        value = float(requested)
    except (TypeError, ValueError):
        return native
    if not math.isfinite(value):
        return native
    if any(abs(value - legacy) < 1e-9 for legacy in LEGACY_FLAT_TEMPERATURES):
        return native
    return min(max(value, 0.3), 1.0)


def should_skip_script_batch(n_chunks: int, fast: bool = False, chunk_retries: int = 0, free_gb=None) -> bool:
    """Never batch different sentences. Duration coupling mixes and rushes words."""
    if n_chunks < 2:
        return True
    return True


def _stamp(word, key: str):
    if word is None:
        return None
    if isinstance(word, dict):
        value = word.get(key)
    else:
        value = getattr(word, key, None)
    try:
        value = float(value)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(value):
        return None
    return value


def _word_text(word) -> str:
    if word is None:
        return ""
    if isinstance(word, dict):
        return str(word.get("word") or word.get("text") or "")
    return str(getattr(word, "word", None) or getattr(word, "text", None) or "")
