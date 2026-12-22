"""Local, per-speaker measurements. Passing is not a claim of perceptual perfection."""
import hashlib
import json
import math
import re
import unicodedata
import time
from pathlib import Path

import numpy as np
import soundfile as sf

VERSION = 1


def write_json(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + '.tmp')
    tmp.write_text(json.dumps(value, indent=2, allow_nan=False), encoding='utf-8')
    # Windows readers and scanners can briefly deny replacement of the
    # progress file. Preserve atomic writes and retry that transient lock.
    for attempt in range(8):
        try:
            tmp.replace(path)
            break
        except PermissionError:
            if attempt == 7:
                raise
            time.sleep(.05 * (attempt + 1))


def fingerprint(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def tokens(text):
    from textnorm import normalize
    source = str(text or '')
    # The legacy normalizer deliberately strips characters outside its English
    # training alphabet. Preserve native script for multilingual ASR checks.
    clean = normalize(source) if not any(ord(ch) > 127 and ch.isalnum() for ch in source) else source
    clean = unicodedata.normalize('NFKC', clean).lower().replace('’', "'")
    result = []
    for unit in re.findall(r"[^\W_]+(?:'[^\W_]+)*", clean, flags=re.UNICODE):
        if any('\u3040' <= ch <= '\u30ff' or '\u3400' <= ch <= '\u9fff' for ch in unit):
            result.extend(ch for ch in unit if ch.isalnum())
        else:
            # ASR cannot distinguish an apostrophe in a spoken possessive:
            # "character's head" and "characters head" sound identical.
            result.append(re.sub(r"'s$", 's', unit))
    return result


def word_errors(expected, heard):
    a, b = tokens(expected), tokens(heard)
    prev = list(range(len(b) + 1))
    for i, word in enumerate(a, 1):
        cur = [i]
        for j, other in enumerate(b, 1):
            cur.append(min(cur[-1] + 1, prev[j] + 1, prev[j-1] + (word != other)))
        prev = cur
    return prev[-1]


def acoustic(path, text='', pitch=True):
    x, sr = sf.read(path, dtype='float32', always_2d=True)
    x = x.mean(axis=1)
    if len(x) < sr or not np.isfinite(x).all():
        raise ValueError('Audio is too short or contains invalid samples')
    hop = max(1, sr // 100)
    frames = x[:len(x)//hop*hop].reshape(-1, hop)
    rms = np.sqrt(np.mean(frames * frames, axis=1) + 1e-12)
    threshold = max(float(np.percentile(rms, 95)) * .035, .0003)
    active = rms > threshold
    idx = np.flatnonzero(active)
    if not len(idx):
        raise ValueError('No audible speech')
    gaps, start = [], None
    for i in range(int(idx[0]), int(idx[-1]) + 1):
        if not active[i] and start is None:
            start = i
        elif active[i] and start is not None:
            if i-start >= 12:
                gaps.append((i-start) * hop / sr)
            start = None
    result = dict(seconds=len(x)/sr, speech_seconds=float(active.sum())*hop/sr,
                  active_rate=len(tokens(text))/max(.01, float(active.sum())*hop/sr),
                  clipped_fraction=float(np.mean(np.abs(x) >= .995)),
                  peak=float(np.max(np.abs(x))), duty=float(active.mean()),
                  tail_seconds=(len(x)-(int(idx[-1])+1)*hop)/sr,
                  pause_seconds=float(sum(gaps)), pauses=gaps,
                  noise_ratio=float(np.percentile(rms, 10)/max(np.percentile(rms, 90), 1e-9)))
    if pitch:
        import librosa
        # Compare the final voiced contour, not silence after it. No pitch correction.
        end = min(len(x), (int(idx[-1])+1)*hop)
        y = librosa.resample(x[max(0, end-int(1.6*sr)):end], orig_sr=sr, target_sr=16000)
        f0, voiced, _ = librosa.pyin(y, sr=16000, fmin=50, fmax=600, frame_length=1024, hop_length=160)
        values = f0[voiced & np.isfinite(f0)]
        if len(values) < 12:
            result.update(ending_semitones=None, f0_median=None)
        else:
            n = max(3, len(values)//3)
            result.update(ending_semitones=float(12*np.log2(np.median(values[-n:])/np.median(values[:n]))),
                          f0_median=float(np.median(values)))
    return result


def band(values, floor_width):
    values = [float(v) for v in values if v is not None and math.isfinite(v)]
    if len(values) < 3:
        raise ValueError('Not enough reliable reference measurements')
    lo, hi = np.percentile(values, [10, 90])
    mid = float(np.median(values))
    return [float(min(lo, mid-floor_width)), float(max(hi, mid+floor_width))]


def calibration(rows):
    # A fixed Sameek-specific target must never leak into another speaker.
    return dict(version=VERSION,
                active_rate=band([r['active_rate'] for r in rows], .45),
                ending_semitones=band([r['ending_semitones'] for r in rows], 2.0),
                f0_median=band([r['f0_median'] for r in rows], 15),
                noise_ratio_max=max(.06, float(np.percentile([r['noise_ratio'] for r in rows], 90))*1.5),
                pause_ms=int(np.clip(np.median([p for r in rows for p in r['pauses']] or [.32])*1000, 200, 650)),
                max_utterance_words=int(np.clip(np.median([r['active_rate']*r['speech_seconds'] for r in rows]), 12, 32)))


def assess(row, profile):
    issues = []
    if row.get('word_errors', 1) != 0:
        issues.append('missing_or_changed_words')
    if row.get('unclear_fraction', 1) > .08:
        issues.append('unclear_words')
    if row.get('clipped_fraction', 1) > .001:
        issues.append('clipping')
    if row.get('tail_seconds', 0) < .08:
        issues.append('cut_off_ending')
    if row.get('noise_ratio', 1) > profile['noise_ratio_max']:
        issues.append('background_noise')
    if row.get('speaker_similarity', -1) < profile['identity_min']:
        issues.append('speaker_drift')
    for key, label in [('active_rate', 'pace'), ('ending_semitones', 'ending_tone'), ('f0_median', 'pitch')]:
        value = row.get(key)
        if value is None or not math.isfinite(value) or not profile[key][0] <= value <= profile[key][1]:
            issues.append(label)
    return issues


def choose_candidate(reports):
    passing = [r for r in reports if r['samples'] and all(not s['issues'] for s in r['samples'])]
    # Never compensate missing words or bad pacing with a high identity score.
    return max(passing, key=lambda r: min(s['speaker_similarity'] for s in r['samples']), default=None)
