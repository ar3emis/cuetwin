"""Regression: final verification must not downgrade already-verified takes."""
import ast
from datetime import datetime
from pathlib import Path
import re
import tempfile
import threading
import time
import types
import unittest
from unittest.mock import Mock, patch

SOURCE = Path(__file__).resolve().parents[1] / 'voice-runtime/backend/server.py'
TREE = ast.parse(SOURCE.read_text(encoding='utf8'))


def extract(names, scope):
    nodes = [n for n in TREE.body if isinstance(n, ast.FunctionDef) and n.name in names
             or isinstance(n, ast.Assign) and any(isinstance(t, ast.Name) and t.id in names for t in n.targets)]
    exec(compile(ast.Module(body=nodes, type_ignores=[]), str(SOURCE), 'exec'), scope)


class FinalVerificationTests(unittest.TestCase):
    def run_job(self, chunks, final_score=(0, 0, ()), chunk_errors=0, candidates=1, pace_devs=None, verified=True):
        with tempfile.TemporaryDirectory() as folder:
            job = {'chunks_text': chunks}
            verify = Mock(side_effect=final_score) if isinstance(final_score, list) else Mock(return_value=final_score)
            index = [0]
            def build_candidate(*args, **kwargs):
                k = index[0]
                index[0] += 1
                errors = chunk_errors[k] if isinstance(chunk_errors, list) else chunk_errors
                pace = pace_devs[k] if pace_devs else 0
                return ([float(k + 1)] * 24, 24000, errors, pace)
            build = Mock(side_effect=build_candidate)
            writes = Mock()
            scope = dict(jobs={'test': job}, JOBS_DIR=Path(folder), OUTPUT_DIR=Path(folder),
                         _gen_lock=threading.Lock(), time=time, datetime=datetime,
                         GenerateRequest=object, ARTIC_OK=.5,
                         build_take=build,
                         qwen_requires_verified_match=lambda voice: verified,
                         chunk_is_hard=lambda text, voice: 'Aura' in text or 'Character' in text,
                         take_error_count=verify)
            extract({'run_job'}, scope)
            req = types.SimpleNamespace(candidates=candidates, seed=42, voice='sameek', engine='pro')
            with patch.dict('sys.modules', {'soundfile': types.SimpleNamespace(write=writes)}):
                scope['run_job']('test', req)
            verify.writes, verify.build = writes, build
            return job, verify

    def test_final_pass_keeps_stronger_verifier_for_clean_character_take(self):
        job, verify = self.run_job(['First, I need to build the Character Icons'])
        self.assertEqual(job['status'], 'done')
        self.assertTrue(verify.call_args.kwargs['hard'])
        self.assertTrue(verify.call_args.kwargs['detail'])
        self.assertEqual(job['processed_word_errors'], 0)

    def test_hard_later_chunk_uses_stronger_final_pass_for_entire_take(self):
        job, verify = self.run_job(['Here we go.', 'Aura generates these images.'])
        self.assertEqual(job['status'], 'done')
        self.assertTrue(verify.call_args.kwargs['hard'])

    def test_plain_take_does_not_pay_for_medium(self):
        job, verify = self.run_job(['Here we go.'])
        self.assertEqual(job['status'], 'done')
        self.assertFalse(verify.call_args.kwargs['hard'])

    def test_actual_final_mismatch_still_keeps_original(self):
        job, _ = self.run_job(['Aura generates images.'], (1, 0, ('images->icons',)))
        self.assertEqual(job['status'], 'error')
        self.assertIsNone(job['file'])
        self.assertEqual(job['processed_defects'], ['images->icons'])
        self.assertTrue(job['review_file'].endswith('_needs-review.wav'))

    def test_clean_final_pass_does_not_hide_chunk_defects(self):
        job, _ = self.run_job(['Aura generates images.'], chunk_errors=2)
        self.assertEqual(job['status'], 'error')
        self.assertEqual(job['word_errors'], 2)

    def test_joined_error_uses_second_candidate_even_when_first_chunks_were_clean(self):
        job, verify = self.run_job(['Original garments stay visible.'],
                                   [(1, 0, ('+done',)), (0, 0, ())], candidates=2)
        self.assertEqual(job['status'], 'done')
        self.assertEqual(job['candidate_scores'], [1, 0])
        self.assertEqual(job['processed_word_errors'], 0)
        self.assertEqual(job['processed_defects'], [])
        self.assertEqual(verify.call_count, 2, 'Each joined candidate is checked exactly once')
        proof_write = next(c for c in verify.writes.call_args_list
                           if c.args[0].name == 'processed_verification.wav')
        self.assertEqual(proof_write.args[1], [2.0] * 24)
        self.assertEqual(verify.writes.call_args.args[1], [2.0] * 24)

    def test_perfect_joined_candidate_still_stops_early(self):
        job, verify = self.run_job(['Here we go.'], candidates=2)
        self.assertEqual(job['status'], 'done')
        self.assertEqual(verify.call_count, 1)
        self.assertEqual(verify.build.call_count, 1)

    def test_discarded_candidate_cannot_poison_selected_final_proof(self):
        job, verify = self.run_job(['Original garments stay visible.'],
                                   [(0, 0, ()), (2, 0, ('garments->garment', '+done'))],
                                   candidates=2, pace_devs=[1, 0])
        self.assertEqual(job['status'], 'done')
        self.assertEqual(job['candidate_scores'], [0, 2])
        self.assertEqual(job['processed_word_errors'], 0)
        self.assertEqual(job['processed_defects'], [])
        proof_write = next(c for c in verify.writes.call_args_list
                           if c.args[0].name == 'processed_verification.wav')
        self.assertEqual(proof_write.args[1], [1.0] * 24)

    def test_single_bad_joined_candidate_stays_rejected_without_duplicate_check(self):
        job, verify = self.run_job(['Original garments stay visible.'], (1, 0, ('+done',)))
        self.assertEqual(job['status'], 'error')
        self.assertIsNone(job['file'])
        self.assertEqual(verify.call_count, 1)
        self.assertEqual(job['processed_defects'], ['+done'])

    def test_unchecked_voices_keep_clean_chunk_early_exit(self):
        job, verify = self.run_job(['Here we go.'], candidates=2, verified=False)
        self.assertEqual(job['status'], 'done')
        self.assertEqual(verify.call_count, 0)
        self.assertEqual(verify.build.call_count, 1)
        self.assertNotIn('processed_word_errors', job)


class SpokenSpellingTests(unittest.TestCase):
    def test_ok_and_okay_are_equal_but_real_word_changes_are_not(self):
        scope = dict(re=re)
        extract({'_ASR_EQUIV', '_NUM_ONES', '_NUM_TENS', '_NUM_SCALE',
                 '_compose_numbers', '_asr_words'}, scope)
        words = scope['_asr_words']
        self.assertEqual(words('Ok, here are two images.'), words('Okay, here are two images.'))
        self.assertNotEqual(words('two images'), words('two icons'))


if __name__ == '__main__':
    unittest.main()
