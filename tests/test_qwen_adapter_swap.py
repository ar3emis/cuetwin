"""Trained voices of different LoRA sizes share the one resident model (2026-09-29).

The worker installed rank-8 layers once and loaded every trained voice into
them, so a voice trained at rank 16 could never load. voice_prompt() now swaps
the layers when a voice's rank/alpha differ and swaps back for the next one.

Needs the qwenvenv interpreter, CUDA and the model files (~5 GB of VRAM for
about a minute); it never contacts a running :9882 worker:

    set CUETWIN_VOICE_RUNTIME=A:\\CueTwin\\voice-runtime
    A:\\CueTwin\\voice-runtime\\qwenvenv\\Scripts\\python.exe -m unittest tests.test_qwen_adapter_swap
"""
import importlib.util
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1] / 'voice-runtime'
SOURCE = ROOT / 'qwen3_service.py'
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
    if not torch.cuda.is_available() and os.environ.get('CUETWIN_TEST_DEVICE') != 'cpu':
        return 'needs CUDA (or CUETWIN_TEST_DEVICE=cpu)'
    return None


def write_reference(path: Path):
    import numpy as np
    import soundfile as sf
    sr = 24000
    t = np.arange(3 * sr) / sr
    voice = sum(np.sin(2 * np.pi * 140 * k * t) / k for k in range(1, 8))
    sf.write(str(path), (0.2 * voice * (0.5 + 0.5 * np.sin(2 * np.pi * 4 * t))).astype('float32'), sr)


@unittest.skipIf(requirements_missing(), requirements_missing())
class AdapterSwapTests(unittest.TestCase):
    def test_rank_8_and_rank_16_voices_take_turns(self):
        import torch
        from safetensors.torch import save_file
        sys.path.insert(0, str(ROOT))
        import qwen_adapter
        spec = importlib.util.spec_from_file_location('cuetwin_qwen_adapter_swap_test', SOURCE)
        engine = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = engine
        spec.loader.exec_module(engine)
        engine.MODEL_DIR = MODEL
        if os.environ.get('CUETWIN_TEST_DEVICE') == 'cpu':
            # Same code path on a busy card: the worker's own low-VRAM route.
            engine.usable_vram_gb = lambda: 0.1
        self.addCleanup(engine.unload)
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        voices = Path(tmp.name)
        engine.VOICES = voices
        model = engine.get_model()

        # Two trained voices on disk, made with the real layer names and shapes.
        g = torch.Generator().manual_seed(7)
        for vid, rank, alpha in (('small', 8, 16), ('large', 16, 32)):
            d = voices / vid
            (d / 'adaptation').mkdir(parents=True)
            write_reference(d / 'reference.wav')
            modules = qwen_adapter.install(model.model, rank=rank, alpha=alpha)
            state = {k: torch.randn(v.shape, generator=g) * 0.01 for k, v in qwen_adapter.adapter_state(modules).items()}
            qwen_adapter.uninstall(model.model)
            save_file(state, str(d / 'adaptation' / 'adapter.safetensors'))
            spk = model.create_voice_clone_prompt(ref_audio=str(d / 'reference.wav'), x_vector_only_mode=True)[0].ref_spk_embedding
            save_file({'speaker': spk.detach().float().cpu().contiguous()}, str(d / 'adaptation' / 'speaker.safetensors'))
            (d / 'qwen3.json').write_text(json.dumps({
                'ref_wav': 'reference.wav', 'ref_text': REF_TEXT, 'x_vector_only': False,
                'adapter': {'enabled': True, 'weights': 'adaptation/adapter.safetensors',
                            'speaker': 'adaptation/speaker.safetensors', 'rank': rank, 'alpha': alpha,
                            'reference_conditioning': False}}), encoding='utf-8')

        def use(vid):
            prof = engine.resolve_profile(vid)
            return engine.voice_prompt(prof, prof['ref_wav'], prof['ref_text'], False)

        def installed_rank():
            ranks = {m.a.shape[0] for m in engine._adapter_modules.values()}
            self.assertEqual(len(ranks), 1)
            return ranks.pop()

        for vid, rank in (('small', 8), ('large', 16), ('small', 8)):
            prompt = use(vid)  # raised "size mismatch" for the rank-16 voice before the fix
            self.assertEqual(installed_rank(), rank)
            self.assertAlmostEqual(next(iter(engine._adapter_modules.values())).scale, 2.0)
            wrappers = [m for m in model.model.talker.modules() if isinstance(m, qwen_adapter.VoiceLoRA)]
            self.assertEqual(len(wrappers), len(engine._adapter_modules), 'layers are swapped, never stacked')
            torch.manual_seed(1)
            audio, sr = model.generate_voice_clone(text='Quick check.', language='English', voice_clone_prompt=prompt,
                                                   non_streaming_mode=True, max_new_tokens=40)
            self.assertTrue(torch.isfinite(torch.as_tensor(audio[0])).all())
            self.assertGreater(len(audio[0]), sr // 10)


if __name__ == '__main__':
    unittest.main()
