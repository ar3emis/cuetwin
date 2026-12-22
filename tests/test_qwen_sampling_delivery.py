"""Exercise actual worker requests without loading torch or a voice model."""
import ast
from contextlib import nullcontext
from pathlib import Path
import sys
import threading
import time
import types
import unittest
from unittest.mock import Mock, patch

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'voice-runtime/backend'))
from qwen_delivery import icl_cut_samples, resolve_clone_temperature, rushed_pace_deviation, token_budget

SOURCE = ROOT / 'voice-runtime/qwen3_service.py'
TREE = ast.parse(SOURCE.read_text(encoding='utf8'))


def extract(name, scope):
    node = next(n for n in TREE.body if isinstance(n, ast.FunctionDef) and n.name == name)
    exec(compile(ast.Module(body=[node], type_ignores=[]), str(SOURCE), 'exec'), scope)
    return scope[name]


class WorkerSamplingTests(unittest.TestCase):
    def render(self, route, temperature):
        profile = dict(ref_wav='original.wav', ref_text='Real mic reference.',
                       x_vector_only=False, params=dict(temperature=.68, top_k=40, top_p=.9), respell={})
        generated = Mock(return_value=([np.zeros(2400, dtype=np.float32)], 24000))
        scope = dict(np=np, time=time, TTSRequest=object, BatchRequest=object,
                     resolve_profile=lambda voice: profile, inference_model=lambda: object(),
                     voice_prompt=lambda *a, **kw: [types.SimpleNamespace(icl_mode=True)],
                     resolve_clone_temperature=resolve_clone_temperature, token_budget=token_budget,
                     safe_batch=lambda batch: 1, generate_with_fallback=generated,
                     note_batch_rate=Mock(), trim_edges=lambda x, *a, **kw: x,
                     join_pieces=lambda pieces, *a: np.concatenate(pieces),
                     comfortable_voice_level=None, _adapter_modules=None,
                     _gen_lock=threading.Lock(), check_render_request=Mock(), schedule_idle_release=Mock(),
                     encode_batch_pcm16=lambda x, sr: ('wav', {}))
        req = types.SimpleNamespace(voice='sameek', ref_wav=None, ref_text=None,
                                    x_vector_only=None, adapter_icl=None, temperature=temperature,
                                    top_k=None, top_p=None, repetition_penalty=None, seed=None,
                                    text='A complete sentence.', chunks=['A complete sentence.'],
                                    respell=None,
                                    split=False, max_chars=280, batch=1, max_new_tokens=None,
                                    language='English', gap_ms=380)
        extract(route, scope)(req)
        return generated.call_args.args[-1], profile

    def test_old_app_defaults_use_the_approved_voice_for_both_routes(self):
        for route in ('synthesize', '_run_batch'):
            for temperature in (None, .5, .55, .78):
                with self.subTest(route=route, temperature=temperature):
                    params, profile = self.render(route, temperature)
                    self.assertEqual(params['temperature'], .68)
                    self.assertEqual(params['top_k'], 40)
                    self.assertEqual(profile['params']['temperature'], .68)

    def test_explicit_take_variation_still_reaches_the_model(self):
        for route in ('synthesize', '_run_batch'):
            self.assertEqual(self.render(route, .82)[0]['temperature'], .82)

    def test_contended_gpu_take_is_rerendered_on_cpu_with_a_fresh_prompt(self):
        class GpuContended(RuntimeError):
            pass
        for route in ('synthesize', '_run_batch'):
            with self.subTest(route=route):
                calls = []
                def generate(model, texts, *rest):
                    calls.append(model)
                    if model == 'gpu-model':
                        raise GpuContended('GPU decoding at 2.10s per frame')
                    return [np.zeros(2400, dtype=np.float32)], 24000
                prompts = Mock(side_effect=[['gpu-prompt'], [types.SimpleNamespace(icl_mode=True)]])
                leave = Mock(return_value='cpu-model')
                scope = dict(np=np, time=time, TTSRequest=object, BatchRequest=object, GpuContended=GpuContended,
                             resolve_profile=lambda voice: dict(ref_wav='r.wav', ref_text='Ref.', x_vector_only=False,
                                                               params=dict(temperature=.68), respell={}),
                             inference_model=lambda: 'gpu-model', leave_contended_gpu=leave, voice_prompt=prompts,
                             resolve_clone_temperature=resolve_clone_temperature, token_budget=token_budget,
                             safe_batch=lambda batch: 1, generate_with_fallback=generate,
                             note_batch_rate=Mock(), trim_edges=lambda x, *a, **kw: x,
                             join_pieces=lambda pieces, *a: np.concatenate(pieces),
                             comfortable_voice_level=None, _adapter_modules=None,
                             _gen_lock=threading.Lock(), check_render_request=Mock(), schedule_idle_release=Mock(),
                             encode_batch_pcm16=lambda x, sr: ('wav', {}))
                req = types.SimpleNamespace(voice='sameek', ref_wav=None, ref_text=None, x_vector_only=None,
                                            adapter_icl=None, temperature=None, top_k=None, top_p=None,
                                            repetition_penalty=None, seed=None, text='One line.', chunks=['One line.'],
                                            respell=None, split=False, max_chars=280, batch=1, max_new_tokens=None,
                                            language='English', gap_ms=380)
                extract(route, scope)(req)
                self.assertEqual(calls, ['gpu-model', 'cpu-model'])
                self.assertEqual(prompts.call_count, 2, 'Prompt tensors from the CUDA model must not reach the CPU model')
                leave.assert_called_once()


class IncompleteCodecTests(unittest.TestCase):
    def render(self, frames, device='cuda:0'):
        tokenizer = types.SimpleNamespace(get_decode_upsample_rate=lambda: 1920)
        core = types.SimpleNamespace(talker=object(), speech_tokenizer=tokenizer,
                                     generate=Mock(return_value=([np.zeros((frames, 16))], None)))
        model = types.SimpleNamespace(model=core, device=device, _tokenize_texts=lambda texts: [texts],
                                     _build_assistant_text=lambda t: t,
                                     _merge_generate_kwargs=lambda **kw: kw,
                                     _prompt_items_to_voice_clone_prompt=lambda items: {})
        decode = Mock(return_value=([np.zeros(frames * 1920)], 24000))
        self.deadlines = []
        scope = dict(np=np, time=time, GPU_CONTENTION_FRAME_S=.75,
                     generation_deadline=lambda talker, **kw: self.deadlines.append(kw) or nullcontext(),
                     _state={}, ensure_codec_headroom=Mock(), decode_waveforms=decode,
                     icl_cut_samples=icl_cut_samples)
        fn = extract('generate_clone_natural', scope)
        return fn, model, decode

    def test_only_gpu_decoding_is_watched_for_contention(self):
        for device, watched in (('cuda:0', .75), ('cpu', None)):
            fn, model, decode = self.render(40, device)
            fn(model, ['The full sentence.'], ['English'], [types.SimpleNamespace(ref_text=None)], 100, {})
            self.assertEqual(self.deadlines, [{'contention_frame_s': watched}])

    def test_limit_exhaustion_never_reaches_waveform_decoder(self):
        fn, model, decode = self.render(99)
        with self.assertRaisesRegex(RuntimeError, 'No partial take'):
            fn(model, ['Do not cut the last word.'], ['English'],
               [types.SimpleNamespace(ref_text=None)], 100, {})
        decode.assert_not_called()

    def test_complete_codec_stream_is_preserved(self):
        fn, model, decode = self.render(40)
        wavs, sr = fn(model, ['The full sentence.'], ['English'],
                      [types.SimpleNamespace(ref_text=None)], 100, {})
        self.assertEqual(len(wavs[0]), 40 * 1920)
        self.assertEqual(sr, 24000)
        decode.assert_called_once()


class NativePaceSelectionTests(unittest.TestCase):
    def score(self, rate, native=True):
        source = ROOT / 'voice-runtime/backend/server.py'
        tree = ast.parse(source.read_text(encoding='utf8'))
        node = next(n for n in ast.walk(tree) if isinstance(n, ast.FunctionDef) and n.name == 'chunk_score')
        scope = dict(job_dir=Path('.'), i=0, chunk='A complete spoken sentence.', n_words=4,
                     hard_chunk=False, req=types.SimpleNamespace(voice='sameek'),
                     take_error_count=lambda *a, **kw: (0, 0, []), learned_quality=None,
                     judge_chunk=lambda *a: (0, ''), fused_speech_count=lambda *a: 0,
                     articulation_rate=lambda *a: rate, ARTIC_TARGET=3.6,
                     rushed_pace_deviation=rushed_pace_deviation, native_qwen_pace=native,
                     identity=types.SimpleNamespace(score=lambda *a, **kw: 1), qualified_voice=False,
                     _content_defects=lambda *a: set())
        exec(compile(ast.Module(body=[node], type_ignores=[]), str(source), 'exec'), scope)
        with patch.dict(sys.modules, soundfile=types.SimpleNamespace(write=Mock())), patch('builtins.print'):
            return scope['chunk_score'](np.zeros(2400), 24000, 0)[4]

    def test_rushed_native_take_is_no_longer_scored_as_natural(self):
        self.assertAlmostEqual(self.score(6.4), 2.8)

    def test_slower_native_phrasing_is_not_penalized(self):
        self.assertEqual(self.score(2.4), 0)

    def test_other_engines_keep_their_existing_pace_band(self):
        self.assertAlmostEqual(self.score(2.4, native=False), 1.2)


if __name__ == '__main__':
    unittest.main()
