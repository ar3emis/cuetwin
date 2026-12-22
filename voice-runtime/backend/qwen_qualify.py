"""Fail-closed selection and independent final evaluation of a local clone."""
import argparse
import json
import os
from pathlib import Path

os.environ.setdefault('HF_HUB_OFFLINE', '1')
os.environ.setdefault('TRANSFORMERS_OFFLINE', '1')
import numpy as np
from clone_quality import acoustic, assess, choose_candidate, fingerprint, word_errors, write_json

ROOT = Path(__file__).resolve().parent.parent


def checkpoint_id(candidate_id):
    return candidate_id[:-4] if candidate_id.endswith('-icl') else candidate_id


def run(args):
    from faster_whisper import WhisperModel
    from resemblyzer import VoiceEncoder, preprocess_wav
    work = args.work
    profile = json.loads((work/'calibration.json').read_text())
    centroid = np.load(work/'speaker_centroid.npy')
    encoder = VoiceEncoder(device='cpu', verbose=False)
    asr = WhisperModel(str(ROOT/'models/whisper/large-v3'), device='cpu', compute_type='int8', cpu_threads=4, local_files_only=True)
    scripts = json.loads((work/('test-prompts.json' if args.test else 'prompts.json')).read_text())
    selection = json.loads((work/'selection.json').read_text()) if args.test else None
    directories = sorted((work/('test-audio' if args.test else 'auditions')).glob('*'))
    expected_ids = [selection['candidate']] if args.test else ['baseline'] + [candidate for p in sorted((work/'checkpoints').glob('epoch-*.safetensors')) for candidate in (p.stem, f'{p.stem}-icl')]
    reports = []
    for cid in expected_ids:
        directory = next((d for d in directories if d.name == cid), None)
        if directory is None:
            raise RuntimeError(f'Missing audition directory: {cid}')
        samples = []
        for script in scripts:
            path = directory/f"{script['id']}.wav"
            metadata = json.loads(path.with_suffix('.json').read_text())
            expected_checkpoint = fingerprint(work/'checkpoints'/f'{checkpoint_id(cid)}.safetensors') if cid != 'baseline' else None
            if metadata['text'] != script['text'] or metadata['sha256'] != fingerprint(path) or metadata['checkpoint_sha256'] != expected_checkpoint:
                raise RuntimeError('Audition no longer matches its script or checkpoint')
            segments, _ = asr.transcribe(str(path), language=script.get('language', profile['primary_language']), beam_size=1, word_timestamps=True, condition_on_previous_text=False, vad_filter=False)
            segments = list(segments)
            heard = ' '.join(s.text.strip() for s in segments)
            words = [w for s in segments for w in (s.words or [])]
            embedding = encoder.embed_utterance(preprocess_wav(path))
            embedding /= max(float(np.linalg.norm(embedding)), 1e-9)
            row = dict(id=script['id'], text=script['text'], heard=heard, sha256=metadata['sha256'],
                word_errors=word_errors(script['text'], heard),
                unclear_fraction=sum(w.probability < .4 for w in words)/max(1,len(words)) if words else 1,
                speaker_similarity=float(embedding @ centroid), **acoustic(path, script['text']))
            row['issues'] = assess(row, profile)
            # Multi-sentence scripts need actual audible space between utterances.
            if len(metadata['chunks']) > 1 and row['pause_seconds'] < (len(metadata['chunks'])-1)*profile['pause_ms']/1000*.8:
                row['issues'].append('missing_sentence_pauses')
            samples.append(row)
            print(json.dumps(dict(stage='qualify', detail=f"{cid}/{script['id']}: {', '.join(row['issues']) or 'checks passed'}")), flush=True)
        reports.append(dict(candidate=cid, samples=samples))
    write_json(work/('final_quality.json' if args.test else 'candidate_quality.json'), reports)
    if args.test:
        chosen = choose_candidate(reports)
        write_json(work/'quality.json', dict(version=1, status='passed' if chosen else 'needs_review',
            candidate=selection['candidate'], validation='independent held-out phrases',
            checkpoint_sha256=fingerprint(work/'checkpoints'/f"{checkpoint_id(selection['candidate'])}.safetensors") if selection['candidate'] != 'baseline' else None,
            limits='Automated acoustic and transcription checks cannot certify human-perceived identity, vowel accuracy or naturalness.',
            reports=reports))
        if not chosen:
            raise RuntimeError('Independent voice checks did not pass. The candidate was saved for diagnosis and was not published.')
    else:
        chosen = choose_candidate(reports)
        write_json(work/'retry.json', {r['candidate']:[s['id'] for s in r['samples'] if s['issues']] for r in reports if any(s['issues'] for s in r['samples'])})
        write_json(work/'selection.json', dict(candidate=chosen['candidate'] if chosen else None))


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--work', type=Path, required=True)
    parser.add_argument('--test', action='store_true')
    run(parser.parse_args())
