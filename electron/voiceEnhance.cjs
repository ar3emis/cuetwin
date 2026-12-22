/**
 * Post-process a take: optional local-model denoise, then ffmpeg loudness.
 * Never overwrites the source file.
 */
const { pathToFileURL } = require('url');
const fs = require('fs');
const path = require('path');
const media = require('./media.cjs');
const voiceClone = require('./voiceClone.cjs');

function clamp(n, min, max, fallback) {
  const v = Number(n);
  if (!Number.isFinite(v)) return fallback;
  return Math.min(max, Math.max(min, v));
}

function normalizeMix(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    targetLufs: clamp(src.targetLufs, -24, -10, -20),
    truePeakDb: clamp(src.truePeakDb, -6, -0.1, -3),
    evenDynamics: src.evenDynamics !== false,
    enhanceWithAi: src.enhanceWithAi !== false,
  };
}

async function enhanceWithRuntime(filePath, settings, { startEngine = false } = {}) {
  try {
    if (startEngine) {
      await voiceClone.ensureBackend();
    } else {
      const health = await fetch(`${voiceClone.BACKEND_URL}/health`, {
        signal: AbortSignal.timeout(2000),
      }).catch(() => null);
      if (!health || health.status >= 500) return { ok: false, error: 'Voice engine is not running.' };
    }
    const wav = await media.transcodeWav(filePath);
    if (!wav.ok) return wav;
    const res = await fetch(`${voiceClone.BACKEND_URL}/enhance`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        path: wav.path,
        target_lufs: settings.targetLufs,
        even_dynamics: settings.evenDynamics,
      }),
      signal: AbortSignal.timeout(180000),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.ok || !body.path) {
      const detail = body.detail || body.error;
      return { ok: false, error: typeof detail === 'string' ? detail : `Improve voice failed (${res.status}).` };
    }
    if (!fs.existsSync(body.path)) {
      return { ok: false, error: 'The improved take was not written to disk.' };
    }
    return {
      ok: true,
      path: body.path,
      durationSeconds: Number(body.duration_seconds) || undefined,
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Did the improve pass keep the voice, or delete it?
 *
 * A quiet recording can look like noise to the denoiser, and it hands back a
 * file 60 dB down. That is not an improved take - and the loudness pass that
 * follows would happily amplify it back up as hiss.
 */
async function keptTheVoice(sourcePath, enhancedPath) {
  const [before, after] = await Promise.all([
    media.analyzeLoudness(sourcePath).catch(() => null),
    media.analyzeLoudness(enhancedPath).catch(() => null),
  ]);
  if (!before?.ok || !after?.ok) return true;   // cannot tell; trust the model
  if (!Number.isFinite(before.lufs) || !Number.isFinite(after.lufs)) return true;
  if (after.lufs < -50) return false;
  return after.lufs > before.lufs - 18;
}

async function processAudioFile(filePath, rawMix = {}) {
  if (!filePath || !fs.existsSync(filePath)) {
    return { ok: false, error: 'That take is missing from disk.' };
  }
  // A take that belongs to a project lands at the level of the voice already
  // in it, not at the Audio tab's global number.
  const { mix, matched } = await require('./projectVoiceLevel.cjs').resolveTakeMix(rawMix);
  const settings = normalizeMix(mix);
  let current = filePath;
  let usedAi = false;
  if (mix.enhanceWithAi) {
    const ai = await enhanceWithRuntime(current, settings, { startEngine: !!mix.startEngine });
    if (ai.ok && ai.path && (await keptTheVoice(current, ai.path))) {
      current = ai.path;
      usedAi = true;
    } else if (ai.ok && ai.path) {
      // The denoiser decided the whole take was noise. Levelling that back up
      // is 80 dB of makeup on a noise floor, which is what turned a quiet
      // recording into a take full of crackle.
      console.warn('[voice] the improve pass removed the voice; keeping the original take');
    } else if (!mix.allowLevelFallback && mix.requireEnhance) {
      return { ok: false, error: ai.error || 'Could not improve this take.' };
    }
  }
  const leveled = await media.levelAudio(current, {
    targetLufs: settings.targetLufs,
    truePeakDb: settings.truePeakDb,
    evenDynamics: settings.evenDynamics,
    skipOpeningTame: usedAi,
    startSeconds: mix.startSeconds,
    durationSeconds: mix.durationSeconds,
  });
  if (leveled.ok && leveled.path) current = leveled.path;
  else if (!usedAi) {
    return { ok: false, error: leveled.error || 'Could not match loudness on this take.' };
  }
  const info = await media.probe(current).catch(() => null);
  return {
    ok: true,
    path: current,
    url: pathToFileURL(current).href,
    name: path.basename(current),
    durationSeconds: info?.ok && Number(info.durationSeconds) > 0
      ? Number(info.durationSeconds)
      : leveled.durationSeconds,
    usedAi,
    targetLufs: settings.targetLufs,
    matchedProject: matched ? { lufs: matched.lufs, clips: matched.clips, scope: matched.scope } : null,
  };
}

module.exports = { processAudioFile, enhanceWithRuntime, normalizeMix };
