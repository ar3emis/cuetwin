"""Inventory untouched CueTwin mic takes for the next local voice training run."""
import argparse
import json
import os
import re
from pathlib import Path

RAW_MIC = re.compile(r'voice-20\d\d-\d\d-\d\dT\d\d-\d\d-\d\d\.wav$', re.I)


def collect(voice_dir: Path, roots: list[Path]) -> dict:
    saved = json.loads((voice_dir / 'training_sources.json').read_text(encoding='utf-8-sig'))
    known = {str(row.get('source') or Path(row['audio']).stem).casefold()
             for row in saved['sources']}
    found: dict[str, Path] = {}
    for root in roots:
        if not root.is_dir():
            continue
        for path in root.rglob('voice-20*.wav'):
            if RAW_MIC.fullmatch(path.name) and path.stat().st_size > 4096:
                found.setdefault(path.stem.casefold(), path)
    pending = [{'audio': str(path), 'source': stem, 'bytes': path.stat().st_size}
               for stem, path in sorted(found.items()) if stem not in known]
    result = {'version': 1, 'roots': [str(root) for root in roots],
              'recordings': pending}
    destination = voice_dir / 'pending_original_recordings.json'
    temporary = destination.with_suffix('.json.pending')
    temporary.write_text(json.dumps(result, indent=2), encoding='utf-8')
    os.replace(temporary, destination)
    metadata = voice_dir / 'voice.json'
    voice = json.loads(metadata.read_text(encoding='utf-8-sig'))
    voice['pending_recordings'] = len(pending)
    temporary_metadata = metadata.with_suffix('.json.pending')
    temporary_metadata.write_text(json.dumps(voice, indent=2), encoding='utf-8')
    os.replace(temporary_metadata, metadata)
    return {'saved_training_clips': len(saved['sources']), 'pending_raw_recordings': len(pending),
            'manifest': str(destination)}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--voice-dir', type=Path, required=True)
    parser.add_argument('--root', type=Path, action='append', required=True)
    args = parser.parse_args()
    print(json.dumps(collect(args.voice_dir, args.root)))
