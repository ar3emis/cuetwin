"""Unit tests for Qwen clone delivery: pace, overlap, ICL cut, packing."""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'voice-runtime' / 'backend'))
import qwen_delivery as d


class TokenBudgetTests(unittest.TestCase):
    def test_budget_leaves_room_for_natural_pace(self):
        short = d.token_budget('Hello there.')
        long = d.token_budget(' '.join(['word'] * 20))
        self.assertGreaterEqual(short, 96 + 2 * 20)
        self.assertGreaterEqual(long, 96 + 20 * 20)
        self.assertLessEqual(long, 2048)
        self.assertGreater(long, d.token_budget('word') * 2)


class IclCutTests(unittest.TestCase):
    def test_cut_preserves_every_generated_codec_frame(self):
        # Qwen's tokenizer config uses a 1920-sample hop, despite "12Hz".
        ref_frames = 9
        gen_frames = 36
        wav_len = (ref_frames + gen_frames) * 1920
        cut = d.icl_cut_samples(ref_frames, wav_len, 1920)
        self.assertEqual(wav_len - cut, gen_frames * 1920)
        self.assertEqual(cut, 17280)

    def test_cut_uses_supplied_hop_and_clamps_to_waveform(self):
        self.assertEqual(d.icl_cut_samples(4, 10000, 960), 3840)
        self.assertEqual(d.icl_cut_samples(0, 10000, 1920), 0)
        self.assertEqual(d.icl_cut_samples(9, 5000, 1920), 5000)
        with self.assertRaises(ValueError):
            d.icl_cut_samples(9, 20000, 0)


class WordDefectTests(unittest.TestCase):
    def test_stacked_whisper_spans_count_as_overlap(self):
        words = [
            {'word': 'Turn', 'start': 0.10, 'end': 0.42},
            {'word': 'left', 'start': 0.30, 'end': 0.55},
        ]
        self.assertEqual(d.stacked_word_count(words), 1)
        clean = [
            {'word': 'Turn', 'start': 0.10, 'end': 0.40},
            {'word': 'left', 'start': 0.48, 'end': 0.70},
        ]
        self.assertEqual(d.stacked_word_count(clean), 0)

    def test_tiny_content_words_count_as_rushed(self):
        words = [{'word': 'texture', 'start': 0.20, 'end': 0.25}]
        self.assertEqual(d.rushed_word_count(words), 1)
        ok = [{'word': 'texture', 'start': 0.20, 'end': 0.45}]
        self.assertEqual(d.rushed_word_count(ok), 0)
        self.assertEqual(d.rushed_word_count([{'word': 'a', 'start': 0.1, 'end': 0.12}]), 0)

    def test_native_pace_only_penalizes_fast_reads(self):
        self.assertEqual(d.rushed_pace_deviation(5.2, 3.6, native=True), 1.6)
        self.assertEqual(d.rushed_pace_deviation(2.4, 3.6, native=True), 0.0)
        self.assertAlmostEqual(d.rushed_pace_deviation(2.4, 3.6, native=False), 1.2)


class PackingTests(unittest.TestCase):
    def test_profile_word_cap_is_honored_below_twenty(self):
        self.assertEqual(d.utterance_word_limit(16), 16)
        self.assertEqual(d.utterance_word_limit(4), 8)
        self.assertEqual(d.utterance_word_limit(99), 40)
        self.assertEqual(d.utterance_word_limit(0), 0)

    def test_different_sentences_are_never_batched(self):
        self.assertTrue(d.should_skip_script_batch(4, fast=False, chunk_retries=3, free_gb=12.0))
        self.assertTrue(d.should_skip_script_batch(1))


class SamplingTests(unittest.TestCase):
    def test_legacy_flat_defaults_use_the_voice_profile(self):
        profile = {'params': {'temperature': 0.78}}
        self.assertEqual(d.resolve_clone_temperature(0.5, profile), 0.78)
        self.assertEqual(d.resolve_clone_temperature(0.55, profile), 0.78)
        self.assertEqual(d.resolve_clone_temperature(None, profile), 0.78)

    def test_explicit_variation_is_kept(self):
        profile = {'params': {'temperature': 0.78}}
        self.assertEqual(d.resolve_clone_temperature(0.82, profile), 0.82)
        self.assertEqual(d.resolve_clone_temperature(0.3, profile), 0.3)
        self.assertEqual(d.resolve_clone_temperature(1.4, profile), 1.0)


if __name__ == '__main__':
    unittest.main()
