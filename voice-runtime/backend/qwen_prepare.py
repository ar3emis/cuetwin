"""Create speaker-specific Qwen training data from original uploaded recordings."""
import argparse
import json
import os
import re
from collections import Counter
from pathlib import Path

os.environ.setdefault('HF_HUB_OFFLINE', '1')
os.environ.setdefault('TRANSFORMERS_OFFLINE', '1')
import numpy as np
import soundfile as sf
from clone_quality import acoustic, calibration, fingerprint, tokens, write_json
from qwen_languages import LANGUAGES, NOVEL_PROMPTS

ROOT = Path(__file__).resolve().parent.parent


def sentence_spans(words, duration):
    """Only cut at a transcribed sentence boundary; never force-cut a spoken word."""
    group = []
    for i, word in enumerate(words):
        group.append(word)
        if not re.search(r'[.!?。！？][\"\u201d\u2019\')]*$', word.word.strip()):
            continue
        previous = words[i-len(group)] if i-len(group) >= 0 else None
        following = words[i+1] if i+1 < len(words) else None
        start = max(0, group[0].start-.24, (previous.end+group[0].start)/2 if previous else 0)
        end = min(duration, word.end+.30, (word.end+following.start)/2 if following else duration)
        yield start, end, group
        group = []
    # Trailing fragments without sentence closure are intentionally excluded.


def prepare(work, raw):
    from faster_whisper import WhisperModel
    from resemblyzer import VoiceEncoder, preprocess_wav
    model = WhisperModel(str(ROOT/'models/whisper/large-v3'), device='cpu', compute_type='int8', cpu_threads=4, local_files_only=True)
    encoder = VoiceEncoder(device='cpu', verbose=False)
    wavs = work/'wavs'
    wavs.mkdir(parents=True, exist_ok=True)
    accepted, rejected, seen, hashes = [], Counter(), set(), set()
    sources = sorted(raw.glob('*.wav'))
    for source_no, path in enumerate(sources):
        digest = fingerprint(path)
        if digest in hashes:
            rejected['duplicate_recording'] += 1
            continue
        hashes.add(digest)
        x, sr = sf.read(path, dtype='float32', always_2d=True)
        x = x.mean(axis=1)
        segments, info = model.transcribe(str(path), beam_size=5, word_timestamps=True, condition_on_previous_text=False, vad_filter=True)
        language = str(info.language or '').lower()
        if language not in LANGUAGES:
            supported = ', '.join(name for _, name in LANGUAGES.values())
            raise RuntimeError(f'This professional clone supports {supported}. One recording was detected as {language or "unknown"}.')
        words = [w for s in segments if s.no_speech_prob < .5 and s.avg_logprob > -1 for w in (s.words or [])]
        for j, (start, end, group) in enumerate(sentence_spans(words, len(x)/sr)):
            text = ' '.join(w.word.strip() for w in group)
            key = ' '.join(tokens(text))
            if key in seen:
                rejected['duplicate_transcript'] += 1
                continue
            if not 2.5 <= end-start <= 14 or len(tokens(text)) < 5 or np.mean([w.probability for w in group]) < .85:
                rejected['short_long_or_uncertain_phrase'] += 1
                continue
            dest = wavs/f'{source_no:03d}_{j:05d}.wav'
            sf.write(dest, x[int(start*sr):int(end*sr)], sr, subtype='PCM_16')
            stats = acoustic(dest, text, pitch=False)
            if stats['clipped_fraction'] > .001 or stats['noise_ratio'] > .18 or stats['duty'] < .45 or not 1 <= stats['active_rate'] <= 7 or stats['tail_seconds'] < .08:
                rejected['clipping_noise_or_cut_ending'] += 1
                dest.unlink()
                continue
            embedding = encoder.embed_utterance(preprocess_wav(dest))
            embedding /= max(float(np.linalg.norm(embedding)), 1e-9)
            accepted.append(dict(audio=str(dest), text=text, source=path.name, duration=end-start,
                                 speech_seconds=stats['speech_seconds'], start=start, end=end,
                                 sha256=fingerprint(dest), language=language, embedding=embedding))
            seen.add(key)
        print(json.dumps(dict(stage='prepare', pct=5+20*(source_no+1)/max(1,len(sources)), detail=f'Checked {source_no+1}/{len(sources)} recordings; {len(accepted)} clean phrases')), flush=True)
    if len(accepted) < 30:
        write_json(work/'sample_report.json', dict(accepted=len(accepted), rejected=dict(rejected)))
        raise RuntimeError('Not enough complete, clear phrases. Add at least ten minutes of clean supported-language speech from one speaker; keep sentence endings in the recordings.')
    matrix = np.stack([r['embedding'] for r in accepted])
    centroid = matrix.mean(axis=0)
    centroid /= np.linalg.norm(centroid)
    similarities = matrix @ centroid
    median = float(np.median(similarities))
    mask = similarities >= max(.65, median-.12)
    if float(mask.mean()) < .85:
        raise RuntimeError('Recordings have inconsistent speaker identity or recording conditions. Use one speaker and a consistent microphone without background speakers.')
    rejected['speaker_outlier'] += int((~mask).sum())
    accepted = [r for r, keep in zip(accepted,mask) if keep]
    for row in accepted:
        row.pop('embedding')
    # Entire source recordings are held out when possible. A single upload uses
    # disjoint chronological phrases. Global transcript de-duplication precedes this.
    groups = {}
    for row in accepted:
        groups.setdefault(row['source'], []).append(row)
    ordered = sorted(groups.values(), key=lambda g: sum(r['duration'] for r in g), reverse=True)
    splits = dict(train=[], validation=[], test=[])
    if len(ordered) >= 3 and all(sum(r['duration'] for r in g) >= 20 for g in ordered[:3]):
        splits['train'] = ordered[0]
        splits['validation'] = ordered[1]
        splits['test'] = ordered[2]
        for group in ordered[3:]:
            splits['train'].extend(group)
    else:
        n = max(6, len(accepted)//10)
        splits = dict(train=accepted[:-2*n], validation=accepted[-2*n:-n], test=accepted[-n:])
    report = dict(version=1, rejected=dict(rejected), splits={k:dict(clips=len(v), seconds=sum(r['duration'] for r in v)) for k,v in splits.items()})
    write_json(work/'sample_report.json', report)
    if report['splits']['train']['seconds'] < 600 or min(len(v) for v in splits.values()) < 6:
        raise RuntimeError('After screening and reserving test phrases, less than ten minutes of training speech remain. Add more clear recordings; rejected counts are saved in sample_report.json.')
    for name, rows in splits.items():
        (work/f'{name}.jsonl').write_text(''.join(json.dumps(r)+'\n' for r in rows), encoding='utf-8')
    language_seconds = Counter()
    for row in accepted:
        language_seconds[row['language']] += row['duration']
    primary_language = language_seconds.most_common(1)[0][0]
    refs = sorted(splits['train'], key=lambda r: (r['language'] != primary_language, abs(r['duration']-6)))[:12]
    embeddings = np.stack([encoder.embed_utterance(preprocess_wav(Path(r['audio']))) for r in refs])
    centroid = embeddings.mean(0); centroid /= np.linalg.norm(centroid)
    np.save(work/'speaker_centroid.npy', centroid)
    real = [acoustic(r['audio'], r['text']) for r in splits['validation'][:12]]
    profile = calibration(real)
    real_similarity = [float(encoder.embed_utterance(preprocess_wav(Path(r['audio']))) @ centroid) for r in splits['validation'][:12]]
    profile['identity_min'] = max(.65, float(np.percentile(real_similarity, 10))-.04)
    profile['reference'] = refs[0]
    profile['identity_refs'] = refs[:6]
    profile['primary_language'] = primary_language
    profile['languages'] = [code for code, _ in language_seconds.most_common()]
    write_json(work/'calibration.json', profile)
    novel_short, novel_paragraph = NOVEL_PROMPTS[primary_language]
    write_json(work/'prompts.json', [dict(id=f'validation-{i}', text=r['text'], language=r['language']) for i,r in enumerate(splits['validation'][:4])] + [
        dict(id='novel-short', text=novel_short, language=primary_language),
        dict(id='novel-paragraph', text=novel_paragraph, language=primary_language)])
    write_json(work/'test-prompts.json', [dict(id=f'test-{i}', text=r['text'], language=r['language']) for i,r in enumerate(splits['test'][:4])])


def encode(work):
    from qwen_tts import Qwen3TTSTokenizer
    tokenizer = Qwen3TTSTokenizer.from_pretrained(str(ROOT/'models/Qwen3-TTS-12Hz-1.7B-Base/speech_tokenizer'), device_map='cuda:0', local_files_only=True)
    for split in ['train', 'validation']:
        rows = [json.loads(s) for s in (work/f'{split}.jsonl').read_text().splitlines()]
        path = work/f'{split}_codes.jsonl'
        with path.with_suffix('.tmp').open('w', encoding='utf-8') as f:
            for i, row in enumerate(rows):
                row['audio_codes'] = tokenizer.encode(row['audio']).audio_codes[0].cpu().tolist()
                f.write(json.dumps(row)+'\n')
                if i%20 == 0:
                    print(json.dumps(dict(stage='encode', detail=f'{split}: {i+1}/{len(rows)} phrases')), flush=True)
        path.with_suffix('.tmp').replace(path)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('stage', choices=['prepare', 'encode'])
    parser.add_argument('--work', type=Path, required=True)
    args = parser.parse_args()
    prepare(args.work, args.work/'raw') if args.stage == 'prepare' else encode(args.work)
