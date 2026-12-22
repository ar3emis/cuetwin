"""Regression checks without loading GPU models or starting the server."""
import ast
import re
import unittest
import sys
from types import SimpleNamespace
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'voice-runtime/backend'))


def splitter(path):
    tree = ast.parse(path.read_text(encoding='utf-8-sig'))
    wanted = {'split_text_breaks', 'merge_short'}
    functions = [node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name in wanted]
    env = {'re': re, 'MAX_CHUNK_CHARS': 280, 'FIRST_CHUNK_CHARS': 110,
           'MIN_CHUNK_CHARS': 72, 'normalize': lambda text: 'ENGLISH NORMALIZED'}
    exec(compile(ast.Module(body=functions, type_ignores=[]), str(path), 'exec'), env)
    return env['split_text_breaks']


class MultilingualTextTests(unittest.TestCase):
    def test_unicode_and_numbers_are_preserved(self):
        for path in [ROOT / 'voice-runtime/backend/server.py', Path('D:/Applications/VoiceStudio/backend/server.py')]:
            split = splitter(path)
            for engine in ('qwen3', 'chatterbox'):
                for text in ('नमस्ते, आज 12 सितम्बर है।', 'Bonjour, ça coûte 25 euros.', 'こんにちは。今日は晴れです。', 'مرحبا بالعالم', 'Привет, мир!'):
                    chunks, _ = split(text, engine, merge_short_sentences=False)
                    self.assertEqual(''.join(chunks).replace(' ', ''), text.replace(' ', ''))

    def test_long_unspaced_text_is_bounded(self):
        chunks, _ = splitter(ROOT / 'voice-runtime/backend/server.py')('你好世界' * 200, 'chatterbox', max_chars=120, first_chars=120)
        self.assertTrue(all(len(chunk) <= 120 for chunk in chunks))
        self.assertEqual(''.join(chunks), '你好世界' * 200)

    def test_legacy_english_normalization_remains(self):
        chunks, _ = splitter(ROOT / 'voice-runtime/backend/server.py')('raw', 'f5')
        self.assertEqual(chunks, ['ENGLISH NORMALIZED'])

    def test_trim_only_exact_complete_prefix(self):
        import numpy as np
        from multilingual_audio import trim_extra_tail
        class ASR:
            def __init__(self, transcript):
                self.transcript = transcript
            def transcribe(self, *_args, **_kwargs):
                return [SimpleNamespace(words=[SimpleNamespace(word=word, end=(i+1)*.2)
                    for i, word in enumerate(self.transcript.split())])], None
        audio = np.zeros(32000, dtype=np.float32)
        trimmed, changed = trim_extra_tail(audio, 16000, 'मेरा नाम जमील है।', 'hi', ASR('मेरा नाम जमील है अतिरिक्त'))
        self.assertTrue(changed)
        self.assertEqual(len(trimmed), int(.88 * 16000))
        retained, changed = trim_extra_tail(audio, 16000, 'मेरा नाम जमील है।', 'hi', ASR('मेरा नाम बदल गया'))
        self.assertFalse(changed)
        self.assertEqual(len(retained), len(audio))


if __name__ == '__main__':
    unittest.main()
