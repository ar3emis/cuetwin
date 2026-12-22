"""Measure CPU model release in an isolated process; never contact an existing worker."""
import argparse
import ctypes
from ctypes import wintypes
import importlib.util
import json
import os
from pathlib import Path
import sys
import time
import weakref

parser = argparse.ArgumentParser()
parser.add_argument('--runtime', type=Path, required=True)
parser.add_argument('--output', type=Path, required=True)
parser.add_argument('--worker', action='store_true')
parser.add_argument('--port', type=int, default=0)
args = parser.parse_args()
os.environ.update(CUDA_VISIBLE_DEVICES='', HF_HUB_OFFLINE='1', TRANSFORMERS_OFFLINE='1', OMP_NUM_THREADS='4')


class ProcessMemory(ctypes.Structure):
    _fields_ = [('cb', wintypes.DWORD), ('PageFaultCount', wintypes.DWORD)] + [(name, ctypes.c_size_t) for name in
        ['PeakWorkingSetSize', 'WorkingSetSize', 'QuotaPeakPagedPoolUsage', 'QuotaPagedPoolUsage',
         'QuotaPeakNonPagedPoolUsage', 'QuotaNonPagedPoolUsage', 'PagefileUsage', 'PeakPagefileUsage']]


def resident_bytes():
    counters = ProcessMemory()
    counters.cb = ctypes.sizeof(counters)
    process = ctypes.WinDLL('kernel32').GetCurrentProcess
    process.restype = wintypes.HANDLE
    memory = ctypes.WinDLL('psapi').GetProcessMemoryInfo
    memory.argtypes = [wintypes.HANDLE, ctypes.POINTER(ProcessMemory), wintypes.DWORD]
    if not memory(process(), ctypes.byref(counters), counters.cb):
        raise RuntimeError('Could not measure owned process memory')
    return counters.WorkingSetSize


source = Path(__file__).resolve().parents[1] / 'voice-runtime' / 'qwen3_service.py'
spec = importlib.util.spec_from_file_location('cuetwin_voice_memory_smoke', source)
engine = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = engine
spec.loader.exec_module(engine)
engine.MODEL_DIR = args.runtime / 'models' / 'Qwen3-TTS-12Hz-1.7B-Base'
assert not engine.cuda_available()
result = dict(device='cpu', pid=os.getpid(), beforeLoadBytes=resident_bytes(), actual16GBMachine=False)
started = time.perf_counter()
engine.get_model()
model_ref = weakref.ref(engine._model)
torch_model_ref = weakref.ref(engine._model.model)
result.update(loadSeconds=time.perf_counter()-started, loadedBytes=resident_bytes())
engine._gen_lock.acquire()
try:
    try:
        engine.unload()
        raise AssertionError('Busy model was unloaded')
    except engine.HTTPException as error:
        assert error.status_code == 409 and engine._model is not None
        result['busyGenerationPreserved'] = True
finally:
    engine._gen_lock.release()
started = time.perf_counter()
assert engine.unload()['ok'] and engine._model is None and not engine._prompt_cache
result.update(unloadSeconds=time.perf_counter()-started, afterUnloadBytes=resident_bytes())
result['releasedBytes'] = result['loadedBytes'] - result['afterUnloadBytes']
result['wrapperStillAlive'] = model_ref() is not None
result['torchModelStillAlive'] = torch_model_ref() is not None
args.output.parent.mkdir(parents=True, exist_ok=True)
args.output.write_text(json.dumps(result, indent=2), encoding='utf-8')
print(json.dumps(result), flush=True)
if args.worker:
    assert args.port > 0
    assert engine.unload(handoff=True)['handoff']
    try:
        engine.get_model()
        raise AssertionError('A reserved worker accepted a new model load')
    except engine.HTTPException as error:
        assert error.status_code == 409
    engine.uvicorn.run(engine.app, host='127.0.0.1', port=args.port)
    sys.exit(0)
assert result['releasedBytes'] > 1024**3, 'The idle model did not release useful CPU RAM'
started = time.perf_counter()
engine.get_model()
assert engine._model is not None
result.update(reloadSeconds=time.perf_counter()-started, reloadedBytes=resident_bytes(), ok=True)
engine.unload()
args.output.parent.mkdir(parents=True, exist_ok=True)
args.output.write_text(json.dumps(result, indent=2), encoding='utf-8')
print(json.dumps(result), flush=True)
