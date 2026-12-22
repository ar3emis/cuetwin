"""Client for g2p_server.py: GPT-SoVITS's own English g2p as a subprocess.

The phoneme judge needs the phones the synthesizer was actually given for a
chunk, hot dictionary and all. That frontend lives in the SoVITS runtime
(its own interpreter, nltk data, pickled dictionaries), so it is run there
as a line server and spoken to over stdin/stdout. One process per backend,
started lazily; a failure to start disables the judge rather than the job.
"""
from __future__ import annotations

import json
import os
import subprocess
import threading
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SOVITS_DIR = ROOT / "gptsovits" / "GPT-SoVITS-v2pro-20250604"
SOVITS_PY = SOVITS_DIR / "runtime" / "python.exe"
SERVER = Path(__file__).resolve().parent / "g2p_server.py"


class G2P:
    def __init__(self, timeout: float = 180.0):
        self._lock = threading.Lock()
        self._cache: dict[str, list] = {}
        env = dict(os.environ, PYTHONUTF8="1", PYTHONIOENCODING="utf-8")
        creation = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        self.p = subprocess.Popen(
            [str(SOVITS_PY), str(SERVER)], cwd=str(SOVITS_DIR),
            stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, text=True, encoding="utf-8", env=env,
            creationflags=creation)
        # Wait for the ready line (dictionary pickles take a few seconds).
        ready = threading.Event()

        def wait_ready():
            while True:
                line = self.p.stdout.readline()
                if not line:
                    return
                if line.startswith('{"ready"'):
                    ready.set()
                    return

        t = threading.Thread(target=wait_ready, daemon=True)
        t.start()
        if not ready.wait(timeout):
            self.close()
            raise RuntimeError("g2p server did not start")

    def __call__(self, text: str) -> list[tuple[str, list[str]]]:
        """[(word, [ARPAbet phones]), ...] for `text`, punctuation dropped."""
        text = text.replace("\n", " ").strip()
        if text in self._cache:
            return self._cache[text]
        with self._lock:
            self.p.stdin.write(text + "\n")
            self.p.stdin.flush()
            line = self.p.stdout.readline()
        if not line:
            raise RuntimeError("g2p server exited")
        data = json.loads(line)
        if isinstance(data, dict):
            raise RuntimeError(data.get("error", "g2p failed"))
        out = [(w, ph) for w, ph in data]
        self._cache[text] = out
        return out

    def close(self):
        try:
            self.p.kill()
        except Exception:
            pass
