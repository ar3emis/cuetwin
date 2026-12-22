"""Promote a checked local adapter to one stable voice ID without deleting old takes."""
import argparse
import hashlib
import json
import os
import shutil
import time
from pathlib import Path


def write_json(path: Path, value: dict) -> None:
    pending = path.with_suffix(path.suffix + '.pending')
    pending.write_text(json.dumps(value, indent=2), encoding='utf-8')
    os.replace(pending, path)


def copy_checked(source: Path, destination: Path) -> None:
    if not source.is_file():
        raise FileNotFoundError(source)
    destination.parent.mkdir(parents=True, exist_ok=True)
    pending = destination.with_suffix(destination.suffix + '.pending')
    shutil.copy2(source, pending)
    if hashlib.sha256(source.read_bytes()).digest() != hashlib.sha256(pending.read_bytes()).digest():
        raise RuntimeError(f'Copy verification failed: {source}')
    os.replace(pending, destination)


def promote(root: Path, candidate_id: str, stable_id: str, expressive_id: str,
            segments: Path | None) -> dict:
    voices = root / 'voices'
    candidate, stable, expressive = (voices / name for name in
                                      (candidate_id, stable_id, expressive_id))
    if not stable.is_dir() or not candidate.is_dir() or not expressive.is_dir():
        raise FileNotFoundError('Stable, candidate, or expressive voice is missing')
    profile = json.loads((candidate / 'qwen3.json').read_text(encoding='utf-8-sig'))
    lively = json.loads((expressive / 'qwen3.json').read_text(encoding='utf-8-sig'))
    adapter = profile.get('adapter') or {}
    if not adapter.get('enabled') or not adapter.get('weights') or not adapter.get('speaker'):
        raise RuntimeError('Candidate has no trained adapter')
    weights = candidate / adapter['weights']
    expected = adapter.get('sha256')
    if expected and hashlib.sha256(weights.read_bytes()).hexdigest() != expected:
        raise RuntimeError('Candidate adapter does not match its training receipt')
    if not (candidate / 'reference.wav').is_file() or not lively.get('ref_text'):
        raise RuntimeError('A verified reference and expressive transcript are required')

    version = stable / 'versions' / candidate_id
    for filename in ('reference.wav', 'reference.txt', 'asr_aliases.json', 'phone_prior.json'):
        source = candidate / filename
        if source.is_file():
            copy_checked(source, version / filename)
    for filename in ('adapter.safetensors', 'speaker.safetensors'):
        copy_checked(candidate / 'adaptation' / filename, version / 'adaptation' / filename)
    lively_ref = expressive / lively['ref_wav']
    copy_checked(lively_ref, version / 'expression-reference.wav')

    profile['ref_wav'] = f'versions/{candidate_id}/reference.wav'
    profile['expression_ref_wav'] = f'versions/{candidate_id}/expression-reference.wav'
    profile['expression_ref_text'] = lively['ref_text']
    adapter['weights'] = f'versions/{candidate_id}/adaptation/adapter.safetensors'
    adapter['speaker'] = f'versions/{candidate_id}/adaptation/speaker.safetensors'
    adapter['reference_conditioning'] = False
    profile['adapter'] = adapter

    sources = []
    if segments:
        for line in segments.read_text(encoding='utf-8-sig').splitlines():
            row = json.loads(line)
            audio = Path(row['audio'])
            if audio.is_file():
                sources.append({'audio': str(audio), 'text': row['text'],
                                'source': row.get('source'), 'duration': row.get('duration')})
        if not sources:
            raise RuntimeError('No curated original recordings remain available')

    history = stable / 'history'
    history.mkdir(exist_ok=True)
    stamp = time.strftime('%Y%m%d-%H%M%S')
    copy_checked(stable / 'qwen3.json', history / f'qwen3-before-{stamp}.json')
    copy_checked(stable / 'voice.json', history / f'voice-before-{stamp}.json')
    # Switch the profile only after every referenced asset is installed.
    write_json(stable / 'qwen3.json', profile)
    copy_checked(candidate / 'reference.wav', stable / 'reference.wav')
    if (candidate / 'reference.txt').is_file():
        copy_checked(candidate / 'reference.txt', stable / 'reference.txt')
    for filename in ('asr_aliases.json', 'phone_prior.json'):
        if (candidate / filename).is_file():
            copy_checked(candidate / filename, stable / filename)
    if sources:
        write_json(stable / 'training_sources.json', {'version': 1, 'sources': sources})
    meta = json.loads((stable / 'voice.json').read_text(encoding='utf-8-sig'))
    trained = json.loads((candidate / 'voice.json').read_text(encoding='utf-8-sig'))
    meta.update(status='ready', protected=True, qwen_training=trained.get('qwen_training'),
                description='One local voice, trained on the curated original mic recordings',
                note=f'Active adapter: {candidate_id}; all older versions remain available for rollback.',
                active_training_version=candidate_id, updated=time.time())
    write_json(stable / 'voice.json', meta)
    for duplicate in voices.iterdir():
        if not duplicate.is_dir() or not duplicate.name.startswith(f'{stable_id}-') or not (duplicate / 'voice.json').is_file():
            continue
        duplicate_meta = json.loads((duplicate / 'voice.json').read_text(encoding='utf-8-sig'))
        duplicate_meta['archived'] = True
        write_json(duplicate / 'voice.json', duplicate_meta)
    return {'voice': stable_id, 'version': candidate_id, 'curated_clips': len(sources),
            'minutes': adapter.get('training_minutes')}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--runtime', type=Path, required=True)
    parser.add_argument('--candidate', required=True)
    parser.add_argument('--stable', required=True)
    parser.add_argument('--expressive', required=True)
    parser.add_argument('--segments', type=Path)
    args = parser.parse_args()
    print(json.dumps(promote(args.runtime, args.candidate, args.stable,
                             args.expressive, args.segments)))
