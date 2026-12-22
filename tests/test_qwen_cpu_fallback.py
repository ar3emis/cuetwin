"""Force the shared-GPU CPU fallback on the real model and build clone prompts.

2026-09-28: another app filled the card, the worker moved its model to CPU with
.to(), and every take after that failed in the reference encoder with "X1 and
X2 must have the same device type" - Mimi's cached codebook stayed on CUDA -
until /unload was called by hand, even once 15.7 GB was free again.

Needs the qwenvenv interpreter, CUDA and the model files, so it skips anywhere
else. It loads its own model copy (~5 GB of VRAM for about a minute) and never
contacts a running :9882 worker. Run it while that worker is stopped or idle:

    set CUETWIN_VOICE_RUNTIME=A:\\CueTwin\\voice-runtime
    A:\\CueTwin\\voice-runtime\\qwenvenv\\Scripts\\python.exe -m unittest tests.test_qwen_cpu_fallback
"""
import importlib.util
import os
import sys
import tempfile
import unittest
from pathlib import Path

SOURCE = Path(__file__).resolve().parents[1] / 'voice-runtime' / 'qwen3_service.py'
RUNTIME = os.environ.get('CUETWIN_VOICE_RUNTIME')
MODEL = Path(RUNTIME or '.') / 'models' / 'Qwen3-TTS-12Hz-1.7B-Base'
REF_TEXT = 'This short reference line only has to reach the speech encoder.'


def requirements_missing():
    if not RUNTIME or not MODEL.is_dir():
        return 'set CUETWIN_VOICE_RUNTIME to a runtime with the Qwen3-TTS model'
    try:
        import torch
        import qwen_tts  # noqa: F401
    except ImportError:
        return 'needs the qwenvenv interpreter'
    if not torch.cuda.is_available():
        return 'the regression is a CUDA -> CPU move'
    return None


def cuda_tensors(model):
    """Every CUDA tensor the model holds, including non-buffer attribute caches."""
    found = []
    roots = {'talker': model.model, 'speech_tokenizer': model.model.speech_tokenizer.model}
    for root_name, root in roots.items():
        for name, module in root.named_modules():
            tensors = {**dict(module.named_parameters(recurse=False)), **dict(module.named_buffers(recurse=False)),
                       **{k: v for k, v in vars(module).items() if hasattr(v, 'is_cuda')}}
            found += [f'{root_name}.{name}.{k}' for k, v in tensors.items() if v is not None and v.is_cuda]
    return found


def write_reference(folder: Path) -> str:
    """Three seconds of syllable-paced harmonic tone; the encoder does not judge content."""
    import numpy as np
    import soundfile as sf
    sr = 24000
    t = np.arange(3 * sr) / sr
    voice = sum(np.sin(2 * np.pi * 140 * k * t) / k for k in range(1, 8))
    syllables = 0.5 + 0.5 * np.sin(2 * np.pi * 4 * t)
    path = folder / 'reference.wav'
    sf.write(str(path), (0.2 * voice * syllables).astype('float32'), sr)
    return str(path)


@unittest.skipIf(requirements_missing(), requirements_missing())
class CpuFallbackEncodeTests(unittest.TestCase):
    def test_clone_prompt_survives_cpu_fallback_and_returns_to_cuda(self):
        import torch
        spec = importlib.util.spec_from_file_location('cuetwin_qwen_cpu_fallback_test', SOURCE)
        engine = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = engine
        spec.loader.exec_module(engine)
        engine.MODEL_DIR = MODEL
        self.addCleanup(engine.unload)
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        ref = write_reference(Path(folder.name))
        usable = {'gb': 15.7}
        engine.usable_vram_gb = lambda: usable['gb']

        # A roomy card: the model loads on CUDA and the encoder caches its codebooks there.
        model = engine.inference_model()
        self.assertTrue(str(model.device).startswith('cuda'))
        engine.get_prompt(ref, REF_TEXT, False)
        codebooks = [m for m in model.model.speech_tokenizer.model.modules() if type(m).__name__ == 'MimiEuclideanCodebook']
        self.assertTrue(codebooks)
        self.assertTrue(all(c._embed is not None and c._embed.is_cuda for c in codebooks),
                        'Precondition: the cached centroids that .to() used to strand are on CUDA')
        del model, codebooks

        # Another app fills the card before the next take.
        usable['gb'] = 0.1
        model = engine.inference_model()
        self.assertEqual(str(model.device), 'cpu')
        items = engine.get_prompt(ref, REF_TEXT, False)  # raised the device error before the fix
        self.assertFalse(items[0].ref_code.is_cuda)
        self.assertEqual(cuda_tensors(model), [])
        self.assertLess(torch.cuda.memory_allocated(), 0.25e9, 'The CUDA copy must be released for the other app')
        self.assertEqual(engine.health()['inference_device'], 'cpu')
        del model, items

        # The card frees up: the next take is back on CUDA without an /unload.
        usable['gb'] = 15.7
        model = engine.inference_model()
        self.assertTrue(str(model.device).startswith('cuda'))
        items = engine.get_prompt(ref, REF_TEXT, False)
        self.assertTrue(items[0].ref_code.is_cuda)
        self.assertIsNone(engine.health()['device_reason'])


if __name__ == '__main__':
    unittest.main()
