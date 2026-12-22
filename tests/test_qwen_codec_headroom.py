"""Protect shared-GPU rendering without loading a model in unit tests."""
import ast
import time
import types
from functools import partial
import unittest
from pathlib import Path
from unittest.mock import Mock

SOURCE = Path(__file__).resolve().parents[1] / 'voice-runtime/qwen3_service.py'


def extract(name, env):
    node = next(n for n in ast.parse(SOURCE.read_text(encoding='utf8')).body
                if isinstance(n, ast.FunctionDef) and n.name == name)
    exec(compile(ast.Module(body=[node], type_ignores=[]), str(SOURCE), 'exec'), env)
    return env[name]


class CodecHeadroomTests(unittest.TestCase):
    def setup_reload_policy(self, free_gb, device='cuda:0', cuda=True, contended_until=0.0, idle=True):
        memory = Mock(return_value=free_gb)
        self.idle = Mock(return_value=idle)
        self.env = env = dict(usable_vram_gb=memory, cuda_available=lambda: cuda, time=time,
                              TALKER_CPU_HEADROOM_GB=.75, MODEL_CUDA_HEADROOM_GB=6.0, GPU_RECHECK_S=120,
                              _gpu_contended_until=contended_until, card_idle_for_voice=self.idle)
        return extract('reload_target', env), types.SimpleNamespace(device=device), memory

    def test_severe_pressure_reloads_model_on_cpu(self):
        policy, model, memory = self.setup_reload_policy(.1)
        self.assertEqual(policy(model), ('cpu', .1))

    def test_talker_stays_on_gpu_when_one_sequence_fits(self):
        policy, model, memory = self.setup_reload_policy(1.5)
        self.assertEqual(policy(model), (None, 1.5))

    def test_cpu_model_returns_to_cuda_once_the_card_frees_up(self):
        # 2026-09-28: /health said 15.7 GB usable while the worker stayed on CPU.
        policy, model, memory = self.setup_reload_policy(15.7, 'cpu')
        self.assertEqual(policy(model), ('cuda:0', 15.7))

    def test_cpu_model_waits_for_a_full_load_of_headroom(self):
        policy, model, memory = self.setup_reload_policy(4.0, 'cpu')
        self.assertEqual(policy(model), (None, 4.0))

    def test_cpu_only_worker_never_queries_cuda(self):
        policy, model, memory = self.setup_reload_policy(15.7, 'cpu', cuda=False)
        self.assertEqual(policy(model), (None, None))
        memory.assert_not_called()

    def test_unavailable_memory_counter_keeps_the_resident_model(self):
        policy, model, memory = self.setup_reload_policy(0)
        memory.side_effect = RuntimeError('No CUDA memory counter')
        self.assertEqual(policy(model), (None, None))

    def test_blind_cuda_counter_defers_to_the_driver_and_rechecks_later(self):
        # A CPU model holds no VRAM, so CUDA read 15.7 GB free beside an Unreal-filled card.
        policy, model, memory = self.setup_reload_policy(15.7, 'cpu', idle=False)
        self.assertEqual(policy(model), (None, 15.7))
        self.assertGreater(self.env['_gpu_contended_until'], time.monotonic() + 60)
        self.idle.reset_mock()
        self.assertEqual(policy(model), (None, 15.7))
        self.idle.assert_not_called()  # no driver poll on every take while waiting

    def test_contended_card_keeps_cpu_through_the_cooldown(self):
        policy, model, memory = self.setup_reload_policy(11.0, 'cpu', contended_until=time.monotonic() + 300)
        self.assertEqual(policy(model), (None, 11.0))
        self.idle.assert_not_called()

    def test_idle_card_after_the_cooldown_returns_to_cuda(self):
        policy, model, memory = self.setup_reload_policy(11.0, 'cpu', contended_until=time.monotonic() - 1)
        self.assertEqual(policy(model), ('cuda:0', 11.0))
        self.assertEqual(self.env['_gpu_contended_until'], 0.0)

    def test_short_counter_never_polls_the_driver(self):
        policy, model, memory = self.setup_reload_policy(4.0, 'cpu')
        self.assertEqual(policy(model), (None, 4.0))
        self.idle.assert_not_called()

    def test_driver_reading_parses_whole_card_free_memory_and_load(self):
        run = Mock(return_value=types.SimpleNamespace(stdout='13466, 16376, 100\n'))
        fake_subprocess = types.SimpleNamespace(run=run, SubprocessError=Exception)
        with unittest.mock.patch.dict('sys.modules', subprocess=fake_subprocess):
            read = extract('driver_gpu_load', {})
            free, busy = read()
        self.assertAlmostEqual(free, 2.84, places=2)
        self.assertEqual(busy, 100)
        env = dict(driver_gpu_load=lambda: (free, busy), MODEL_CUDA_HEADROOM_GB=6.0, GPU_BUSY_PERCENT=60)
        self.assertFalse(extract('card_idle_for_voice', env)())
        env['driver_gpu_load'] = lambda: None
        self.assertTrue(extract('card_idle_for_voice', env)(), 'No nvidia-smi: fall back to the memory rule')

    def test_leaving_a_contended_card_reloads_on_cpu_and_starts_the_cooldown(self):
        reloads = []
        env = dict(time=time, GPU_CONTENTION_COOLDOWN_S=600, _gpu_contended_until=0.0, _state={}, log=Mock(),
                   get_model=lambda device=None, replace=False: reloads.append((device, replace)) or 'cpu-model')
        leave = extract('leave_contended_gpu', env)
        self.assertEqual(leave(RuntimeError('GPU decoding at 2.10s per frame')), 'cpu-model')
        self.assertEqual(reloads, [('cpu', True)])
        self.assertGreater(env['_gpu_contended_until'], time.monotonic() + 590)
        self.assertIn('GPU busy', env['_state']['device_reason'])

    def setup_inference(self, target):
        resident = {'model': types.SimpleNamespace(device='cuda:0')}
        reloads = []
        def get_model(device=None, replace=False):
            if replace:
                reloads.append(device)
                resident['model'] = types.SimpleNamespace(device=device)
            return resident['model']
        env = dict(get_model=get_model, reload_target=lambda model: target, restore_cuda_decoder=Mock(),
                   ensure_codec_headroom=Mock(), _state={}, log=Mock())
        return extract('inference_model', env), resident, reloads, env

    def test_fallback_hands_back_the_reloaded_cpu_model(self):
        inference_model, resident, reloads, env = self.setup_inference(('cpu', .1))
        stale = resident['model']
        model = inference_model()
        self.assertEqual(reloads, ['cpu'])
        self.assertIsNot(model, stale, 'Callers must never keep using the CUDA model')
        self.assertEqual(model.device, 'cpu')
        self.assertIn('Shared GPU memory is full', env['_state']['device_reason'])
        env['ensure_codec_headroom'].assert_called_once_with(model)

    def test_recovery_hands_back_the_reloaded_cuda_model(self):
        inference_model, resident, reloads, env = self.setup_inference(('cuda:0', 15.7))
        self.assertEqual(inference_model().device, 'cuda:0')
        self.assertEqual(reloads, ['cuda:0'])

    def test_steady_card_keeps_the_resident_model(self):
        inference_model, resident, reloads, env = self.setup_inference((None, 3.0))
        self.assertIs(inference_model(), resident['model'])
        self.assertEqual(reloads, [])
        env['restore_cuda_decoder'].assert_called_once_with(resident['model'])

    def setup_restore(self, free_gb, cpu_decode=True, device='cuda:0'):
        tokenizer = types.SimpleNamespace(device=device, model=Mock(), _cuetwin_cpu_decode=cpu_decode)
        model = types.SimpleNamespace(model=types.SimpleNamespace(speech_tokenizer=tokenizer))
        memory = Mock(return_value=free_gb)
        env = dict(usable_vram_gb=memory, CODEC_HEADROOM_GB=3.0, log=Mock())
        return extract('restore_cuda_decoder', env), model, tokenizer, memory

    def test_offloaded_decoder_returns_to_cuda_with_room(self):
        restore, model, tokenizer, memory = self.setup_restore(3.5)
        restore(model)
        tokenizer.model.decoder.to.assert_called_once_with('cuda:0')
        self.assertFalse(tokenizer._cuetwin_cpu_decode)

    def test_offloaded_decoder_stays_on_cpu_while_tight(self):
        restore, model, tokenizer, memory = self.setup_restore(1.5)
        restore(model)
        tokenizer.model.decoder.to.assert_not_called()
        self.assertTrue(tokenizer._cuetwin_cpu_decode)

    def test_decoder_on_cuda_skips_the_memory_query(self):
        restore, model, tokenizer, memory = self.setup_restore(15.7, cpu_decode=False)
        restore(model)
        memory.assert_not_called()

    def setup_policy(self, free_gb, device='cuda:0'):
        tokenizer = types.SimpleNamespace(device=device, model=Mock())
        model = types.SimpleNamespace(model=types.SimpleNamespace(speech_tokenizer=tokenizer))
        torch = types.SimpleNamespace(device=lambda name: name, cuda=Mock())
        memory = Mock(return_value=free_gb)
        env = dict(torch=torch, usable_vram_gb=memory, CODEC_CPU_HEADROOM_GB=1.0, log=Mock())
        tree = ast.parse(SOURCE.read_text(encoding='utf8'))
        node = next(n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name=='ensure_codec_headroom')
        exec(compile(ast.Module(body=[node], type_ignores=[]), str(SOURCE), 'exec'), env)
        return env['ensure_codec_headroom'], model, tokenizer, torch, memory

    def test_pressure_offloads_only_codec_and_keeps_precision(self):
        policy, model, codec, torch, memory = self.setup_policy(.75)
        policy(model)
        codec.model.decoder.to.assert_called_once_with('cpu')
        codec.model.to.assert_not_called()
        codec.model.decoder.float.assert_not_called()
        codec.model.decoder.half.assert_not_called()
        self.assertEqual(codec.device, 'cuda:0', 'Reference encoding must stay on its original device')
        torch.cuda.empty_cache.assert_called_once()
        policy(model)
        self.assertEqual(memory.call_count, 1, 'No repeated weight transfers during rerolls')

    def test_roomy_gpu_keeps_fast_cuda_decode(self):
        policy, model, codec, torch, memory = self.setup_policy(6.0)
        policy(model)
        codec.model.decoder.to.assert_not_called()
        torch.cuda.empty_cache.assert_not_called()

    def test_cpu_does_not_query_cuda(self):
        policy, model, codec, torch, memory = self.setup_policy(0, 'cpu')
        policy(model)
        memory.assert_not_called()
        codec.model.to.assert_not_called()

    def test_unavailable_memory_counter_keeps_current_device(self):
        policy, model, codec, torch, memory = self.setup_policy(0)
        memory.side_effect = RuntimeError('No CUDA memory counter')
        policy(model)
        codec.model.to.assert_not_called()

    def test_moderate_pressure_keeps_talker_and_codec_on_gpu(self):
        policy, model, codec, torch, memory = self.setup_policy(1.5)
        policy(model)
        codec.model.to.assert_not_called()

    def test_bounded_decode_preserves_context_and_restores_on_error(self):
        original = Mock(side_effect=ValueError('decode failed'))
        decoder = types.SimpleNamespace(chunked_decode=original)
        config=types.SimpleNamespace(decoder_config=types.SimpleNamespace(sliding_window=72))
        tokenizer = types.SimpleNamespace(device='cuda:0',model=types.SimpleNamespace(decoder=decoder,config=config))
        tokenizer.decode = lambda encoded: decoder.chunked_decode(encoded)
        env=dict(partial=partial,usable_vram_gb=lambda:1.5,CODEC_HEADROOM_GB=3.0,CODEC_LOW_MEMORY_FRAMES=32,_state={})
        tree=ast.parse(SOURCE.read_text(encoding='utf8'))
        node=next(n for n in tree.body if isinstance(n,ast.FunctionDef) and n.name=='decode_waveforms')
        exec(compile(ast.Module(body=[node],type_ignores=[]),str(SOURCE),'exec'),env)
        with self.assertRaises(ValueError):env['decode_waveforms'](tokenizer,'codes')
        original.assert_called_once_with('codes',chunk_size=32,left_context_size=72)
        self.assertIs(decoder.chunked_decode,original)

    def test_cpu_decode_restores_reference_encoder_device(self):
        tokenizer=types.SimpleNamespace(device='cuda:0',_cuetwin_cpu_decode=True)
        observed=[]
        def decode(encoded):
            observed.append(tokenizer.device)
            raise ValueError('bad codes')
        tokenizer.decode=decode
        env=dict(torch=types.SimpleNamespace(device=lambda name:name),_state={})
        tree=ast.parse(SOURCE.read_text(encoding='utf8'))
        node=next(n for n in tree.body if isinstance(n,ast.FunctionDef) and n.name=='decode_waveforms')
        exec(compile(ast.Module(body=[node],type_ignores=[]),str(SOURCE),'exec'),env)
        with self.assertRaises(ValueError):env['decode_waveforms'](tokenizer,'codes')
        self.assertEqual(observed,['cpu'])
        self.assertEqual(tokenizer.device,'cuda:0')


if __name__ == '__main__':
    unittest.main()
