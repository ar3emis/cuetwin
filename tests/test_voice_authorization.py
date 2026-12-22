import base64
import ast
import hashlib
import hmac
import json
import os
from pathlib import Path
import subprocess
import shutil
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / 'voice-runtime' / 'backend'))
import cuetwin_authorization as auth


def token(key, route, body, **overrides):
    claims = dict(version=1, creator=True, route=route,
                  bodySha256=hashlib.sha256(body).hexdigest(), expiresAt=1300, nonce='test')
    claims.update(overrides)
    data = base64.urlsafe_b64encode(json.dumps(claims).encode()).decode().rstrip('=')
    signature = base64.urlsafe_b64encode(hmac.new(key, data.encode(), hashlib.sha256).digest()).decode().rstrip('=')
    return data + '.' + signature


class AuthorizationTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory(prefix='cuetwin-voice-auth-')
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        self.key = bytes(range(32))
        (self.root / 'backend').mkdir()
        (self.root / 'backend' / '.cuetwin-auth-key').write_text(self.key.hex())
        self.profile('free', mode='instant', engine='qwen3')
        self.profile('pro', mode='professional', engine='qwen3')

    def profile(self, voice, **data):
        directory = self.root / 'voices' / voice
        directory.mkdir(parents=True, exist_ok=True)
        (directory / 'voice.json').write_text(json.dumps(data))
        return directory

    def test_capability_binds_license_route_body_and_expiry(self):
        body = b'{"voice":"pro"}'
        signed = token(self.key, '/generate', body)
        self.assertTrue(auth.verify_capability(signed, '/generate', body, self.key, now=1000))
        self.assertFalse(auth.verify_capability(signed, '/train', body, self.key, now=1000))
        self.assertFalse(auth.verify_capability(signed, '/generate', body+b' ', self.key, now=1000))
        self.assertFalse(auth.verify_capability(signed, '/generate', body, b'x'*32, now=1000))
        self.assertFalse(auth.verify_capability(signed, '/generate', body, self.key, now=1300))
        self.assertFalse(auth.verify_capability(signed, '/generate', body, self.key, now=990))
        for override in [dict(creator=False), dict(version=2), dict(expiresAt=float('inf'))]:
            self.assertFalse(auth.verify_capability(token(self.key, '/generate', body, **override), '/generate', body, self.key, now=1000))
        for invalid in ['', 'not-a-capability', 'a.b.c', 'a.b', None]:
            self.assertFalse(auth.verify_capability(invalid, '/generate', body, self.key, now=1000))

    def test_profiles_drive_access_and_cannot_default_to_professional(self):
        self.assertFalse(auth.professional_voice(self.root, 'free'))
        self.assertTrue(auth.professional_voice(self.root, 'pro'))
        adapter = self.profile('adapter', mode='instant', engine='qwen3')
        (adapter / 'qwen3.json').write_text(json.dumps({'adapter': {'weights': 'adaptation.safetensors'}}))
        self.assertTrue(auth.professional_voice(self.root, 'adapter'))
        for voice in ['', '../pro', '..\\pro', 'missing', None]:
            with self.assertRaises(ValueError):
                auth.professional_voice(self.root, voice)

    def test_actual_instant_worker_profile_remains_free(self):
        # Exercise production profile creation, replacing only extraction/ASR.
        tree = ast.parse((ROOT / 'voice-runtime' / 'backend' / 'training.py').read_text(encoding='utf-8-sig'))
        worker = next(n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == '_instant_worker')
        def write(voice, **data):
            self.profile(voice, **data)
        def extract(voice, sources, raw):
            raw.mkdir(parents=True)
            (raw.parent / 'reference.wav').write_bytes(b'test reference')
            (raw.parent / 'reference.json').write_text(json.dumps({'text': 'Exact authorized reference.', 'language': 'en'}))
        status = []
        namespace = dict(WORK=self.root / 'work', ROOT=self.root, BACKEND_PY=Path('python'),
                         _set=lambda voice, **data: status.append(data), _extract=extract,
                         _run=lambda *args, **kwargs: None, _cancelled=lambda voice: False,
                         json=json, shutil=shutil, time=time,
                         vlib=SimpleNamespace(voice_dir=lambda voice: self.root / 'voices' / voice,
                                              write=write, local_account=lambda: 'test'))
        exec(compile(ast.Module(body=[worker], type_ignores=[]), '<instant worker>', 'exec'), namespace)
        with patch.dict(sys.modules, {'chatterbox_clone': SimpleNamespace(LANGUAGES={})}):
            namespace['_instant_worker']('created-instant', 'Created instant', ['authorized.wav'])
        self.assertEqual(status[-1]['status'], 'done')
        self.assertFalse(auth.professional_voice(self.root, 'created-instant'))
        from fastapi import Depends, FastAPI, Request
        from fastapi.testclient import TestClient
        app = FastAPI()
        async def generation(request: Request):
            await auth.require_generation(request)
        @app.post('/generate', dependencies=[Depends(generation)])
        def endpoint():
            return {'ok': True}
        with patch.object(auth, 'ROOT', self.root), TestClient(app) as client:
            self.assertEqual(client.post('/generate', json={'voice': 'created-instant'}).status_code, 200)

    def test_node_issued_capability_is_accepted_by_python(self):
        script = "const a=require('./electron/voiceAuthorization.cjs');process.stdout.write(a.signVoiceRequest(process.argv[1],{route:'/train',body:'{}'})[a.HEADER]);"
        signed = subprocess.check_output(['node', '-e', script, str(self.root)], cwd=ROOT, text=True)
        self.assertTrue(auth.verify_capability(signed, '/train', b'{}', self.key))

    def test_gateway_engine_capability_cannot_be_reused_to_start_training(self):
        body = b'{"voice":"pro"}'
        headers = auth.engine_headers('/tts', body, root=self.root)
        self.assertTrue(auth.verify_capability(headers[auth.HEADER], '/tts', body, self.key))
        self.assertFalse(auth.verify_capability(headers[auth.HEADER], '/train', body, self.key))
        with self.assertRaises(ValueError):
            auth.engine_headers('/train', body, root=self.root)

    def test_production_routes_all_install_the_guard(self):
        for relative, required in [('backend/server.py', {'/train', '/generate'}),
                                   ('qwen3_service.py', {'/tts', '/tts_batch', '/tts_json'})]:
            tree = ast.parse((ROOT / 'voice-runtime' / relative).read_text(encoding='utf-8-sig'))
            protected = set()
            for function in tree.body:
                if not isinstance(function, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    continue
                for decorator in function.decorator_list:
                    if isinstance(decorator, ast.Call) and decorator.args and isinstance(decorator.args[0], ast.Constant):
                        if any(kw.arg == 'dependencies' for kw in decorator.keywords):
                            protected.add(decorator.args[0].value)
            self.assertTrue(required <= protected, f'Missing production guard: {required - protected}')

    def test_cpu_fallback_honors_hidden_devices_despite_false_positive_cuda_probe(self):
        tree = ast.parse((ROOT / 'voice-runtime' / 'qwen3_service.py').read_text(encoding='utf-8-sig'))
        function = next(node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == 'cuda_available')
        module = ast.Module(body=[function], type_ignores=[])
        namespace = dict(os=os, torch=SimpleNamespace(cuda=SimpleNamespace(is_available=lambda: True, device_count=lambda: 0)))
        exec(compile(module, '<cuda availability>', 'exec'), namespace)
        with patch.dict(os.environ, {'CUDA_VISIBLE_DEVICES': ''}):
            self.assertFalse(namespace['cuda_available']())
        with patch.dict(os.environ, {'CUDA_VISIBLE_DEVICES': '0'}):
            self.assertFalse(namespace['cuda_available']())
            namespace['torch'].cuda.device_count = lambda: 1
            self.assertTrue(namespace['cuda_available']())

    def test_direct_http_cannot_start_training_or_generate_professional_speech(self):
        from fastapi import Depends, FastAPI, Request
        from fastapi.testclient import TestClient
        app = FastAPI()
        calls = []

        async def training(request: Request):
            await auth.require_training(request)

        async def generation(request: Request):
            await auth.require_generation(request)

        @app.post('/train', dependencies=[Depends(training)])
        def train_endpoint():
            calls.append('train')
            return {'ok': True}

        @app.post('/generate', dependencies=[Depends(generation)])
        @app.post('/tts', dependencies=[Depends(generation)])
        @app.post('/tts_batch', dependencies=[Depends(generation)])
        @app.post('/tts_json', dependencies=[Depends(generation)])
        def generate_endpoint():
            calls.append('generate')
            return {'ok': True}

        with patch.object(auth, 'ROOT', self.root), TestClient(app) as client:
            self.assertEqual(client.post('/train', json={'mode': 'free'}).status_code, 403)
            self.assertEqual(client.post('/generate', json={'voice': 'pro', 'mode': 'instant'}).status_code, 403)
            self.assertEqual(client.post('/generate', json={}).status_code, 400)
            for route in ['/tts', '/tts_batch', '/tts_json']:
                self.assertEqual(client.post(route, json={'voice': 'pro', 'mode': 'instant'}).status_code, 403)
            self.assertEqual(calls, [])
            self.assertEqual(client.post('/generate', json={'voice': 'free'}).status_code, 200)
            body = b'{"voice":"pro"}'
            signed = token(self.key, '/generate', body, expiresAt=int(time.time()) + 300)
            self.assertEqual(client.post('/generate', content=body, headers={auth.HEADER: signed, 'Content-Type': 'application/json'}).status_code, 200)
            self.assertEqual(calls, ['generate', 'generate'])


if __name__ == '__main__':
    unittest.main()
