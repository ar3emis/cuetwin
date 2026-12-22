import json
import re
import sys
from pathlib import Path


def complete(folder):
    indexes = list(folder.glob('*.index.json'))
    for index in indexes:
        refs = set(json.loads(index.read_text()).get('weight_map', {}).values())
        if refs:
            return all((folder / name).is_file() and (folder / name).stat().st_size > 1024 * 1024 for name in refs)
    shards = list(folder.glob('model-*-of-*.safetensors'))
    if shards:
        match = re.fullmatch(r'model-(\d+)-of-(\d+)\.safetensors', shards[0].name)
        if not match:
            return False
        width, count = len(match[1]), int(match[2])
        return all((folder / f'model-{i:0{width}d}-of-{count:0{width}d}.safetensors').is_file()
                   and (folder / f'model-{i:0{width}d}-of-{count:0{width}d}.safetensors').stat().st_size > 1024 * 1024
                   for i in range(1, count + 1))
    return any((folder / name).is_file() and (folder / name).stat().st_size > 1024 * 1024
               for name in ['model.safetensors', 'pytorch_model.bin', 'diffusion_pytorch_model.safetensors', 'diffusion_pytorch_model.bin'])


if __name__ == '__main__':
    root = Path(sys.argv[1])
    missing = [name for name in sys.argv[2:] if not complete(root / name)]
    print('Missing music weights: ' + ', '.join(missing) if missing else 'Music model weights verified.')
    sys.exit(bool(missing))
