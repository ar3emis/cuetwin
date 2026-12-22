"""Exercise model/device decisions without importing or loading heavyweight models."""
import ast
import sys
import threading
import time
import types
import unittest
from pathlib import Path

SOURCE = Path(__file__).resolve().parents[1] / 'voice-runtime' / 'qwen3_service.py'


class CpuVoiceTests(unittest.TestCase):
    def environment(self, cuda, usable_gb=12.0):
        calls = []
        def load(*a, **k):
            calls.append(k)
            return types.SimpleNamespace(device=k['device_map'], model=types.SimpleNamespace(speech_tokenizer=types.SimpleNamespace(
                model=types.SimpleNamespace(decoder=types.SimpleNamespace(float=lambda: None)))))
        loader = types.SimpleNamespace(from_pretrained=load)
        previous = sys.modules.get('qwen_tts')
        sys.modules['qwen_tts'] = types.SimpleNamespace(Qwen3TTSModel=loader)
        self.addCleanup(lambda: sys.modules.__setitem__('qwen_tts', previous) if previous else sys.modules.pop('qwen_tts', None))
        emptied = []
        self.threads = []
        self.card_idle = True
        torch = types.SimpleNamespace(cuda=types.SimpleNamespace(is_available=lambda: cuda, is_bf16_supported=lambda: True, device_count=lambda: int(cuda),
                                                                 empty_cache=lambda: emptied.append(True)),
                                      set_num_threads=self.threads.append,
                                      float32='float32', float16='float16', bfloat16='bfloat16')
        env = dict(torch=torch, os=types.SimpleNamespace(environ={}), _model=None, _handoff_reserved=False, _model_lock=threading.Lock(), _state={}, MODEL_DIR='model', time=time, log=lambda _: None,
                   usable_vram_gb=lambda: usable_gb, MODEL_CUDA_HEADROOM_GB=6.0, _prompt_cache={},
                   GPU_INFERENCE_THREADS=4, CPU_INFERENCE_THREADS=16, card_idle_for_voice=lambda: self.card_idle,
                   _adapter_modules=None, _adapter_identity=None, _adapter_speaker=None, emptied=emptied)
        tree = ast.parse(SOURCE.read_text(encoding='utf-8'))
        nodes = [node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name in ('cuda_available', 'safe_batch', 'get_model', '_drop_model_locked')]
        exec(compile(ast.Module(body=nodes, type_ignores=[]), str(SOURCE), 'exec'), env)
        return env, calls

    def test_cpu_load_uses_float32_and_single_item_batch(self):
        env, calls = self.environment(False)
        self.assertEqual(env['safe_batch'](8), 1)
        env['get_model']()
        self.assertEqual(calls[0]['device_map'], 'cpu')
        self.assertEqual(calls[0]['dtype'], 'float32')
        self.assertTrue(calls[0]['local_files_only'])

    def test_cuda_preserves_acceleration(self):
        env, calls = self.environment(True)
        env['get_model']()
        self.assertEqual(calls[0]['device_map'], 'cuda:0')
        self.assertEqual(calls[0]['dtype'], 'bfloat16')

    def test_full_card_loads_on_cpu(self):
        env, calls = self.environment(True, usable_gb=4.0)
        env['get_model']()
        self.assertEqual(calls[0]['device_map'], 'cpu')

    def test_card_another_app_fills_loads_on_cpu_despite_a_blind_cuda_counter(self):
        # A process holding no VRAM read 15.8 GB free while other apps used 13 GB.
        env, calls = self.environment(True, usable_gb=15.8)
        self.card_idle = False
        env['get_model']()
        self.assertEqual(calls[0]['device_map'], 'cpu')

    def test_each_device_gets_its_own_thread_count(self):
        # Four threads suit GPU stepping but left the CPU fallback past the 180 s cutoff.
        env, calls = self.environment(True)
        env['get_model']()
        env['get_model'](device='cpu', replace=True)
        env['get_model'](device='cuda:0', replace=True)
        self.assertEqual(self.threads, [4, 16, 4])

    def test_hidden_cuda_devices_choose_cpu(self):
        env, calls = self.environment(True)
        env['os'].environ['CUDA_VISIBLE_DEVICES'] = ''
        env['get_model']()
        self.assertEqual(calls[0]['device_map'], 'cpu')

    def test_cpu_fallback_reloads_whole_model_and_forgets_cuda_state(self):
        # The regression: moving the loaded model left Mimi's cached codebook on
        # CUDA. A fallback must be a fresh CPU load with nothing carried over.
        env, calls = self.environment(True)
        cuda_model = env['get_model']()
        env['_prompt_cache']['voice'] = object()
        env['_adapter_modules'], env['_adapter_identity'], env['_adapter_speaker'] = {'q': object()}, 'id', 'spk'
        cpu_model = env['get_model'](device='cpu', replace=True)
        self.assertIsNot(cpu_model, cuda_model)
        self.assertEqual([c['device_map'] for c in calls], ['cuda:0', 'cpu'])
        self.assertEqual(calls[1]['dtype'], 'float32')
        self.assertEqual(env['_prompt_cache'], {})
        self.assertIsNone(env['_adapter_modules'])
        self.assertIsNone(env['_adapter_identity'])
        self.assertIsNone(env['_adapter_speaker'])
        self.assertTrue(env['emptied'], 'CUDA blocks must go back to the other apps')
        self.assertIs(env['get_model'](), cpu_model, 'Later takes keep the CPU model instead of re-picking a device')

    def test_recovery_reloads_on_cuda_with_accelerated_dtype(self):
        env, calls = self.environment(True, usable_gb=4.0)
        env['get_model']()
        env['get_model'](device='cuda:0', replace=True)
        self.assertEqual([(c['device_map'], c['dtype']) for c in calls], [('cpu', 'float32'), ('cuda:0', 'bfloat16')])

    def test_reserved_worker_refuses_reload(self):
        class HttpError(Exception):
            def __init__(self, status, detail):
                self.status_code = status
        env, calls = self.environment(True)
        env['HTTPException'] = HttpError
        model = env['get_model']()
        env['_handoff_reserved'] = True
        with self.assertRaises(HttpError):
            env['get_model'](device='cpu', replace=True)
        self.assertIs(env['_model'], model)

    def test_unload_preserves_running_generation_then_releases_idle_model(self):
        class HttpError(Exception):
            def __init__(self, status, detail):
                self.status_code = status
        lock = threading.Lock()
        model = object()
        env = dict(_model=model, _adapter_modules=object(), _adapter_identity='voice', _adapter_speaker='speaker',
                   _prompt_cache={'voice': object()}, _gen_lock=lock, _model_lock=threading.Lock(),
                   HTTPException=HttpError, _state={'status': 'ready'}, cuda_available=lambda: False, _handoff_reserved=False)
        nodes = [node for node in ast.parse(SOURCE.read_text(encoding='utf-8')).body
                 if isinstance(node, ast.FunctionDef) and node.name in ('unload', '_drop_model_locked')]
        for node in nodes:
            node.decorator_list = []
        exec(compile(ast.Module(body=nodes, type_ignores=[]), str(SOURCE), 'exec'), env)
        lock.acquire()
        with self.assertRaises(HttpError) as error:
            env['unload']()
        self.assertEqual(error.exception.status_code, 409)
        self.assertIs(env['_model'], model)
        lock.release()
        self.assertTrue(env['unload']()['ok'])
        self.assertIsNone(env['_model'])
        self.assertEqual(env['_prompt_cache'], {})
        self.assertEqual(env['_state']['status'], 'cold')
        self.assertTrue(env['unload'](handoff=True)['handoff'])
        self.assertTrue(env['_handoff_reserved'])
        self.assertTrue(env['unload']()['handoff'], 'A regular release cannot cancel a reserved process exit')


if __name__ == '__main__':
    unittest.main()
