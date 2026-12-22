"""WSOLA time-stretch for speech (numpy only).

Used to bring a chunk whose articulation rate fell outside the speaker's own
band back into it after synthesis. GPT-SoVITS's speed_factor is not an
option for this: it stretches the semantic token stream and smears
consonants (see GenerateRequest.speed). WSOLA keeps every sample of the
original waveform and only repeats or skips whole pitch periods at
similarity-matched positions, so pitch, timbre and consonant spectra are
untouched; at ratios inside 0.85-1.2 it is transparent on narration.

stretch(x, sr, ratio): ratio > 1 lengthens (slows), < 1 shortens (speeds up).
"""
import numpy as np


def stretch(x: np.ndarray, sr: int, ratio: float,
            win_ms: float = 40.0, tol_ms: float = 8.0) -> np.ndarray:
    if x.size == 0 or abs(ratio - 1.0) < 1e-3:
        return x
    x = x.astype(np.float32)
    win = max(64, int(sr * win_ms / 1000))
    hop_out = win // 2                        # synthesis hop (50% overlap)
    hop_in = hop_out / ratio                   # analysis hop
    tol = max(1, int(sr * tol_ms / 1000))
    w = np.hanning(win).astype(np.float32)

    n_out = int(len(x) * ratio) + win
    y = np.zeros(n_out + win, dtype=np.float32)
    norm = np.zeros_like(y)

    # First frame copied as-is; subsequent frames are chosen near the nominal
    # analysis position so that their overlap region best matches what is
    # already in the output (natural continuation).
    pos_in = 0.0
    pos_out = 0
    prev_tail = None                            # x samples that followed the last frame
    k = 0
    while pos_out + win <= n_out and pos_in + win <= len(x):
        nominal = int(round(pos_in))
        if prev_tail is None or k == 0:
            best = nominal
        else:
            lo = max(0, nominal - tol)
            hi = min(len(x) - win, nominal + tol)
            if hi <= lo:
                best = max(0, min(nominal, len(x) - win))
            else:
                # Compare candidate overlap halves against the natural
                # continuation of the previous frame (cross-correlation).
                seg = prev_tail
                cands = np.lib.stride_tricks.sliding_window_view(
                    x[lo:hi + hop_out], hop_out)[: hi - lo + 1]
                num = cands @ seg
                den = np.sqrt((cands ** 2).sum(axis=1) * (seg @ seg) + 1e-9)
                best = lo + int(np.argmax(num / den))
        frame = x[best:best + win]
        y[pos_out:pos_out + win] += frame * w
        norm[pos_out:pos_out + win] += w
        # What would naturally follow this frame at the synthesis hop.
        nxt = best + hop_out
        prev_tail = x[nxt:nxt + hop_out] if nxt + hop_out <= len(x) else None
        if prev_tail is not None and prev_tail.size < hop_out:
            prev_tail = None
        pos_out += hop_out
        pos_in += hop_in
        k += 1

    out = y[:pos_out + win]
    nz = norm[:pos_out + win] > 1e-3
    out[nz] /= norm[:pos_out + win][nz]
    # Trim the unfilled synthesis tail.
    return out[: int(len(x) * ratio)].astype(np.float32)
