const fs = require('fs');

/** Read only the adjacent recovery file; paths and project IDs inside it are data. */
function readScriptManifest(audioPath) {
  try {
    if (typeof audioPath !== 'string' || !/\.(wav|mp3|m4a|aac|flac|ogg)$/i.test(audioPath)) return undefined;
    const file = `${audioPath}.script.json`, stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > 1024 * 1024) return undefined;
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (data.version !== 1 || typeof data.script !== 'string' || !data.script.trim()
        || (data.scriptScope != null && data.scriptScope !== 'clip')) return undefined;
    const window = data.scriptWindow;
    if (window != null && (!Number.isFinite(window.startSeconds) || window.startSeconds < 0
        || !Number.isFinite(window.durationSeconds) || window.durationSeconds <= 0)) return undefined;
    return { kind: 'voice', script: data.script,
      scriptScope: data.scriptScope,
      scriptWindow: window ? { startSeconds: window.startSeconds, durationSeconds: window.durationSeconds } : undefined,
      scriptSource: ['generated', 'approved', 'typed', 'transcribed'].includes(data.scriptSource) ? data.scriptSource : 'generated',
      voiceId: typeof data.voiceId === 'string' ? data.voiceId : '',
      provider: data.provider === 'elevenlabs' ? 'elevenlabs' : 'local',
      modelId: typeof data.modelId === 'string' ? data.modelId : undefined,
      requestId: typeof data.requestId === 'string' ? data.requestId : undefined,
      creditCost: Number.isFinite(data.creditCost) ? data.creditCost : undefined,
      generationGroupId: typeof data.generationGroupId === 'string' ? data.generationGroupId : undefined,
      chunkIndex: Number.isInteger(data.chunkIndex) && data.chunkIndex >= 0 ? data.chunkIndex : undefined,
      chunkCount: Number.isInteger(data.chunkCount) && data.chunkCount > 0 ? data.chunkCount : undefined,
      createdAt: stat.mtimeMs };
  } catch { return undefined; }
}

function copyScriptManifest(sourcePath, targetPath) {
  const generation = readScriptManifest(sourcePath);
  if (!generation) return;
  const manifest = { version: 1, audioPath: targetPath, assetId: null, clipId: null, ...generation };
  fs.writeFileSync(`${targetPath}.script.json`, JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
}

/** Use the engine's real split. Never guess a sentence's text by word counts. */
function chunkScriptsFor(job, status) {
  const total = Number(status?.chunks_total || job.chunksTotal || 0);
  const supplied = status?.chunk_scripts ?? job.chunkScripts;
  if (Array.isArray(supplied) && supplied.length === total
      && supplied.every(script => typeof script === 'string' && script.trim())) return supplied;
  // A one-chunk take speaks the complete submitted script. Older runtimes can
  // still produce that; multipart takes wait for a complete audio download.
  if (total === 1 && typeof job.text === 'string' && job.text.trim()) return [job.text];
  return null;
}

function takeScript(job) {
  if (job.provider === 'elevenlabs' && job.spokenText) return job.spokenText;
  const scripts = chunkScriptsFor(job, { chunks_total: job.chunksTotal });
  return scripts?.length ? scripts.join(' ') : job.text;
}

function writeScriptManifest(wavPath, { clip, asset }, job) {
  const generation = clip?.voiceGeneration;
  const script = generation?.script;
  if (typeof script !== 'string' || !script.trim() || asset?.voiceGeneration?.script !== script) {
    throw new Error('The generated clip is missing its exact Audio Script. The take was not marked complete.');
  }
  const manifest = { version: 1, audioPath: wavPath, clipId: clip.id, assetId: asset.id,
    script, scriptSource: generation.scriptSource, scriptScope: generation.scriptScope,
    scriptWindow: generation.scriptWindow, voiceId: generation.voiceId || job.voiceId,
    provider: generation.provider || job.provider || 'local', modelId: generation.modelId,
    requestId: generation.requestId, creditCost: generation.creditCost,
    generationGroupId: generation.generationGroupId || job.id,
    chunkIndex: generation.chunkIndex ?? 0, chunkCount: generation.chunkCount ?? 1 };
  const file = `${wavPath}.script.json`;
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(manifest, null, 2) + '\n');
  fs.renameSync(`${file}.tmp`, file);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (saved.script !== script || saved.clipId !== clip.id || saved.assetId !== asset.id
      || saved.scriptSource !== manifest.scriptSource || saved.scriptScope !== manifest.scriptScope
      || JSON.stringify(saved.scriptWindow) !== JSON.stringify(manifest.scriptWindow)) {
    throw new Error('Could not verify the generated Audio Script manifest.');
  }
  return file;
}

module.exports = { chunkScriptsFor, takeScript, writeScriptManifest, readScriptManifest, copyScriptManifest };
