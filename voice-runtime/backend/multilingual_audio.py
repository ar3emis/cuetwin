"""Remove extra generated words only after an exact transcript prefix match."""
import unicodedata


def words(text):
    return [''.join(c for c in token.lower() if unicodedata.category(c)[0] in 'LMN')
            for token in text.split() if any(unicodedata.category(c)[0] in 'LMN' for c in token)]


def trim_extra_tail(audio, sr, text, language, model):
    import numpy as np
    from scipy.signal import resample_poly
    import math
    divisor = math.gcd(sr, 16000)
    probe = resample_poly(audio, 16000 // divisor, sr // divisor).astype(np.float32)
    segments, _ = model.transcribe(probe, language=language, beam_size=1,
        temperature=0, max_new_tokens=256, condition_on_previous_text=False,
        word_timestamps=True)
    recognized = [word for segment in segments for word in (segment.words or [])]
    expected = words(text)
    tokens, ends = [], []
    for word in recognized:
        for token in words(word.word):
            tokens.append(token)
            ends.append(word.end)
    if expected and len(tokens) > len(expected) and tokens[:len(expected)] == expected:
        end = min(len(audio), int((ends[len(expected) - 1] + .08) * sr))
        return audio[:end], True
    return audio, False
