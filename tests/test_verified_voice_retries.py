"""Run the production retry loop without loading a GPU or speech model."""
import ast
import copy
from pathlib import Path
import types
import unittest
from unittest.mock import Mock, patch

SOURCE = Path(__file__).resolve().parents[1] / 'voice-runtime/backend/server.py'
TREE = ast.parse(SOURCE.read_text(encoding='utf8'))
LOOP = next(n for n in ast.walk(TREE) if isinstance(n, ast.While)
            and isinstance(n.test, ast.Compare) and isinstance(n.test.left, ast.Name)
            and n.test.left.id == 'attempt')
CONTAINER = next(n for n in ast.walk(TREE) if isinstance(getattr(n, 'body', None), list) and LOOP in n.body)
START = next(i for i, n in enumerate(CONTAINER.body) if isinstance(n, ast.Assign)
             and any(isinstance(t, ast.Name) and t.id == 'budget' for t in n.targets))
RETRY_NODES = CONTAINER.body[START:CONTAINER.body.index(LOOP) + 1]


def replay(verified, score, candidate=None, defect_words=None, deadline=100):
    render = Mock(return_value=('candidate audio', 24000))
    scope = dict(require_word_match=verified, retries=3, chunk='Original garments stay visible.',
                 i=0, seed=42, _speaker_quirk=lambda *a: True,
                 _defect_words=lambda *a: {'garments'} if defect_words is None else defect_words,
                 JUDGE_ONLY_RETRIES=3, PACE_ONLY_RETRIES=1, ARTIC_OK=.7,
                 job={}, time=types.SimpleNamespace(time=lambda: 0), retry_deadline=deadline,
                 CHUNK_RETRY_SECONDS=120, render=render,
                 chunk_score=Mock(return_value=score if candidate is None else candidate))
    fn = ast.parse('''
def replay_loop(initial):
    content_miss, errors, garbled, unclear, pace_dev, ident_pen, why, what = initial
    attempt = pace_attempts = judge_attempts = 0
    seen_defects = [what]
    audio, sr = None, None
''').body[0]
    fn.body.extend(copy.deepcopy(RETRY_NODES))
    fn.body.extend(ast.parse('return attempt').body)
    exec(compile(ast.Module(body=[fn], type_ignores=[]), str(SOURCE), 'exec'), scope)
    with patch('builtins.print'):
        count = scope['replay_loop'](score)
    return count, render.call_count


class VerifiedRetryTests(unittest.TestCase):
    def test_verified_uncertain_word_uses_supported_retry_budget(self):
        score = (0, 0, 0, 1, 0, 0, '', ['?garments'])
        self.assertEqual(replay(True, score), (3, 3))
        self.assertEqual(replay(False, score), (1, 1))

    def test_verified_uncertain_content_word_keeps_content_retry_budget(self):
        score = (1, 0, 0, 1, 0, 0, '', ['?original'])
        self.assertEqual(replay(True, score), (6, 6))
        self.assertEqual(replay(False, score), (1, 1))

    def test_verified_substitution_is_not_accepted_as_speaker_quirk(self):
        score = (0, 1, 0, 0, 0, 0, '', ['garments->garment'])
        self.assertEqual(replay(True, score), (3, 3))
        self.assertEqual(replay(False, score), (2, 2))

    def test_verified_persistent_uncertainty_is_not_accepted_as_accent(self):
        score = (0, 0, 0, 1, 0, 0, '', ['?garments', 'uncertain'])
        self.assertEqual(replay(True, score, defect_words=set()), (3, 3))
        self.assertEqual(replay(False, score, defect_words=set()), (2, 2))

    def test_clean_alternate_still_stops_immediately(self):
        score = (0, 0, 0, 1, 0, 0, '', ['?garments'])
        clean = (0, 0, 0, 0, 0, 0, '', [])
        self.assertEqual(replay(True, score, candidate=clean), (1, 1))

    def test_verified_retry_still_respects_deadline(self):
        score = (0, 0, 0, 1, 0, 0, '', ['?garments'])
        self.assertEqual(replay(True, score, deadline=-1), (0, 0))


if __name__ == '__main__':
    unittest.main()
