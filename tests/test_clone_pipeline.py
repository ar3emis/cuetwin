"""Contract tests for automatic clone creation; no GPU or model downloads."""
import json
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1] / 'voice-runtime'
sys.path.insert(0, str(ROOT/'backend'))
import clone_quality as quality
import clone_pipeline as pipeline
import qwen_prepare
import voices
import training


class QualityTests(unittest.TestCase):
    def setUp(self):
        self.profile = dict(identity_min=.8, active_rate=[2,4], ending_semitones=[-5,1], f0_median=[100,200], noise_ratio_max=.1)
        self.clean = dict(word_errors=0, unclear_fraction=0, clipped_fraction=0, tail_seconds=.24, noise_ratio=.01, speaker_similarity=.9, active_rate=3, ending_semitones=-2, f0_median=150)

    def test_bad_delivery_cannot_win_with_high_identity(self):
        for field, value, issue in [('word_errors',1,'missing_or_changed_words'),('active_rate',6,'pace'),('ending_semitones',9,'ending_tone'),('ending_semitones',None,'ending_tone'),('clipped_fraction',.02,'clipping'),('tail_seconds',0,'cut_off_ending'),('speaker_similarity',.3,'speaker_drift')]:
            with self.subTest(field=field,value=value):
                row = self.clean | {field:value}
                row['issues'] = quality.assess(row,self.profile)
                self.assertIn(issue,row['issues'])
                self.assertIsNone(quality.choose_candidate([dict(candidate='bad',samples=[row])]))

    def test_baseline_can_beat_degraded_training(self):
        good = self.clean | dict(issues=[])
        bad = self.clean | dict(speaker_similarity=.99,issues=['ending_tone'])
        chosen = quality.choose_candidate([dict(candidate='baseline',samples=[good]),dict(candidate='epoch-3',samples=[bad])])
        self.assertEqual(chosen['candidate'],'baseline')

    def test_complete_word_boundaries(self):
        w = lambda s,a,b:SimpleNamespace(word=s,start=a,end=b)
        words = [w('Turn',.2,.5),w('left.',.6,1),w('Then',1.1,1.4),w('stop.',1.5,2)]
        spans = list(qwen_prepare.sentence_spans(words,2.5))
        self.assertEqual(len(spans),2)
        self.assertLessEqual(spans[0][1],spans[1][0])
        self.assertGreaterEqual(spans[0][1],words[1].end)
        self.assertLessEqual(spans[1][0],words[2].start)
        self.assertEqual(list(qwen_prepare.sentence_spans([w('unfinished',0,1)],2)),[])

    def test_changed_vowel_spelling_is_not_normalized_away(self):
        self.assertGreater(quality.word_errors('Turn the chair.','Torn the chair.'),0)

    def test_possessive_asr_punctuation_is_not_a_spoken_error(self):
        self.assertEqual(quality.word_errors("The character's head.", 'The characters head.'), 0)
        self.assertGreater(quality.word_errors("We'll turn left.", 'Well turn left.'), 0)

    def test_cjk_quality_tokens_are_character_aware(self):
        self.assertEqual(quality.word_errors('请转向窗户。', '请 转向 窗户。'), 0)
        self.assertGreater(quality.word_errors('请转向窗户。', '请转向门口。'), 0)

    def test_fullwidth_sentence_boundaries_are_retained(self):
        w = lambda s,a,b:SimpleNamespace(word=s,start=a,end=b)
        spans = list(qwen_prepare.sentence_spans([w('窓へ。',0,1), w('戻る！',1.1,2)], 2.5))
        self.assertEqual(len(spans), 2)

    def test_hybrid_candidate_uses_the_same_checkpoint(self):
        self.assertEqual(pipeline.checkpoint_id('epoch-3-icl'), 'epoch-3')
        self.assertEqual(pipeline.checkpoint_id('baseline'), 'baseline')


class PublicationTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.work = self.root/'work'; self.work.mkdir()
        self.voices = self.root/'voices'; self.voices.mkdir()
        self.patch = patch.object(voices,'VOICES_DIR',self.voices); self.patch.start()
        voices._quality_cache.clear()

    def tearDown(self):
        self.patch.stop(); self.tmp.cleanup()

    def stage(self, passed=True):
        voices.write('new-voice',name='New voice',status='training',quality_gate_version=1,engine='qwen3')
        wav = self.work/'recording.wav'; wav.write_bytes(b'real-reference')
        quality.write_json(self.work/'calibration.json',dict(reference=dict(audio=str(wav),text='Complete phrase.'),identity_refs=[dict(audio=str(wav))],pause_ms=320,max_utterance_words=20))
        quality.write_json(self.work/'quality.json',dict(version=1,status='passed' if passed else 'needs_review',candidate='baseline'))
        dest=self.work/'test-audio/baseline';dest.mkdir(parents=True)
        (dest/'test.wav').write_bytes(b'generated-preview')

    def test_failed_gate_never_publishes(self):
        self.stage(False)
        with self.assertRaises(RuntimeError): pipeline.publish(self.work,'new-voice','New voice')
        self.assertFalse(voices.read('new-voice')['ready'])

    def test_receipt_binds_readiness_to_assets(self):
        self.stage()
        pipeline.publish(self.work,'new-voice','New voice')
        self.assertTrue(voices.read('new-voice')['ready'])
        (self.voices/'new-voice/reference.wav').write_bytes(b'tampered-reference')
        self.assertFalse(voices.read('new-voice')['ready'])

    def test_reference_files_alone_do_not_mean_ready(self):
        self.stage(False)
        dest=self.voices/'new-voice'
        (dest/'reference.wav').write_bytes(b'audio')
        (dest/'reference.txt').write_text('Words.')
        self.assertFalse(voices.read('new-voice')['ready'])

    def test_worker_retries_once_and_does_not_publish_failed_candidates(self):
        self.stage(False)
        calls=[]; updates=[]
        def run(vid,cmd,cwd,stage,parse=None):
            calls.append(stage)
            if stage == 'qualify':quality.write_json(self.work/'selection.json',dict(candidate=None))
        manager=SimpleNamespace(WORK=self.root,_set=lambda *a,**k:updates.append(k),_run=run,_ffmpeg=lambda:'ffmpeg',_cancelled=lambda vid:False)
        with patch.object(pipeline,'publish') as publish:
            pipeline.worker('work','Test',['input.wav'],manager)
            publish.assert_not_called()
        self.assertEqual(calls.count('audition'),2)
        self.assertEqual(calls.count('qualify'),2)
        self.assertEqual(updates[-1]['status'],'error')

    def test_worker_uses_independent_test_before_publish(self):
        calls=[]
        def run(vid,cmd,cwd,stage,parse=None):
            calls.append((stage,list(cmd)))
            if stage == 'qualify':quality.write_json(self.work/'selection.json',dict(candidate='baseline'))
        manager=SimpleNamespace(WORK=self.root,_set=lambda *a,**k:None,_run=run,_ffmpeg=lambda:'ffmpeg',_cancelled=lambda vid:False)
        with patch.object(pipeline,'publish') as publish:
            pipeline.worker('work','Test',['input.wav'],manager)
            publish.assert_called_once()
        self.assertEqual([s for s,_ in calls][-2:],['test','test'])
        self.assertTrue(all('--test' in c for _,c in calls[-2:]))

    def test_cancel_prevents_next_stage_and_publish(self):
        manager=SimpleNamespace(WORK=self.root,_set=lambda *a,**k:None,_run=lambda *a,**k:None,_ffmpeg=lambda:'ffmpeg',_cancelled=lambda vid:True)
        with patch.object(pipeline,'publish') as publish:
            pipeline.worker('work','Test',[],manager)
            publish.assert_not_called()
        self.assertEqual(voices.read('work')['status'],'cancelled')

    def test_train_endpoint_dispatches_qwen_worker(self):
        with patch.object(pipeline,'preflight'), patch.object(training.threading,'Thread') as thread, patch.dict(training._jobs,{},clear=True):
            result=training.start('New speaker',['input.wav'])
            self.assertEqual(thread.call_args.kwargs['target'],pipeline.worker)
            self.assertEqual(voices.read(result['id'])['engine'],'qwen3')
            self.assertFalse(voices.read(result['id'])['ready'])


if __name__ == '__main__':
    unittest.main()
