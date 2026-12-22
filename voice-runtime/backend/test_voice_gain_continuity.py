"""Regression: leveling must not introduce frame-edge or tail clicks."""
import numpy as np
from voice_level import even_speech_dynamics


def test_gain_is_continuous():
    sr = 24000
    t = np.arange(3 * sr + 137) / sr
    envelope = .14 + .09 * np.sin(2 * np.pi * .4 * t)
    x = (envelope * np.sin(2 * np.pi * 181 * t)).astype(np.float32)
    y = even_speech_dynamics(x, sr)
    valid = abs(x) > .002
    gain = y[valid] / x[valid]
    biggest_step = float(np.max(abs(np.diff(gain))))
    assert biggest_step < .005, f'Introduced gain step: {biggest_step:.5f}'
    assert len(y) == len(x) and np.isfinite(y).all()


if __name__ == '__main__':
    test_gain_is_continuous()
    print('PASS continuous gain, including partial final frame')
