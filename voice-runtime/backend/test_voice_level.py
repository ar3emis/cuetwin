"""Loudness consistency for cloned voice chunks.
Run: D:\\Applications\\VoiceStudio\\backend\\venv\\Scripts\\python.exe voice-runtime/backend/test_voice_level.py
"""
from __future__ import annotations

import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from voice_level import (  # noqa: E402
    even_speech_dynamics,
    flatten_take_level,
    match_piece_levels,
    normalize_voice_level,
    prepare_voice_chunk,
    speech_level_db,
    window_speech_levels,
)


def _tone(sr: int, seconds: float, amp: float, freq: float = 180.0) -> np.ndarray:
    t = np.arange(int(sr * seconds), dtype=np.float64) / sr
    # Slight amplitude modulation so the speech gate sees real frames.
    env = 0.85 + 0.15 * np.sin(2 * np.pi * 3.0 * t)
    return (amp * env * np.sin(2 * np.pi * freq * t)).astype(np.float32)


def _silence(sr: int, seconds: float) -> np.ndarray:
    return np.zeros(int(sr * seconds), dtype=np.float32)


def test_normalize_brings_quiet_and_loud_to_same_target():
    sr = 24000
    quiet = _tone(sr, 1.2, 0.04)
    loud = _tone(sr, 1.2, 0.45)
    q = speech_level_db(normalize_voice_level(quiet, sr), sr)
    l = speech_level_db(normalize_voice_level(loud, sr), sr)
    assert q is not None and l is not None
    assert abs(q - l) < 0.6, (q, l)
    assert abs(q + 19.0) < 1.0, q


def test_match_piece_levels_uses_absolute_target():
    sr = 24000
    pieces = [_tone(sr, 0.9, 0.05), _tone(sr, 0.9, 0.4), _tone(sr, 0.9, 0.12)]
    before = [speech_level_db(p, sr) for p in pieces]
    matched = match_piece_levels(pieces, sr)
    levels = [speech_level_db(p, sr) for p in matched]
    assert all(lv is not None for lv in levels)
    spread = max(levels) - min(levels)
    before_spread = max(before) - min(before)
    assert before_spread > 10.0, before
    assert spread < before_spread - 4.0, (before, levels)
    assert spread < 12.0, levels


def test_even_dynamics_flattens_hot_then_quiet_clause():
    sr = 24000
    hot = _tone(sr, 1.2, 0.40)
    quiet = _tone(sr, 1.2, 0.14)
    raw = np.concatenate([hot, _silence(sr, 0.2), quiet])
    n = int(sr * 1.2)
    before_spread = abs(speech_level_db(raw[:n], sr) - speech_level_db(raw[-n:], sr))
    fixed = even_speech_dynamics(raw, sr)
    after_spread = abs(speech_level_db(fixed[:n], sr) - speech_level_db(fixed[-n:], sr))
    assert before_spread > 6.0, before_spread
    assert after_spread < 2.5, (before_spread, after_spread)


def test_prepare_chunk_matches_across_gains():
    sr = 24000
    a = prepare_voice_chunk(_tone(sr, 1.0, 0.06), sr)
    b = prepare_voice_chunk(_tone(sr, 1.0, 0.35), sr)
    la, lb = speech_level_db(a, sr), speech_level_db(b, sr)
    assert abs(la - lb) < 2.5, (la, lb)


def test_flatten_take_holds_1s_windows():
    sr = 24000
    loud = _tone(sr, 1.4, 0.32)
    quiet = _tone(sr, 1.4, 0.10)
    raw = np.concatenate([loud, _silence(sr, 0.28), quiet])
    n = int(sr * 1.4)
    before = abs(speech_level_db(raw[:n], sr) - speech_level_db(raw[-n:], sr))
    fixed = flatten_take_level(raw, sr)
    after = abs(speech_level_db(fixed[:n], sr) - speech_level_db(fixed[-n:], sr))
    assert before > 6.0, before
    assert after < before - 1.0, (before, after)


if __name__ == "__main__":
    tests = [
        test_normalize_brings_quiet_and_loud_to_same_target,
        test_match_piece_levels_uses_absolute_target,
        test_even_dynamics_flattens_hot_then_quiet_clause,
        test_prepare_chunk_matches_across_gains,
        test_flatten_take_holds_1s_windows,
    ]
    failed = 0
    for fn in tests:
        try:
            fn()
            print("ok", fn.__name__)
        except Exception as exc:
            failed += 1
            print("FAIL", fn.__name__, exc)
    sys.exit(1 if failed else 0)
