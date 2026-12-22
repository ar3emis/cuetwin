"""Exercise the production respeller without loading the GPU model."""
import ast
from pathlib import Path
import re
import unittest

source = Path(__file__).resolve().parents[1] / 'voice-runtime' / 'qwen3_service.py'
tree = ast.parse(source.read_text(encoding='utf-8-sig'))
functions = [n for n in tree.body if isinstance(n, ast.FunctionDef)
             and n.name in {'soften_qwen_respell', 'apply_respell'}]
scope = {'re': re}
exec(compile(ast.Module(body=functions, type_ignores=[]), str(source), 'exec'), scope)
apply = scope['apply_respell']


class PronunciationTests(unittest.TestCase):
    def test_legacy_unreal_hint_does_not_create_initialism(self):
        self.assertEqual(apply('I imported them into Unreal.', {'Unreal': 'Un-real'}),
                         'I imported them into Unreal.')
        self.assertEqual(apply('Unreal Engine and Blueprints',
                              {'Unreal': 'UN-real', 'Blueprints': 'Blue-prints'}),
                         'Unreal Engine and Blueprints')

    def test_real_pronunciation_overrides_remain(self):
        self.assertEqual(apply('Flova and auto extract',
                              {'Flova': 'Flowva', 'auto': 'AW-toe'}),
                         'Flowva and Aw-toe extract')

    def test_word_boundaries_and_multiword_priority(self):
        self.assertEqual(apply('unrealistic Unreal Engine',
                              {'Unreal Engine': 'unreal engine', 'Unreal': 'Un-real'}),
                         'unrealistic Unreal engine')


if __name__ == '__main__':
    unittest.main()
