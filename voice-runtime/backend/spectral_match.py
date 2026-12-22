"""Shape generated speech toward the speaker's real spectral balance.

Measured on this voice: real recordings carry ~12% of their energy in 6-10 kHz
and ~6% above 10 kHz. The vocoder produces 2.2% and 0.3%. That missing top end
is the fricatives and breath — the "s", "sh", "f" sounds — and its absence is
what reads as muffled and synthetic rather than professional.

The correction is a long-term average: one static gain curve per voice derived
from real audio vs generated audio, applied via overlap-add STFT. It restores
balance without touching timing, pitch, or phrasing. Boost is capped so a band
the vocoder left near-silent gets lifted, not amplified into hiss.
"""

import json
from pathlib import Path

import numpy as np

NFFT = 2048
HOP = 512
MAX_BOOST_DB = 14.0
MAX_CUT_DB = 6.0
SMOOTH_BINS = 9


def _avg_voiced_spectrum(paths, target_sr, max_seconds=20.0):
    """Average magnitude spectrum over speech frames only."""
    import soundfile as sf
    from scipy.signal import resample_poly

    acc = None
    count = 0
    for p in paths:
        x, sr = sf.read(str(p), dtype="float32")
        if x.ndim > 1:
            x = x.mean(axis=1)
        if sr != target_sr:
            g = np.gcd(int(sr), int(target_sr))
            x = resample_poly(x, target_sr // g, sr // g)
        x = x[: int(target_sr * max_seconds)]
        if len(x) < NFFT * 2:
            continue

        w = np.hanning(NFFT)
        frames = []
        for i in range(0, len(x) - NFFT, HOP):
            frames.append(x[i:i + NFFT])
        if not frames:
            continue
        F = np.array(frames)
        rms = np.sqrt((F ** 2).mean(axis=1) + 1e-12)
        db = 20 * np.log10(rms + 1e-12)
        keep = db > np.percentile(db, 90) - 15      # speech frames only
        if keep.sum() < 4:
            continue
        S = np.abs(np.fft.rfft(F[keep] * w, axis=1)).mean(axis=0)
        acc = S if acc is None else acc + S
        count += 1

    if acc is None:
        return None
    return acc / count


def build_curve(real_paths, gen_paths, sr) -> np.ndarray | None:
    """Gain per FFT bin that moves generated audio toward the real balance."""
    real = _avg_voiced_spectrum(real_paths, sr)
    gen = _avg_voiced_spectrum(gen_paths, sr)
    if real is None or gen is None:
        return None

    # Normalise both to the 300-3000 Hz core so we correct *balance*, not level.
    fr = np.fft.rfftfreq(NFFT, 1 / sr)
    core = (fr >= 300) & (fr < 3000)
    real = real / (real[core].mean() + 1e-12)
    gen = gen / (gen[core].mean() + 1e-12)

    with np.errstate(divide="ignore", invalid="ignore"):
        gain_db = 20 * np.log10((real + 1e-9) / (gen + 1e-9))
    gain_db = np.nan_to_num(gain_db, nan=0.0, posinf=0.0, neginf=0.0)
    gain_db = np.clip(gain_db, -MAX_CUT_DB, MAX_BOOST_DB)

    k = np.ones(SMOOTH_BINS) / SMOOTH_BINS
    gain_db = np.convolve(gain_db, k, mode="same")
    gain_db[fr < 150] = 0.0                        # leave rumble region alone
    return 10 ** (gain_db / 20)


def resample_curve(gain: np.ndarray, curve_sr: int, curve_nfft: int,
                   sr: int) -> np.ndarray:
    """Map a curve onto the FFT grid of audio at `sr`.

    A curve is a gain per FFT *bin*, and a bin only means a frequency once you
    know the sample rate it was built at. This one is built at 48 kHz, where
    1025 bins span 0-24 kHz; the GPT-SoVITS path runs at 32 kHz, where the same
    1025 bins span 0-16 kHz. Applied by index, every correction landed 1.5x too
    low: the +11 dB lift intended for 11 kHz hit 7.4 kHz, boosting the 6-8 kHz
    band by 7.5 dB on average -- audible, and exactly the sibilance region, so
    the cap that was supposed to prevent hiss was instead centred on it.
    """
    if gain is None:
        return None
    if curve_sr == sr and curve_nfft == NFFT:
        return gain
    f_src = np.fft.rfftfreq(curve_nfft, 1.0 / curve_sr)
    f_dst = np.fft.rfftfreq(NFFT, 1.0 / sr)
    # Beyond the curve's range there is no measurement, so hold the edge value
    # rather than extrapolating a trend into bands nobody looked at.
    return np.interp(f_dst, f_src, gain, left=gain[0], right=gain[-1])


def apply_curve(x: np.ndarray, sr: int, gain: np.ndarray) -> np.ndarray:
    """Weighted overlap-add STFT filter. Length-preserving.

    Analysis AND synthesis are both windowed, so the running normaliser is the
    sum of w*w. Windowing only on analysis while dividing by w*w collapses the
    signal to near-silence.
    """
    if gain is None or len(x) < NFFT * 2:
        return x
    if len(gain) != NFFT // 2 + 1:
        return x

    w = np.hanning(NFFT)
    pad = NFFT
    xp = np.concatenate([np.zeros(pad), x.astype(np.float64), np.zeros(pad * 2)])
    out = np.zeros(len(xp))
    norm = np.zeros(len(xp))

    for i in range(0, len(xp) - NFFT, HOP):
        spec = np.fft.rfft(xp[i:i + NFFT] * w) * gain
        out[i:i + NFFT] += np.fft.irfft(spec, n=NFFT) * w
        norm[i:i + NFFT] += w * w

    good = norm > 1e-6
    out[good] /= norm[good]
    y = out[pad:pad + len(x)]

    # The curve adjusts balance, not loudness — keep the input's level.
    src_peak = float(np.abs(x).max())
    out_peak = float(np.abs(y).max())
    if out_peak > 1e-9 and src_peak > 0:
        y = y * (src_peak / out_peak)
    return y.astype(np.float32)


def load_curve(path: Path, sr: int | None = None) -> np.ndarray | None:
    """Load a saved curve, mapped onto `sr`'s FFT grid when one is given.

    `sr` is optional only so older callers keep working; pass it. Without it
    the curve is returned on whatever grid it was built for, which is only
    correct if the audio happens to share that sample rate.
    """
    if not path.exists():
        return None
    d = json.loads(path.read_text(encoding="utf-8"))
    gain = np.array(d["gain"], dtype=np.float64)
    if sr is None:
        return gain
    return resample_curve(gain, int(d.get("sr", sr)), int(d.get("nfft", NFFT)), sr)


def save_curve(path: Path, gain: np.ndarray, sr: int) -> None:
    path.write_text(json.dumps({"sr": sr, "nfft": NFFT, "gain": gain.tolist()}),
                    encoding="utf-8")
