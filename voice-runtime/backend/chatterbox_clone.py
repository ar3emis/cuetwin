"""Local multilingual reference cloning. Model weights never download during generation."""
import json
import os
import subprocess
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MODEL = ROOT / 'models/chatterbox-multilingual'
LANGUAGES = {'ar': 'Arabic', 'da': 'Danish', 'de': 'German', 'el': 'Greek',
    'en': 'English', 'es': 'Spanish', 'fi': 'Finnish', 'fr': 'French',
    'he': 'Hebrew', 'hi': 'Hindi', 'it': 'Italian', 'ja': 'Japanese',
    'ko': 'Korean', 'ms': 'Malay', 'nl': 'Dutch', 'no': 'Norwegian',
    'pl': 'Polish', 'pt': 'Portuguese', 'ru': 'Russian', 'sv': 'Swedish',
    'sw': 'Swahili', 'tr': 'Turkish', 'zh': 'Chinese'}
REQUIRED = ('ve.pt', 't3_mtl23ls_v2.safetensors', 's3gen.pt',
            'grapheme_mtl_merged_expanded_v1.json', 'Cangjie5_TC.json')


def installed():
    return all((MODEL / name).is_file() for name in REQUIRED)


def build_take(job, req, chunks, job_dir, seed):
    import numpy as np
    import soundfile as sf
    import requests
    import voices

    info = voices.read(req.voice) or {}
    if not req.voice:
        info = voices.default_voice() or {}
    voice_id = info.get("id") or req.voice
    language = req.language.lower()
    if language == 'auto':
        language = info.get('reference_language', 'en')
    language = next((code for code, name in LANGUAGES.items()
                     if language in (code, name.lower())), language)
    if language not in LANGUAGES:
        raise RuntimeError('Choose one of the supported output languages')
    request = job_dir / 'multilingual-request.json'
    request.write_text(json.dumps({'chunks': chunks, 'language': language,
        'reference': str(voices.voice_dir(voice_id) / 'reference.wav'),
        'seed': seed}, ensure_ascii=False), encoding='utf-8')
    # Generation is serialized by the server; release the other local TTS model.
    try:
        response = requests.post('http://127.0.0.1:9882/unload', timeout=15)
        if response.status_code == 409:
            raise RuntimeError('Another voice generation is still using the GPU')
    except requests.RequestException:
        pass
    log_path = job_dir / 'multilingual.log'
    job['gaps_ms'] = [req.pause_ms] * max(0, len(chunks) - 1)
    with log_path.open('w', encoding='utf-8') as log:
        proc = subprocess.Popen([str(ROOT / 'backend/venv/Scripts/python.exe'), '-u',
            str(Path(__file__).resolve()), str(request)], stdout=log, stderr=log,
            creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        started = time.monotonic()
        try:
            while proc.poll() is None:
                if job.get('cancelled'):
                    return None, None, None, None
                if time.monotonic() - started > 900:
                    raise RuntimeError('Multilingual generation timed out; saved samples are intact')
                done = sum((job_dir / f'chunk_{i:03d}.wav').exists() for i in range(len(chunks)))
                job['chunks_done'] = done
                job['phase'] = 'synthesizing'
                time.sleep(.25)
            if proc.returncode:
                raise RuntimeError('Multilingual generation failed: ' + log_path.read_text(encoding='utf-8')[-700:])
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait()
    pieces = []
    sr = 24000
    for i in range(len(chunks)):
        audio, sr = sf.read(job_dir / f'chunk_{i:03d}.wav', dtype='float32')
        if i:
            pieces.append(np.zeros(int(sr * req.pause_ms / 1000), dtype='float32'))
        pieces.append(audio)
    job['chunks_done'] = len(chunks)
    job['chunk_times'] = []
    return np.concatenate(pieces), sr, None, 0.0


def worker(request):
    import faulthandler
    if os.environ.get('CUETWIN_VOICE_TRACE') == '1':
        faulthandler.dump_traceback_later(45, repeat=True)
    print("Initializing local speech libraries", flush=True)
    os.environ['HF_HUB_OFFLINE'] = '1'
    os.environ['TRANSFORMERS_OFFLINE'] = '1'
    import torch
    import soundfile as sf
    from chatterbox.mtl_tts import ChatterboxMultilingualTTS
    from chatterbox.models.tokenizers import tokenizer
    # The upstream converter requests this already-downloaded file via the
    # global HF cache instead of its supplied model directory.
    hub_download = tokenizer.hf_hub_download
    def local_tokenizer_file(*args, **kwargs):
        if kwargs.get('filename') == 'Cangjie5_TC.json':
            return str(MODEL / 'Cangjie5_TC.json')
        return hub_download(*args, **kwargs)
    tokenizer.hf_hub_download = local_tokenizer_file
    data = json.loads(request.read_text(encoding='utf-8'))
    torch.set_num_threads(4)
    if data.get('seed') is not None:
        torch.manual_seed(data['seed'])
    print('Loading multilingual model', flush=True)
    model = ChatterboxMultilingualTTS.from_local(MODEL, 'cuda' if torch.cuda.is_available() else 'cpu')
    for i, text in enumerate(data['chunks']):
        print(f'Generating {i + 1}/{len(data["chunks"])} ({data["language"]})', flush=True)
        wav = model.generate(text, language_id=data['language'],
            audio_prompt_path=data['reference'], exaggeration=.5,
            cfg_weight=.5, temperature=.6)
        output = request.parent / f'chunk_{i:03d}.wav'
        temp = output.with_suffix('.tmp.wav')
        audio = wav.squeeze(0).detach().cpu().numpy()
        peak = float(abs(audio).max())
        if peak > .98:
            audio = audio * (.98 / peak)
        sf.write(temp, audio, model.sr, subtype='FLOAT')
        # Keep unfinished chunks private until the complete take is finalized.
    sr = model.sr
    del model
    if torch.cuda.is_available():
        torch.cuda.empty_cache()
    from faster_whisper import WhisperModel
    from multilingual_audio import trim_extra_tail
    print("Checking sentence endings", flush=True)
    asr = WhisperModel(str(ROOT / 'models/whisper/large-v3'), device='cpu',
        compute_type='int8', cpu_threads=4, local_files_only=True)
    for i, text in enumerate(data['chunks']):
        output = request.parent / f'chunk_{i:03d}.wav'
        temp = output.with_suffix('.tmp.wav')
        audio, sr = sf.read(temp, dtype='float32')
        audio, trimmed = trim_extra_tail(audio, sr, text, data['language'], asr)
        if trimmed:
            print(f"Removed extra ending from chunk {i + 1}", flush=True)
        sf.write(temp, audio, sr, subtype='PCM_16')
        temp.replace(output)
    faulthandler.cancel_dump_traceback_later()


if __name__ == '__main__':
    import sys
    worker(Path(sys.argv[1]))
