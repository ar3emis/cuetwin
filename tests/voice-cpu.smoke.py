"""Isolated real CPU inference; never starts/stops a service or trains a voice."""
import argparse
import ctypes
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time

parser = argparse.ArgumentParser()
parser.add_argument('--runtime', type=Path, required=True)
parser.add_argument('--reference-profile', type=Path, required=True)
parser.add_argument('--output', type=Path, required=True)
args = parser.parse_args()
os.environ['CUDA_VISIBLE_DEVICES'] = ''
os.environ['HF_HUB_OFFLINE'] = '1'
os.environ['TRANSFORMERS_OFFLINE'] = '1'
os.environ['OMP_NUM_THREADS'] = '4'
os.environ['PYTHONUTF8'] = '1'
source = Path(__file__).resolve().parent.parent
args.output.mkdir(parents=True, exist_ok=False)
profile = json.loads(args.reference_profile.read_text(encoding='utf-8-sig'))
reference = Path(profile['ref_wav'])
if not reference.is_absolute():
    reference = args.reference_profile.parent / reference
voice = args.output / 'voices' / 'cpu-smoke-instant'
voice.mkdir(parents=True)
shutil.copy2(reference, voice / 'reference.wav')
(voice / 'voice.json').write_text(json.dumps(dict(name='CPU Smoke Instant', mode='instant', engine='qwen3', status='ready')))
(voice / 'qwen3.json').write_text(json.dumps(dict(ref_wav='reference.wav', ref_text=profile['ref_text'],
                                                x_vector_only=False, params=dict(temperature=.68, top_k=40, top_p=.9, repetition_penalty=1.05))))
start = time.perf_counter()
spec = importlib.util.spec_from_file_location('cuetwin_cpu_smoke_engine', source / 'voice-runtime' / 'qwen3_service.py')
engine = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = engine
spec.loader.exec_module(engine)
engine.MODEL_DIR = args.runtime / 'models' / 'Qwen3-TTS-12Hz-1.7B-Base'
engine.VOICES = args.output / 'voices'
assert not engine.cuda_available(), 'CPU smoke must never use the active GPU'
assert not engine.resolve_profile('cpu-smoke-instant')['adapter'].get('weights')
script = 'This is a CueTwin beta voice test.'
print(json.dumps(dict(stage='generating', device='cpu', script=script)), flush=True)
audio, sr, meta = engine.synthesize(engine.TTSRequest(text=script, voice='cpu-smoke-instant', split=False,
                                                    seed=260922, batch=1, max_new_tokens=128))
elapsed = time.perf_counter() - start
assert len(audio) > sr and engine.np.isfinite(audio).all()
assert not meta['adapted'], 'This smoke must use an instant reference, never a trained adapter'
output = args.output / 'cpu-beta-test.wav'
engine.sf.write(str(output), audio, sr, subtype='PCM_16')
manifest = dict(version=1, audioPath=str(output), clipId='cpu-smoke-clip', assetId='cpu-smoke-asset',
                script=script, voiceId='cpu-smoke-instant', generationGroupId='cpu-smoke', chunkIndex=0, chunkCount=1)
node_script = "const fs=require('fs');const m=JSON.parse(fs.readFileSync(0,'utf8'));const g={script:m.script,voiceId:m.voiceId,generationGroupId:m.generationGroupId,chunkIndex:0,chunkCount:1};require('./electron/voiceScripts.cjs').writeScriptManifest(m.audioPath,{clip:{id:m.clipId,voiceGeneration:g},asset:{id:m.assetId,voiceGeneration:g}},{id:m.generationGroupId,voiceId:m.voiceId});"
subprocess.run(['node', '-e', node_script], input=json.dumps(manifest), text=True, cwd=source, check=True)
peak_mib = None
if sys.platform == 'win32':
    from ctypes import wintypes
    class ProcessMemory(ctypes.Structure):
        _fields_ = [('cb', wintypes.DWORD), ('PageFaultCount', wintypes.DWORD)] + [(name, ctypes.c_size_t) for name in
            ['PeakWorkingSetSize', 'WorkingSetSize', 'QuotaPeakPagedPoolUsage', 'QuotaPagedPoolUsage',
             'QuotaPeakNonPagedPoolUsage', 'QuotaNonPagedPoolUsage', 'PagefileUsage', 'PeakPagefileUsage']]
    counters = ProcessMemory()
    counters.cb = ctypes.sizeof(counters)
    process = ctypes.WinDLL('kernel32').GetCurrentProcess
    process.restype = wintypes.HANDLE
    memory = ctypes.WinDLL('psapi').GetProcessMemoryInfo
    memory.argtypes = [wintypes.HANDLE, ctypes.POINTER(ProcessMemory), wintypes.DWORD]
    if memory(process(), ctypes.byref(counters), counters.cb):
        peak_mib = round(counters.PeakWorkingSetSize / 1024**2, 1)
seconds = len(audio) / sr
result = dict(ok=True, device='cpu', script=script, audioPath=str(output), manifestPath=str(output)+'.script.json',
              sampleRate=sr, audioSeconds=round(seconds, 3), totalSeconds=round(elapsed, 3),
              generationSeconds=meta['gen_time'], generationRealtimeFactor=round(meta['gen_time']/seconds, 2),
              peakWorkingSetMiB=peak_mib, adapted=meta['adapted'], torchThreads=engine.torch.get_num_threads(),
              listened=False, transcriptVerified=False, actualMachineMemoryLimitTested=False)
(args.output / 'result.json').write_text(json.dumps(result, indent=2)+'\n')
print(json.dumps(result), flush=True)
