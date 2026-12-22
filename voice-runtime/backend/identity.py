"""Speaker-identity scorer for generated chunks.

The trained voice's timbre already sits at the real-voice ceiling (a recent
take scored 0.95 against a 0.86 self-similarity mean). This module is a
tie-breaker and a safety net for the rare take that drifts into someone
else's accent, not the main accuracy lever — pronunciation is caught by
the word and phoneme judges.

Fail-open: any load or scoring error returns a neutral 1.0 so generation
never blocks on the embedder.
"""
from __future__ import annotations

from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
_enc = None
_centroid = None
_voice_centroids = {}


def voice_centroid(voice):
    """Use this voice's own references; never fall back to another person."""
    import voices
    directory = voices.voice_dir(voice)
    refs = sorted((directory / 'identity_refs').glob('*.wav')) or [directory / 'reference.wav']
    stamp = tuple((str(p), p.stat().st_mtime_ns, p.stat().st_size) for p in refs)
    cached = _voice_centroids.get(voice)
    if cached and cached[0] == stamp:
        return cached[1]
    from resemblyzer import preprocess_wav
    embeddings = [_enc.embed_utterance(preprocess_wav(p)) for p in refs]
    centroid = np.mean(embeddings, axis=0)
    norm = np.linalg.norm(centroid)
    if not np.isfinite(centroid).all() or norm <= 0:
        raise RuntimeError('Could not measure this voice identity')
    centroid = centroid / norm
    _voice_centroids[voice] = (stamp, centroid)
    return centroid


def _refs() -> list[Path]:
    return [
        ROOT / "gptsovits" / "prompt.wav",
        ROOT / "voices" / "sameek" / "reference.wav",
        ROOT / "gptsovits" / "prompt_cands4" / "cand_0" / "prompt.wav",
        ROOT / "gptsovits" / "prompts" / "cand_2" / "prompt.wav",
    ]


def _load():
    global _enc, _centroid
    if _centroid is not None:  # numpy array or the "off" sentinel
        return
    from resemblyzer import VoiceEncoder, preprocess_wav
    _enc = VoiceEncoder(verbose=False)
    embs = []
    for p in _refs():
        if not p.exists():
            continue
        try:
            e = _enc.embed_utterance(preprocess_wav(str(p)))
            n = np.linalg.norm(e)
            if n > 0:
                embs.append(e / n)
        except Exception as exc:
            print(f"[identity] skip {p.name}: {exc}", flush=True)
    if not embs:
        _centroid = "off"
        return
    c = np.mean(embs, axis=0)
    n = np.linalg.norm(c)
    _centroid = c / n if n > 0 else "off"


def score(audio: np.ndarray, sr: int, voice: str = '', strict: bool = False) -> float:
    """Cosine similarity to the speaker centroid, 0..1. Neutral 1.0 on error."""
    try:
        global _enc
        if voice:
            if _enc is None:
                from resemblyzer import VoiceEncoder
                _enc = VoiceEncoder(device='cpu', verbose=False)
            centroid = voice_centroid(voice)
        else:
            _load()
            centroid = _centroid
        if centroid is None or isinstance(centroid, str) or audio.size < sr // 4:
            if strict:
                raise RuntimeError('Voice identity could not be checked')
            return 1.0
        from resemblyzer import preprocess_wav
        wav = preprocess_wav(audio, source_sr=sr)
        e = _enc.embed_utterance(wav)
        n = np.linalg.norm(e)
        if n <= 0:
            if strict:
                raise RuntimeError('Voice embedding has no usable signal')
            return 1.0
        return float(np.clip((e / n) @ centroid, 0.0, 1.0))
    except Exception as exc:
        if strict:
            raise RuntimeError(f'Voice identity check failed: {exc}') from exc
        print(f"[identity] score skipped: {exc}", flush=True)
        return 1.0
