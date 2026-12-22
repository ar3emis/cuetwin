"""One upload action: prepare, train, compare, test, then publish atomically."""
import json
import shutil
import subprocess
from pathlib import Path

import voices as vlib
from clone_quality import VERSION, fingerprint, write_json

ROOT = Path(__file__).resolve().parent.parent
BACKEND_PY = ROOT/'backend/venv/Scripts/python.exe'
QWEN_PY = ROOT/'qwenvenv/Scripts/python.exe'
STAGES = ['extract', 'prepare', 'encode', 'train', 'audition', 'qualify', 'test', 'publish']


def checkpoint_id(candidate_id):
    return candidate_id[:-4] if candidate_id.endswith('-icl') else candidate_id


def preflight():
    required = [BACKEND_PY, QWEN_PY, ROOT/'models/whisper/large-v3/model.bin',
                ROOT/'models/Qwen3-TTS-12Hz-1.7B-Base/config.json', ROOT/'qwen_adapter.py']
    missing = [str(p.relative_to(ROOT)) for p in required if not p.is_file()]
    if missing:
        raise RuntimeError('Local clone runtime is incomplete: '+', '.join(missing)+'. Install the local voice runtime before training.')
    if not shutil.which('ffmpeg'):
        raise RuntimeError('FFmpeg is required to prepare voice recordings.')


def publish(work, vid, name):
    quality = json.loads((work/'quality.json').read_text())
    if quality.get('status') != 'passed' or quality.get('version') != VERSION:
        raise RuntimeError('Voice did not pass the current quality checks')
    config = json.loads((work/'calibration.json').read_text())
    selected = quality['candidate']
    checkpoint = checkpoint_id(selected)
    if selected != 'baseline' and quality.get('checkpoint_sha256') != fingerprint(work/'checkpoints'/f'{checkpoint}.safetensors'):
        raise RuntimeError('Checkpoint changed after validation; refusing publication')
    target = vlib.voice_dir(vid)
    # Existing voices are never retrained in place. The manifest stays not-ready
    # until every candidate asset and its receipt has been written successfully.
    reference = config['reference']
    shutil.copy2(reference['audio'], target/'reference.wav')
    (target/'reference.txt').write_text(reference['text'], encoding='utf-8')
    refs = target/'identity_refs'; refs.mkdir(exist_ok=True)
    for i, row in enumerate(config['identity_refs']):
        shutil.copy2(row['audio'], refs/f'{i}.wav')
    profile = dict(ref_wav='reference.wav', ref_text=reference['text'], x_vector_only=False,
        language='Auto', reference_language=reference.get('language', config.get('primary_language', 'en')), languages=config.get('languages', ['en']),
        params=dict(temperature=0.58, top_k=30, top_p=0.9, repetition_penalty=1.05),
        audio_cleanup=dict(noise_reduction_db=0),
        delivery=dict(target_words_per_second=0, tolerance=.2, pause_ms=config['pause_ms'], max_utterance_words=config['max_utterance_words'], preserve_expression=True),
        verification=dict(require_match=True, model='large-v3'), quality_gate_version=VERSION)
    if selected != 'baseline':
        artifact = target/'adaptation'; artifact.mkdir(exist_ok=True)
        shutil.copy2(work/'checkpoints'/f'{checkpoint}.safetensors', artifact/'adapter.safetensors')
        shutil.copy2(work/'checkpoints/speaker.safetensors', artifact/'speaker.safetensors')
        report = json.loads((work/'checkpoints/report.json').read_text())
        clips = [json.loads(line) for line in (work/'train.jsonl').read_text().splitlines()]
        profile['adapter'] = dict(enabled=True, weights='adaptation/adapter.safetensors', speaker='adaptation/speaker.safetensors',
                                  rank=report['rank'], alpha=report['alpha'], training_clips=len(clips),
                                  training_minutes=sum(row['duration'] for row in clips)/60,
                                  reference_conditioning=selected.endswith('-icl'))
    write_json(target/'qwen3.json', profile)
    write_json(target/'calibration.json', config | {'reference': {'audio':'reference.wav', 'text':reference['text']}, 'identity_refs':[f'identity_refs/{i}.wav' for i in range(len(config['identity_refs']))]})
    # Tie the readiness decision to the actual installed assets, not a stale flag.
    paths = ['reference.wav', 'reference.txt', 'qwen3.json', 'calibration.json']
    paths += [p.relative_to(target).as_posix() for p in refs.glob('*.wav')]
    if selected != 'baseline':
        paths += ['adaptation/adapter.safetensors', 'adaptation/speaker.safetensors']
    quality['assets'] = {p:fingerprint(target/p) for p in paths}
    write_json(target/'quality.json', quality)
    # A ready voice gets an immediately playable fresh example, not only its input.
    preview = next((work/'test-audio'/selected).glob('*.wav'))
    shutil.copy2(preview, target/'preview.wav')
    vlib.write(vid, name=name, engine='qwen3', mode='professional', status='ready', error=None,
               preset=False, owner=vlib.local_account(), quality_gate_version=VERSION,
               language='Auto', reference_language=reference.get('language', config.get('primary_language', 'en')), languages=config.get('languages', ['en']),
               quality=dict(status='passed', candidate=selected, report=str(target/'quality.json'),
                            summary='Automatic checks passed on independent phrases; perceptual quality is not certified.'),
               description='Locally prepared and automatically evaluated voice clone')


def worker(vid, name, sources, manager):
    work = manager.WORK/vid
    try:
        manager._set(vid, status='running', stage='extract', pct=1, detail='Reading original recordings')
        raw = work/'raw'; raw.mkdir(parents=True, exist_ok=True)
        for i, source in enumerate(sources):
            manager._run(vid, [manager._ffmpeg(), '-y', '-v', 'error', '-i', str(source), '-vn', '-ac', '1', '-ar', '24000', '-c:a', 'pcm_s16le', str(raw/f'{i:03d}.wav')], ROOT, 'extract')
        def progress(line):
            try:
                row = json.loads(line)
            except (ValueError, TypeError):
                return None
            if 'epoch' in row and 'clip' in row:
                return dict(detail=f"Epoch {row['epoch']}/3 · phrase {row['clip']}/{row['clips']}", pct=30+35*((row['epoch']-1+row['clip']/row['clips'])/3))
            return {k:row[k] for k in ('detail', 'pct') if k in row}
        def stage(name, python, script, extra=(), pct=0):
            if manager._cancelled(vid):
                raise RuntimeError('cancelled')
            manager._set(vid, pct=pct)
            manager._run(vid, [str(python), '-u', str(ROOT/'backend'/script), *extra, '--work', str(work)], ROOT, name, parse=progress)
        stage('prepare', BACKEND_PY, 'qwen_prepare.py', ['prepare'], 5)
        stage('encode', QWEN_PY, 'qwen_prepare.py', ['encode'], 25)
        improving = bool((manager.status(vid) or {}).get('target_voice'))
        stage('train', QWEN_PY, 'qwen_train.py', ['--rank', '16', '--alpha', '32'] if improving else (), pct=30)
        stage('audition', QWEN_PY, 'qwen_audition.py', pct=65)
        stage('qualify', BACKEND_PY, 'qwen_qualify.py', pct=75)
        if not json.loads((work/'selection.json').read_text()).get('candidate'):
            # One bounded retry, only for failed phrases. No user seed-tuning loop.
            stage('audition', QWEN_PY, 'qwen_audition.py', ['--retry'], 80)
            stage('qualify', BACKEND_PY, 'qwen_qualify.py', pct=85)
        if not json.loads((work/'selection.json').read_text()).get('candidate'):
            raise RuntimeError('No candidate passed voice, wording, pacing and ending checks after automatic retries. No voice was published. See candidate_quality.json for the failed checks.')
        stage('test', QWEN_PY, 'qwen_audition.py', ['--test'], 90)
        stage('test', BACKEND_PY, 'qwen_qualify.py', ['--test'], 95)
        if manager._cancelled(vid):
            raise RuntimeError('cancelled')
        manager._set(vid, stage='publish', pct=99, detail='Saving checked voice')
        publish(work, vid, name)
        manager.promote_voice(vid)
        manager._set(vid, status='done', stage='done', pct=100, detail='Automatic voice checks passed')
    except Exception as exc:
        message = str(exc)
        status = 'cancelled' if manager._cancelled(vid) or message == 'cancelled' else 'error'
        vlib.write(vid, status='cancelled' if status == 'cancelled' else 'failed', error=message[:500],
                   quality=dict(status='not_passed', report=str(work/'candidate_quality.json')))
        manager._set(vid, status=status, error=message[:500], detail=message[:500])
