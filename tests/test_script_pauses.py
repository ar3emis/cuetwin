from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / 'voice-runtime' / 'backend'))
import script_pauses as sp


def sentences(piece):
    """Stand-in chunker: one chunk per sentence, like split_text_breaks."""
    parts = [s.strip() for s in piece.replace('!', '.').split('.') if s.strip()]
    return [p + '.' for p in parts], ['sentence'] * (len(parts) - 1) + ['paragraph']


class ScriptPauseTests(unittest.TestCase):
    def test_no_tokens_is_one_piece(self):
        self.assertEqual(sp.split_pause_segments('Hello there.'), [('Hello there.', 0)])

    def test_token_cuts_and_is_never_spoken(self):
        chunks, breaks, forced = sp.chunk_with_pauses('First line. [P 1.5] Second line.', sentences)
        self.assertEqual(chunks, ['First line.', 'Second line.'])
        self.assertTrue(all('[' not in c for c in chunks))
        self.assertEqual(forced, {0: 1500})
        self.assertEqual(breaks[0], 'pause')

    def test_mid_sentence_pause_forces_a_seam(self):
        chunks, _, forced = sp.chunk_with_pauses('So I click here [P 0.5] and it opens.', sentences)
        self.assertEqual(len(chunks), 2)
        self.assertTrue(chunks[1].startswith('and it opens'))
        self.assertEqual(forced, {0: 500})

    def test_adjacent_tokens_add_up_and_edges_drop(self):
        chunks, _, forced = sp.chunk_with_pauses('[P 1] One. [P 0.5][P 1] Two. [P 2]', sentences)
        self.assertEqual(chunks, ['One.', 'Two.'])
        self.assertEqual(forced, {0: 1500}, 'leading and trailing pauses have no seam')

    def test_case_spacing_and_cap(self):
        self.assertEqual(sp.split_pause_segments('a [ p   2 ] b')[0][1], 2000)
        self.assertEqual(sp.split_pause_segments('a [P 99] b')[0][1], sp.MAX_PAUSE_MS)

    def test_apply_forced_gaps_overrides_only_the_seam(self):
        self.assertEqual(sp.apply_forced_gaps([400, 300, 500], {1: 2000}, 3, 300), [400, 2000, 500])
        self.assertEqual(sp.apply_forced_gaps([400], {1: 750}, 2, 300), [400, 750])

    def test_strip(self):
        self.assertEqual(sp.strip_pause_tokens('Hi [P 0.5] there [P 1].'), 'Hi there.')


if __name__ == '__main__':
    unittest.main()
