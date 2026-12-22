"""Checked native Qwen must not repack later sentences into a failing utterance."""
import ast
from pathlib import Path
import re
import sys
import types
import unittest
import uuid
from unittest.mock import Mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'voice-runtime/backend'))
import script_pauses
from textnorm import normalize

SOURCE = ROOT / 'voice-runtime/backend/server.py'
TREE = ast.parse(SOURCE.read_text(encoding='utf8'))
SCRIPT = 'One detail matters. Use the Body component. The mesh stays visible.'
SENTENCES = ['One detail matters.', 'Use the Body component.', 'The mesh stays visible.']


def prepare(engine='qwen3', verified=True, native=True, script=SCRIPT, max_words=28, max_chars=280):
    jobs = {}
    thread = Mock()
    scope = dict(re=re, normalize=normalize, MAX_CHUNK_CHARS=280, FIRST_CHUNK_CHARS=110,
                 MIN_CHUNK_CHARS=72, GenerateRequest=object, script_pauses=script_pauses,
                 training=types.SimpleNamespace(is_active=lambda: False),
                 designer=types.SimpleNamespace(is_active=lambda: False), engine_alive=lambda voice: True,
                 gpu_profile=lambda: dict(candidates=3, chunk_retries=3, max_chunk_chars=max_chars, first_chunk_chars=110),
                 vlib=types.SimpleNamespace(read=lambda voice: {}), voice_engine=lambda voice: engine,
                 qwen_delivery_settings=lambda *a: (dict(target_words_per_second=0 if native else 3.6,
                                                        max_utterance_words=max_words), None),
                 qwen_requires_verified_match=lambda voice: verified, jobs=jobs, uuid=uuid,
                 sample_gaps=lambda breaks, *a: [380] * len(breaks),
                 threading=types.SimpleNamespace(Thread=thread), run_job=Mock())
    names = {'merge_short', 'split_text_breaks', 'pack_sentence_chunks', 'contextualize_tiny_sentences', 'generate'}
    nodes = [n for n in TREE.body if isinstance(n, ast.FunctionDef) and n.name in names]
    for node in nodes:
        node.decorator_list = []
    exec(compile(ast.Module(body=nodes, type_ignores=[]), str(SOURCE), 'exec'), scope)
    req = types.SimpleNamespace(text=script, voice='sameek', engine='pro', candidates=1,
                                chunk_retries=3, pause_ms=380, seed=42)
    result = scope['generate'](req)
    return result, jobs[result['job']], thread


class VerifiedSentenceTests(unittest.TestCase):
    def test_checked_native_voice_keeps_each_complete_sentence(self):
        result, job, thread = prepare()
        self.assertEqual(result['chunk_scripts'], SENTENCES)
        self.assertEqual(job['chunks_text'], SENTENCES)
        self.assertTrue(result['require_final_verification'])
        self.assertEqual(job['gaps_ms'][:2], [380, 380])
        thread.return_value.start.assert_called_once()

    def test_unchecked_native_voice_keeps_existing_packing(self):
        self.assertEqual(prepare(verified=False)[0]['chunk_scripts'], [SCRIPT])

    def test_missing_final_body_case_has_an_independent_last_sentence(self):
        sentences = ['One detail matters.',
                     'The occluder needs the component that actually draws the skin.',
                     "In this character, that's Body."]
        self.assertEqual(prepare(script=' '.join(sentences))[0]['chunk_scripts'], sentences)

    def test_make_array_keeps_exact_words_with_following_context(self):
        first = 'Then comes the important part.'
        rest = 'Make Array. Top Mesh goes into slot zero, and Bottom Mesh into slot one.'
        text = first + ' ' + rest
        chunks = prepare(script=text)[0]['chunk_scripts']
        self.assertEqual(chunks, [first, rest])
        self.assertEqual(' '.join(chunks), text)

    def test_final_tiny_label_uses_preceding_context(self):
        text = 'Put both meshes into their matching slots. Make Array.'
        self.assertEqual(prepare(script=text)[0]['chunk_scripts'], [text])

    def test_final_never_on_tick_keeps_exact_words_with_preceding_context(self):
        text = 'Call Equip Outfit whenever the outfit changes. Never on Tick.'
        self.assertEqual(prepare(script=text)[0]['chunk_scripts'], [text])

    def test_three_word_intro_stays_separate_from_real_sentence_and_final_warning(self):
        intro = 'One detail matters.'
        ending = 'Use the Body component. Never on Tick.'
        self.assertEqual(prepare(script=intro + ' ' + ending)[0]['chunk_scripts'], [intro, ending])

    def test_final_warning_context_still_respects_word_and_character_caps(self):
        first, last = 'Call Equip Outfit whenever the outfit changes.', 'Never on Tick.'
        for limits in (dict(max_words=7), dict(max_chars=len(first))):
            with self.subTest(limits=limits):
                self.assertEqual(prepare(script=first + ' ' + last, **limits)[0]['chunk_scripts'], [first, last])

    def test_tiny_label_does_not_cross_paragraph_or_explicit_pause(self):
        first, rest = 'Make Array.', 'Top Mesh goes into slot zero.'
        for separator in ('\n', ' [P 0.24] '):
            with self.subTest(separator=separator):
                self.assertEqual(prepare(script=first + separator + rest)[0]['chunk_scripts'], [first, rest])

    def test_tiny_context_combination_respects_word_and_character_caps(self):
        first, rest = 'Make Array.', 'Top Mesh goes into slot zero.'
        for limits in (dict(max_words=6), dict(max_chars=30)):
            with self.subTest(limits=limits):
                self.assertEqual(prepare(script=first + ' ' + rest, **limits)[0]['chunk_scripts'], [first, rest])

    def test_long_sentence_keeps_all_words_with_existing_length_safety(self):
        text = ' '.join(['The component draws the complete character mesh'] * 8) + '.'
        chunks = prepare(script=text)[0]['chunk_scripts']
        self.assertGreater(len(chunks), 1)
        self.assertEqual(' '.join(chunks), text)
        self.assertTrue(all(len(chunk) <= 280 for chunk in chunks))

    def test_other_engines_keep_existing_short_sentence_merging(self):
        for engine in ('f5', 'gptsovits'):
            with self.subTest(engine=engine):
                self.assertEqual(prepare(engine=engine)[0]['chunk_scripts'], [SCRIPT])

    def test_non_native_qwen_keeps_existing_merging(self):
        self.assertEqual(prepare(native=False)[0]['chunk_scripts'], [SCRIPT])

    def test_explicit_pause_keeps_words_and_exact_gap(self):
        text = SENTENCES[0] + ' [P 0.24] ' + ' '.join(SENTENCES[1:])
        result, job, _ = prepare(script=text)
        self.assertEqual(result['chunk_scripts'], SENTENCES)
        self.assertEqual(job['gaps_ms'][:2], [240, 380])


if __name__ == '__main__':
    unittest.main()
