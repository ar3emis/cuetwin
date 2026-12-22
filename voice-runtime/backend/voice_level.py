"""Consistent spoken loudness for cloned voice chunks.

Qwen (and the other engines) emit sentences whose speech energy drifts by
several dB. Matching only the joined take left streamed chunks and
clause-to-clause jumps untouched. These helpers:

- measure *talking* level, not pauses or breathy tails
- flatten clause-scale swings inside a sentence (~400 ms), not syllables
- put every chunk on the same absolute target before it is written
"""
from __future__ import annotations

import math

import numpy as np

VOICE_SPEECH_TARGET_DB = -19.0
# Frames this far below the 95th percentile still count as speech. 12 dB
# keeps consonants; 35 dB (the old gate) pulled in tails and made quiet
# sentences look louder than they sounded.
SPEECH_GATE_DB = 12.0


def frame_db(x: np.ndarray, sr: int) -> np.ndarray:
    hop = int(sr * 0.02)
    n = len(x) // hop
    if n < 1:
        return np.array([-120.0])
    fr = x[: n * hop].reshape(n, hop)
    return 20 * np.log10(np.sqrt((fr ** 2).mean(axis=1) + 1e-12) + 1e-12)


def speech_level_db(x: np.ndarray, sr: int, gate_db: float = SPEECH_GATE_DB) -> float | None:
    """Median RMS of actual talking, in dBFS."""
    db = frame_db(x, sr)
    if db.size < 4:
        return None
    peak = float(np.percentile(db, 95))
    speech = db[db > peak - gate_db]
    if speech.size < 4:
        speech = db[db > peak - 20]
    if speech.size < 4:
        return None
    return float(np.median(speech))


def window_speech_levels(x: np.ndarray, sr: int, window_sec: float = 1.0) -> list[float]:
    """Speech level of overlapping windows — what a listener hears as louder/softer."""
    db = frame_db(x, sr)
    if db.size < 8:
        return []
    peak = float(np.percentile(db, 95))
    hop_frames = max(1, int(round((window_sec * 0.5) / 0.02)))
    win = max(4, int(round(window_sec / 0.02)))
    out: list[float] = []
    for i in range(0, db.size - win + 1, hop_frames):
        block = db[i : i + win]
        speech = block[block > peak - SPEECH_GATE_DB]
        if speech.size < 6:
            continue
        out.append(float(np.median(speech)))
    return out


def even_speech_dynamics(
    x: np.ndarray,
    sr: int,
    block_ms: float = 400.0,
    strength: float = 1.0,
    max_gain_db: float = 12.0,
    continuous_gain: bool = False,
    deadband_db: float = 0.0,
) -> np.ndarray:
    """Pull loud/quiet *clauses* toward this chunk's speech median.

    Operates on ~400 ms blocks so syllable stress survives, but a hot opening
    clause next to a quiet one does not.
    """
    hop = max(1, int(sr * 0.02))
    n = len(x) // hop
    if n < 12 or strength <= 0:
        return x
    fr = x[: n * hop].reshape(n, hop).astype(np.float64)
    rms = np.sqrt((fr ** 2).mean(axis=1) + 1e-12)
    db = 20 * np.log10(rms + 1e-12)
    peak = float(np.percentile(db, 95))
    speech_mask = db > (peak - SPEECH_GATE_DB)
    if int(speech_mask.sum()) < 8:
        return x
    block = max(4, int(round(block_ms / 20.0)))
    step = max(1, block // 2)
    centers: list[int] = []
    levels: list[float] = []
    for i in range(0, n - block + 1, step):
        sl = speech_mask[i : i + block]
        if int(sl.sum()) < 3:
            continue
        centers.append(i + block // 2)
        levels.append(float(np.median(db[i : i + block][sl])))
    if len(levels) < 2:
        return x
    target = float(np.median(levels))
    xs = np.array(centers, dtype=np.float64)
    ys = np.array(
        [10 ** (float(np.clip(np.sign(target - lev) * max(0.0, abs(target - lev) - deadband_db) * strength,
                             -max_gain_db, max_gain_db)) / 20) for lev in levels],
        dtype=np.float64,
    )
    interp = np.interp(np.arange(n, dtype=np.float64), xs, ys)
    gains = interp.copy() if continuous_gain else np.ones(n, dtype=np.float64)
    if not continuous_gain:
        gains[speech_mask] = interp[speech_mask]
    kernel = 7
    pad = kernel // 2
    smooth = np.convolve(np.pad(gains, (pad, pad), mode="edge"), np.ones(kernel) / kernel, mode="valid")
    # The analysis is frame-based, but applying one gain per 20 ms frame
    # creates audible steps. Interpolate at sample rate and carry the final
    # gain through a partial frame instead of snapping back to unity.
    sample_gain = np.interp(
        np.arange(len(x)), (np.arange(n) + .5) * hop, smooth,
    )
    y = (x * sample_gain).astype(np.float32)
    peak_s = float(np.max(np.abs(y))) if y.size else 0.0
    if peak_s > 0.95:
        y = (y * (0.95 / peak_s)).astype(np.float32)
    return y


def _piece_talking_level(piece: np.ndarray, sr: int) -> float | None:
    """Prefer BS.1770 LUFS; fall back to speech RMS so a short line is never skipped."""
    try:
        level = integrated_voice_lufs(piece, sr)
    except Exception:
        level = None
    if level is not None:
        return level
    return speech_level_db(piece, sr)


def match_piece_levels(
    pieces: list[np.ndarray],
    sr: int,
    target_db: float = VOICE_SPEECH_TARGET_DB,
    deadband_db: float = 1.8,
    max_gain_db: float = 8.0,
) -> list[np.ndarray]:
    """Bring sentences onto one talking level without pumping micro-dynamics.

    Matching each chunk to a hard absolute target with ±12 dB made a quiet
    clause jump into a loud one at every join. Aim at the take's own median
    instead, ignore differences inside the deadband, and never leave a
    piece unmeasured while its neighbours are shifted.
    """
    if len(pieces) < 2:
        return list(pieces)
    levels = [_piece_talking_level(piece, sr) for piece in pieces]
    measured = [lv for lv in levels if lv is not None]
    if not measured:
        return list(pieces)
    target = float(np.median(measured))
    if not np.isfinite(target):
        target = target_db
    out = []
    for piece, level in zip(pieces, levels):
        if level is None:
            out.append(piece)
            continue
        delta = target - level
        if abs(delta) <= deadband_db:
            out.append(piece)
            continue
        gain_db = float(np.clip(math.copysign(abs(delta) - deadband_db, delta), -max_gain_db, max_gain_db))
        out.append((piece * (10 ** (gain_db / 20))).astype(np.float32))
    return out


def normalize_voice_level(
    x: np.ndarray,
    sr: int,
    target_db: float = VOICE_SPEECH_TARGET_DB,
) -> np.ndarray:
    """Set a repeatable spoken level, then a transparent peak guard."""
    level = speech_level_db(x, sr)
    if level is not None:
        gain_db = float(np.clip(target_db - level, -14.0, 14.0))
        x = x * (10 ** (gain_db / 20))
    peak = float(np.abs(x).max()) if x.size else 0.0
    if peak > 0.89:
        x = x * (0.89 / peak)
    return x.astype(np.float32)


def tame_opening_clause(
    x: np.ndarray,
    sr: int,
    window_sec: float = 0.85,
    max_cut_db: float = 9.0,
) -> np.ndarray:
    """If the first spoken clause is hotter than the rest, pull only that opening down.

    Browser auto-gain and some synthesizers slam the first word, then settle.
    A take-wide compressor would pump every sentence onset after a pause;
    this only compares the opening window to later speech and ramps back to
    unity so the rest of the take is untouched.
    """
    if x.size < int(sr * 1.2):
        return x
    db = frame_db(x, sr)
    hop = max(1, int(sr * 0.02))
    if db.size < 16:
        return x
    peak = float(np.percentile(db, 95))
    speech = db > (peak - SPEECH_GATE_DB)
    if int(speech.sum()) < 12:
        return x
    spoken = np.flatnonzero(speech)
    start = int(spoken[0])
    win = max(6, int(round(window_sec / 0.02)))
    first = db[start : start + win]
    rest = db[start + win :]
    first_sp = first[first > peak - SPEECH_GATE_DB]
    rest_sp = rest[rest > peak - SPEECH_GATE_DB]
    if first_sp.size < 4 or rest_sp.size < 8:
        return x
    extra = float(np.median(first_sp) - np.median(rest_sp))
    if extra < 1.2:
        return x
    cut = min(max_cut_db, extra)
    g0 = 10 ** (-cut / 20)
    t0 = start * hop
    t1 = min(len(x), (start + win) * hop)
    gain = np.ones(len(x), dtype=np.float32)
    if t1 > t0:
        gain[t0:t1] = np.linspace(g0, 1.0, t1 - t0, dtype=np.float32)
        gain[:t0] = g0
    return (x * gain).astype(np.float32)


def flatten_take_level(x: np.ndarray, sr: int, *, preserve_expression: bool = False) -> np.ndarray:
    """Hold talking level across a whole take, including sentence seams."""
    x = tame_opening_clause(x, sr)
    if preserve_expression:
        # One take-wide LUFS trim. Clause-scale compressors on the joined
        # file were what pumped sentence onsets after a quiet pause.
        return comfortable_voice_level(x, sr, balance_phrases=True)
    y = even_speech_dynamics(x, sr, block_ms=700.0, strength=0.45, max_gain_db=6.0, deadband_db=1.5)
    return normalize_voice_level(y, sr)


def prepare_voice_chunk(x: np.ndarray, sr: int, *, preserve_expression: bool = False) -> np.ndarray:
    """Level one sentence so streamed clips match the joined take."""
    if preserve_expression:
        return comfortable_voice_level(x, sr)
    y = even_speech_dynamics(x, sr, block_ms=700.0, strength=0.45, max_gain_db=6.0, deadband_db=1.5)
    return normalize_voice_level(y, sr)


def comfortable_voice_level(
    x: np.ndarray,
    sr: int,
    *,
    balance_phrases: bool = True,
    target_lufs: float = -20.0,
) -> np.ndarray:
    """Match one complete utterance with a fixed gain, then catch rare peaks.

    The legacy ``balance_phrases`` switch now controls only this fixed gain.
    False is for joining already matched utterances: it must not normalize the
    whole take again. No speech gate changes the gain on quiet words or tails.
    This preserves source dynamics; an unstable performance needs a new take.
    """
    if not x.size:
        return x.astype(np.float32)
    y = x.astype(np.float32, copy=True)
    if balance_phrases:
        level = integrated_voice_lufs(y, sr)
        if level is not None:
            target = float(target_lufs) if math.isfinite(target_lufs) else -20.0
            y *= 10 ** (float(np.clip(target - level, -14, 14)) / 20)
    return _limit_voice_peaks(y, sr)


def integrated_voice_lufs(x: np.ndarray, sr: int) -> float | None:
    """BS.1770 integrated loudness of a complete mono utterance, in LUFS.

    Prefer the installed pyloudnorm meter; FFmpeg is the bounded fallback in
    generation environments without that package. Neither path changes audio.
    Silence and input shorter than the standard 400 ms block have no level.
    Unlike the legacy speech median, quiet speech participates in block energy.
    """
    if sr <= 0 or x.ndim != 1 or not np.isfinite(x).all():
        raise ValueError('Integrated voice loudness requires finite mono audio and a positive sample rate')
    if len(x) < round(sr * .4) or not np.any(x):
        return None
    try:
        import pyloudnorm
    except ImportError:
        return _ffmpeg_voice_lufs(x, sr)
    # DeMan uses the BS.1770 reference filter coefficients, matching FFmpeg.
    level = float(pyloudnorm.Meter(sr, filter_class='DeMan').integrated_loudness(x.astype(np.float64)))
    return level if np.isfinite(level) and level > -70.0 else None


def _ffmpeg_voice_lufs(x: np.ndarray, sr: int) -> float | None:
    import re
    import subprocess

    command = ['ffmpeg', '-hide_banner', '-nostats', '-nostdin', '-loglevel', 'info',
               '-f', 'f32le', '-ar', str(sr), '-ac', '1', '-i', 'pipe:0',
               '-af', 'ebur128=metadata=1:dualmono=false,ametadata=print:key=lavfi.r128.I',
               '-f', 'null', '-']
    try:
        result = subprocess.run(command, input=np.asarray(x, dtype='<f4').tobytes(),
                                stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
                                timeout=15, check=True,
                                creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    except (OSError, subprocess.SubprocessError) as exc:
        raise RuntimeError('Cannot measure voice LUFS with pyloudnorm or FFmpeg') from exc
    values = re.findall(r'lavfi\.r128\.I=([-+\w.]+)', result.stderr.decode('utf-8', errors='replace'))
    if not values:
        raise RuntimeError('FFmpeg returned no integrated voice loudness')
    level = float(values[-1])
    return level if np.isfinite(level) and level > -70.0 else None


def _limit_voice_peaks(x: np.ndarray, sr: int) -> np.ndarray:
    """Gain-only, approximately -3 dBTP safety using a 4x peak estimate.

    Ordinary speech is returned unchanged. Only an over-ceiling transient and
    its immediate neighbourhood are attenuated; there is no whole-take duck.
    The lookahead inspects samples without moving or trimming the waveform.
    """
    from scipy.signal import resample_poly

    ceiling = 10 ** (-3.0 / 20)
    y = x.astype(np.float32, copy=False)
    hop = max(1, round(sr * .001))
    # Recheck the processed waveform: changing gain can alter intersample peaks.
    # A small local margin avoids repeatedly touching an already limited take.
    for _ in range(3):
        oversampled = np.abs(resample_poly(y.astype(np.float64), 4, 1))
        if float(oversampled.max()) <= ceiling:
            break
        n = (len(y) + hop - 1) // hop
        framed = np.pad(oversampled, (0, n * hop * 4 - len(oversampled))).reshape(n, hop * 4)
        peaks = framed.max(axis=1)
        padded = np.pad(peaks, (5, 5), mode='edge')
        lookahead = np.maximum.reduce([padded[i:i+n] for i in range(11)])
        desired = np.minimum(1.0, ceiling * 10 ** (-.1 / 20) / np.maximum(lookahead, 1e-12))
        envelope = desired.copy()
        release = 1 - np.exp(-hop / (sr * .04))
        for i in range(1, n):
            envelope[i] = min(desired[i], envelope[i-1] + release * (desired[i] - envelope[i-1]))
        envelope = np.convolve(np.pad(envelope, (2, 2), mode='edge'), np.ones(5)/5, mode='valid')
        gain = np.interp(np.arange(len(y)), (np.arange(n) + .5) * hop, envelope)
        y = (y * gain).astype(np.float32)
    return y
