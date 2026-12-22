"""Prepare a short, multilingual reference without fine-tuning or new recordings."""
import argparse
import json
import os
from pathlib import Path

os.environ.setdefault('HF_HUB_OFFLINE', '1')
os.environ.setdefault('TRANSFORMERS_OFFLINE', '1')


def prepare(work: Path):
    import numpy as np
    import soundfile as sf
    from faster_whisper import WhisperModel

    root = Path(__file__).resolve().parent.parent
    print('Loading local speech recognition; existing recordings are preserved', flush=True)
    model = WhisperModel(str(root / 'models/whisper/large-v3'), device='cpu',
                         compute_type='int8', cpu_threads=4, local_files_only=True)
    candidates = []
    files = sorted((work / 'raw').glob('*.wav'))
    for index, path in enumerate(files):
        print(f'Transcribing sample {index + 1}/{len(files)}; detecting language', flush=True)
        segments, info = model.transcribe(str(path), beam_size=1, temperature=0,
            max_new_tokens=256, condition_on_previous_text=False, vad_filter=True)
        audio, sr = sf.read(path, dtype='float32', always_2d=True)
        audio = audio.mean(axis=1)
        group = []
        for segment in segments:
            print(f'Sample {index + 1}/{len(files)}: {segment.end:.0f}s transcribed ({info.language})', flush=True)
            if segment.no_speech_prob > .6 or segment.avg_logprob < -1 or not segment.text.strip():
                continue
            if group and segment.end - group[0].start > 20:
                group = []
            group.append(segment)
            start, end = max(0, group[0].start - .15), min(len(audio) / sr, segment.end + .2)
            if not 3 <= end - start <= 22:
                continue
            clip = audio[int(start * sr):int(end * sr)]
            if len(clip) == 0 or np.sqrt(np.mean(clip ** 2)) < .002:
                continue
            text = ' '.join(s.text.strip() for s in group)
            candidates.append((sum(s.avg_logprob for s in group) / len(group),
                               clip.copy(), sr, text, info.language, str(path)))
    if not candidates:
        raise RuntimeError('No clear 3–22 second speech passage found. Your samples are saved; try another saved sample.')
    _, audio, sr, text, language, source = max(candidates, key=lambda row: row[0])
    sf.write(work / 'reference.wav', audio, sr, subtype='PCM_16')
    (work / 'reference.json').write_text(json.dumps({
        'text': text, 'language': language, 'source': source,
        'seconds': len(audio) / sr,
    }, ensure_ascii=False, indent=2), encoding='utf-8')
    print(f'Reference ready ({language}); saving clone', flush=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('work', type=Path)
    prepare(parser.parse_args().work)
