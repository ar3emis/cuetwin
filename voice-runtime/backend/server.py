"""VoiceStudio local inference server.

One engine: the model fine-tuned on the user's own recordings, proxied to its
inference service on 127.0.0.1:9880.

Generation is job-based: POST /generate returns a job id immediately;
GET /job/{id} reports per-chunk progress; finished chunks stream into the
job folder so the UI can start playback before the full take is done.
Everything runs on 127.0.0.1 — nothing leaves the machine.
"""
import multiprocessing
import os
import sys

# Must precede `import torch`. PyTorch's OpenMP thread pool spinning up is a
# known cause of exactly this symptom on Windows: a bare FastAPI/uvicorn app
# in this same venv answers instantly, but the moment torch has touched CUDA
# anywhere in the process, uvicorn still binds the port and accepts TCP
# connections fine, yet never actually delivers them to a handler — no
# exception, no log line, just silence. OpenMP's spin-wait threads contend
# with (or starve) the thread asyncio's event loop depends on to notice new
# work. Pinning it to one thread removes the contention.
os.environ.setdefault('OMP_NUM_THREADS', '1')
os.environ.setdefault('KMP_DUPLICATE_LIB_OK', 'TRUE')

# Must run before `import torch` (triggered lazily by get_device(), on the
# first /health call). On this venv, multiprocessing.spawn resolves the
# worker interpreter to the base Python install in pyvenv.cfg's `home`
# rather than this venv's own copy -- the first CUDA call then launches a
# worker with no torch/fastapi installed, which hangs forever waiting on a
# handshake that interpreter can never complete. Pinning the executable
# explicitly is the standard fix for this Windows venv + multiprocessing
# interaction.
multiprocessing.set_executable(sys.executable)

import json
import math
import re
import socket
import time
import uuid
import random
import threading
from datetime import datetime
from pathlib import Path
from urllib.parse import urlparse

import numpy as np
import requests as http
from fastapi import FastAPI, HTTPException, Request, Depends
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, StreamingResponse
from pydantic import BaseModel

import training
import designer
import voices as vlib
import cuetwin_authorization as voice_auth
import script_pauses
from textnorm import normalize

# Model caches live beside the engine, not under the user profile: a C: drive
# cleaner emptied ~/.cache/huggingface once and every verifier model vanished.
os.environ.setdefault("HF_HOME", str(Path(__file__).resolve().parent.parent / "models" / "hf"))
WHISPER_ROOT = Path(__file__).resolve().parent.parent / "models" / "whisper"
import phonejudge
import identity
from g2p_client import G2P
from wsola import stretch as wsola_stretch
from voice_level import tame_opening_clause, comfortable_voice_level
from qwen_delivery import rushed_pace_deviation

ROOT = Path(__file__).resolve().parent.parent
OUTPUT_DIR = ROOT / "output"
JOBS_DIR = OUTPUT_DIR / "jobs"
OUTPUT_DIR.mkdir(exist_ok=True)
JOBS_DIR.mkdir(exist_ok=True)

MAX_CHUNK_CHARS = 280
FIRST_CHUNK_CHARS = 110   # short opener so audio starts sooner
F5_URL = "http://127.0.0.1:9881"
SOVITS_URL = "http://127.0.0.1:9880"
# Qwen3-TTS voice clone service (qwen3_service.py, qwenvenv). The engine the
# "sameek" voice moved to on 2026-09-02: the fine-tuned GPT-SoVITS read brand
# names and consonant clusters wrong on most seeds; Qwen3-TTS-1.7B-Base with an
# in-context reference reads them right without a retry loop.
QWEN_URL = "http://127.0.0.1:9882"


def post_qwen(route, payload, timeout):
    # Do not mint a paid capability for an instant profile merely because the
    # caller sent extra fields. Saved fine-tuned assets decide the tier.
    body = json.dumps(payload).encode('utf-8')
    headers = {'Content-Type': 'application/json',
               'X-CueTwin-Deadline': str(time.time() + max(1, timeout - 5))}
    if voice_auth.professional_voice(voice_auth.ROOT, payload.get('voice')):
        ready = http.get(f'{QWEN_URL}/health', timeout=8)
        if ready.status_code != 200 or ready.json().get('cuetwin_authorization') != voice_auth.AUTH_VERSION:
            raise RuntimeError('The Qwen voice service needs the updated CueTwin runtime before using professional voices. Finish current tasks, repair the runtime and restart CueTwin.')
        headers.update(voice_auth.engine_headers(route, body))
    try:
        return http.post(f'{QWEN_URL}{route}', data=body, headers=headers, timeout=timeout)
    except http.Timeout as exc:
        raise RuntimeError("The voice model did not finish within its request deadline. No duplicate render was queued.") from exc

# ONE absolute spoken level for every take, every engine, every code path.
#
# Chunks used to be written straight from the synthesizer and only the joined
# file was leveled, so the per-sentence clips the editor streams in sat 3-4 dB
# away from each other (measured on the live project: -15.4 / -16.5 / -17.5 /
# -19.8 / -20.0 LUFS in the same narration track - heard as "some too soft,
# some too loud"). Level each chunk to this target and the saved take to the
# same number, so a streamed clip and the stitched file agree.
VOICE_TAKE_LUFS = -20.0

# The original voice stays on GPT-SoVITS, which is fully trained. F5 is the
# path for newly uploaded voices and takes over for this one only once its
# fine-tune actually beats the incumbent — an undertrained checkpoint sounds
# markedly worse, so the engine is a per-voice property rather than a global.
SOVITS_PROMPT_WAV = str(ROOT / "gptsovits" / "prompt.wav")
SOVITS_PROMPT_TXT = ROOT / "gptsovits" / "prompt.txt"

_device = None
_gpu_name = None


def get_device():
  global _device
  if _device is None:
    import torch
    _device = "cuda" if torch.cuda.is_available() else "cpu"
  return _device


def get_gpu_name():
  """Cached separately from get_device(): torch.cuda.get_device_name() is not
  safe to call fresh from a new thread the first time it happens on THAT
  thread specifically (not just process-wide) — FastAPI hands sync routes to
  a threadpool that grows new worker threads under load, so calling this
  uncached from inside health() meant every request from a never-before-used
  worker thread could retrigger the exact hang the startup warmup exists to
  avoid. Computed once, on the main thread, before uvicorn starts."""
  global _gpu_name
  if _gpu_name is None and get_device() == "cuda":
    import torch
    _gpu_name = torch.cuda.get_device_name(0)
  return _gpu_name


_gpu_profile = None


def gpu_profile() -> dict:
    """VRAM-aware generation knobs. Never changes the voice engine.

    Cloning runs on the user's GPU. Low VRAM lowers candidates and chunk
    size so the job completes instead of OOMing. CPU is used only when
    CUDA is missing or the card is too small to hold the model. Sameek
    and Shamik stay on GPT-SoVITS — this must never silently fall to F5.
    """
    global _gpu_profile
    if _gpu_profile is not None:
        return dict(_gpu_profile)
    import torch
    profile = {
        "device": "cpu",
        "dtype": "int8",
        "is_half": False,
        "candidates": 1,
        "chunk_retries": 1,
        "max_chunk_chars": 160,
        "first_chunk_chars": 80,
        "total_gb": 0.0,
        "free_gb": 0.0,
        "name": None,
        "reason": "no CUDA",
    }
    if torch.cuda.is_available():
        props = torch.cuda.get_device_properties(0)
        total_gb = props.total_memory / (1024 ** 3)
        try:
            free_b, _total_b = torch.cuda.mem_get_info(0)
            free_gb = free_b / (1024 ** 3)
        except Exception:
            free_gb = total_gb
        profile["total_gb"] = round(total_gb, 2)
        profile["free_gb"] = round(free_gb, 2)
        profile["name"] = props.name
        if total_gb < 3.5:
            profile.update(
                device="cpu", dtype="int8", is_half=False,
                candidates=1, chunk_retries=1,
                max_chunk_chars=140, first_chunk_chars=72,
                reason="CUDA too small; CPU fallback",
            )
        elif total_gb < 8:
            profile.update(
                device="cuda", dtype="fp16", is_half=True,
                candidates=1, chunk_retries=1,
                max_chunk_chars=180, first_chunk_chars=90,
                reason="low VRAM",
            )
        else:
            profile.update(
                device="cuda", dtype="fp16", is_half=True,
                candidates=3, chunk_retries=3,
                max_chunk_chars=280, first_chunk_chars=110,
                reason="ok",
            )
    _gpu_profile = profile
    return dict(profile)


# CUDA must be touched before `FastAPI()` is instantiated, full stop — not
# just before uvicorn.run(), not just on the main thread. Every fix on its
# own (main-thread warmup, caching, SelectorEventLoop, pinning OpenMP/the
# multiprocessing executable) still hung. Isolated by bisecting a minimal
# reproduction against this file line by line: the ONE thing that actually
# separated a working repro from a hanging one was whether `torch.cuda` had
# already been touched at the time `app = FastAPI(...)` runs. Something in
# Starlette/FastAPI's own construction — almost certainly its anyio thread
# portal / CapacityLimiter setup — claims thread-local state that, if CUDA's
# own first-touch init happens afterward instead of before, silently breaks
# uvicorn's ability to ever deliver an accepted connection to a handler: no
# exception anywhere, the socket accepts fine, the request just never lands.
print("Warming up CUDA...", flush=True)
get_gpu_name()
print("CUDA ready.", flush=True)

app = FastAPI(title="VoiceStudio")
app.add_middleware(CORSMiddleware, allow_origins=["*"],
                   allow_methods=["*"], allow_headers=["*"])


async def authorize_training(request: Request):
    await voice_auth.require_training(request)


async def authorize_generation(request: Request):
    await voice_auth.require_generation(request)


@app.on_event("startup")
def preload_voice_design_model():
    # Recover unfinished design jobs, but do not load Qwen here. The desktop
    # app preloads the trained voice for Generate preview; the design worker
    # starts only when Prompt design is opened.
    designer.recover_incomplete()
    training.recover_incomplete()


@app.on_event("shutdown")
def stop_voice_design_model():
    training.shutdown()
    designer.shutdown()

_gen_lock = threading.Lock()   # one GPU job at a time
jobs: dict[str, dict] = {}


_probe_cache: dict[str, tuple[float, bool]] = {}
_PROBE_TTL = 1.0


def _url_alive(url: str, timeout: float = 0.35) -> bool:
    """Cheap liveness probe for a sibling service.

    This used to be requests.get(timeout=2) per engine. api_v2 has no /health
    route anyway, so the answer never came from the response — only from
    whether the connection worked at all — but the cost was real: with an
    engine down, its probe burned the full 2s, and /health probes several. Two
    engines down pushed /health past the 4s timeout the desktop app's own
    alive() check uses, so the app decided the backend was dead and started
    spawning duplicate servers that could never bind the port. A TCP connect
    answers the same question, and the short timeout plus a 1s cache keeps
    /health effectively instant however many engines are down.
    """
    key = url
    now = time.monotonic()
    cached = _probe_cache.get(key)
    if cached and now - cached[0] < _PROBE_TTL:
        return cached[1]

    parsed = urlparse(url)
    try:
        with socket.create_connection(
            (parsed.hostname or "127.0.0.1", parsed.port or 80), timeout=timeout
        ):
            ok = True
    except OSError:
        ok = False

    _probe_cache[key] = (now, ok)
    return ok


def sovits_alive() -> bool:
    return _url_alive(SOVITS_URL)


def f5_alive() -> bool:
    return _url_alive(F5_URL)


def qwen_alive() -> bool:
    return _url_alive(QWEN_URL)


def voice_engine(vid: str) -> str:
    # No explicit voice (the app UI omits it) means the default voice — NOT a
    # hardcoded engine. Routing must follow whatever that voice is set to, or
    # the app silently generates on the wrong engine.
    info = vlib.read(vid) if vid else vlib.default_voice()
    info = info or {}
    voice_id = str(info.get("id") or vid or "").lower()
    engine = str(info.get("engine") or "").lower()
    if engine == "qwen3":
        return "qwen3"
    # Sameek / Shamik professional clones must never silently fall to F5,
    # including on low-VRAM cards that otherwise prefer the lighter engine.
    if voice_id in vlib.PROTECTED_PRO_IDS or engine == "gptsovits":
        return "gptsovits"
    return engine or "gptsovits"


def engine_alive(vid: str = "") -> bool:
    engine = voice_engine(vid)
    if engine == "f5":
        return f5_alive()
    if engine == "qwen3":
        return qwen_alive()
    return sovits_alive()


class GenerateRequest(BaseModel):
    text: str
    engine: str = "pro"
    voice: str = ""          # empty -> the library's default voice
    temperature: float = 0.5
    # Keep 1.0. GPT-SoVITS renders speed_factor by stretching the semantic
    # token stream, and any value under 1.0 smears consonant articulation —
    # 0.95 measured 5.6% word errors against 4.0% at 1.0 on the same script
    # and seed, and listeners call it "not speaking cleanly" (2026-08-18).
    # Pace correction belongs in the reference clip, never in speed_factor.
    speed: float = 1.0
    seed: int | None = None
    # Scale for the sampled inter-chunk pauses (see GAP_SHAPE): at 300 the
    # sentence-pause median lands at 450ms, which is where the speaker's own
    # narration sits when pooled over six recordings (2026-08-18).
    pause_ms: int = 300
    # How many takes to synthesize before picking one. The acoustic model is
    # stochastic: the same text and settings swing between 4 and 13 word errors
    # purely on the seed (measured 2026-08-20 over three seeds on the hard
    # brand-name script). No reference clip or sampling tweak closes a 3x
    # spread — the only reliable fix is to generate a few and keep the
    # cleanest, which is what a human does when they re-record a fluffed line.
    candidates: int = 3
    # Verified synthesis: each chunk is transcribed as soon as it is built and
    # re-rolled (different seed) when its read-back diverges from its text,
    # keeping the cleanest render. Errors are per-chunk events — one garbled
    # brand name in one sentence — so retrying the chunk that failed buys the
    # same accuracy as whole-take retakes at a fraction of the cost. 0 turns
    # verification off.
    chunk_retries: int = 3
    # GPT-SoVITS only. None keeps the per-chunk policy in
    # chunk_repetition_penalty(); a number pins every chunk, which is what
    # makes rp measurable end-to-end instead of only against the raw service.
    repetition_penalty: float | None = None
    # Qwen3 sampling, per request. None means "use whatever the voice's own
    # profile says", so a caller that does not care changes nothing.
    top_k: int | None = None
    top_p: float | None = None
    expressive: bool = False
    # F5 only. Were accepted by f5_service.py's own schema but never actually
    # forwarded from here, so they silently sat at its defaults regardless of
    # what the caller asked for.
    cfg_strength: float = 2.0   # "Expressiveness" — how tightly it follows the reference
    nfe_step: int = 32          # "Pace / fidelity" — lower=quicker, higher=closer to reference


def split_text(text: str, engine: str = "f5") -> list[str]:
    return split_text_breaks(text, engine)[0]


def split_text_breaks(text: str, engine: str = "f5", max_chars: int | None = None, first_chars: int | None = None, merge_short_sentences: bool = True) -> tuple[list[str], list[str]]:
    """Chunk the text and say what kind of boundary follows each chunk.

    Whole sentences per chunk, for both engines.

    A chunk that ends at a comma gets the model's utterance-final contour —
    the pre-comma syllable stretches and falls as if the sentence were over,
    and the heard comma pause runs 340-400ms against the speaker's real
    140-150ms even with inserted silence fully suppressed. That choppy comma
    rhythm is what the listener calls "pacing weirdly". Clause chunking was
    briefly suspected of *protecting* articulation, but a controlled 3-seed
    ablation (2026-08-18, qa/ablate.py) measured sentence chunks within noise
    of clause chunks on consonant survival — the clarity regression that
    prompted the suspicion was the reference clip all along. So sentences stay
    whole; commas are only a forced cut point for sentences over the length
    cap.

    Returns (chunks, break_after): break_after[i] is 'paragraph' | 'sentence' |
    'clause' | 'mid' for the boundary following chunk i. Inferring this later
    from trailing punctuation can't tell a sentence end from a paragraph end,
    and paragraph beats are where real narration takes its longest pauses.
    """
    text = normalize(text, engine=engine)
    chunks: list[str] = []
    breaks: list[str] = []

    def limit(n_done: int) -> int:
        # GPT-SoVITS takes ~10s per chunk, so its opener is kept short for
        # fast first audio. F5 generates chunks in under a second — a short
        # opener would just add one more mid-sentence seam for nothing.
        cap = max_chars if max_chars is not None else MAX_CHUNK_CHARS
        opener = first_chars if first_chars is not None else FIRST_CHUNK_CHARS
        if engine in ("f5", "qwen3"):
            return cap
        # SoVITS cut0 on 200-280 char packed sentences fused words
        # (job 3145774d22ec: median interior pause 40ms, duty up to 0.97).
        # Cap English cut0 around one long sentence; commas still split
        # anything longer, same as before. Low-VRAM profile may shrink further.
        sovits_cap = min(160, cap)
        return opener if n_done == 0 else sovits_cap

    paragraphs = [p.strip() for p in re.split(r"\n+", text.strip()) if p.strip()]
    for pi, para in enumerate(paragraphs):
        # Colons/semicolons deliberately do NOT split (tried 2026-08-21,
        # regression): a ":"-final fragment gets utterance-final lengthening
        # and an exposed next-chunk start — "The article is the anomaly:"
        # rendered "terminally", 5 word errors shipped past 4 retries. Their
        # beat comes from textnorm mapping ":"/";" to a comma instead, which
        # the model renders mid-chunk with no new seam.
        sentences = [s.strip() for s in re.split(r"(?<=[.!?])\s+", para) if s.strip()]
        for si, s in enumerate(sentences):
            parts: list[str] = []
            while len(s) > limit(len(chunks) + len(parts)):
                cap = limit(len(chunks) + len(parts))
                cut = s.rfind(",", 0, cap)
                if cut < cap // 2:
                    cut = s.rfind(" ", 0, cap + 1)
                if cut < 0:
                    # Keep a long token intact rather than handing each half
                    # to the synthesizer as a different word.
                    cut = s.find(" ", cap)
                    if cut < 0:
                        break
                part, s = s[:cut + 1].strip(), s[cut + 1:].strip()
                parts.append(part)
            if s:
                parts.append(s)
            for j, part in enumerate(parts):
                chunks.append(part)
                if j < len(parts) - 1:
                    breaks.append("clause" if part.rstrip().endswith((",", ";", "-"))
                                  else "mid")
                elif si < len(sentences) - 1:
                    breaks.append("sentence")
                else:
                    breaks.append("paragraph")

    return merge_short(chunks, breaks) if merge_short_sentences else (chunks, breaks)


# A chunk is one conditioned generation, and the model is least reliable at a
# chunk's very start: an unstressed opener has no preceding audio to lean on
# and gets swallowed ("I'm using image generation mode." came back as
# "Unusing image generation mode", 2026-08-19). Short sentences make that
# boundary far more often per minute of speech, and each one also resets the
# pitch back to the reference's, which is what flattens a take's
# sentence-to-sentence pitch variation. Merging short sentences into their
# neighbour fixes both; the model renders the sentence break inside the chunk
# itself, and compress_internal_gaps is told to leave that one pause alone.
MIN_CHUNK_CHARS = 72


def merge_short(chunks: list[str], breaks: list[str]) -> tuple[list[str], list[str]]:
    out_c: list[str] = []
    out_b: list[str] = []
    for c, b in zip(chunks, breaks):
        # Merge when *either* side is short: a brief sentence closing a
        # paragraph is just as exposed as one opening it, and only a
        # 'sentence' break may be absorbed — merging across a paragraph would
        # swallow the take's biggest structural pause.
        if (out_c and out_b[-1] == "sentence"
                and (len(out_c[-1]) < MIN_CHUNK_CHARS and len(c) < MIN_CHUNK_CHARS)
                and len(out_c[-1]) + 1 + len(c) <= MAX_CHUNK_CHARS):
            out_c[-1] = f"{out_c[-1]} {c}"
            out_b[-1] = b
            continue
        out_c.append(c)
        out_b.append(b)
    return out_c, out_b


def pack_sentence_chunks(chunks: list[str], breaks: list[str], max_chars: int, max_words: int = 0) -> tuple[list[str], list[str]]:
    """Keep adjacent complete sentences in one native Qwen utterance.

    Paragraphs and safety splits inside long sentences remain boundaries.
    """
    out_c, out_b = [], []
    for chunk, boundary in zip(chunks, breaks):
        if (out_c and out_b[-1] == "sentence"
                and len(out_c[-1]) + 1 + len(chunk) <= max_chars
                and (max_words <= 0 or len(out_c[-1].split()) + len(chunk.split()) <= max_words)):
            out_c[-1] += " " + chunk
            out_b[-1] = boundary
        else:
            out_c.append(chunk)
            out_b.append(boundary)
    return out_c, out_b


def contextualize_tiny_sentences(chunks: list[str], breaks: list[str], max_chars: int, max_words: int = 0) -> tuple[list[str], list[str]]:
    """Give tiny labels and brief final warnings context within existing limits."""
    def fits(a, b):
        return (len(a) + 1 + len(b) <= max_chars
                and (max_words <= 0 or len(a.split()) + len(b.split()) <= max_words))

    out_c, out_b = [], []
    i = 0
    while i < len(chunks):
        chunk, boundary = chunks[i], breaks[i]
        if len(chunk.split()) <= (3 if i == len(chunks) - 1 else 2):
            if (boundary == "sentence" and i + 1 < len(chunks)
                    and len(chunks[i + 1].split()) > 2 and fits(chunk, chunks[i + 1])):
                out_c.append(chunk + " " + chunks[i + 1])
                out_b.append(breaks[i + 1])
                i += 2
                continue
            if (i == len(chunks) - 1 and out_c and out_b[-1] == "sentence"
                    and len(out_c[-1].split()) > 2 and fits(out_c[-1], chunk)):
                out_c[-1] += " " + chunk
                out_b[-1] = boundary
                i += 1
                continue
        out_c.append(chunk)
        out_b.append(boundary)
        i += 1
    return out_c, out_b


def internal_sentence_count(chunk: str) -> int:
    """Sentence boundaries strictly inside a chunk (merge_short can put them
    there). Each one is a pause the model renders itself and should keep."""
    return len(re.findall(r"[.!?:;][\"')\]]*\s+\S", chunk.strip()))


def trim_silence(x: np.ndarray, sr: int, floor_db: float = -45.0,
                 keep_ms: int = 80) -> np.ndarray:
    """Strip the model's own leading/trailing silence.

    Each chunk comes back with a variable amount of padding; adding a fixed
    inter-chunk gap on top of that is what made pauses land anywhere between
    'no break at all' and 'far too long'. Trimming first means the gap we
    insert is the gap you actually hear.
    """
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
    start = max(0, loud[0] * hop - keep)
    end = min(len(x), (loud[-1] + 1) * hop + keep)
    return x[start:end]


def strip_drone(x: np.ndarray, sr: int) -> np.ndarray:
    """Cut sustained monotone humming the model sometimes emits.

    When the acoustic model fails to close a chunk cleanly it holds a single
    pitch for a second or more — it lands in the speaker's own fundamental
    range, so it sounds like the voice humming rather than obvious noise.
    Real speech never holds one pitch that steadily at that low an energy, so
    the giveaways are: well below speech level, near-zero spectral flatness,
    and a pitch that barely moves.
    """
    win = int(sr * 0.05)
    if len(x) < win * 8:
        return x
    n = len(x) // win
    frames = x[:n * win].reshape(n, win)
    rms = np.sqrt((frames ** 2).mean(axis=1) + 1e-12)
    db = 20 * np.log10(rms + 1e-12)
    speech = np.percentile(db, 90)

    w = np.hanning(win)
    spec = np.abs(np.fft.rfft(frames * w, axis=1)) + 1e-12
    norm = spec / spec.sum(axis=1, keepdims=True)
    flat = np.exp(np.mean(np.log(norm), axis=1)) / np.mean(norm, axis=1)
    peak = np.fft.rfftfreq(win, 1 / sr)[np.argmax(spec, axis=1)]

    suspect = (db < speech - 8) & (db > speech - 45) & (flat < 0.20)

    drop = np.zeros(n, dtype=bool)
    i = 0
    while i < n:
        if not suspect[i]:
            i += 1
            continue
        j = i
        while j < n and suspect[j]:
            j += 1
        run = slice(i, j)
        # >=0.3s of it, and the pitch essentially parked in one place
        if (j - i) * 0.05 >= 0.30 and np.std(peak[run]) < 25:
            drop[run] = True
        i = j

    if not drop.any():
        return x
    keep = np.repeat(~drop, win)
    keep = np.concatenate([keep, np.ones(len(x) - len(keep), dtype=bool)])
    return x[keep]


_apbwe = None


def upscale_48k(x: np.ndarray, sr: int) -> tuple[np.ndarray, int]:
    """Bandwidth-extend 24 kHz speech to 48 kHz (AP-BWE, bundled with
    GPT-SoVITS). The F5 vocoder tops out at 24 kHz, which is intelligible but
    reads as dull next to studio audio; this reconstructs the high band."""
    global _apbwe
    if sr != 24000:
        return x, sr
    try:
        if _apbwe is None:
            import sys as _sys
            apdir = str(ROOT / "gptsovits" / "GPT-SoVITS-v2pro-20250604" / "tools" / "AP_BWE_main")
            if apdir not in _sys.path:
                _sys.path.append(apdir)
            import json as _json
            import torch
            import torchaudio.functional as aF
            from datasets1.dataset import amp_pha_stft, amp_pha_istft
            from models.model import APNet_BWE_Model

            class _Attr(dict):
                def __getattr__(self, k):
                    v = self[k]
                    return _Attr(v) if isinstance(v, dict) else v

            ck = Path(apdir) / "24kto48k" / "g_24kto48k.zip"
            h = _Attr(_json.loads((ck.parent / "config.json").read_text()))
            model = APNet_BWE_Model(h).to("cuda" if torch.cuda.is_available() else "cpu")
            sd = torch.load(str(ck), map_location="cpu", weights_only=False)
            model.load_state_dict(sd["generator"])
            model.eval()
            _apbwe = (model, h, aF, amp_pha_stft, amp_pha_istft, torch)
        model, h, aF, stft, istft, torch = _apbwe
        dev = next(model.parameters()).device
        with torch.no_grad():
            a = torch.from_numpy(x).float().unsqueeze(0).to(dev)
            a = aF.resample(a, orig_freq=sr, new_freq=h.hr_sampling_rate)
            amp, pha, _ = stft(a, h.n_fft, h.hop_size, h.win_size)
            amp_g, pha_g, _ = model(amp, pha)
            out = istft(amp_g, pha_g, h.n_fft, h.hop_size, h.win_size)
        return out.squeeze().cpu().numpy(), int(h.hr_sampling_rate)
    except Exception as exc:
        print(f"[upscale] falling back to {sr} Hz: {exc}", flush=True)
        return x, sr


def compress_internal_gaps(x: np.ndarray, sr: int, max_ms: int = 260,
                           target_ms: int = 150,
                           keep_longest: int = 0) -> np.ndarray:
    """Shorten unnatural pauses *inside* a chunk.

    Sentence-internal pauses in the speaker's real narration sit at ~120ms
    (median) and rarely pass 250ms. The model still emits half-second holds
    mid-sentence, which is what reads as "randomly breaking up". Pauses
    between chunks are inserted separately (see sample_gaps) and are
    untouched by this.

    `keep_longest` spares that many of the longest pauses — merge_short can
    put a genuine sentence boundary inside a chunk, and squashing that to
    150ms would run two sentences together.
    """
    hop = int(sr * 0.02)
    n = (len(x) - hop) // hop
    if n < 10:
        return x
    frames = x[:n * hop].reshape(n, hop)
    rms = np.sqrt((frames ** 2).mean(axis=1) + 1e-12)
    db = 20 * np.log10(rms + 1e-12)
    speech = np.percentile(db, 90)
    # -20 rather than -25: the model renders comma pauses it copies from the
    # reference as breath + room tone around -20..-24 dB below speech, which a
    # -25 threshold walks straight past — internal comma pauses measured 400ms
    # against the speaker's real 140-150ms with everything else tuned
    # (2026-08-18, take final6). Voiced speech stays well above -20.
    quiet = db < speech - 20

    keep = np.ones(n, dtype=bool)
    max_f = max(1, int(max_ms / 20))
    tgt_f = max(1, int(target_ms / 20))

    runs = []
    i = 0
    while i < n:
        if not quiet[i]:
            i += 1
            continue
        j = i
        while j < n and quiet[j]:
            j += 1
        # Leave the edges alone; trim_silence owns those.
        if i > 0 and j < n:
            runs.append((i, j))
        i = j

    spared = set()
    if keep_longest > 0:
        spared = {r for r in sorted(runs, key=lambda r: r[1] - r[0],
                                    reverse=True)[:keep_longest]}
    for r in runs:
        i, j = r
        if r in spared or (j - i) <= max_f:
            continue
        keep[i + tgt_f:j] = False

    if keep.all():
        return x
    mask = np.repeat(keep, hop)
    mask = np.concatenate([mask, np.ones(len(x) - len(mask), dtype=bool)])
    return x[mask]


def _room_fill(x: np.ndarray, sr: int, need: int) -> np.ndarray:
    """`need` samples of THIS chunk's own quietest material.

    Two rejected alternatives, both measured: synthesized room_tone at
    ROOM_TONE_SNR_DB sits ~25 dB below anything this speaker produces in a
    pause of this length, so the floor drops into a digital void and climbs
    back out (audible as a hole); and tiling the pause's own full content
    fills it with breath at -20..-35 dB, which at 450 ms is a hiss rather
    than a pause. The quietest window in the chunk is real room tone at the
    real noise floor. Alternate copies are reversed so the joins between
    them are continuous and the fill has no audible loop period.
    """
    if need <= 0:
        return np.zeros(0, dtype=np.float32)
    w = max(8, int(sr * 0.04))
    if x.size < w * 2:
        return np.zeros(need, dtype=np.float32)
    n = x.size // w
    f = x[:n * w].reshape(n, w)
    seg = f[int(np.argmin(np.sqrt((f ** 2).mean(axis=1) + 1e-12)))]
    out, have, flip = [], 0, False
    while have < need:
        out.append(seg[::-1] if flip else seg)
        have += w
        flip = not flip
    return np.concatenate(out)[:need].astype(np.float32)


def expand_internal_sentence_pauses(x: np.ndarray, sr: int, chunk: str,
                                    base_ms: int) -> np.ndarray:
    """Give a sentence boundary merged INSIDE a chunk the pause it would have
    got at a chunk seam.

    sample_gaps/GAP_SHAPE targets are applied only BETWEEN pieces in the join
    loop, so a boundary that merge_short packed into a chunk keeps whatever
    the model happened to render. Measured 2026-08-21 on the identical
    boundary in the identical script, both ways: rendered at a seam it gets
    645/630/630 ms, packed inside a chunk it gets 125/100/85 ms — a 6x split,
    with faster-whisper independently re-punctuating the packed version as a
    comma. Within one take the two populations alternate, which is heard as
    sentences running together and as the rhythm lurching.

    Padding is deliberately the only operation: it inserts, so unlike the
    join's cut path it can never clip a word onset or leave a splice.
    """
    n_bounds = internal_sentence_count(chunk)
    if n_bounds <= 0 or x.size == 0:
        return x

    # 5 ms frames at speech_p90 - 35 dB: what a listener actually perceives as
    # a pause, and the same instrument the seam measurements used, so the
    # before/after numbers are directly comparable. compress_internal_gaps'
    # -20 dB gate is deliberately NOT reused — it selects breath-level runs,
    # and padding those fills the boundary with hiss instead of silence.
    hop = max(1, int(sr * 0.005))
    n = (len(x) - hop) // hop
    if n < 20:
        return x
    frames = x[:n * hop].reshape(n, hop)
    db = 20 * np.log10(np.sqrt((frames ** 2).mean(axis=1) + 1e-12) + 1e-12)
    speech = np.percentile(db, 90)
    quiet = db < speech - 35

    min_f = max(1, int(0.04 * sr / hop))   # ignore sub-40ms dips inside words
    runs = []
    i = 0
    while i < n:
        if not quiet[i]:
            i += 1
            continue
        j = i
        while j < n and quiet[j]:
            j += 1
        if i > 0 and j < n and (j - i) >= min_f:
            runs.append((i, j))        # interior only; trim_silence owns edges
        i = j
    # Do not return just because no quiet run was found. Fully fused
    # sentences have zero interior silence, and that is exactly when the
    # fallback below must open a pause. Returning here left packed
    # sentences at 85-125ms (or overlapping) against ~630ms at a seam.

    # Where should each boundary fall in time? Character position maps onto
    # cumulative VOICED time, not onto wall-clock: pauses already rendered
    # inside the chunk would otherwise drag every estimate late.
    voiced = np.flatnonzero(~quiet)
    if voiced.size == 0:
        return x
    marks = [m.start() + 1 for m in re.finditer(r"[.!?:;][\"')\]]*\s+\S", chunk.strip())]
    if not marks:
        return x
    total_chars = max(1, len(chunk.strip()))

    targets = []
    for pos in marks[:n_bounds]:
        want = (pos / total_chars) * voiced.size
        idx = int(min(voiced.size - 1, max(0, round(want))))
        targets.append(voiced[idx])

    # Nearest interior run to each predicted boundary, one run per boundary.
    tol = int(0.40 * sr / hop)        # 400ms: beyond this the estimate is not
    win = int(0.35 * sr / hop)        # trustworthy enough to act on blindly
    used, plan = set(), []
    for t in targets:
        best, best_d = None, None
        for r in runs:
            if r in used:
                continue
            d = min(abs(r[0] - t), abs(r[1] - t))
            if best_d is None or d < best_d:
                best, best_d = r, d
        if best is not None and best_d <= tol:
            used.add(best)
            plan.append(best)
            continue
        # No pause at this boundary AT ALL — the two sentences are fused
        # (measured: the same boundary that gets 630ms at a seam renders with
        # zero detectable silence when packed into a chunk). Open one at the
        # quietest point near the prediction, which is where the boundary
        # actually falls; refuse if even the local minimum is loud, since
        # inserting mid-vowel would be far worse than leaving it alone.
        a, b = max(1, t - win), min(n - 1, t + win)
        if b <= a:
            continue
        k = int(a + np.argmin(db[a:b]))
        if db[k] > speech - 22 or any(r[0] <= k <= r[1] for r in used):
            continue
        used.add((k, k))
        plan.append((k, k))

    if not plan:
        return x

    med, sigma, lo, hi = GAP_SHAPE["sentence"]
    out, cursor = [], 0
    for (i0, j0) in sorted(plan):
        ms = med * base_ms * math.exp(random.gauss(0.0, sigma))
        want_ms = min(max(ms, lo * base_ms), hi * base_ms)
        s0, s1 = i0 * hop, j0 * hop
        have_ms = (s1 - s0) * 1000.0 / sr
        if want_ms <= have_ms:
            continue
        # Insert into the MIDDLE of the existing pause, so its natural edges
        # survive: the breathy decay of the last word and the pre-voicing of
        # the next are exactly what makes a real pause sound attached to the
        # speech around it.
        mid = (s0 + s1) // 2
        out.append(x[cursor:mid])
        out.append(_room_fill(x, sr, int(sr * (want_ms - have_ms) / 1000)))
        cursor = mid
    if not out:
        return x
    out.append(x[cursor:])
    return np.concatenate(out).astype(np.float32)


_curves: dict[tuple, object] = {}


def match_spectrum(x: np.ndarray, sr: int, vid: str) -> np.ndarray:
    """Correct the output's long-term spectral balance toward the real voice.

    Chiefly this removes the band above 16 kHz that the bandwidth extender
    invents (measured +11.9 dB louder than the speaker's own recordings there)
    and restores a little 6-16 kHz presence. Built per voice by
    build_spectral_curve.py; absent curve means pass-through.

    F5 only. The curve corrects a deficit measured on the F5 vocoder, which
    produces 2.2% of its energy in 6-10 kHz against the speaker's real 12%.
    GPT-SoVITS has no such deficit: measured over 40s against 150s of the
    speaker's own narration, its raw output sits 0.1 dB from real at 8-12 kHz
    and 1.6 dB at 6-8 kHz, for 9.5 dB total deviation across the four bands
    above 4 kHz. Applying the curve anyway took that to 16.5 dB. So for this
    engine the correction is not a small improvement in the wrong direction --
    it is the thing making the output brighter and hissier than the real voice.
    """
    vid = vid or (vlib.default_voice() or {}).get("id", "")
    if not vid:
        return x
    if voice_engine(vid) != "f5":
        return x
    # Keyed by sample rate too: the curve is a gain per FFT bin, and which
    # frequency a bin means depends on the rate it is applied at.
    key = (vid, sr)
    if key not in _curves:
        try:
            import spectral_match as sm
            _curves[key] = sm.load_curve(vlib.voice_dir(vid) / "spectral.json", sr)
        except Exception as exc:
            print(f"[spectral] disabled for {vid}: {exc}", flush=True)
            _curves[key] = None
    gain = _curves[key]
    if gain is None:
        return x
    try:
        import spectral_match as sm
        return sm.apply_curve(x, sr, gain)
    except Exception as exc:
        print(f"[spectral] apply failed: {exc}", flush=True)
        return x


# Heard-pause targets per boundary kind, as (median multiple of pause_ms,
# lognormal sigma, clamp lo multiple, clamp hi multiple). Fitted to the
# speaker's own narration pooled over six recordings (2026-08-18):
# sentence pauses have median ~450ms and a real tail (~30% land above 700ms,
# paragraph beats run 0.8-2.4s), clause pauses sit at 110-200ms. The previous
# fixed gaps put every sentence pause in a 460-640ms band (0% over 700ms) and
# every comma at ~300ms — twice the real clause pause, with no variance, which
# is exactly what reads as metronomic.
GAP_SHAPE = {
    # Sentence pauses vary, but their longest draws are capped well below the
    # paragraph ones: real narration puts its big beats at paragraph-scale
    # topic changes, and an uncorrelated 1.5s hold landing mid-flow reads as
    # weird pacing rather than as breathing.
    "paragraph": (2.3, 0.50, 1.2, 8.0),
    "sentence": (1.35, 0.45, 0.9, 3.5),
    "clause": (0.5, 0.40, 0.27, 1.2),
    "mid": (0.25, 0.20, 0.15, 0.5),
}


def sample_gaps(breaks: list[str], base_ms: int, seed) -> list[int]:
    """One heard-pause target (ms) per chunk boundary, sampled lognormally so
    long and short pauses land in real-speech proportions. Seeded so a fixed
    request seed reproduces the exact same take, gaps included."""
    rng = random.Random(seed)
    out = []
    for b in breaks:
        med, sigma, lo, hi = GAP_SHAPE.get(b, GAP_SHAPE["sentence"])
        ms = med * base_ms * math.exp(rng.gauss(0.0, sigma))
        out.append(int(min(max(ms, lo * base_ms), hi * base_ms)))
    return out


def edge_silence_ms(x: np.ndarray, sr: int, head: bool,
                    floor_db: float = -35.0) -> float:
    """Milliseconds of near-silence at one edge of a chunk, relative to its
    own peak. The inserted inter-chunk gap is reduced by what the adjacent
    chunks already carry, so the pause the listener hears equals the sampled
    target instead of target-plus-whatever-slipped-past-trim — untracked
    residuals were adding ~150ms to every join.

    The floor sits at -35 dB, well above trim_silence's -45: chunks that end
    on a comma decay through a breathy -35..-45 dB tail for up to ~240ms
    (measured on job 4203b6f999c8), which the ear reads as pause already
    underway. Counting that tail as speech was what kept comma pauses at
    double their target even with insertion fully suppressed."""
    hop = max(1, int(sr * 0.005))
    n = len(x) // hop
    if n < 1:
        return len(x) / sr * 1000.0
    fr = np.abs(x[:n * hop]).reshape(n, hop).max(axis=1)
    peak = fr.max()
    if peak <= 0:
        return len(x) / sr * 1000.0
    db = 20 * np.log10(fr / peak + 1e-12)
    loud = np.flatnonzero(db > floor_db)
    if loud.size == 0:
        return len(x) / sr * 1000.0
    frames = loud[0] if head else (n - 1 - loud[-1])
    return frames * hop / sr * 1000.0


# The speaker's own speech-to-pause ratio, measured over 150s of their
# narration. After the clean retrain the model floor is already quiet, so
# pause fills must stay well below audible hiss — 52 dB SNR is studio-quiet
# without the hard digital-zero gate that made joins click.
ROOM_TONE_SNR_DB = 52.0

_dfn = None


def denoise_take(x: np.ndarray, sr: int) -> np.ndarray:
    """DeepFilterNet3 post-filter on the finished take.

    The model can still emit a thin hiss even after a clean retrain; this
    strips it on the way out. Runs on CPU so it never contends with the
    synthesizer for VRAM. Fail-open: a denoise error returns the original.
    """
    global _dfn
    if x.size < sr:
        return x
    try:
        import torch
        import torchaudio
        from df.enhance import enhance, init_df

        # enhance() re-checks cuda.is_available and will ship the spectrogram
        # to the GPU against a CPU-resident model. Keep the lie in place for
        # both init and the actual call.
        prev = torch.cuda.is_available
        torch.cuda.is_available = lambda: False
        try:
            if _dfn is None:
                model, state, _ = init_df(post_filter=True, log_level="ERROR")
                _dfn = (model, state)
            model, state = _dfn
            df_sr = state.sr()
            t = torch.from_numpy(np.ascontiguousarray(x)).float().unsqueeze(0)
            if sr != df_sr:
                t = torchaudio.functional.resample(t, sr, df_sr)
            with torch.no_grad():
                y = enhance(model, state, t)
            if sr != df_sr:
                y = torchaudio.functional.resample(y, df_sr, sr)
            return y.reshape(-1).numpy().astype(np.float32)
        finally:
            torch.cuda.is_available = prev
    except Exception as exc:
        print(f"[denoise] skipped: {exc}", flush=True)
        return x


def cleanup_qwen_noise(x: np.ndarray, sr: int, voice: str) -> tuple[np.ndarray, str | None]:
    """Optional mild spectral attenuation; never gate, shift, or stretch speech."""
    try:
        profile = vlib.voice_dir(voice) / "qwen3.json"
        config = json.loads(profile.read_text(encoding="utf-8-sig")) if profile.exists() else {}
        reduction = float((config.get("audio_cleanup") or {}).get("noise_reduction_db", 0))
        if not math.isfinite(reduction):
            raise ValueError("noise_reduction_db must be finite")
        reduction = min(12.0, max(0.0, reduction))
        noise_scale = float((config.get("audio_cleanup") or {}).get("noise_profile_scale", 1.0))
        if not math.isfinite(noise_scale):
            raise ValueError("noise_profile_scale must be finite")
        noise_scale = min(2.0, max(1.0, noise_scale))
        if reduction == 0 or len(x) < max(256, int(sr * 0.1)):
            return x, None
        if x.ndim != 1 or not np.isfinite(x).all() or sr <= 0:
            raise ValueError("cleanup requires finite mono audio and a positive sample rate")

        from scipy.ndimage import uniform_filter
        from scipy.signal import stft, istft

        window = min(len(x), max(256, int(sr * 0.032)))
        overlap = window * 3 // 4
        _, _, spectrum = stft(x, fs=sr, nperseg=window, noverlap=overlap,
                              boundary="zeros", padded=True)
        power = np.abs(spectrum) ** 2
        frame_power = power.sum(axis=0)
        # Require a real quiet interval well below speech. Exclude padded
        # edges and digital zero, which cannot describe the recorded hiss.
        quiet = (frame_power > 1e-12) & (frame_power < np.percentile(frame_power, 80) * 0.016)
        quiet[:2] = False
        quiet[-2:] = False
        # Estimate hiss from sustained quiet intervals, not brief consonant
        # troughs. A median across every quiet frame was dominated by nearly
        # silent joins and left the audible noise floor almost unchanged.
        sustained = np.zeros_like(quiet)
        starts = np.flatnonzero(quiet & ~np.roll(quiet, 1))
        ends = np.flatnonzero(quiet & ~np.roll(quiet, -1)) + 1
        minimum_frames = max(4, math.ceil(sr * 0.096 / (window - overlap)))
        for start, end in zip(starts, ends):
            if end - start >= minimum_frames:
                sustained[start:end] = True
        if not np.any(sustained):
            return x, "Qwen noise cleanup skipped: no reliable quiet interval was found."
        noise_power = np.percentile(power[:, sustained], 80, axis=1, keepdims=True) * noise_scale
        floor = 10 ** (-reduction / 20)
        gain = np.sqrt(np.clip(1 - noise_power / (power + 1e-20), floor ** 2, 1.0))
        gain = np.clip(uniform_filter(gain, size=(3, 3), mode="nearest"), floor, 1.0)
        _, cleaned = istft(spectrum * gain, fs=sr, nperseg=window,
                           noverlap=overlap, boundary=True)
        cleaned = np.asarray(cleaned[:len(x)], dtype=np.float32)
        if len(cleaned) != len(x) or not np.isfinite(cleaned).all():
            raise ValueError("cleanup changed audio length or produced invalid samples")
        # Overlap-add can overshoot slightly even when every bin is reduced.
        peak = float(np.max(np.abs(cleaned)))
        ceiling = min(0.98, float(np.max(np.abs(x))))
        if peak > ceiling and peak > 0:
            cleaned *= ceiling / peak
        return cleaned, None
    except Exception as exc:
        return x, f"Qwen noise cleanup failed; original audio retained: {exc}"


def frame_db(x: np.ndarray, sr: int) -> np.ndarray:
    """Per-20ms-frame RMS in dB — the basis for every level decision here."""
    hop = int(sr * 0.02)
    n = len(x) // hop
    if n < 1:
        return np.array([-120.0])
    fr = x[:n * hop].reshape(n, hop)
    return 20 * np.log10(np.sqrt((fr ** 2).mean(axis=1) + 1e-12) + 1e-12)


def speech_level_db(x: np.ndarray, sr: int) -> float | None:
    """Gated speech RMS, excluding pauses and the low-level model floor."""
    db = frame_db(x, sr)
    if db.size < 4:
        return None
    speech = db[db > np.percentile(db, 90) - 35]
    if speech.size < 4:
        return None
    return float(10 * np.log10(np.mean(10 ** (speech / 10)) + 1e-12))


def match_piece_levels(pieces: list[np.ndarray], sr: int) -> list[np.ndarray]:
    """Keep adjacent synthesized chunks at one perceived speech level."""
    levels = [speech_level_db(piece, sr) for piece in pieces]
    valid = [level for level in levels if level is not None]
    if len(valid) < 2:
        return pieces
    target = float(np.median(valid))
    out = []
    for piece, level in zip(pieces, levels):
        if level is None:
            out.append(piece)
            continue
        # Preserve intentional emphasis; only correct obvious model drift.
        gain_db = float(np.clip(target - level, -3.0, 3.0))
        out.append((piece * (10 ** (gain_db / 20))).astype(np.float32))
    return out


def normalize_voice_level(x: np.ndarray, sr: int, target_db: float = -19.0) -> np.ndarray:
    """Set a repeatable spoken level, then apply a transparent peak guard."""
    level = speech_level_db(x, sr)
    if level is not None:
        gain_db = float(np.clip(target_db - level, -8.0, 8.0))
        x = x * (10 ** (gain_db / 20))
    peak = np.abs(x).max() if x.size else 0.0
    if peak > 0.89:
        x = x * (0.89 / peak)
    return x.astype(np.float32)


def speech_seconds(x: np.ndarray, sr: int) -> float:
    """Duration that is actually voiced, excluding pauses and room tone."""
    db = frame_db(x, sr)
    if not db.size:
        return len(x) / sr
    return max(0.4, float(np.count_nonzero(db > np.percentile(db, 90) - 35)) * 0.02)


def room_tone(chunk: np.ndarray, sr: int, n: int, target_rms: float) -> np.ndarray:
    """`n` samples of room tone, taken from the quietest part of `chunk`.

    Filling gaps with np.zeros is what made the seams audible: a chunk ends on
    its noise floor around -50 dB and absolute digital silence is -inf, so every
    join gated the noise off and back on. Continuous low-level tone from the
    chunk itself matches both level and timbre, so nothing pumps. Alternate
    tiles are reversed so a short source window does not become an audible loop.
    """
    if n <= 0:
        return np.zeros(0, dtype=np.float32)
    w = int(sr * 0.12)
    if len(chunk) <= w:
        src = chunk.copy()
    else:
        hop = int(sr * 0.01)
        best_e, best_i = None, 0
        for i in range(0, len(chunk) - w, hop):
            e = float(np.sqrt((chunk[i:i + w] ** 2).mean() + 1e-12))
            if best_e is None or e < best_e:
                best_e, best_i = e, i
        src = chunk[best_i:best_i + w].copy()
    if src.size == 0:
        return np.zeros(n, dtype=np.float32)
    cur = float(np.sqrt((src ** 2).mean() + 1e-12))
    if cur > 0:
        src = src * min(1.0, target_rms / cur)   # only ever attenuate
    out, total, flip = [], 0, False
    while total < n:
        out.append(src[::-1] if flip else src)
        total += len(out[-1])
        flip = not flip
    return np.concatenate(out)[:n].astype(np.float32)


def xfade(a: np.ndarray, b: np.ndarray, sr: int, ms: int = 8) -> np.ndarray:
    """Concatenate with a short crossfade so no join clicks."""
    k = int(sr * ms / 1000)
    if a.size == 0:
        return b
    if b.size == 0 or k <= 0 or a.size < k or b.size < k:
        return np.concatenate([a, b])
    f = np.linspace(0.0, 1.0, k, dtype=np.float32)
    return np.concatenate([a[:-k], a[-k:] * (1 - f) + b[:k] * f, b[k:]])


def sovits_prompt() -> tuple[str, str, list[str]]:
    """Current GPT-SoVITS reference prompt (wav path, transcript text).

    gptsovits/prompt_current.json can point at any prompts/<name>/prompt.wav
    + .txt pair; without it the classic gptsovits/prompt.{wav,txt} pair is
    used. A pointer rather than overwriting prompt.wav in place, because the
    engine caches reference features by *path* — new content at the same path
    would be served from the stale cache until a restart."""
    pointer = ROOT / "gptsovits" / "prompt_current.json"
    if pointer.exists():
        # Falling back silently here cost a whole debugging session: a pointer
        # with unescaped Windows backslashes is invalid JSON, so every take
        # quietly used the old reference while appearing to honour the new one.
        # A broken pointer is a configuration mistake and has to say so.
        try:
            import json as _json
            p = _json.loads(pointer.read_text(encoding="utf-8-sig"))
            wav, txt = Path(p["wav"]), Path(p["txt"])
            # Optional extra clips of the same speaker. v2Pro fuses their
            # timbre with the main reference, so the voice is an average of
            # several recordings rather than an impression of one clip's
            # particular mic day and mood. Missing files are dropped rather
            # than fatal — a fusion that lost one clip is still usable.
            aux = [str(a) for a in (p.get("aux") or []) if Path(a).exists()]
            if wav.exists() and txt.exists():
                return str(wav), txt.read_text(encoding="utf-8-sig").strip(), aux
            print(f"[prompt] {pointer.name} points at a missing file "
                  f"(wav={wav.exists()}, txt={txt.exists()}); using the default prompt",
                  flush=True)
        except Exception as exc:
            print(f"[prompt] {pointer.name} is unreadable ({exc}); "
                  f"using the default prompt", flush=True)
    return SOVITS_PROMPT_WAV, SOVITS_PROMPT_TXT.read_text(encoding="utf-8-sig").strip(), []


def gen_chunk_pro(chunk: str, req: GenerateRequest,
                  seed: int | None = None) -> tuple[np.ndarray, int]:
    import io
    import soundfile as sf

    engine = voice_engine(req.voice)
    if engine == "qwen3":
        # The service holds the voice's clone profile (voices/<id>/qwen3.json:
        # reference clip, transcript, sampling). Text is already one chunk, so
        # the service's own splitter is off. Variation maps onto temperature
        # inside the band where the model stays articulate.
        r = post_qwen('/tts', {
            "text": chunk,
            "voice": req.voice,
            "seed": seed if seed is not None else req.seed,
            "temperature": float(min(max(req.temperature, 0.3), 1.0)) if req.temperature else None,
            # Forwarded so the app can override the voice's stored sampling for
            # one take without editing its profile. None leaves the profile's
            # own value alone, which is what the service falls back to.
            "top_k": req.top_k,
            "top_p": req.top_p,
            "adapter_icl": True if req.expressive else None,
            "repetition_penalty": req.repetition_penalty,
            "split": False,
        }, timeout=240)
    elif engine == "f5":
        r = http.post(f"{F5_URL}/tts", json={
            "text": chunk,
            "voice": req.voice,
            "speed": req.speed,
            "seed": seed if seed is not None else req.seed,
            "cfg_strength": req.cfg_strength,
            "nfe_step": req.nfe_step,
        }, timeout=900)
    else:
        prompt_wav, prompt_text, aux_refs = sovits_prompt()
        packed = internal_sentence_count(chunk) > 0
        payload = {
            "text": chunk,
            "text_lang": "en",
            "ref_audio_path": prompt_wav,
            "aux_ref_audio_paths": aux_refs,
            "prompt_text": prompt_text,
            "prompt_lang": "en",
            # cut0 on a multi-sentence blob is what stacked words: the model
            # emits one fused utterance (job 3145774d22ec, 40ms median pause).
            # cut4 splits on English periods only, not commas, so a leftover
            # packed chunk still keeps comma rhythm. parallel_infer overlapping
            # fragments is the other stacking path; force sequential.
            "text_split_method": "cut4" if packed else "cut0",
            "parallel_infer": False,
            "fragment_interval": 0.30,
            "batch_size": 1,
            "speed_factor": req.speed,
            # Tight sampling so English stays articulated instead of
            # wandering into mumbled or invented syllables. 0.55/5/0.75
            # stopped the model swapping "going" for "done" and blending
            # letter-names (FBX -> FPX) on job 0714adc2da98; 0.7/8/0.8
            # left enough entropy for those substitutions to recur.
            "temperature": min(req.temperature, 0.55),
            "top_k": 5,
            "top_p": 0.75,
            # 1.4 for ordinary English; per-chunk 1.2 for names made of
            # repeated weak syllables — see chunk_repetition_penalty.
            "repetition_penalty": (req.repetition_penalty
                                   if req.repetition_penalty is not None
                                   else chunk_repetition_penalty(chunk)),
            "seed": (seed if seed is not None
                     else (req.seed if req.seed is not None else -1)),
            "media_type": "wav",
            "streaming_mode": False,
        }
        try:
            r = http.post(f"{SOVITS_URL}/tts", json=payload, timeout=900)
        except (http.ConnectionError, ConnectionResetError, OSError):
            # Mixed-rate aux clips have crashed api_v2; retry on timbre-only
            # from the main prompt rather than failing the job.
            if payload["aux_ref_audio_paths"]:
                print("[sovits] aux refs dropped after connection reset", flush=True)
                payload["aux_ref_audio_paths"] = []
                r = http.post(f"{SOVITS_URL}/tts", json=payload, timeout=900)
            else:
                raise

    if r.status_code != 200:
        raise RuntimeError(f"engine error {r.status_code}: {r.text[:300]}")
    audio, sr = sf.read(io.BytesIO(r.content), dtype="float32")
    return audio, sr


def _decode_batch_audio(payload: dict) -> list[tuple]:
    import base64
    import io
    import soundfile as sf
    out = []
    for b64 in payload.get("audio", []):
        audio, sr = sf.read(io.BytesIO(base64.b64decode(b64)), dtype="float32")
        out.append((audio, sr))
    return out


def gen_chunks_pro_batched(chunks: list[str], req: GenerateRequest,
                           seed: int | None = None, job: dict | None = None) -> list[tuple] | None:
    """First render of every chunk, in as few GPU passes as possible.

    Qwen3 at this size is bound by how many kernel launches a decode step costs
    rather than by arithmetic, so a batch of sentences costs little more than
    the longest one in it: four measured 32.1s one at a time against 13.9s
    together. Returns one (audio, samplerate) per chunk, in order.

    The service used to take the whole script in one /tts_batch call. A 20+
    sentence take then sat at chunks_done=0 for many minutes (the CueTwin UI
    reads as "Generating 0") until every sentence came back. Groups of four
    keep the same GPU packing while the job can report chunks_rendered.

    None means the batch route was unavailable and the caller should fall back
    to rendering chunks one at a time — a slower take beats a failed one.
    """
    if voice_engine(req.voice) != "qwen3" or len(chunks) < 2:
        return None
    group_size = 4
    out: list[tuple] = []
    t0 = time.time()
    seconds = 0.0
    try:
        for start in range(0, len(chunks), group_size):
            if job and job.get("cancelled"):
                return None
            group = chunks[start:start + group_size]
            if job is not None:
                job["phase"] = "generating"
                job["chunks_rendered"] = len(out)
                job["active_chunk"] = start
            r = post_qwen('/tts_batch', {
                "chunks": group,
                "voice": req.voice,
                "seed": seed if seed is not None else req.seed,
                "temperature": float(min(max(req.temperature, 0.3), 1.0)) if req.temperature else None,
                "top_k": req.top_k,
                "top_p": req.top_p,
                "adapter_icl": True if req.expressive else None,
                "repetition_penalty": req.repetition_penalty,
            }, timeout=600)
            if r.status_code in (404, 405):
                return None  # Only an unsupported route is safe to retry singly.
            if r.status_code != 200:
                raise RuntimeError(f"Voice batch failed ({r.status_code}): {r.text[:300]}")
            payload = r.json()
            piece = _decode_batch_audio(payload)
            if len(piece) != len(group):
                print(f"[batch] got {len(piece)} of {len(group)} chunks; falling back", flush=True)
                return None
            out.extend(piece)
            seconds += float(payload.get("seconds") or 0)
            if job is not None:
                job["chunks_rendered"] = len(out)
                job["active_chunk"] = len(out) - 1
        print(f"[batch] {len(chunks)} chunks in {time.time() - t0:.2f}s "
              f"for {seconds:.2f}s of audio", flush=True)
        return out
    except http.Timeout as exc:
        raise RuntimeError("Voice batch timed out. No duplicate render was queued.") from exc


def gen_chunk_takes_batched(chunk: str, req: GenerateRequest, count: int,
                            seed: int | None) -> list[tuple]:
    """`count` different reads of one chunk, rendered together.

    A batched sample draws independently per row, so the same sentence repeated
    in one batch comes back as different takes — verified: four repeats gave
    four distinct waveforms of different lengths. Empty list means the batch
    route was unavailable and the caller should render singly.
    """
    if voice_engine(req.voice) != "qwen3" or count < 2:
        return []
    got = gen_chunks_pro_batched([chunk] * count, req, seed)
    return got or []


_HARD_WORDS = None


def _hard_words() -> set:
    """Words that needed hand-written phonemes (engdict-hot.rep) plus any
    long technical token. If a word earned a dictionary entry, the g2p
    frontend could not be trusted with it — the acoustic model usually cannot
    be either, and these are exactly the words that garble differently on
    every seed (battery residuals: retopologize, texel, Niagara, rig)."""
    global _HARD_WORDS
    if _HARD_WORDS is None:
        words = set()
        try:
            rep = (ROOT / "gptsovits" / "GPT-SoVITS-v2pro-20250604" /
                   "GPT_SoVITS" / "text" / "engdict-hot.rep")
            for line in rep.read_text(encoding="utf-8-sig").splitlines():
                head = line.split(" ", 1)[0].strip().lower()
                if head:
                    words.add(head)
        except Exception as exc:
            print(f"[verify] engdict unreadable, rare-word boost off: {exc}",
                  flush=True)
        _HARD_WORDS = words
    return _HARD_WORDS


_VOCAB: dict[str, set | None] = {}


def training_vocab(vid: str) -> set | None:
    """Every word the voice's fine-tune transcripts contain, or None when
    the voice has no transcript set (designed / instant-clone voices).

    The words a voice has never said are where it falls back to the base
    model's prior — on this project's first voice that is every number word
    ("thousand", "twenty", "five": zero occurrences in 151 minutes of
    narration) and they came out slow and in somebody else's accent
    (job b4d557ee95fe, 2026-08-23). Coverage is knowable per voice, so the
    engine treats those words as hard instead of discovering it per seed.
    """
    vid = vid or (vlib.default_voice() or {}).get("id", "")
    if vid in _VOCAB:
        return _VOCAB[vid]
    vocab = None
    cands = [ROOT / "training" / vid / "dataset" / "metadata.csv"]
    if voice_engine(vid) == "gptsovits":
        cands.append(ROOT / "dataset" / "metadata.csv")
    for meta in cands:
        if not meta.exists():
            continue
        try:
            import csv
            words = set()
            with open(meta, encoding="utf-8") as fh:
                for row in csv.DictReader(fh, delimiter="|"):
                    words.update(re.findall(r"[a-z']+", normalize(row.get("text", "")).lower()))
            vocab = words
            break
        except Exception as exc:
            print(f"[verify] {meta} unreadable, coverage rule off: {exc}", flush=True)
    _VOCAB[vid] = vocab
    return vocab


def chunk_is_hard(chunk: str, vid: str = "") -> bool:
    toks = re.sub(r"[^a-z0-9' ]", " ", chunk.lower()).split()
    hard = _hard_words()
    if any(t in hard or len(t) >= 11 for t in toks):
        return True
    # Spaced letter-names ("F B X") after textnorm. The vocoder blends
    # neighbouring stops unless this chunk gets the extra retry budget.
    if len(re.findall(r"\b[A-Za-z]\b", chunk)) >= 3:
        return True
    vocab = training_vocab(vid)
    # Mid-sentence names (Flova, Shamik, Blender) are hard even when the
    # voice has no transcript vocab. A previous `if not vocab: return False`
    # skipped this, and the \b in the regex had been written as a literal
    # backspace, so name chunks never got the extra retry budget
    # (job d94443c19f8b: Flova only went hard because it is in engdict-hot).
    for m in re.finditer(r"(?<![.!?]\s)(?<!^)\b([A-Z][A-Za-z]{3,})\b", chunk):
        w = m.group(1).lower()
        if w in phonejudge.STOP:
            continue
        if vocab is not None and w in vocab:
            continue
        return True
    if not vocab:
        return False
    # Out of coverage AND in a class the base model's prior reads badly:
    # number words (zero occurrences in this voice's 151 minutes — every one
    # rendered slow and in the wrong accent), long words, and capitalised
    # names mid-sentence. Plain unseen words ("shoes", "sleeves") are not
    # hard — with a 2k-word transcript vocabulary that rule marked 17 of 18
    # chunks hard and doubled every job's run time for nothing.
    for t in toks:
        if t in vocab:
            continue
        if t in _NUM_ONES or t in _NUM_TENS or t in _NUM_SCALE or len(t) >= 9:
            return True
    return False


def _has_immediate_repeat(chunk: str) -> bool:
    """A phrase deliberately said twice in a row — "Two years. Two years!" —
    which the repetition penalty otherwise deletes outright: all four renders
    of battery 09 dropped the repeat at rp 1.4. Checked on normalized words so
    punctuation between the copies doesn't hide the pattern."""
    w = re.sub(r"[^a-z0-9' ]", " ", chunk.lower()).split()
    for n in (2, 3, 4):
        for i in range(len(w) - 2 * n + 1):
            if w[i:i + n] == w[i + n:i + 2 * n]:
                return True
    return False


def chunk_repetition_penalty(chunk: str) -> float:
    """Repetition penalty for a chunk. Uniform 1.4 — kept as a function
    because a per-chunk drop to 1.2 for repeated-syllable names ("Nano
    Banana") looked right when judged on isolated renders of the name and was
    clearly wrong once scored on whole scripts: 10.25 word errors per take
    against 1.4's 7.50 over four seeds, and a uniform-1.2 arm was worse still
    at 12.00 (2026-08-19, qa/sample_sweep.py + qa/rp_decide.ps1). The penalty
    protects ordinary articulation, and the name is better served by the
    reference clip and by hyphenating it in the script.
    """
    # 1.3 keeps a deliberate repeat alive while staying close to the 1.4
    # that protects ordinary articulation (1.2 globally measured worse).
    return 1.3 if _has_immediate_repeat(chunk) else 1.4


_asr = None
_asr_hard = None
_asr_configured = {}
_asr_lock = threading.Lock()

# "small" on CPU, deliberately. The verifier shares a machine with the
# synthesizer, and running CTranslate2 on the same GPU hard-hung the encode
# call mid-job (stack: transcribe.py:1400 encode, 18 minutes silent) while
# the SoVITS process held CUDA. CPU int8 cannot contend, and for counting
# word-level divergences in a 5-second chunk, small is sufficient — large-v3
# on GPU stays the judge for offline scoring, where nothing else owns CUDA.
ASR_MODEL = "small"

# Spelling differences the ear does not hear, so they must not decide which
# take wins. Mirrors qa/wer_score.py, which is what the offline QA uses.
_ASR_EQUIV = {
    "midjourney": "mid journey", "mid-journey": "mid journey",
    "i'm": "i am", "i'll": "i will", "it's": "it is", "that's": "that is",
    "alright": "all right",
    "ok": "okay",
    "let's": "let us", "don't": "do not", "doesn't": "does not",
    "you're": "you are", "we're": "we are", "there's": "there is",
    "here's": "here is", "what's": "what is", "can't": "cannot",
    "i've": "i have",
    # brand spellings of correct audio — ASR has no way to spell these, and
    # counting them as errors makes the verifier re-roll takes that were fine
    "treepo": "tripo", "tripoo": "tripo", "trippo": "tripo",
    "nanobanana": "nano banana", "meta-human": "metahuman",
    "mid-journey": "mid journey",
    "grog": "grok", "grock": "grok",
    "metateler": "metatailor", "metatailer": "metatailor", "metataylor": "metatailor",
    "lods": "l o d's", "lod": "l o d", "lod's": "l o d's",
    "vram": "v ram",
    "viewport": "view port",
    "eleventh": "11 th",
    "fps": "frames per second",
    # letter-spelled file formats (textnorm "F B X") vs whisper's "fbx"
    "fbx": "eff bee ex", "f b x": "eff bee ex",
    "obj": "o b j", "glb": "g l b", "gltf": "g l t f",
    "png": "p n g", "usdz": "u s d z",
    # units whisper writes as abbreviations
    "gigabytes": "gb", "gigabyte": "gb", "megabytes": "mb", "megabyte": "mb",
    "kilobytes": "kb", "kilobyte": "kb", "terabytes": "tb", "terabyte": "tb",
}


_NUM_ONES = {w: i for i, w in enumerate(
    "zero one two three four five six seven eight nine ten eleven twelve "
    "thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split())}
_NUM_TENS = {w: 10 * i for i, w in enumerate(
    "_ _ twenty thirty forty fifty sixty seventy eighty ninety".split()) if i > 1}
_NUM_SCALE = {"hundred": 100, "thousand": 1000, "million": 10 ** 6, "billion": 10 ** 9}


def _compose_numbers(toks: list[str]) -> list[str]:
    """Fold runs of number words into one digit token, the way whisper writes
    them: "twenty five thousand" -> "25000", "twenty nineteen" -> "2019",
    "nineteen ninety eight" -> "1998", "five million" / "5 million" ->
    "5000000". Without this every chunk with a number scored phantom errors
    ("thousand" vs "000") and burned its whole retry budget on a correct
    render (job 9e5267eec5c2, 2026-08-23).

    Grammar, not a plain sum: "four four" is two numbers, "twenty five" is
    one, "two hundred five thousand" is one, a tens/teen followed by a tens
    or teen is a year-style pair. A "|" token (punctuation in the source
    text) always ends a number, so "25,000, 10,000" stays two."""
    out, i = [], 0
    n = len(toks)

    def is_num(t):
        return t in _NUM_ONES or t in _NUM_TENS or t in _NUM_SCALE or t.isdigit()

    while i < n:
        t = toks[i]
        if not is_num(t):
            if t != "|":
                out.append(t)
            i += 1
            continue
        total = cur = 0
        last = None            # kind of the previous number word
        j = i
        while j < n:
            t = toks[j]
            if t.isdigit():
                if last is not None:
                    break
                cur = int(t)
                last = "digits"
            elif t in _NUM_ONES:
                v = _NUM_ONES[t]
                if last in (None, "hundred", "scale"):
                    cur += v
                    last = "ones"
                elif last in ("tens", "yeartens") and v < 10:
                    cur += v
                    last = "ones"
                elif last == "tens" and 10 <= v <= 19:
                    cur = cur * 100 + v            # "twenty nineteen"
                    last = "ones"
                else:
                    break
            elif t in _NUM_TENS:
                v = _NUM_TENS[t]
                if last in (None, "hundred", "scale"):
                    cur += v
                    last = "tens"
                elif (last == "tens" or (last == "ones" and 10 <= cur <= 19)) and cur < 100:
                    cur = cur * 100 + v            # "nineteen ninety", "forty eighty"
                    last = "yeartens"
                else:
                    break
            elif t == "oh" and last == "ones" and 10 <= cur <= 19:
                cur = cur * 100                    # "nineteen oh five"
                last = "yeartens"
            elif t == "hundred":
                if last in (None, "ones", "tens"):
                    cur = max(1, cur) * 100
                    last = "hundred"
                else:
                    break
            elif t in _NUM_SCALE and last != "scale":
                total += max(1, cur) * _NUM_SCALE[t]
                cur = 0
                last = "scale"
            else:
                break
            j += 1
        out.append(str(total + cur))
        i = j
    return out


_VOICE_ALIASES: dict[str, dict] = {}


def voice_aliases(vid: str) -> dict:
    """Extra ASR spellings that count as the script's word, for one voice.

    Returns {"words": {spelling: canonical}, "phrases": [(compiled, canonical)]}
    — the phrase list exists because the transcriber writes some names as two
    tokens ("flip book", "doppel cut") and a per-token map cannot reach those.

    Two sources, both per voice:
      * every respelling in qwen3.json ("Flova" -> "Flowva"), because the
        synthesizer is handed the respelling while the verifier still scores
        against the script. Without this a correctly-spoken brand name reads as
        an error on every seed and the chunk can never verify clean.
      * voices/<id>/asr_aliases.json, {script_word: [spellings]}, listing only
        spellings that mean the word was said RIGHT. Near-misses that sound
        wrong stay out, so the retry loop still re-rolls on them.

    Keys beginning with "_" are notes, not data.
    """
    vid = vid or (vlib.default_voice() or {}).get("id", "")
    if vid in _VOICE_ALIASES:
        return _VOICE_ALIASES[vid]
    words: dict[str, str] = {}
    phrases: list = []

    def add(canon: str, spelling: str) -> None:
        canon = re.sub(r"[^a-z0-9']", "", str(canon).lower())
        toks = re.sub(r"[^a-z0-9' ]", " ", str(spelling).lower()).split()
        if not canon or not toks:
            return
        if len(toks) == 1:
            if toks[0] != canon:
                words[toks[0]] = canon
        else:
            phrases.append((re.compile(r"\b" + r"\s+".join(re.escape(t) for t in toks) + r"\b"), canon))

    d = vlib.voice_dir(vid) if vid else None
    if d and d.is_dir():
        try:
            prof = d / "qwen3.json"
            if prof.exists():
                data = json.loads(prof.read_text(encoding="utf-8-sig"))
                for src, dst in (data.get("respell") or {}).items():
                    if str(src).startswith("_"):
                        continue
                    for spelling in {dst, str(dst).replace("-", " "), str(dst).replace("-", "")}:
                        add(src, spelling)
        except Exception as exc:
            print(f"[verify] respell aliases unreadable for {vid}: {exc}", flush=True)
        try:
            extra = d / "asr_aliases.json"
            if extra.exists():
                for canon, spellings in json.loads(extra.read_text(encoding="utf-8-sig")).items():
                    if str(canon).startswith("_") or not isinstance(spellings, list):
                        continue
                    for spelling in spellings:
                        add(canon, spelling)
        except Exception as exc:
            print(f"[verify] asr_aliases.json unreadable for {vid}: {exc}", flush=True)

    table = {"words": words, "phrases": phrases}
    _VOICE_ALIASES[vid] = table
    return table


def _asr_words(text: str, aliases: dict | None = None) -> list[str]:
    out = []
    text = text.lower()
    # Multi-token spellings first, while the words are still adjacent.
    for pattern, canon in (aliases or {}).get("phrases", ()):
        text = pattern.sub(canon, text)
    # whisper's own number spellings: "25,000" "1.2" "50%" "$5"
    # ("25 ,000" with a stray space is how whisper writes a number the
    # model read with a beat inside it)
    text = re.sub(r"(?<=\d)\s*,\s*(?=\d{3}\b)", "", text)
    text = re.sub(r"(?<=\d)\.(\d+)", lambda m: " point " + " ".join(m.group(1)), text)
    text = text.replace("%", " percent ")
    text = re.sub(r"\$\s*(\d+)", r"\1 dollars", text)
    text = re.sub(r"(\d)([a-z])", r"\1 \2", text)
    text = re.sub(r"[,.;:!?]", " | ", text)      # number boundaries
    single = (aliases or {}).get("words", {})
    for w in re.sub(r"[^a-z0-9'| ]", " ", text).split():
        w = single.get(w, w)
        out.extend(_ASR_EQUIV.get(w, w).split())
    return _compose_numbers(out)


def verification_asr_path(vid: str) -> Path | None:
    """A configured verifier must exist locally; never fall back or download."""
    if not vid or voice_engine(vid) != "qwen3":
        return None
    profile_path = vlib.voice_dir(vid) / "qwen3.json"
    profile = json.loads(profile_path.read_text(encoding="utf-8-sig")) if profile_path.exists() else {}
    name = (profile.get("verification") or {}).get("model")
    if not name:
        return None
    if not isinstance(name, str) or not re.fullmatch(r"[A-Za-z0-9_.-]+", name) or name in (".", ".."):
        raise ValueError("verification.model must be a local model directory name")
    model_path = WHISPER_ROOT / name
    if not all((model_path / file).is_file() for file in ("model.bin", "config.json", "tokenizer.json")):
        raise RuntimeError(f"Configured speech verifier is unavailable locally: {model_path}")
    return model_path


def transcribe_wav(path: Path, hard: bool = False, vid: str = "") -> str:
    """Transcribe a finished take. Loaded once and reused — the model costs
    seconds to load and milliseconds to run, so a per-call load would dominate
    the time budget it is meant to protect.

    Hard chunks (rare technical words) get "medium": small cannot tell
    'texel' from 'texture' or 'rig' from 'trick', so with it the boosted
    retry budget re-rolled blind — every render of a hard chunk scored the
    same and the garbled one shipped anyway. Medium is ~3x slower but only
    hard chunks ever pay it. Both stay on CPU (CUDA-side CTranslate2 hangs
    beside the synthesizer)."""
    global _asr, _asr_hard
    with _asr_lock:
        from faster_whisper import WhisperModel
        configured_path = verification_asr_path(vid)
        if configured_path is not None:
            key = str(configured_path.resolve())
            if key not in _asr_configured:
                _asr_configured[key] = WhisperModel(key, device="cpu", compute_type="int8",
                                                    cpu_threads=4, local_files_only=True)
            model = _asr_configured[key]
        elif hard:
            if _asr_hard is None:
                _asr_hard = WhisperModel("medium", device="cpu", compute_type="int8",
                                         download_root=str(WHISPER_ROOT))
            model = _asr_hard
        else:
            if _asr is None:
                _asr = WhisperModel(ASR_MODEL, device="cpu", compute_type="int8",
                                    download_root=str(WHISPER_ROOT))
            model = _asr
        # Greedy on purpose. Beam search lets the language model repair
        # mangled audio into the word it was supposed to be — "FPX" became
        # "FBX" and "I am done to export" became "I'm going to export" on
        # job 0714adc2da98, so a take that gave the clone away scored clean
        # and shipped. VAD is off: it was dropping short letter-name tokens
        # (F, B, X) at comma beats.
        segs, _info = model.transcribe(str(path), language="en", beam_size=1,
                                       condition_on_previous_text=False,
                                       vad_filter=False,
                                       word_timestamps=True)
        text, probs = [], []
        for x in segs:
            text.append(x.text.strip())
            probs.extend(w.probability for w in (x.words or []))
        return " ".join(text), probs


# A word the transcriber is unsure of is a word the LISTENER cannot make out.
# This is the metric that sees what word-error rate structurally cannot: the
# language model REPAIRS mangled audio, so a garbled word still transcribes
# correctly and scores zero errors — every take shipped today had ~1 such word
# ("effects" 0.09, "score" 0.22, "Blender" 0.35, "Grok" 0.49) while the take
# scored word-perfect. Calibrated on this verifier's own model and settings
# over 319 words: median confidence 0.968, and 0.40 isolates ~1 word per take,
# which matches the observed rate of genuinely unintelligible words. Higher
# thresholds (0.5-0.6) flag 2-4 per take and would burn the retry budget on
# words that are fine.
UNCLEAR_PROB = 0.40


def unclear_count(probs: list[float]) -> int:
    return sum(1 for p in probs if p < UNCLEAR_PROB)


_SPOKEN_FORMS = {
    # Contractions written without the apostrophe. The apostrophe spellings are
    # already in _ASR_EQUIV; these are the ones a script actually contains, and
    # without them the verifier scored a correct read as a substitution:
    # "dont" heard as "do not" counted 2 errors, so the chunk re-rolled until
    # its whole budget was gone and then kept a take with the same "defect".
    # Measured on backend.log over 144 takes: lets->let us (19), dont->do not
    # (8) and the letter-digit split (13) were the three most frequent scored
    # defects in the log, and 29 chunks spent the full 120s budget.
    "dont": "do not", "doesnt": "does not", "didnt": "did not",
    "isnt": "is not", "arent": "are not", "wasnt": "was not",
    "werent": "were not", "havent": "have not", "hasnt": "has not",
    "hadnt": "had not", "wouldnt": "would not", "couldnt": "could not",
    "shouldnt": "should not", "mustnt": "must not", "aint": "is not",
    "youre": "you are", "theyre": "they are", "thats": "that is",
    "whats": "what is", "theres": "there is", "heres": "here is",
    "wheres": "where is", "whos": "who is", "hows": "how is",
    "ive": "i have", "youve": "you have", "weve": "we have",
    "theyve": "they have", "youll": "you will", "theyll": "they will",
    "itll": "it will", "wholl": "who will",
    "wouldve": "would have", "couldve": "could have", "shouldve": "should have",
    # Ambiguous: also ordinary words ("its" the possessive, "were" the past
    # tense, "lets" the verb). Expanding BOTH sides through the same table is
    # what makes them safe - the two spellings collapse to one key either way,
    # so neither reading is ever scored against the other. They are not
    # distinguishable by ear in the first place, which is the whole point.
    "its": "it is", "lets": "let us", "were": "we are", "cant": "cannot",
    "wont": "will not", "hes": "he is", "shes": "she is", "im": "i am",
    "id": "i would", "ill": "i will", "hed": "he would", "shed": "she would",
    "wed": "we would", "youd": "you would", "theyd": "they would",
}


def _reading_key(tokens: list[str]) -> str:
    """One spelling for every way a span of words can legitimately be said.

    Contractions are expanded, then everything is joined with the spaces and
    punctuation removed. Joining is what forgives a compound the transcriber
    split and the script did not (bedsheet / "bed sheet", viewport / "view
    port") and the letter-digit boundary whisper always writes as two tokens
    (hyper3 / "hyper 3"). None of these is audible, so none of them is worth a
    re-roll - and a re-roll could never fix them anyway, because the model is
    already saying the right thing.

    Real substitutions still differ: meshes/measures, work/walk, refine/define.
    """
    out = []
    for t in tokens:
        t = t.strip("|")
        if t:
            out.append(_SPOKEN_FORMS.get(t, t))
    return re.sub(r"[^a-z0-9]", "", " ".join(out))


def take_error_count(path: Path, script: str, hard: bool = False,
                     detail: bool = False, vid: str = ""):
    """(words heard wrong, words too unclear to identify).

    Greedy decoding on purpose: a beam search lets the language model repair
    mangled audio into the word it was supposed to be, which is exactly the
    defect being measured. The second number catches what survives even greedy
    decoding's repair — see UNCLEAR_PROB.

    With detail=True a third value names the defects — "shirt->short",
    "?grok" — so the retry loop can recognise a word that renders the same
    way on every seed and stop spending attempts on it.
    """
    import difflib
    try:
        heard, probs = transcribe_wav(path, hard=hard, vid=vid)
    except Exception as exc:
        raise RuntimeError(f"Speech verification failed; take was not verified: {exc}") from exc
    unclear = unclear_count(probs)
    aliases = voice_aliases(vid)
    a, b = _asr_words(script, aliases), _asr_words(heard, aliases)
    what = []
    if not a:
        return (0, unclear, ()) if detail else (0, unclear)
    sm = difflib.SequenceMatcher(a=a, b=b)
    errors = 0
    for op, i1, i2, j1, j2 in sm.get_opcodes():
        if op != "equal" and _reading_key(a[i1:i2]) == _reading_key(b[j1:j2]):
            # Same words, spelled differently by the transcriber. Not a defect,
            # and re-rolling on it can only reproduce it.
            continue
        if op == "replace":
            errors += max(i2 - i1, j2 - j1)
            what.append(" ".join(a[i1:i2]) + "->" + " ".join(b[j1:j2]))
        elif op == "delete":
            # ASR collapses deliberate immediate repeats; a deletion equal to
            # its script neighbour is the transcriber's artifact, not the
            # model's — re-rolling on it wastes the whole retry budget on a
            # chunk that was already right.
            span = a[i1:i2]
            if a[i2:i2 + len(span)] == span or a[max(0, i1 - len(span)):i1] == span:
                continue
            errors += i2 - i1
            what.append(" ".join(a[i1:i2]) + "->")
        elif op == "insert":
            errors += j2 - j1
            what.append("->" + " ".join(b[j1:j2]))
    if detail:
        # Unclear words by name too, from the transcript's own tokens.
        toks = heard.split()
        if len(toks) == len(probs):
            what.extend("?" + re.sub(r"[^a-z0-9']", "", t.lower())
                        for t, pr in zip(toks, probs) if pr < UNCLEAR_PROB)
        return errors, unclear, tuple(what)
    return errors, unclear


_g2p: G2P | None = None
_g2p_failed = False
_g2p_lock = threading.Lock()


def chunk_phones(chunk: str) -> list[tuple[str, list[str]]] | None:
    """The phones the synthesizer is given for this chunk, per word, from
    GPT-SoVITS's own frontend (g2p_server.py in the SoVITS runtime). None
    when that frontend cannot be started — the judge is then skipped and the
    job proceeds on the word-level verifier alone."""
    global _g2p, _g2p_failed
    if _g2p_failed:
        return None
    with _g2p_lock:
        if _g2p is None:
            try:
                _g2p = G2P()
            except Exception as exc:
                print(f"[judge] g2p frontend unavailable, phoneme judge off: {exc}", flush=True)
                _g2p_failed = True
                return None
    try:
        return _g2p(chunk)
    except Exception as exc:
        print(f"[judge] g2p failed for a chunk, judge skipped: {exc}", flush=True)
        return None


def judge_chunk(audio: np.ndarray, sr: int, chunk: str, vid: str) -> tuple[int, str]:
    """(mispronounced content words, description) from the phoneme judge —
    see phonejudge.py. Fail-open: any error counts as zero so a judge outage
    can never block generation."""
    if voice_engine(vid) != "gptsovits":
        return 0, ""            # phones are only known for the SoVITS frontend
    try:
        words = chunk_phones(chunk)
        if not words:
            return 0, ""
        vdir = vlib.voice_dir(vid or (vlib.default_voice() or {}).get("id", ""))
        prior = phonejudge.load_prior(vdir)
        res = phonejudge.judge(audio, sr, words, prior)
        bad = phonejudge.bad_words(res)
        return len(bad), ("; ".join(f"{b['word']} {b['expected']}->{b['heard']} {b['accent']}".strip()
                                    for b in bad) if bad else "")
    except Exception as exc:
        print(f"[judge] skipped: {exc}", flush=True)
        return 0, ""


# The speaker's articulation rate — words per VOICED second, pauses
# excluded, the statistic that tracks what a listener calls rushed or
# dragging (words-per-wall-second hides it behind the pauses). Measured with
# this file's own speech_seconds() over 250 of the voice's training clips
# (2026-08-23): p10 2.92, p25 3.24, p50 3.68, p75 4.07, p90 4.51. The band is
# roughly p20-p80; a chunk outside it is re-rolled once or twice, and if
# every render lands outside (number words render slow on every seed) the
# kept one is WSOLA-stretched to the band edge — pitch and consonants intact,
# unlike the engine's own speed_factor.
# Re-measured 2026-08-28 over 400 clips (qa/calibrate_natural.py): p5 2.79,
# p10 2.93, p50 3.55, p75 3.90, p90 4.31, p95 4.55. The old p20-p80 band
# ([3.10, 4.20]) left 26% of the speaker's OWN delivery "out of band", so a
# quarter of every take was WSOLA-stretched toward a pace he does not
# actually hold — the stretch smears formants and is itself audible. The band
# is now his p10-p90: wide enough that normal delivery is left alone, tight
# enough that a genuinely rushed or dragging chunk is still pulled back.
ARTIC_TARGET = 3.60
ARTIC_OK = 0.70            # band = target +- this  -> [2.90, 4.30]
STRETCH_MAX = 1.20         # slow down a rushed chunk by at most 20%
STRETCH_MIN = 0.85         # speed up a dragging chunk by at most 15%




# How long one chunk's re-rolls may run before the best take so far is kept.
# The retry loop was written against an engine that renders a chunk in ~5 s, so
# its budget cost seconds; Qwen3 takes ~12-25 s per take (longer when the card
# is shared with Unreal). 45 s often expired during try-0 ASR/identity before
# any re-roll started (2026-09-06 probe 792ae7cfcff9: Flova->flora / Shamik->
# shamick, "best of 1"). 120 s fits try-0 scoring plus at least one full
# Qwen3 re-render on a busy 4080.
CHUNK_RETRY_SECONDS = 120.0

# How long a whole job may spend on re-rolls, across all chunks. Past this the
# remaining chunks are still rendered and returned — only the optional re-rolls
# stop — so a long script degrades to "one take per sentence" instead of
# blowing through the caller's timeout and returning nothing at all.
# Raised with CHUNK_RETRY_SECONDS so a 2-3 chunk brand-heavy open can still
# spend its per-chunk budget (was 240, which is only 2x the old 45s cap).
JOB_RETRY_SECONDS = 360.0


# Word-separation limits, in seconds, calibrated against the speaker's real
# CTC word gaps (p1 20ms, p50 60ms) — see separate_stacked_words.
STACK_GAP_S = 0.020        # only a gap at/below his p1 counts as stacked
STACK_PAD_S = 0.045        # separate to his low-normal gap, not past his median


def separate_stacked_words(x: np.ndarray, sr: int, chunk: str, vid: str) -> np.ndarray:
    """Insert a short pause where CTC says two words are stacked.

    SoVITS still emits 10-40ms dips between words even on a single-sentence
    cut0 (short-test 0847df9b8183, median 40ms). Retrying helps fusion but
    the model often never opens a real gap; a room-tone insert at the CTC
    boundary separates them without clipping either word. Overlap (negative
    gap) is left to the retry loop — splicing there would cut a tail.

    Calibrated 2026-08-28 against the speaker's own recordings, measured on
    this same CTC path over 1473 word boundaries: his real gaps run p1 20ms,
    p10 40ms, p50 60ms, p90 160ms, and 0.0% of them are negative. The old
    rule (pad anything under 55ms up to 70ms) therefore fired on 29.4% of his
    REAL word boundaries — 5.4 inserts in 99% of his own clips. The "10-40ms
    dip" it was written to remove is not an engine artefact at all; it is how
    this speaker joins words, and padding it out is what turned connected
    narration into over-separated, word-by-word delivery. The trigger now
    sits below his p1, where only 0.3% of real boundaries live, and the pad
    lands at his own low-normal gap instead of above his median.
    """
    if x.size == 0 or voice_engine(vid) != "gptsovits":
        return x
    try:
        words = chunk_phones(chunk)
        if not words:
            return x
        vdir = vlib.voice_dir(vid or (vlib.default_voice() or {}).get("id", ""))
        res = phonejudge.judge(x, sr, words, phonejudge.load_prior(vdir))
    except Exception:
        return x
    inserts = []
    for i in range(len(res) - 1):
        a, b = res[i], res[i + 1]
        if a["end"] is None or b["start"] is None:
            continue
        gap = b["start"] - a["end"]
        if gap < -0.02 or gap >= STACK_GAP_S:
            continue
        need = int(sr * (STACK_PAD_S - max(gap, 0.0)))
        if need < int(sr * 0.015):
            continue
        at = int(round(((a["end"] + b["start"]) / 2.0) * sr))
        at = max(1, min(len(x) - 1, at))
        inserts.append((at, need))
    if not inserts:
        return x
    out, cursor = [], 0
    for at, need in sorted(inserts):
        out.append(x[cursor:at])
        out.append(_room_fill(x, sr, need))
        cursor = at
    out.append(x[cursor:])
    return np.concatenate(out).astype(np.float32)


# Fusion thresholds, set at the ~p97 tail of the speaker's OWN speech
# (measured 2026-08-28 over 400 training clips, qa/calibrate_natural.py).
# The previous constants (duty>0.80, median pause<50ms, longest run>2.2s) sat
# at or below his MEDIAN — real duty p50 0.789, real median pause 35ms, real
# longest run p85 2.2s — so 85% of his genuine recordings scored as "fused",
# and every generated take scored 1-3 no matter how clean it was. A detector
# that fires on the target voice cannot rank candidates: it burned the retry
# budget on an unreachable score and, where it did vary between takes, it
# preferred whichever render had the LOWEST duty and LONGEST gaps — the
# choppy, over-separated delivery the listener calls unnatural.
FUSED_DUTY = 0.93          # real p97 0.924 — connected speech alone is not a defect
FUSED_PAUSE_MS = 14.0      # real per-clip median pause p3; p50 is 35ms
FUSED_RUN_S = 3.2          # real p97 3.17s — a long fluent clause is not a defect


def fused_speech_count(x: np.ndarray, sr: int) -> int:
    """Defects a listener hears as overlapping / unfinished words.

    Phone-level CTC cannot see two words occupying the same time, and
    whisper's LM repairs clipped endings, so job 3145774d22ec shipped
    garbled_sum 0 with median interior pause 40ms and duty up to 0.97.
    Count energy-envelope fusion so the retry loop can re-roll it.

    Thresholds are calibrated against the speaker's real speech (see above):
    each one has to sit outside what he actually does, or the score is
    measuring his voice rather than the engine's mistakes. Genuine stacking
    is high duty AND collapsed gaps at once, so duty is only counted when the
    gaps agree — on its own it is just a fluent sentence.
    """
    if x.size < sr // 2:
        return 0
    hop = max(1, int(sr * 0.01))
    n = len(x) // hop
    if n < 8:
        return 0
    frames = np.abs(x[:n * hop]).reshape(n, hop).max(axis=1)
    peak = float(frames.max()) + 1e-12
    db = 20 * np.log10(frames / peak + 1e-12)
    speech = db > -35.0
    duty = float(speech.mean())
    pauses = []
    runs = []
    i = 0
    while i < n:
        flag = bool(speech[i])
        j = i + 1
        while j < n and bool(speech[j]) == flag:
            j += 1
        dur = (j - i) * hop / sr
        if flag:
            runs.append(dur)
        elif i > 0 and j < n:
            pauses.append(dur * 1000.0)
        i = j
    med_pause = float(np.median(pauses)) if pauses else None
    gaps_collapsed = med_pause is not None and med_pause < FUSED_PAUSE_MS

    n_bad = 0
    # Duty alone is fluency, not fusion — only count it when the gaps have
    # collapsed too, which is what two words sharing the same time looks like.
    if duty > FUSED_DUTY and gaps_collapsed:
        n_bad += 1
    if gaps_collapsed and len(pauses) >= 2:
        n_bad += 1
    if runs and max(runs) > FUSED_RUN_S:
        n_bad += 1
    return n_bad


def articulation_rate(x: np.ndarray, sr: int, words: int) -> float:
    return words / speech_seconds(x, sr) if words else ARTIC_TARGET


def normalize_pace(x: np.ndarray, sr: int, words: int) -> tuple[np.ndarray, float]:
    """Bring an out-of-band chunk to the edge of the speaker's band.
    Returns (audio, ratio applied; 1.0 = untouched)."""
    rate = articulation_rate(x, sr, words)
    lo, hi = ARTIC_TARGET - ARTIC_OK, ARTIC_TARGET + ARTIC_OK
    if rate > hi:
        ratio = min(STRETCH_MAX, rate / (hi - 0.15))
    elif rate < lo:
        ratio = max(STRETCH_MIN, rate / (lo + 0.15))
    else:
        return x, 1.0
    return wsola_stretch(x, sr, ratio), round(ratio, 3)


def qwen_delivery_settings(voice: str, engine: str) -> tuple[dict, str | None]:
    """Per-voice opt-in; other engines retain their existing delivery rules."""
    if engine != "qwen3":
        return {}, None
    try:
        path = vlib.voice_dir(voice) / "qwen3.json"
        profile = json.loads(path.read_text(encoding="utf-8-sig")) if path.exists() else {}
        delivery = profile.get("delivery") or {}
        settings = {
            "target_words_per_second": float(delivery.get("target_words_per_second", 0)),
            "tolerance": float(delivery.get("tolerance", 0.35)),
            "pause_ms": float(delivery.get("pause_ms", 0)),
            "max_utterance_words": float(delivery.get("max_utterance_words", 0)),
        }
        if not all(math.isfinite(v) for v in settings.values()):
            raise ValueError("delivery settings must be finite")
        return {k: max(0.0, v) for k, v in settings.items()}, None
    except Exception as exc:
        return {}, f"Qwen delivery settings could not be applied: {exc}"


def normalize_qwen_pace(x: np.ndarray, sr: int, words: int, delivery: dict) -> tuple[np.ndarray, float]:
    """Slow only unusually fast reads, by at most 20 percent in duration."""
    target = delivery.get("target_words_per_second", 0)
    if target <= 0 or words <= 0:
        return x, 1.0
    rate = words / max(speech_seconds(x, sr), 1e-6)
    if rate <= target + delivery.get("tolerance", 0.35) + 1e-9:
        return x, 1.0
    ratio = min(1.20, rate / target)
    return wsola_stretch(x, sr, ratio), round(ratio, 3)


def qwen_sentence_pause(target_ms: float, requested_ms: float, text: str, delivery: dict) -> float:
    floor = delivery.get("pause_ms", 0)
    if floor > 0 and re.search(r"[.!?][\"')\]]*\s*$", text):
        return max(target_ms, requested_ms, floor)
    return target_ms


def _content_words(chunk: str) -> set:
    """Script tokens the listener notices disappearing: names and content words."""
    named = {m.group(0).lower() for m in re.finditer(r"\b[A-Z][A-Za-z]{2,}\b", chunk)}
    out = set()
    for w in re.findall(r"[A-Za-z][A-Za-z']*", chunk):
        wl = w.lower().strip("'")
        if not wl or wl in phonejudge.STOP:
            continue
        if wl in named or len(wl) >= 4:
            out.add(wl)
    return out


def _map_unclear_to_script(tok: str, content: set) -> str | None:
    tok = re.sub(r"[^a-z0-9']", "", (tok or "").lower())
    if not tok or not content:
        return None
    if tok in content:
        return tok
    import difflib
    best, score = None, 0.0
    for w in content:
        r = difflib.SequenceMatcher(None, w, tok).ratio()
        if r > score:
            best, score = w, r
    return best if score >= 0.50 else None


def _content_defects(what: tuple, chunk: str) -> set:
    """Script content words / names substituted, deleted, or only heard as ?unclear.

    Job d94443c19f8b kept flova->flowert after 6 rolls because "?flowert" was
    skipped by _defect_words and the retry loop ranked raw error count, so a
    take that still dropped the name could beat one that dropped filler.
    """
    content = _content_words(chunk)
    bad = set()
    for d in what:
        if d.startswith("?"):
            hit = _map_unclear_to_script(d[1:], content)
            if hit:
                bad.add(hit)
            continue
        left, _, right = d.partition("->")
        right_ws = set(right.strip().split())
        for w in left.strip().split():
            if w in content and w not in right_ws:
                bad.add(w)
    return bad


def _defect_words(what: tuple, chunk: str = "") -> set:
    """Script words named in a take_error_count detail tuple.

    "?w" unclear markers are whisper's guess; map them back onto a content
    word when they are a mangled name (Flova -> ?flowert) so the retry loop
    does not treat a dropped name as 'only unclear' and stop.
    """
    out = set()
    content = _content_words(chunk) if chunk else set()
    for d in what:
        if d.startswith("?"):
            hit = _map_unclear_to_script(d[1:], content)
            if hit:
                out.add(hit)
            continue
        out.update(d.split("->", 1)[0].split())
    return out


_QUIRK_PAIRS = {frozenset({"shirt", "short"})}


def _speaker_quirk(what: tuple, chunk: str = "") -> bool:
    """True when every named defect is a known accent pair or a function-word
    unclear marker. Content-word and name substitutions/deletions are never
    "the voice" — shirt->short is, flova->flowvai (ratio 0.83) is not.
    """
    import difflib
    if not what:
        return True
    if chunk and _content_defects(what, chunk):
        return False
    for d in what:
        if d.startswith("?"):
            continue
        if "->" not in d:
            return False
        a, b = d.split("->", 1)
        a, b = a.strip(), b.strip()
        if not a or not b:
            return False
        if frozenset({a, b}) in _QUIRK_PAIRS:
            continue
        if difflib.SequenceMatcher(None, a, b).ratio() < 0.55:
            return False
    return True


def build_take(job, req, chunks, job_dir, seed, write_chunks):
    """Synthesize one complete take; returns (audio, samplerate, errors).

    `errors` is the sum of the kept chunks' verified error counts — each
    scored with the tier that chunk needs (medium for hard chunks) — or None
    when verification was off (chunk_retries 0). Candidate selection reuses
    this instead of re-transcribing the joined take, which used the base tier
    for everything and double-penalized brand words the medium tier had
    already verified.

    Split out of run_job so a job can build several and keep the best — see
    GenerateRequest.candidates. Only the first pass writes the per-chunk files
    and drives the progress counter, because those feed the streaming preview
    and must not rewind when an alternate take starts.
    """
    import soundfile as sf
    if seed is not None:
        # Only covers this process's own randomness (the sampled pause
        # lengths). The acoustic model runs in the SoVITS service, so its
        # seed has to travel in the request — see gen_chunk_pro.
        import torch
        torch.manual_seed(seed)
        random.seed(seed)
        np.random.seed(seed)
    gen = gen_chunk_pro
    pieces, sr = [], None
    take_errors = 0
    all_scored = True
    take_words = 0
    t_start = time.time()
    base_retries = max(0, min(4, int(req.chunk_retries or 0)))
    chunk_engine = voice_engine(req.voice)
    delivery, delivery_warning = qwen_delivery_settings(req.voice, chunk_engine)
    native_qwen_pace = chunk_engine == "qwen3" and delivery.get("target_words_per_second", 0) <= 0
    require_word_match = qwen_requires_verified_match(req.voice)
    qualified_voice = bool((vlib.read(req.voice) or {}).get('quality_gate_version'))
    learned_quality = None
    if qualified_voice:
        if not (vlib.read(req.voice) or {}).get('ready'):
            raise RuntimeError('This voice has not passed validation')
        learned_quality = json.loads((vlib.voice_dir(req.voice) / 'calibration.json').read_text())
        base_retries = max(2, base_retries)
    if delivery_warning:
        job.setdefault("processing_warnings", []).append(delivery_warning)
        print(f"[delivery] {delivery_warning}", flush=True)
    if native_qwen_pace:
        # Native delivery keeps the model's own pauses. A requested pause is
        # only a minimum at a seam, not a random multiplier of that minimum.
        job["gaps_ms"] = [
            qwen_sentence_pause(req.pause_ms, req.pause_ms, chunks[i], delivery)
            for i in range(max(0, len(chunks) - 1))
        ]
    elif chunk_engine == "qwen3" and delivery.get("pause_ms", 0) > 0:
        sampled_gaps = job.get("gaps_ms") or []
        job["gaps_ms"] = [
            qwen_sentence_pause(sampled_gaps[i] if i < len(sampled_gaps) else req.pause_ms,
                                req.pause_ms, chunks[i], delivery)
            for i in range(max(0, len(chunks) - 1))
        ]
    if job.get("forced_gaps_ms"):
        # A written [P x] is exact: no sentence floor or delivery rule moves it.
        job["gaps_ms"] = script_pauses.apply_forced_gaps(
            job["gaps_ms"], job["forced_gaps_ms"], max(0, len(chunks) - 1), req.pause_ms)
    job_retry_deadline = t_start + JOB_RETRY_SECONDS
    job["phase"] = "generating"
    job["chunks_rendered"] = job.get("chunks_rendered") or 0
    # The worker serializes different sentences. Render and verify each one
    # before requesting another, so progress, cancellation and retry budgets
    # apply between GPU calls instead of after a speculative group of four.
    for i, chunk in enumerate(chunks):
        if job.get("cancelled"):
            return None, None, None, None
        job["active_chunk"] = i
        job["attempt"] = 0
        job["phase"] = "generating"
        t0 = time.time()
        hard_chunk = chunk_is_hard(chunk, req.voice)
        # Rare-word chunks get two extra attempts: their failures are the
        # stubborn residual class, and the extra budget is spent only where
        # that class can occur.
        retries = min(6, base_retries + 3) if (base_retries and hard_chunk) \
            else base_retries
        n_words = max(1, len(chunk.split()))

        def render(attempt_seed):
            audio, rsr = gen(chunk, req, attempt_seed)
            if chunk_engine == "qwen3":
                # Qwen3 paces its own pauses and never emits the drone / fused
                # words the repairs below were written for; the gap squeeze in
                # particular clipped its natural sentence breaths.
                return trim_silence(audio, rsr, floor_db=-60.0, keep_ms=240), rsr
            audio = strip_drone(audio, rsr)
            audio = compress_internal_gaps(
                audio, rsr, keep_longest=internal_sentence_count(chunk))
            # Sentence boundaries merge_short packed into this chunk get no
            # inter-chunk gap, so they render at comma length; pad them up to
            # a real sentence pause before the edges are trimmed.
            audio = expand_internal_sentence_pauses(audio, rsr, chunk, req.pause_ms)
            audio = trim_silence(audio, rsr)
            audio = separate_stacked_words(audio, rsr, chunk, req.voice)
            return audio, rsr

        # Re-roll budgets for the two soft signals. Pace re-rolls rarely help
        # (the rate follows the reference clip). The phoneme judge has a
        # measured ~13% false-flag rate on the speaker's own recordings, but
        # that only forbids stealing from ASR-defect retries — the if-branch
        # already owns those. Garbled-only chunks (clean ASR, muddy take)
        # use the full chunk_retries budget so a garbled word that
        # transcribes correctly keeps re-rolling. Hard chunks still get one
        # extra pace roll — that is where number words and rare names
        # garble differently on every seed.
        # Qwen3 reads some short lines far faster than the speaker does (a closing
        # line measured 6.4 w/s against his 3.84). Re-rolling picks a better take;
        # WSOLA-stretching the take instead is what smeared it into sounding drunk,
        # so selection is on and the post-hoc stretch stays off.
        PACE_ONLY_RETRIES = 2 if hard_chunk else 1
        JUDGE_ONLY_RETRIES = retries

        def chunk_score(a, a_sr, attempt_no):
            import soundfile as _sf
            probe = job_dir / f"probe_{i:03d}.wav"
            _sf.write(probe, a, a_sr)
            errors, unclear, what = take_error_count(probe, chunk, hard=hard_chunk, detail=True,
                                                     vid=req.voice)
            garbled, why = (0, '') if learned_quality else judge_chunk(a, a_sr, chunk, req.voice)
            fused = 0 if learned_quality else fused_speech_count(a, a_sr)
            if fused:
                garbled += fused
                why = (why + "; " if why else "") + f"fused:{fused}"
            rate = articulation_rate(a, a_sr, n_words)
            # Keep natural slow phrasing, but still re-roll rushed reads.
            pace_dev = rushed_pace_deviation(rate, ARTIC_TARGET, native=native_qwen_pace)
            ident = 1.0
            ident_pen = 0.0
            try:
                ident = identity.score(a, a_sr, req.voice, strict=qualified_voice)
                ident_pen = round(1.0 - ident, 4)
            except Exception:
                if qualified_voice:
                    raise
                pass
            if learned_quality:
                from clone_quality import acoustic, assess
                measured = acoustic(probe, chunk)
                measured.update(word_errors=errors, unclear_fraction=unclear/max(1,n_words), speaker_similarity=ident)
                issues = assess(measured, learned_quality)
                garbled += len(issues)
                why = ', '.join(issues)
            content_miss = len(_content_defects(what, chunk))
            print(f"[verify] chunk {i} try {attempt_no}: errors {errors} garbled {garbled} "
                  f"unclear {unclear} content {content_miss} artic {rate:.2f} ident {ident:.3f}"
                  + (f"  [{'; '.join(what)}]" if what else "")
                  + (f"  content:{sorted(content_miss and _content_defects(what, chunk))}" if content_miss else "")
                  + (f"  judge: {why}" if why else ""), flush=True)
            return content_miss, errors, garbled, unclear, pace_dev, ident_pen, why, what

        audio, sr = render(seed)
        job["chunks_rendered"] = max(int(job.get("chunks_rendered") or 0), i + 1)
        if base_retries:
            job["phase"] = "verifying"
        stretch_ratio = 1.0
        if retries and time.time() > job_retry_deadline and i:
            # Stop optional re-rolls, but still verify every first take.
            if not job.get("retry_budget_spent"):
                job["retry_budget_spent"] = True
                print(f"[verify] job re-roll budget spent at chunk {i}; "
                      f"remaining chunks render once each", flush=True)
            retries = 0
        if base_retries:
            content_miss, errors, garbled, unclear, pace_dev, ident_pen, why, what = chunk_score(audio, sr, 0)
            # Clock the re-roll window after try-0 scoring. Whisper + identity
            # on a busy card can burn 20-40 s; starting earlier made Qwen3
            # expire with "best of 1" before any alternate take ran.
            retry_deadline = min(time.time() + CHUNK_RETRY_SECONDS, job_retry_deadline)
            attempt = pace_attempts = judge_attempts = 0
            seen_defects = [what]
            # Re-roll for an unintelligible or mispronounced word as readily
            # as for a wrong one. A garbled word transcribes CORRECTLY (the LM
            # repairs it) and so scored zero errors — the listener still
            # cannot make it out. The phoneme judge is what sees those.
            # Content-word / name substitutions keep the extra budget even
            # after the usual 3-seed "that's the voice" stop: Flova->flowert
            # is not shirt->short.
            budget = retries
            if content_miss and retries:
                budget = max(budget, min(8, (retries or 3) + 3))
            while attempt < budget:
                # A correct transcript with only low-confidence word markers
                # can be the verifier's uncertainty about a name (for example
                # "World Gen"), not a misread. Unchecked voices keep one alternate;
                # word-matched voices retain their bounded retry budget.
                # Actual substitutions, omissions and garbled audio still use
                # the requested retry budget.
                if (not require_word_match and attempt >= 1 and errors == 0 and garbled == 0
                        and all(d.startswith("?") for d in what)):
                    print(f"[verify] chunk {i}: transcript matches; "
                          "keeping best after one alternate read", flush=True)
                    break
                if errors > 0 or unclear > 0 or content_miss > 0:
                    # A word that comes out the same way on three seeds is
                    # the voice, not the dice: "shirt" -> "short" (the
                    # speaker's own ER vowel), "Grok" always low-confidence
                    # to whisper. Rolling on burned the whole budget on every
                    # chunk containing one (job 38d6497a2eb7: 4/4 retries on
                    # chunks 9-11 for nothing). Unrelated substitutions
                    # ("going" -> "done") are not the voice — keep rolling.
                    stubborn = set.intersection(*[_defect_words(d, chunk) for d in seen_defects]) \
                        if not require_word_match and len(seen_defects) >= 3 and all(_speaker_quirk(d, chunk) for d in seen_defects) \
                        else set()
                    if stubborn:
                        # Only those words are the voice. A chunk that also
                        # has a phoneme-judge garble (ASR transcribed it
                        # "correctly") still needs the rest of the budget --
                        # returning here shipped muddy words next to "shirt".
                        other = _defect_words(what, chunk) - stubborn
                        if not other and garbled <= 0 and content_miss <= 0:
                            print(f"[verify] chunk {i}: {sorted(stubborn)} wrong on every render, accepting it", flush=True)
                            break
                    elif (not require_word_match and len(seen_defects) >= 3 and garbled <= 0 and errors <= 0
                          and content_miss <= 0
                          and all(_speaker_quirk(d, chunk) for d in seen_defects)):
                        # Whisper-unclear that never clears is this speaker's
                        # accent (job 3145774d22ec burned 6 rerolls on 49/59
                        # chunks, garbled_sum 0, still shipped fused words).
                        print(f"[verify] chunk {i}: persistent whisper-unclear, accepting it", flush=True)
                        break
                    if content_miss:
                        budget = max(budget, min(8, (retries or 3) + 3))
                elif garbled > 0 and judge_attempts < JUDGE_ONLY_RETRIES:
                    judge_attempts += 1
                elif pace_dev > ARTIC_OK and pace_attempts < PACE_ONLY_RETRIES:
                    pace_attempts += 1
                else:
                    break
                if job.get("cancelled"):
                    return None, None, None, None
                if time.time() > retry_deadline:
                    print(f"[verify] chunk {i}: {CHUNK_RETRY_SECONDS:.0f}s of re-rolls spent, "
                          f"keeping the best of {attempt + 1}", flush=True)
                    break
                attempt += 1
                # Different seed per attempt or the engine re-renders the very
                # same audio. Derived, not random, so explicit seeds stay
                # reproducible.
                aseed = (seed + 1000 * attempt) if seed is not None \
                    else random.randrange(1, 2**31 - 1)
                job.update(phase="generating", attempt=attempt)
                cand_audio, cand_sr = render(aseed)
                job["phase"] = "verifying"
                cand = chunk_score(cand_audio, cand_sr, attempt)
                seen_defects.append(cand[7])
                # Fewest missing content words/names, then fewest wrong words,
                # then mispronounced, then unintelligible, then pace, then timbre.
                if cand[:6] < (content_miss, errors, garbled, unclear, pace_dev, ident_pen):
                    audio, sr = cand_audio, cand_sr
                    content_miss, errors, garbled, unclear, pace_dev, ident_pen, why, what = cand
            if why:
                print(f"[judge] chunk {i} kept with: {why}", flush=True)
            job.setdefault("chunk_rerolls", []).append(attempt)
            job.setdefault("chunk_unclear", []).append(unclear)
            job.setdefault("chunk_garbled", []).append(garbled)
            job.setdefault("chunk_errors", []).append(errors)
            job.setdefault("chunk_content", []).append(content_miss)
            take_errors += errors + unclear + garbled + content_miss
        else:
            all_scored = False
        # Whatever survived selection, its pace must sit in the speaker's
        # band: the listener hears a 2.3 w/s number sentence beside a 4.7
        # w/s one as two different people.
        if chunk_engine == "qwen3":
            audio, stretch_ratio = normalize_qwen_pace(audio, sr, n_words, delivery)
        else:
            audio, stretch_ratio = normalize_pace(audio, sr, n_words)
        job.setdefault("chunk_artic", []).append(round(articulation_rate(audio, sr, n_words), 2))
        job.setdefault("chunk_stretch", []).append(stretch_ratio)
        take_words += max(1, len(chunk.split()))
        # Put every sentence on the same absolute level as the finished take,
        # before it is written to chunk_XXX.wav. The editor places those
        # per-chunk clips straight onto the timeline while the take renders, so
        # without this they carry the raw model level and the track drifts.
        audio = comfortable_voice_level(audio, sr, target_lufs=VOICE_TAKE_LUFS)
        pieces.append(audio)
        if write_chunks:
            sf.write(job_dir / f"chunk_{i:03d}.wav", audio, sr)
        if write_chunks:
            job["chunks_done"] = i + 1
        job["chunk_times"].append(round(time.time() - t0, 2))
        elapsed = time.time() - t_start
        per_chunk = elapsed / (i + 1)
        job["eta"] = round(per_chunk * (len(chunks) - i - 1), 1)

    if job.get("cancelled"):
        return None, None, None, None

    # Peak-normalizing the joined file cannot fix a quiet sentence followed
    # by a loud one. Align speech energy before the chunks are stitched.
    pieces = match_piece_levels(pieces, sr)
    speech_db = np.percentile(
        np.concatenate([frame_db(p, sr) for p in pieces]), 90)
    tone_rms = 10 ** ((speech_db - ROOM_TONE_SNR_DB) / 20)

    full = pieces[0]
    gaps = job.get("gaps_ms") or []
    forced = job.get("forced_gaps_ms") or {}
    for i in range(len(pieces) - 1):
        target = gaps[i] if i < len(gaps) else req.pause_ms
        if i in forced:
            target = forced[i]
        elif chunk_engine == "qwen3":
            target = qwen_sentence_pause(target, req.pause_ms, chunks[i], delivery)
        nxt = pieces[i + 1]
        t_ms = edge_silence_ms(full, sr, head=False)
        h_ms = edge_silence_ms(nxt, sr, head=True)
        have = t_ms + h_ms
        ms = 0
        if have > target and chunk_engine != "qwen3":
            # The seam already pauses longer than the target: cut the
            # surplus out of the quiet edges. What counts as pause is
            # judged at -35dB (breathy tails read as pause), but what
            # may be CUT is only true silence by trim_silence's own
            # -45dB floor, with a 40ms cushion — a word-final /s/ or
            # /t/ sits well under -35dB relative to the chunk peak,
            # and cutting at that floor clipped letter endings.
            surplus = have - target
            t_quiet = edge_silence_ms(full, sr, head=False, floor_db=-45.0)
            h_quiet = edge_silence_ms(nxt, sr, head=True, floor_db=-45.0)
            cut_t = min(surplus, max(0.0, t_quiet - 40.0))
            if cut_t > 1:
                full = full[:len(full) - int(sr * cut_t / 1000)]
                surplus -= cut_t
            cut_h = min(surplus, max(0.0, h_quiet - 40.0))
            if cut_h > 1:
                nxt = nxt[int(sr * cut_h / 1000):]
        else:
            ms = max(0, int(target - have))
            if native_qwen_pace and target > have:
                # The two 8ms crossfades consume 16ms of the inserted bridge.
                # Account for them so the requested minimum survives joining.
                ms = math.ceil(target - have) + 16
        # Never crossfade two speech chunks directly. An empty gap made the
        # 8ms xfade overlap the last phoneme of A with the first of B
        # (heard as words stacking). Bridge with at least 2*xfade of room
        # tone so both fades are speech-into-silence.
        ms = max(ms, 48)
        gap = room_tone(pieces[i], sr, int(sr * ms / 1000), tone_rms)
        full = xfade(full, gap, sr)
        full = xfade(full, nxt, sr)
    # GPT-SoVITS v2ProPlus is already 32 kHz and spectrally close to
    # the real voice. AP-BWE 24→48 invented a hissy top octave that
    # read as background noise — only run it on true 24 kHz (F5).
    if chunk_engine == "qwen3":
        full, cleanup_warning = cleanup_qwen_noise(full, sr, req.voice)
        if cleanup_warning:
            job.setdefault("processing_warnings", []).append(cleanup_warning)
            print(f"[cleanup] {cleanup_warning}", flush=True)
        full = tame_opening_clause(full, sr)
        full = normalize_voice_level(full, sr)
        # Land the finished take on the same absolute number as its chunks.
        full = comfortable_voice_level(full, sr, target_lufs=VOICE_TAKE_LUFS)
        # Keep the final release and a clean tail when a player reaches EOF.
        full = np.pad(full, (0, int(sr * 0.18)))
    else:
        if sr == 24000:
            full, sr = upscale_48k(full, sr)
        full = match_spectrum(full, sr, req.voice)
        full = denoise_take(full, sr)
        full = tame_opening_clause(full, sr)
        full = normalize_voice_level(full, sr)
        full = comfortable_voice_level(full, sr, target_lufs=VOICE_TAKE_LUFS)
    # Whole-take articulation-rate deviation for candidate tie-breaking: fast
    # flat renders transcribe perfectly, so error-only selection
    # systematically prefers rushed takes (measured 2026-08-21: a 0-error
    # candidate shipped at 3.83 w/s against the speaker's 3.0-3.45 range).
    pace_dev = rushed_pace_deviation(articulation_rate(full, sr, take_words), ARTIC_TARGET,
                                    native=native_qwen_pace)
    return full, sr, (take_errors if all_scored else None), pace_dev


def qwen_requires_verified_match(voice: str) -> bool:
    if voice_engine(voice) != "qwen3":
        return False
    path = vlib.voice_dir(voice) / "qwen3.json"
    profile = json.loads(path.read_text(encoding="utf-8-sig")) if path.exists() else {}
    return (profile.get("verification") or {}).get("require_match") is True


def run_job(job_id: str, req: GenerateRequest):
    job = jobs[job_id]
    job_dir = JOBS_DIR / job_id
    job_dir.mkdir(exist_ok=True)
    try:
        if job.get("cancelled"):
            job["status"] = "cancelled"
            return
        with _gen_lock:
            if job.get("cancelled"):
                job["status"] = "cancelled"
                return
            job["status"] = "running"
            job["phase"] = "generating"
            job["chunks_rendered"] = job.get("chunks_rendered") or 0
            import soundfile as sf
            chunks = job["chunks_text"]
            t_start = time.time()

            wanted = max(1, min(5, int(req.candidates or 1)))
            script = " ".join(chunks)
            require_final_verification = qwen_requires_verified_match(req.voice)
            final_hard = require_final_verification and any(chunk_is_hard(c, req.voice) for c in chunks)
            best = None          # (errors, pace, audio, sr, joined proof)
            scores = []

            for k in range(wanted):
                if job.get("cancelled"):
                    job["status"] = "cancelled"
                    return
                # Vary the seed per candidate: same seed, same take, so
                # re-rolling has to move it. An explicit seed still yields a
                # reproducible *set*.
                seed = None if req.seed is None else req.seed + k
                if req.seed is None and wanted > 1:
                    seed = random.randrange(1, 2**31 - 1)
                job["candidate"] = k + 1
                job["candidates_total"] = wanted
                full, sr, chunk_errs, pace_dev = build_take(job, req, chunks, job_dir, seed, write_chunks=(k == 0))
                if full is None:          # cancelled part-way through
                    job["status"] = "cancelled"
                    return

                probe = job_dir / f"cand_{k}.wav"
                joined_proof = None
                if require_final_verification:
                    # Rank the actual delivered waveform before a clean-chunk
                    # score can stop candidate generation prematurely.
                    sf.write(probe, full, sr)
                    final_words, final_unclear, final_defects = take_error_count(
                        probe, script, hard=final_hard, detail=True, vid=req.voice)
                    final_errors = final_words + final_unclear
                    joined_proof = (final_errors, list(final_defects))
                    chunk_errs = max(chunk_errs if chunk_errs is not None else final_errors, final_errors)

                if wanted == 1:
                    best = (chunk_errs, pace_dev, full, sr, joined_proof)
                    if chunk_errs is not None:
                        scores.append(chunk_errs)
                    break

                if not require_final_verification:
                    sf.write(probe, full, sr)
                # The chunks were already verified with the tier each needed
                # (medium for hard chunks); re-transcribing the joined take
                # with the base tier overruled those passes with phantom
                # errors — "Grok" -> "grog" scored a word-perfect take 3
                # (2026-08-21) — and made candidate selection noise. The
                # base-tier re-pass remains only for unscored takes.
                errors = (chunk_errs if chunk_errs is not None
                          else sum(take_error_count(probe, script, vid=req.voice)[:2]))
                scores.append(errors)
                job["candidate_scores"] = scores
                # Fewest errors wins; ties go to the natural pace — fast flat
                # renders transcribe perfectly, so error-only selection
                # systematically shipped rushed takes (3.83 w/s vs the
                # speaker's 3.0-3.45, 2026-08-21).
                if best is None or (errors, pace_dev) < (best[0], best[1]):
                    best = (errors, pace_dev, full, sr, joined_proof)
                # A take that read back with zero errors AND sits inside the
                # speaker's own pace band cannot be improved on, only tied:
                # selection above is strictly-better, so every remaining
                # candidate is already guaranteed to be discarded. Running
                # them anyway is the single largest cost in a job — the
                # 3-sentence job 18739459c1e4 spent ~16 min and 51 renders
                # finishing a search its first take had already settled.
                #
                # Deliberately strict, because the earlier version of this
                # exit was removed for being too loose: one residual error,
                # or a rushed/dragging take, still spends the full budget the
                # caller asked for. Only a perfect scorecard stops early.
                if errors == 0 and pace_dev <= ARTIC_OK:
                    print(f"[candidates] take {k + 1}/{wanted} read back clean at "
                          f"pace_dev {pace_dev:.2f} (<= {ARTIC_OK}); nothing left to beat, "
                          f"skipping {wanted - k - 1} more", flush=True)
                    break

            if job.get("cancelled") or best is None:
                job["status"] = "cancelled"
                return

            errors, _pace_dev, full, sr, joined_proof = best
            if require_final_verification:
                # Retain the selected waveform and its own verification proof;
                # discarded candidates must not overwrite either one.
                final_probe = job_dir / "processed_verification.wav"
                sf.write(final_probe, full, sr)
                job["processed_word_errors"], job["processed_defects"] = joined_proof
            needs_review = require_final_verification and (errors is None or errors > 0)
            stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
            suffix = "_needs-review" if needs_review else ""
            out_name = f"{stamp}_{req.engine}{suffix}.wav"
            sf.write(OUTPUT_DIR / out_name, full, sr)
            if needs_review:
                reason = ("speech was not verified" if errors is None
                          else f"read-back found {errors} verification issue(s)")
                job.update(status="error", file=None,
                           error=f"Needs review: {reason}. Candidate audio was saved for review.",
                           review_file=str((OUTPUT_DIR / out_name).resolve()),
                           seconds=round(len(full) / sr, 2), word_errors=errors,
                           candidate_scores=scores or None,
                           gen_time=round(time.time() - t_start, 1))
                return
            job.update(status="done", file=out_name,
                       seconds=round(len(full) / sr, 2),
                       word_errors=errors if scores else None,
                       candidate_scores=scores or None,
                       gen_time=round(time.time() - t_start, 1))
    except Exception as exc:
        job.update(status="error", error=str(exc)[:500])


@app.get("/health")
def health():
    return {
        "status": "ok",
        "cuetwin_authorization": voice_auth.AUTH_VERSION,
        "device": get_device(),
        "gpu": get_gpu_name(),
        "gpu_profile": gpu_profile(),
        "engines": {
            # Either backing service being up means a voice can be generated.
            "pro": sovits_alive() or f5_alive() or qwen_alive(),
            "gptsovits": sovits_alive(),
            "f5": f5_alive(),
            "qwen3": qwen_alive(),
        },
    }


@app.get("/voices")
def get_voices():
    jobs_now = {**training.all_status(), **designer.all_status()}
    out = []
    for v in vlib.list_voices():
        if v.get("archived"):
            continue
        j = jobs_now.get(v["id"]) or next((job for job in jobs_now.values()
                                             if job.get('target_voice') == v['id']), None)
        if j:
            v = {**v, "training": {k: j[k] for k in
                                   ("status", "stage", "stages", "detail", "pct", "error")}}
        out.append(v)
    return {"voices": out, "default": (vlib.default_voice() or {}).get("id", "")}


class TrainRequest(BaseModel):
    name: str
    files: list[str]


class ImproveRequest(BaseModel):
    files: list[str]


@app.post('/voices/{vid}/improve', dependencies=[Depends(authorize_training)])
def improve_voice(vid: str, req: ImproveRequest):
    if not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9_-]{0,199}', vid):
        raise HTTPException(400, 'invalid voice id')
    files = [f for f in req.files if Path(f).is_file() and Path(f).suffix.lower() in training.MEDIA_EXT]
    try:
        return training.start_improve(vid, files)
    except RuntimeError as exc:
        raise HTTPException(409, str(exc))


@app.post("/train", dependencies=[Depends(authorize_training)])
def start_training(req: TrainRequest):
    name = req.name.strip()
    if not name:
        raise HTTPException(400, "name required")
    good = [f for f in req.files
            if Path(f).exists() and Path(f).suffix.lower() in training.MEDIA_EXT]
    if not good:
        raise HTTPException(400, "no usable audio or video files")
    try:
        return training.start(name, good)
    except RuntimeError as e:
        raise HTTPException(409, str(e))


@app.post("/clone")
def start_instant_clone(req: TrainRequest):
    name = req.name.strip()
    if not name:
        raise HTTPException(400, "name required")
    good = [f for f in req.files
            if Path(f).exists() and Path(f).suffix.lower() in training.MEDIA_EXT]
    if not good:
        raise HTTPException(400, "no usable audio or video files")
    try:
        return training.start_instant(name, good)
    except RuntimeError as e:
        raise HTTPException(409, str(e))


@app.post("/voices/{vid}/clone-saved")
def clone_saved_samples(vid: str):
    if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,199}", vid):
        raise HTTPException(400, "invalid voice id")
    profile = vlib.read(vid)
    if not profile:
        raise HTTPException(404, "no such voice")
    files = [f for f in (profile.get("source_files") or [])
             if isinstance(f, str) and Path(f).is_file() and Path(f).suffix.lower() in training.MEDIA_EXT]
    if not files:
        files = [str(vlib.voice_dir(vid) / name) for name in ("reference.wav", "qwen3_ref.wav")
                 if (vlib.voice_dir(vid) / name).is_file()][:1]
    if not files:
        raise HTTPException(400, "This voice has no saved samples. Choose a recording to create an instant clone.")
    try:
        return training.start_instant(str(profile.get("name") or vid) + " Instant", files)
    except RuntimeError as e:
        raise HTTPException(409, str(e))


class DesignRequest(BaseModel):
    name: str
    description: str
    sample_text: str


@app.get("/design/runtime")
def design_runtime():
    return designer.runtime_status()


@app.post("/design/warm")
def warm_design_runtime():
    return designer.warmup()


@app.post("/design/unload")
def unload_design_runtime():
    try:
        return designer.unload()
    except RuntimeError as e:
        raise HTTPException(409, str(e))


@app.post("/design/pause")
def pause_design_for_audio():
    return designer.pause_for_audio()


@app.post("/design/resume")
def resume_design_after_audio():
    return designer.resume()


@app.post("/design/shutdown")
def shutdown_design_runtime():
    training.shutdown()
    designer.shutdown()
    return {"ok": True}


@app.post("/design/install")
def install_design_runtime():
    return designer.install()


@app.post("/design")
def start_voice_design(req: DesignRequest):
    name = req.name.strip()
    description = req.description.strip()
    sample_text = req.sample_text.strip()
    if not name:
        raise HTTPException(400, "name required")
    if len(description) < 12:
        raise HTTPException(400, "describe the voice in a little more detail")
    if not sample_text:
        raise HTTPException(400, "sample text required")
    if training.is_active():
        raise HTTPException(409, "finish the current voice preparation first")
    try:
        return designer.start(name, description, sample_text)
    except RuntimeError as e:
        raise HTTPException(409, str(e))


@app.post("/design/{vid}/cancel")
def cancel_voice_design(vid: str):
    if not designer.cancel(vid):
        raise HTTPException(409, "voice design is not running")
    return {"cancelled": vid}


@app.get("/train/{vid}")
def training_status(vid: str):
    st = training.status(vid) or next((job for job in training.all_status().values()
                                       if job.get('target_voice') == vid), None)
    if not st:
        raise HTTPException(404, "no such training job")
    return {k: v for k, v in st.items() if k != "proc"}


@app.post("/train/{vid}/cancel")
def cancel_training(vid: str):
    candidate = next((key for key, job in training.all_status().items()
                      if job.get('target_voice') == vid and job['status'] in ('queued', 'running')), vid)
    if not training.cancel(candidate):
        raise HTTPException(409, "not running")
    return {"cancelled": vid}


@app.delete("/voices/{vid}")
def remove_voice(vid: str):
    if vid == "sameek" or (vlib.read(vid) or {}).get("protected"):
        raise HTTPException(409, "Sameek is the protected default voice")
    if training.is_active(vid):
        raise HTTPException(409, "voice is currently training")
    design_job = designer.status(vid)
    if design_job and design_job.get("status") in ("queued", "running", "paused"):
        raise HTTPException(409, "voice is currently being designed")
    if not vlib.delete(vid):
        raise HTTPException(404, "no such voice")
    return {"deleted": vid}


@app.get("/voices/{vid}/reference")
def voice_reference(vid: str, generated: bool = False):
    path = vlib.voice_dir(vid) / ('preview.wav' if generated else 'reference.wav')
    if generated and not (vlib.read(vid) or {}).get('ready'):
        raise HTTPException(409, 'Voice has not passed validation')
    if not path.exists():
        raise HTTPException(404, "reference not ready")
    return FileResponse(path, media_type="audio/wav")


@app.get("/outputs")
def outputs():
    files = sorted(OUTPUT_DIR.glob("*.wav"),
                   key=lambda p: p.stat().st_mtime, reverse=True)
    return {"outputs": [p.name for p in files[:50]]}


@app.get("/audio/{name}")
def audio(name: str):
    path = OUTPUT_DIR / Path(name).name
    if not path.exists():
        raise HTTPException(404, "not found")
    return FileResponse(path, media_type="audio/wav")


@app.get("/job/{job_id}/chunk/{idx}")
def job_chunk(job_id: str, idx: int):
    path = JOBS_DIR / Path(job_id).name / f"chunk_{idx:03d}.wav"
    if not path.exists():
        raise HTTPException(404, "not ready")
    return FileResponse(path, media_type="audio/wav")


def _wav_header(sr: int, channels: int = 1, bits: int = 16) -> bytes:
    """RIFF header with placeholder sizes, for audio whose length isn't known
    yet. Players stream it happily and just stop at end-of-connection."""
    import struct
    byte_rate = sr * channels * bits // 8
    block_align = channels * bits // 8
    return (b"RIFF" + struct.pack("<I", 0xFFFFFFFF) + b"WAVEfmt " +
            struct.pack("<IHHIIHH", 16, 1, channels, sr, byte_rate, block_align, bits) +
            b"data" + struct.pack("<I", 0xFFFFFFFF))


@app.get("/job/{job_id}/stream.wav")
def job_stream(job_id: str):
    """One continuous PCM stream that grows as chunks finish.

    Sending each chunk as its own encoded file and splicing them client-side
    put a click at every boundary — each encode carries its own delay/padding.
    Streaming raw PCM from a single header is sample-exact, so the joins are
    inaudible and identical to the saved file.
    """
    import soundfile as sf

    job = jobs.get(job_id)
    if not job:
        raise HTTPException(404, "no such job")

    def gen():
        sent = 0
        sr = None
        job_dir = JOBS_DIR / Path(job_id).name
        while True:
            j = jobs.get(job_id)
            if not j or j.get("cancelled"):
                return
            done = j["chunks_done"]
            while sent < done:
                p = job_dir / f"chunk_{sent:03d}.wav"
                if not p.exists():
                    break
                audio, csr = sf.read(p, dtype="float32")
                if audio.ndim > 1:
                    audio = audio.mean(axis=1)
                if sr is None:
                    sr = csr
                    yield _wav_header(sr)
                elif sent > 0:
                    gaps = j.get("gaps_ms") or []
                    ms = gaps[sent - 1] if sent - 1 < len(gaps) else j["pause_ms"]
                    gap = np.zeros(int(sr * ms / 1000), dtype=np.float32)
                    yield (np.clip(gap, -1, 1) * 32767).astype("<i2").tobytes()
                yield (np.clip(audio, -1, 1) * 32767).astype("<i2").tobytes()
                sent += 1
            if sent >= j["chunks_total"] and j["status"] in ("done", "error", "cancelled"):
                return
            if j["status"] in ("error", "cancelled"):
                return
            time.sleep(0.25)

    return StreamingResponse(gen(), media_type="audio/wav")


class EnhanceRequest(BaseModel):
    path: str
    target_lufs: float = -20.0
    even_dynamics: bool = True


def _unique_wav_sibling(src: Path, suffix: str) -> Path:
    stem = src.stem
    for tag in ("-pcm", "-leveled", "-enhanced"):
        if stem.endswith(tag):
            stem = stem[: -len(tag)]
            break
    candidate = src.with_name(f"{stem}{suffix}.wav")
    n = 2
    while candidate.exists():
        candidate = src.with_name(f"{stem}{suffix}-{n}.wav")
        n += 1
    return candidate


@app.post("/enhance")
def enhance_audio(req: EnhanceRequest):
    """Denoise a finished take and even a loud opening without rewriting the source."""
    src = Path(req.path).expanduser()
    try:
        src = src.resolve()
    except OSError as exc:
        raise HTTPException(400, f"invalid path: {exc}") from exc
    if not src.is_file():
        raise HTTPException(400, "file not found")
    if src.suffix.lower() not in {".wav", ".flac", ".ogg"}:
        raise HTTPException(400, "improve-voice needs a WAV take")
    import soundfile as sf
    try:
        audio, sr = sf.read(str(src), dtype="float32")
    except Exception as exc:
        raise HTTPException(400, f"could not read audio: {exc}") from exc
    if getattr(audio, "ndim", 1) > 1:
        audio = audio.mean(axis=1)
    audio = np.asarray(audio, dtype=np.float32)
    sr = int(sr)
    audio = denoise_take(audio, sr)
    if req.even_dynamics:
        audio = tame_opening_clause(audio, sr)
    target = float(req.target_lufs) if math.isfinite(req.target_lufs) else -20.0
    target = min(-10.0, max(-24.0, target))
    audio = comfortable_voice_level(audio, sr, target_lufs=target)
    out = _unique_wav_sibling(src, "-enhanced")
    sf.write(str(out), audio, sr, subtype="PCM_16")
    return {"ok": True, "path": str(out), "duration_seconds": float(len(audio) / sr) if sr else 0.0}


@app.post("/generate", dependencies=[Depends(authorize_generation)])
def generate(req: GenerateRequest):
    text = req.text.strip()
    if not text:
        raise HTTPException(400, "empty text")
    if training.is_active() or designer.is_active():
        raise HTTPException(409, "finish the current voice creation job before generating audio")
    if not engine_alive(req.voice):
        raise HTTPException(503, "voice engine not running")

    gp = gpu_profile()
    voice_info = vlib.read(req.voice) or {}
    if voice_info.get('quality_gate_version'):
        if not voice_info.get('ready'):
            raise HTTPException(409, 'This voice has not passed validation')
        # Do not force temperature=0.5 (robotic). Keep profile / Delivery defaults.
        if req.temperature is None or abs(float(req.temperature) - 0.5) < 1e-9:
            req.temperature = None
        req.candidates = max(2, int(req.candidates or 2))
        req.chunk_retries = max(2, int(req.chunk_retries or 2))
        calibrated = json.loads((vlib.voice_dir(req.voice) / 'calibration.json').read_text())
        req.pause_ms = calibrated['pause_ms']
    # Shrink stochastic work on small cards. Never swap engine here — Sameek
    # stays on GPT-SoVITS even when the profile falls back to CPU int8.
    if req.candidates > int(gp["candidates"]):
        req.candidates = int(gp["candidates"])
    if req.chunk_retries > int(gp["chunk_retries"]):
        req.chunk_retries = int(gp["chunk_retries"])
    chunk_engine = voice_engine(req.voice)
    delivery, _ = qwen_delivery_settings(req.voice, chunk_engine)
    native_qwen_pace = chunk_engine == "qwen3" and delivery.get("target_words_per_second", 0) <= 0
    require_final_verification = qwen_requires_verified_match(req.voice)

    def split_piece(piece: str):
        c, b = split_text_breaks(
            piece, chunk_engine,
            max_chars=int(gp["max_chunk_chars"]),
            first_chars=int(gp["first_chunk_chars"]),
            merge_short_sentences=not native_qwen_pace,
        )
        # Packed sentences can end early or skip an entire later sentence.
        # Tiny labels need neighbouring context, but full sentences stay separate.
        if native_qwen_pace:
            combine = contextualize_tiny_sentences if require_final_verification else pack_sentence_chunks
            c, b = combine(c, b, int(gp["max_chunk_chars"]), int(delivery.get("max_utterance_words", 0)))
        return c, b

    # [P 0.5] tokens cut the script into pieces chunked separately, so no
    # chunk spans a pause and the model never reads a token aloud.
    chunks, breaks, forced_gaps = script_pauses.chunk_with_pauses(text, split_piece)
    if not chunks:
        raise HTTPException(400, "empty text")
    job_id = uuid.uuid4().hex[:12]
    gap_seed = req.seed if req.seed is not None else int(job_id, 16)
    sampled = ([req.pause_ms] * len(breaks) if native_qwen_pace
               else sample_gaps(breaks, req.pause_ms, gap_seed))
    jobs[job_id] = {
        "status": "queued", "engine": req.engine,
        "require_final_verification": require_final_verification,
        "chunks_total": len(chunks), "chunks_done": 0,
        "chunks_rendered": 0, "phase": "queued", "active_chunk": 0,
        "chunks_text": chunks, "chunk_times": [], "eta": None,
        "file": None, "error": None, "pause_ms": req.pause_ms,
        "forced_gaps_ms": forced_gaps,
        "gaps_ms": script_pauses.apply_forced_gaps(sampled, forced_gaps, max(0, len(chunks) - 1), req.pause_ms)
        if forced_gaps else sampled,
    }
    threading.Thread(target=run_job, args=(job_id, req), daemon=True).start()
    return {"job": job_id, "chunks": len(chunks), "chunk_scripts": list(chunks),
            "require_final_verification": jobs[job_id]["require_final_verification"]}


@app.get("/job/{job_id}")
def job_status(job_id: str):
    job = jobs.get(job_id)
    if not job:
        raise HTTPException(404, "no such job")
    return {**{k: v for k, v in job.items() if k != "chunks_text"},
            "chunk_scripts": list(job.get("chunks_text") or [])}


@app.post("/job/{job_id}/cancel")
def job_cancel(job_id: str):
    """Superseded by a newer Generate click. The in-flight chunk still has to
    finish (the model call isn't interruptible), but no further chunks start,
    so the GPU frees up for the new job instead of finishing dead work."""
    job = jobs.get(job_id)
    if not job:
        raise HTTPException(404, "no such job")
    if job["status"] in ("queued", "running"):
        job["cancelled"] = True
    return {"cancelled": True, "status": job["status"]}


if __name__ == "__main__":
    import sys
    import uvicorn

    # asyncio's default loop on Windows is ProactorEventLoop, which — like
    # the NVIDIA CUDA driver — is built on IOCP. The two sharing a completion
    # port is a known source of exactly this symptom: the server binds and
    # accepts a TCP connection fine, but the request is never actually
    # delivered to the handler, so it hangs forever with no error anywhere.
    # SelectorEventLoop doesn't touch IOCP at all. This app is a plain HTTP
    # API with no subprocess pipes running inside the loop, so Selector's
    # narrower feature set costs nothing here.
    if sys.platform == "win32":
        import asyncio
        asyncio.set_event_loop_policy(asyncio.WindowsSelectorEventLoopPolicy())

    # health() (and get_device() beneath it) is a sync route, so FastAPI runs
    # it in a threadpool worker thread. Each *distinct* CUDA API touched off
    # the main thread for the first time while uvicorn's asyncio loop is
    # already running deadlocks the same way — is_available() alone was not
    # enough — get_gpu_name() was recomputing fresh on every single health
    # request from whichever threadpool worker thread handled it, and each
    # worker thread's *own* first touch could retrigger the same hang. Both
    # are now cached module-level globals (see get_device/get_gpu_name), so
    # warming them here means no request thread, ever, touches CUDA for the
    # first time.
    print("Warming up CUDA...", flush=True)
    get_gpu_name()
    print("CUDA ready.", flush=True)

    # loop="none" is what makes the policy set above actually take effect.
    # Since 0.36 uvicorn no longer consults the event loop policy at all: it
    # builds its own loop_factory and hands it straight to asyncio.run(), and
    # on win32 that factory is hardcoded to ProactorEventLoop (see
    # uvicorn/loops/asyncio.py). So the SelectorEventLoop policy set above was
    # being silently discarded and the server came back up on Proactor every
    # time — reproducing the exact IOCP hang described there, with the port
    # bound, the connection accepted, and the request never reaching a handler.
    # "none" makes uvicorn pass loop_factory=None, which falls back to
    # asyncio.new_event_loop() and therefore honours the policy again.
    uvicorn.run(app, host="127.0.0.1", port=7717, log_level="warning", loop="none")
