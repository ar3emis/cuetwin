"""Text cleanup must preserve words before synthesis and read-back verification."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'voice-runtime/backend'))
from textnorm import collapse_letter_spaced, normalize


class WordPreservationTests(unittest.TestCase):
    def test_contraction_and_article_remain_separate_for_every_engine(self):
        phrases = ["Here's a problem.", "I'm a developer.", "It's a Blueprint.",
                   "That's a mesh.", "There's a wall.", "She's a developer.",
                   "Here's a letter A.", "IT'S A WALL."]
        for engine in ('qwen3', 'gptsovits', 'f5'):
            for text in phrases:
                with self.subTest(engine=engine, text=text):
                    self.assertEqual(normalize(text, engine), text)

    def test_smart_apostrophes_keep_word_boundaries(self):
        self.assertEqual(normalize('Here’s a problem. I’m a developer. It’s a mesh.', 'qwen3'),
                         "Here's a problem. I'm a developer. It's a mesh.")

    def test_ordinary_single_letter_words_are_not_acronyms(self):
        self.assertEqual(collapse_letter_spaced('I a, a I, I\nA'), 'I a, a I, I\nA')

    def test_real_uppercase_acronyms_still_collapse(self):
        self.assertEqual(collapse_letter_spaced('H D R I, A-W-T, F B X, "H D R I"'),
                         'HDRI, AWT, FBX, "HDRI"')
        self.assertEqual(normalize('Load H D R I and export F B X.', 'qwen3'),
                         'Load HDRI and export FBX.')

    def test_sovits_keeps_its_intended_acronym_pronunciation(self):
        self.assertEqual(normalize('Load H D R I and export F B X.', 'gptsovits'),
                         'Load H D R I and export F B X.')


if __name__ == '__main__':
    unittest.main()
