/**
 * Making room on the GPU for whatever is about to run.
 *
 * One card runs the voice engine, the bundled assistant and Ollama. When a
 * chat model is resident, a speech take can crawl or die - job
 * 0ab51c6f timed out after 900s with qwen3:8b holding 6.3 GB - so speech asks
 * the chat model to step aside first. Ollama reloads a model in seconds; a
 * failed take costs minutes and the user's patience.
 */
const { spawn } = require('child_process');

const OLLAMA_ORIGIN = process.env.OLLAMA_HOST && /^https?:\/\//i.test(process.env.OLLAMA_HOST)
  ? process.env.OLLAMA_HOST.replace(/\/+$/, '')
  : 'http://127.0.0.1:11434';

/** First GPU only; null when there is no NVIDIA card or nvidia-smi is missing. */
function freeVramMiB() {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => { if (!settled) { settled = true; resolve(value); } };
    let proc;
    try {
      proc = spawn('nvidia-smi', ['--query-gpu=memory.free', '--format=csv,noheader,nounits'], { windowsHide: true });
    } catch {
      return done(null);
    }
    let out = '';
    const timer = setTimeout(() => { try { proc.kill(); } catch { /* gone */ } done(null); }, 3000);
    proc.stdout.on('data', (d) => { out += d.toString(); });
    proc.on('error', () => { clearTimeout(timer); done(null); });
    proc.on('close', (code) => {
      clearTimeout(timer);
      const line = out.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
      const value = Number(line);
      done(code === 0 && Number.isFinite(value) ? value : null);
    });
  });
}

async function residentOllamaModels() {
  try {
    const res = await fetch(`${OLLAMA_ORIGIN}/api/ps`, { signal: AbortSignal.timeout(2500) });
    if (!res.ok) return [];
    const data = await res.json();
    return (data.models || [])
      .map((m) => ({
        model: String(m.model || m.name || ''),
        vramMiB: Math.round((Number(m.size_vram) || 0) / (1024 * 1024)),
      }))
      .filter((m) => m.model);
  } catch {
    return [];
  }
}

/** keep_alive 0 tells Ollama to drop the model now rather than in 30 minutes. */
async function unloadOllamaModel(model) {
  try {
    const res = await fetch(`${OLLAMA_ORIGIN}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, prompt: '', keep_alive: 0 }),
      signal: AbortSignal.timeout(15000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Free VRAM for a job that is about to start, by unloading chat models Ollama
 * is holding. Never touches the voice engine itself, and never fails the
 * caller: no GPU, no Ollama or a refused unload all just mean "carry on".
 */
async function makeRoomForSpeech({ needMiB = 4096, log } = {}) {
  const before = await freeVramMiB();
  if (before == null || before >= needMiB) return { freed: [], beforeMiB: before, afterMiB: before };

  const resident = await residentOllamaModels();
  if (!resident.length) return { freed: [], beforeMiB: before, afterMiB: before };

  const freed = [];
  for (const entry of resident) {
    if (await unloadOllamaModel(entry.model)) freed.push(entry);
  }
  if (!freed.length) return { freed, beforeMiB: before, afterMiB: before };

  const after = await freeVramMiB();
  log?.(
    `made room for speech: unloaded ${freed.map((f) => f.model).join(', ')} ` +
      `(${Math.round((before || 0) / 1024)} -> ${Math.round((after || 0) / 1024)} GB free)`,
  );
  return { freed, beforeMiB: before, afterMiB: after };
}

module.exports = { freeVramMiB, residentOllamaModels, unloadOllamaModel, makeRoomForSpeech };
