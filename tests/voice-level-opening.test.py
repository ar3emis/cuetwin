"""The opening clause of a take should not stay hotter than the rest."""
import sys
import unittest
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'voice-runtime' / 'backend'))
from voice_level import tame_opening_clause


class OpeningClauseTests(unittest.TestCase):
    def test_hot_opening_is_pulled_toward_the_rest(self):
        sr = 16000
        n = int(sr * 2.4)
        t = np.arange(n, dtype=np.float32) / sr
        x = np.zeros(n, dtype=np.float32)
        split = int(sr * 0.8)
        x[:split] = 0.62 * np.sin(2 * np.pi * 180 * t[:split])
        x[split:] = 0.16 * np.sin(2 * np.pi * 180 * t[split:])
        y = tame_opening_clause(x, sr)
        first = float(np.sqrt(np.mean(y[: int(sr * 0.5)] ** 2)))
        rest = float(np.sqrt(np.mean(y[int(sr * 1.1) : int(sr * 2.0)] ** 2)))
        raw_first = float(np.sqrt(np.mean(x[: int(sr * 0.5)] ** 2)))
        self.assertLess(first / rest, 2.2)
        self.assertLess(first, raw_first * 0.85)

    def test_even_take_is_left_alone(self):
        sr = 16000
        t = np.arange(int(sr * 2.0), dtype=np.float32) / sr
        x = (0.25 * np.sin(2 * np.pi * 180 * t)).astype(np.float32)
        y = tame_opening_clause(x, sr)
        self.assertLess(float(np.max(np.abs(y - x))), 0.02)


if __name__ == '__main__':
    unittest.main()
