/**
 * Durable voice generate/regenerate jobs.
 *
 * CueTwin starts every unfinished take together so regenerate/generate do not
 * wait on each other. The local voice engine still synthesizes one GPU job at
 * a time; download, loudness, and timeline placement overlap the next take.
 * The editor renderer is allowed to close. Jobs live in AppData, and a finished
 * take is written onto the project's audio track (live store if the editor is
 * open, otherwise the project file on disk).
 */
const { app, BrowserWindow } = require('electron');
const { spawn } = require('child_process');
const { pathToFileURL } = require('url');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const voiceClone = require('./voiceClone.cjs');
const elevenLabs = require('./elevenLabs.cjs');
const { createElevenLabsQueue } = require('./elevenLabsQueue.cjs');
const projects = require('./projects.cjs');
const media = require('./media.cjs');
const { writeGuardedFile } = require('./projectWriteGuard.cjs');
const { shouldFinishAfterStream, engineGenerationLabel } = require('./voiceJobSupersede.cjs');
const { makeRoomForSpeech } = require('./gpuRoom.cjs');
const { STALL_HARD_MS, stallBudgetMs, stallVerdict, stuckMessage } = require('./voiceStall.cjs');
const { chunkScriptsFor, takeScript, writeScriptManifest } = require('./voiceScripts.cjs');

const BACKEND_URL = 'http://127.0.0.1:7717';
const FILE = 'voice-jobs.json';

let jobs = [];
let pumping = false;
let loaded = false;
let getLiveProjectPath = () => '';
let getEditorAlive = () => false;
let authorizeRequest = null;
let beforeSpeech = async () => {};
const inflight = new Map();
const elevenLabsQueue = createElevenLabsQueue();
let placeTail = Promise.resolve();

function jobsPath() {
  return path.join(app.getPath('userData'), FILE);
}

function logLine(message) {
  try {
    const file = path.join(app.getPath('userData'), 'voice-jobs.log');
    fs.appendFileSync(file, `${new Date().toISOString()} ${message}\n`);
  } catch {
    /* logging must never break generation */
  }
}

function persist() {
  try {
    fs.mkdirSync(path.dirname(jobsPath()), { recursive: true });
    fs.writeFileSync(jobsPath(), JSON.stringify({ version: 1, jobs }, null, 2));
  } catch (err) {
    logLine(`persist failed: ${err.message}`);
  }
}

function load() {
  if (loaded) return;
  loaded = true;
  try {
    const raw = JSON.parse(fs.readFileSync(jobsPath(), 'utf8'));
    jobs = Array.isArray(raw?.jobs) ? raw.jobs : [];
  } catch {
    jobs = [];
  }
}

function unfinished() {
  load();
  return jobs.filter((job) => !['done', 'error', 'cancelled'].includes(job.status) && !job.cancelled);
}

function hasUnfinished() {
  return unfinished().length > 0;
}

function scriptPreviewOf(job) {
  return String(job.text || '').replace(/\s+/g, ' ').trim().slice(0, 96);
}

function publicJob(job) {
  return {
    id: job.id,
    status: job.status,
    statusMessage: job.statusMessage || '',
    chunksDone: job.chunksDone || 0,
    chunksTotal: job.chunksTotal || 0,
    chunksRendered: job.chunksRendered || 0,
    eta: job.eta ?? null,
    error: job.error || null,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    projectPath: job.projectPath,
    sequenceId: job.sequenceId || null,
    replaceClipId: job.replaceClipId || null,
    wavPath: job.wavPath || null,
    placedClipId: job.placedClipId || null,
    resultFile: job.resultFile || null,
    provider: job.provider || 'local',
    creditCost: job.creditCost ?? null,
    requestId: job.requestId || null,
    placed: job.placed || null,
    scriptPreview: scriptPreviewOf(job),
    voiceId: job.voiceId || '',
    // Spoken words (pause markers excluded) - the progress bar's time estimate.
    wordCount: String(job.text || '').replace(/\[\s*[Pp]\s+\d+(?:\.\d+)?\s*\]/g, ' ').split(/\s+/).filter(Boolean).length,
    startFrame: Number.isFinite(Number(job.startFrame)) ? Math.max(0, Math.round(Number(job.startFrame))) : 0,
  };
}

function jobNeedsRun(job) {
  if (job.cancelled) return false;
  if (['queued', 'starting', 'generating'].includes(job.status)) return true;
  if (job.status === 'placing' && !job.placedClipId) return true;
  return false;
}

function withPlaceLock(work) {
  const run = placeTail.then(work, work);
  placeTail = run.then(() => undefined, () => undefined);
  return run;
}

function broadcast(job, extra = {}) {
  const payload = { ...publicJob(job), ...extra };
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send('voice:job', payload);
  }
}

function patch(job, fields) {
  if ((job.cancelled || job.status === 'cancelled') && fields.status && !['cancelled', 'error'].includes(fields.status)) {
    fields = { ...fields, status: 'cancelled', statusMessage: 'Cancelled.', error: null };
  }
  Object.assign(job, fields);
  persist();
  broadcast(job);
}

const pollAbortByJob = new Map();

function cancelledError() {
  const err = new Error('Generation was cancelled.');
  err.cancelled = true;
  return err;
}

function abortJobPoll(jobId) {
  const ac = pollAbortByJob.get(jobId);
  if (!ac) return;
  try {
    ac.abort();
  } catch {
    /* already aborted */
  }
  pollAbortByJob.delete(jobId);
}

function throwIfCancelled(job) {
  if (job.cancelled || job.status === 'cancelled') throw cancelledError();
}

async function fetchJson(route, init = {}) {
  const { timeoutMs = 45000, signal: extra, ...rest } = init;
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal =
    extra && typeof AbortSignal.any === 'function' ? AbortSignal.any([timeout, extra]) : extra || timeout;
  const res = await fetch(`${BACKEND_URL}${route}`, {
    ...rest,
    signal,
  });
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { detail: text };
  }
  if (!res.ok) {
    throw new Error(body?.detail || body?.error || text.slice(0, 300) || res.statusText);
  }
  return body;
}

function reviewAudioFileName(status) {
  if (status?.file) return status.file;
  const review = status?.review_file;
  if (!review) return null;
  const parts = String(review).replace(/\\/g, '/').split('/');
  return parts[parts.length - 1] || null;
}

function buildVoiceGeneration(job) {
  return {
    kind: 'voice',
    scriptScope: 'clip',
    script: takeScript(job),
    fullScript: takeScript(job),
    voiceId: job.voiceId,
    voiceName: job.voiceName,
    provider: job.provider || 'local',
    modelId: job.provider === 'elevenlabs' ? job.elevenLabsOptions?.modelId : undefined,
    requestId: job.requestId || undefined,
    creditCost: job.creditCost ?? undefined,
    scriptSource: job.replaceClipId ? 'typed' : 'generated',
    chunkIndex: 0,
    chunkCount: 1,
    generationGroupId: job.id,
    temperature: job.voiceParams?.temperature,
    speed: job.voiceParams?.speed,
    pauseMs: job.voiceParams?.pauseMs,
    candidates: job.voiceParams?.candidates,
    chunkRetries: job.voiceParams?.chunkRetries,
    cfgStrength: job.voiceParams?.cfgStrength,
    nfeStep: job.voiceParams?.nfeStep,
    topK: job.voiceParams?.topK,
    topP: job.voiceParams?.topP,
    repetitionPenalty: job.voiceParams?.repetitionPenalty,
    seed: job.voiceParams?.seed ?? null,
    createdAt: Date.now(),
  };
}

function fileUrl(filePath) {
  return pathToFileURL(filePath).href;
}

function ensureAudioTrack(tracks) {
  const existing = Array.isArray(tracks) ? tracks : [];
  const found = existing.find((track) => track.kind === 'audio');
  if (found) return { tracks: existing, track: found };
  const track = {
    id: `track-a1-${crypto.randomUUID().slice(0, 8)}`,
    name: 'A1',
    kind: 'audio',
    locked: false,
    muted: false,
  };
  return { tracks: [...existing, track], track };
}

function spansOverlap(a0, aDur, b0, bDur) {
  return a0 < b0 + bDur && b0 < a0 + aDur;
}

function isGeneratedVoice(clip) {
  if (clip?.voiceGeneration?.kind === 'voice') return true;
  const color = String(clip?.color || '').toLowerCase();
  return color === '#c084fc';
}

function applyTakeToTimeline(data, job, wavPath, durationSeconds) {
  const fps = Number(job.fps) || Number(data.settings?.fps) || 30;
  const durationFrames = Math.max(1, Math.ceil(durationSeconds * fps));
  let startFrame = Number.isFinite(job.startFrame) ? job.startFrame : 0;
  const generation = job._chunkGeneration || buildVoiceGeneration(job);
  const assetId = crypto.randomUUID();
  const clipId = crypto.randomUUID();
  const asset = {
    id: assetId,
    name: `${job.voiceName || 'Voice'} line`,
    kind: 'audio',
    path: wavPath,
    url: fileUrl(wavPath),
    durationFrames,
    hasAudio: true,
    probed: true,
    thumbColor: '#c084fc',
    voiceGeneration: generation,
  };
  const seqId = job.sequenceId;
  const sequences = Array.isArray(data.sequences) ? data.sequences : [];
  const seqIndex = sequences.findIndex((seq) => seq.id === seqId);
  if (seqId && seqIndex < 0) throw new Error('The original speech timeline or section was removed.');
  const useTop = !seqId || data.activeSequenceId === seqId;
  let clips = useTop ? [...(data.clips || [])] : [...(sequences[seqIndex].clips || [])];
  let tracks = useTop ? [...(data.tracks || [])] : [...(sequences[seqIndex].tracks || [])];
  const audio = ensureAudioTrack(tracks);
  tracks = audio.tracks;
  const replaceId = job.replaceClipId;
  const replace = replaceId ? clips.find((clip) => clip.id === replaceId) : null;
  startFrame = replace?.startFrame ?? startFrame;
  // Explicit regenerate: drop only that clip. New takes never wipe overlapping audio.
  if (replaceId) {
    clips = clips.filter((clip) => clip.id !== replaceId);
  }
  const preferredTrackId = replace?.trackId || job.trackId || audio.track.id;
  const spanFree = (trackId) =>
    !clips.some(
      (other) =>
        other.trackId === trackId &&
        spansOverlap(other.startFrame, other.durationFrames, startFrame, durationFrames),
    );
  const preferred = tracks.find((t) => t.id === preferredTrackId && t.kind === 'audio' && !t.locked && !t.hidden);
  let trackId = preferred?.id || '';
  if (!trackId || !spanFree(trackId)) {
    const free = tracks.find((t) => t.kind === 'audio' && !t.locked && !t.hidden && spanFree(t.id));
    if (free) {
      trackId = free.id;
    } else {
      let nameN = tracks.filter((t) => t.kind === 'audio').length + 1;
      while (tracks.some((t) => t.name === `A${nameN}`)) nameN += 1;
      const fresh = {
        id: `track-a${nameN}-${crypto.randomUUID().slice(0, 8)}`,
        name: `A${nameN}`,
        kind: 'audio',
        locked: false,
        muted: false,
      };
      tracks = [...tracks, fresh];
      trackId = fresh.id;
    }
  }
  const clip = {
    id: clipId,
    assetId,
    kind: 'audio',
    trackId,
    name: asset.name,
    startFrame,
    durationFrames,
    trimBefore: 0,
    volume: replace?.volume ?? job.volume ?? 1,
    src: asset.url,
    color: '#c084fc',
    voiceGeneration: generation,
  };
  clips.push(clip);
  const assets = [...(data.assets || []).filter((item) => item.id !== replace?.assetId), asset];
  data.assets = assets;
  data.savedAt = Date.now();
  if (useTop) {
    data.clips = clips;
    data.tracks = tracks;
  }
  if (seqIndex >= 0) {
    sequences[seqIndex] = { ...sequences[seqIndex], clips, tracks };
    data.sequences = sequences;
  }
  return { asset, clip, durationSeconds };
}

async function saveChunkWav(job, chunkIndex) {
  const dir = projects.ensureFolder(job.projectPath, 'voiceover');
  const target = projects.uniqueFile(dir, `voice-c${chunkIndex}`, '.wav');
  const res = await fetch(
    `${BACKEND_URL}/job/${encodeURIComponent(job.engineJobId)}/chunk/${chunkIndex}`,
    { signal: AbortSignal.timeout(120000) },
  );
  if (!res.ok) throw new Error(`Could not download voice chunk ${chunkIndex + 1} (${res.status}).`);
  fs.writeFileSync(target, Buffer.from(await res.arrayBuffer()));
  return target;
}

/**
 * Streamed lines arrive at the engine's own level (-20 LUFS) and used to land
 * on the timeline as they were. Bring each one to the project's voice level
 * first; loudness only, so the next line is not held up by the AI cleanup.
 */
async function levelChunk(job, wavPath, index) {
  const mix = job.audioMix && typeof job.audioMix === 'object' ? { ...job.audioMix } : {};
  if (mix.applyOnGenerate === false) return wavPath;
  try {
    const processed = await require('./voiceEnhance.cjs').processAudioFile(wavPath, {
      ...mix,
      enhanceWithAi: false,
      projectPath: job.projectPath,
      sequenceId: job.sequenceId,
      nearFrame: job.nextPlaceFrame,
      excludeClipIds: index === 0 && job.replaceClipId ? [job.replaceClipId] : [],
    });
    if (processed?.ok && processed.path) return processed.path;
    logLine(`level chunk ${index + 1} failed: ${processed?.error || 'no file'}`);
  } catch (err) {
    logLine(`level chunk ${index + 1} failed: ${err instanceof Error ? err.message : err}`);
  }
  return wavPath;
}

async function placeStreamedChunks(job, status) {
  if (status.status === 'error' || status.status === 'cancelled') return;
  if (job.requireFinalVerification || status.require_final_verification) {
    job.streamChunks = false;
    return;
  }
  const candidates = status.candidates_total ?? 1;
  if (candidates > 1) {
    job.streamChunks = false;
    return;
  }
  if (job.streamChunks === false) return;
  job.streamChunks = true;
  const done = Math.max(0, status.chunks_done || 0);
  const total = Math.max(0, status.chunks_total || 0);
  if (!done) return;
  job.streamedChunks = job.streamedChunks || 0;
  if (typeof job.nextPlaceFrame !== 'number') {
    job.nextPlaceFrame = Number.isFinite(Number(job.startFrame)) ? Math.round(Number(job.startFrame)) : 0;
  }
  const scripts = chunkScriptsFor(job, status);
  if (!scripts) {
    // Old services do not report their split. Keep the finished take as one
    // clip instead of attaching invented scripts to streamed chunk WAVs.
    job.streamChunks = false;
    return;
  }
  while (job.streamedChunks < done) {
    throwIfCancelled(job);
    const index = job.streamedChunks;
    const wavPath = await levelChunk(job, await saveChunkWav(job, index), index);
    const seconds = await probeSeconds(wavPath);
    if (!(seconds > 0)) throw new Error(`Could not read chunk ${index + 1} duration.`);
    const fps = Number(job.fps) || 30;
    const durationFrames = Math.max(1, Math.ceil(seconds * fps));
    const startFrame = Math.max(0, Math.round(job.nextPlaceFrame));
    const chunkScript = scripts[index];
    if (!chunkScript) throw new Error(`The voice engine did not report the script for chunk ${index + 1}.`);
    const generation = {
      ...buildVoiceGeneration(job),
      script: chunkScript,
      fullScript: chunkScript,
      chunkIndex: index,
      chunkCount: Math.max(total, 1),
    };
    // Only the first streamed chunk replaces a regenerate target.
    const replaceClipId = index === 0 ? job.replaceClipId : null;
    const savedStart = job.startFrame;
    const savedReplace = job.replaceClipId;
    job.startFrame = startFrame;
    job.replaceClipId = replaceClipId;
    job._chunkGeneration = generation;
    try {
      await placeTake(job, wavPath, seconds, { partial: index + 1 < Math.max(total, 1) });
    } finally {
      job.startFrame = savedStart;
      job.replaceClipId = savedReplace;
      delete job._chunkGeneration;
    }
    const gapMs = Array.isArray(status.gaps_ms) ? status.gaps_ms[index] : status.pause_ms;
    const gapFrames = Math.max(0, Math.round((Math.max(0, Number(gapMs) || 0) / 1000) * fps));
    job.nextPlaceFrame = startFrame + durationFrames + gapFrames;
    job.streamedChunks = index + 1;
    const allOut = total > 0 && job.streamedChunks >= total;
    patch(job, {
      status: allOut ? 'done' : 'generating',
      statusMessage: allOut
        ? totalDoneMessage(job)
        : `Line ${index + 1} of ${total} is on the timeline...`,
      streamedChunks: job.streamedChunks,
      nextPlaceFrame: job.nextPlaceFrame,
    });
  }
}

async function saveWav(job, fileName) {
  const dir = projects.ensureFolder(job.projectPath, 'voiceover');
  const target = projects.uniqueFile(dir, 'voice', '.wav');
  const res = await fetch(`${BACKEND_URL}/audio/${encodeURIComponent(fileName)}`, {
    signal: AbortSignal.timeout(120000),
  });
  if (!res.ok) throw new Error(`Could not download generated audio (${res.status}).`);
  fs.writeFileSync(target, Buffer.from(await res.arrayBuffer()));
  return target;
}

async function finishTakeAudio(job, fileName) {
  return processTakeAudio(job, await saveWav(job, fileName));
}

async function processTakeAudio(job, wavPath) {
  const mix = job.audioMix && typeof job.audioMix === 'object' ? { ...job.audioMix } : {};
  if (job.provider === 'elevenlabs') mix.enhanceWithAi = false;
  if (mix.applyOnGenerate === false) return wavPath;
  // Level to the lines already around it, not to the Audio tab's global number.
  if (job.projectPath) {
    Object.assign(mix, {
      projectPath: job.projectPath,
      sequenceId: job.sequenceId,
      nearFrame: job.startFrame,
      excludeClipIds: job.replaceClipId ? [job.replaceClipId] : [],
    });
  }
  const improving = mix.enhanceWithAi !== false;
  patch(job, {
    status: 'placing',
    statusMessage: improving ? 'Improving the take...' : 'Matching the project\'s voice level...',
  });
  try {
    const processed = await require('./voiceEnhance.cjs').processAudioFile(wavPath, mix);
    if (processed?.ok && processed.path) return processed.path;
    throw new Error(processed?.error || 'Could not match this take’s loudness.');
  } catch (err) {
    logLine(`process take failed: ${err instanceof Error ? err.message : err}`);
    if (job.provider === 'elevenlabs') throw err;
  }
  return wavPath;
}

async function probeSeconds(wavPath) {
  try {
    const info = await media.probe(wavPath);
    if (info?.ok && Number(info.durationSeconds) > 0) return Number(info.durationSeconds);
  } catch {
    /* fall through */
  }
  return 0;
}

function editorCanTakeLive(job) {
  if (!getEditorAlive()) return false;
  const live = String(getLiveProjectPath() || '').replace(/\\/g, '/').toLowerCase();
  const target = String(job.projectPath || '').replace(/\\/g, '/').toLowerCase();
  return !!live && live === target;
}

async function placeTake(job, wavPath, durationSeconds, opts = {}) {
  return withPlaceLock(() => placeTakeNow(job, wavPath, durationSeconds, opts));
}

async function placeTakeNow(job, wavPath, durationSeconds, opts = {}) {
  throwIfCancelled(job);
  const partial = Boolean(opts.partial);
  patch(job, { status: partial ? 'generating' : 'placing', statusMessage: partial ? job.statusMessage || 'Adding the take to the audio track...' : 'Adding the take to the audio track...', wavPath });
  const seconds = durationSeconds > 0 ? durationSeconds : await probeSeconds(wavPath);
  if (!(seconds > 0)) throw new Error('Could not read this take\'s duration.');
  if (editorCanTakeLive(job)) {
    const generation = job._chunkGeneration || buildVoiceGeneration(job);
    const fps = Number(job.fps) || 30;
    const durationFrames = Math.max(1, Math.ceil(seconds * fps));
    const asset = {
      id: crypto.randomUUID(),
      name: `${job.voiceName || 'Voice'} line`,
      kind: 'audio',
      path: wavPath,
      url: fileUrl(wavPath),
      durationFrames,
      hasAudio: true,
      probed: true,
      thumbColor: '#c084fc',
      voiceGeneration: generation,
    };
    const clip = {
      id: crypto.randomUUID(),
      assetId: asset.id,
      kind: 'audio',
      trackId: job.trackId || '',
      name: asset.name,
      startFrame: Number.isFinite(Number(job.startFrame)) ? Math.max(0, Math.round(Number(job.startFrame))) : 0,
      durationFrames,
      trimBefore: 0,
      volume: job.volume ?? 1,
      src: asset.url,
      color: '#c084fc',
      voiceGeneration: generation,
    };
    const placed = { asset, clip, replaceClipId: job.replaceClipId, durationSeconds: seconds };
    writeScriptManifest(wavPath, placed, job);
    patch(job, {
      status: partial ? 'generating' : 'done',
      statusMessage: partial ? 'Take is on the timeline...' : 'Take ready on the audio track.',
      error: null,
      placedClipId: clip.id,
      placedAssetId: asset.id,
      wavPath,
      placed,
    });
    return;
  }
  if (!job.projectPath || !fs.existsSync(job.projectPath)) {
    throw new Error('The project file is missing, so the take could not be added.');
  }
  const raw = fs.readFileSync(job.projectPath);
  const data = JSON.parse(raw.toString('utf8'));
  if (job._chunkGeneration) {
    // Stash for applyTakeToTimeline via temporary text/script fields on job
  }
  const placed = applyTakeToTimeline(data, job, wavPath, seconds);
  writeScriptManifest(wavPath, placed, job);
  const out = Buffer.from(`${JSON.stringify(data, null, 1)}\n`, 'utf8');
  const written = writeGuardedFile(job.projectPath, out);
  if (!written.ok) throw new Error(written.error || 'Could not write the project file.');
  patch(job, {
    status: partial ? 'generating' : 'done',
    statusMessage: partial ? 'Take is on the timeline...' : 'Take added to the audio track.',
    error: null,
    placedClipId: placed.clip.id,
    placedAssetId: placed.asset.id,
    wavPath,
    placed: { ...placed, replaceClipId: job.replaceClipId },
  });
}

async function waitForSupersededJobs(job) {
  const replaceClipId = job.replaceClipId;
  if (!replaceClipId) return;
  const waits = [];
  for (const prior of jobs) {
    if (prior.id === job.id) continue;
    if (String(prior.replaceClipId || '') !== String(replaceClipId)) continue;
    if (!(prior.cancelled || prior.status === 'cancelled')) continue;
    const running = inflight.get(prior.id);
    if (running) waits.push(running);
  }
  if (waits.length) await Promise.allSettled(waits);
}

async function startEngineJob(job) {
  throwIfCancelled(job);
  if (!authorizeRequest) throw new Error('Voice authorization is not configured. Restart CueTwin before generating speech.');
  // Re-check resumed jobs before loading a model or changing GPU allocations.
  await authorizeRequest({ route: '/generate', method: 'POST', body: JSON.stringify({ voice: job.voiceId }) });
  await waitForSupersededJobs(job);
  throwIfCancelled(job);
  await beforeSpeech();
  // A chat model holding the card makes a take crawl into the engine's own
  // 900s read timeout, which reads as "speech is broken". Speech wins: Ollama
  // reloads in seconds, a failed take costs minutes.
  const room = await makeRoomForSpeech({ log: logLine }).catch(() => null);
  if (room?.freed?.length) {
    patch(job, { statusMessage: `Freed GPU memory from ${room.freed.map((f) => f.model).join(', ')}...` });
  }
  throwIfCancelled(job);
  const ready = await voiceClone.ensureRunning(job.voiceId || '');
  if (!ready.ok) throw new Error(ready.error || 'Could not start the voice engine.');
  throwIfCancelled(job);
  const body = {
    text: job.text,
    engine: 'pro',
    voice: job.voiceId,
    temperature: job.voiceParams?.temperature,
    speed: job.voiceParams?.speed,
    seed: job.voiceParams?.seed ?? null,
    pause_ms: job.voiceParams?.pauseMs,
    candidates: job.voiceParams?.candidates,
    chunk_retries: job.voiceParams?.chunkRetries,
    cfg_strength: job.voiceParams?.cfgStrength,
    nfe_step: job.voiceParams?.nfeStep,
    top_k: job.voiceParams?.topK,
    top_p: job.voiceParams?.topP,
    repetition_penalty: job.voiceParams?.repetitionPenalty,
    fast: (job.voiceParams?.chunkRetries || 0) <= 0,
  };
  const requestBody = JSON.stringify(body);
  let authorization = await authorizeRequest({ route: '/generate', method: 'POST', body: requestBody }) || {};
  if (Object.keys(authorization).length) {
    await require('./voiceAuthorization.cjs').requireGuardedBackend(BACKEND_URL);
    authorization = await authorizeRequest({ route: '/generate', method: 'POST', body: requestBody }) || {};
  }
  const started = await fetchJson('/generate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authorization },
    body: requestBody,
    timeoutMs: 60000,
  });
  if (!started?.job) throw new Error('Generation did not start.');
  patch(job, {
    engineJobId: started.job,
    status: 'generating',
    statusMessage: 'Generating...',
    chunksTotal: started.chunks || 0,
    chunkScripts: Array.isArray(started.chunk_scripts) ? started.chunk_scripts : null,
    requireFinalVerification: started.require_final_verification !== false,
  });
  if (job.cancelled || job.status === 'cancelled') {
    void fetchJson(`/job/${encodeURIComponent(started.job)}/cancel`, {
      method: 'POST',
      timeoutMs: 8000,
    }).catch(() => undefined);
    throw cancelledError();
  }
}

/**
 * Is the voice engine still there?
 *
 * A step that has not advanced is not the same thing as an engine that has
 * died, and the old watchdog could not tell the two apart - so a slow chunk
 * on a busy GPU was reported as a broken take the user had to redo.
 */
async function engineIsAlive() {
  try {
    const res = await fetchJson('/health', { timeoutMs: 4000 });
    return !!res && (res.status === 'ok' || res.ok === true || !!res.device);
  } catch {
    return false;
  }
}

async function pollEngineJob(job) {
  const ac = new AbortController();
  pollAbortByJob.set(job.id, ac);
  let lastProgressKey = '';
  let lastProgressAt = Date.now();
  let waitingNoted = 0;
  let waitingMessage = '';
  let engineAlive = true;
  try {
  for (;;) {
    throwIfCancelled(job);
    let status;
    try {
      status = await fetchJson(`/job/${encodeURIComponent(job.engineJobId)}`, {
        timeoutMs: 20000,
        signal: ac.signal,
      });
    } catch (err) {
      if (err?.name === 'AbortError' || /aborted/i.test(err instanceof Error ? err.message : '')) {
        throw cancelledError();
      }
      if (/no such job/i.test(err.message || '')) {
        job.engineJobId = null;
        persist();
        return null;
      }
      throw err;
    }
    const file = reviewAudioFileName(status);
    if (Array.isArray(status.chunk_scripts)) job.chunkScripts = status.chunk_scripts;
    if (status.require_final_verification) job.requireFinalVerification = true;
    const total = status.chunks_total || 0;
    const done = status.chunks_done || 0;
    const rendered = status.chunks_rendered || 0;
    const progressKey = `${status.status}:${status.phase || ''}:${done}:${rendered}:${status.candidate || ''}:${status.active_chunk ?? ''}:${status.attempt ?? ''}`;
    if (progressKey !== lastProgressKey) {
      lastProgressKey = progressKey;
      lastProgressAt = Date.now();
      waitingNoted = 0;
      waitingMessage = '';
    } else {
      const waited = Date.now() - lastProgressAt;
      // The engine reports status "running" with a phase; a wedged generate
      // needs watching just as much as a wedged speech check.
      const generating = status.status === 'running' || status.status === 'generating'
        || status.phase === 'verifying';
      // Only ask the engine how it is once the budget is gone; the check is a
      // request of its own and the answer does not change every second.
      const overBudget = generating && waited > Math.min(STALL_HARD_MS, stallBudgetMs(status.chunk_times));
      if (overBudget && Date.now() - waitingNoted > 30000) {
        waitingNoted = Date.now();
        engineAlive = await engineIsAlive();
      }
      const verdict = stallVerdict({
        waitedMs: waited,
        chunkTimes: status.chunk_times,
        engineAlive: overBudget ? engineAlive : true,
        generating,
      });
      if (verdict === 'dead') {
        throw new Error('The voice engine stopped responding. Press generate again to restart it.');
      }
      if (verdict === 'stuck') {
        throw new Error(stuckMessage({ waitedMs: waited, chunksDone: done, chunksTotal: total }));
      }
      // Alive and working, just slow: say so rather than giving up on it.
      if (verdict === 'waiting') {
        waitingMessage = `${engineGenerationLabel(status)} ${Math.round(waited / 1000)}s on this segment.`;
      }
    }
    const streamedDone = shouldFinishAfterStream(job, status);
    const message = (() => {
      if (streamedDone) {
        return totalDoneMessage(job);
      }
      if (status.status === 'queued') {
        return 'Queued on the voice engine...';
      }
      if (waitingMessage) return waitingMessage;
      return engineGenerationLabel(status);
    })();
    patch(job, {
      chunksDone: done,
      chunksTotal: total,
      chunksRendered: rendered,
      eta: status.eta ?? null,
      resultFile: file || job.resultFile || null,
      statusMessage: message,
    });
    try {
      await placeStreamedChunks(job, status);
    } catch (err) {
      logLine(`stream chunk place: ${err instanceof Error ? err.message : err}`);
      // Retry same chunk on the next poll.
    }
    if (job.cancelled || job.status === 'cancelled' || status.status === 'cancelled') {
      throw cancelledError();
    }
    // Chunks are already on the timeline. Waiting on the engine's final
    // "done" left Chat on Generating 1/1 for minutes.
    if (shouldFinishAfterStream(job, status)) {
      if (status.status !== 'done' && job.engineJobId) {
        void fetchJson(`/job/${encodeURIComponent(job.engineJobId)}/cancel`, {
          method: 'POST',
          timeoutMs: 8000,
        }).catch(() => undefined);
      }
      return { file: file || job.resultFile, acceptedWithReview: false, streamedComplete: true };
    }
    if (status.status === 'done' && file) return { file, acceptedWithReview: false };
    if (status.status === 'error') {
      if (/needs review/i.test(status.error || '')) {
        throw new Error(`${status.error} Original clip kept. Review audio: ${status.review_file || 'saved by voice engine'}`);
      }
      throw new Error(status.error || 'Generation failed.');
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  } finally {
    if (pollAbortByJob.get(job.id) === ac) pollAbortByJob.delete(job.id);
  }
}

function totalDoneMessage(job) {
  const n = job.streamedChunks || 0;
  return n > 1 ? `All ${n} lines are on the audio track.` : 'Take ready on the audio track.';
}

async function runJob(job) {
  throwIfCancelled(job);
  patch(job, {
    status: 'starting',
    statusMessage: job.provider === 'elevenlabs' ? 'Connecting to ElevenLabs...' : 'Starting voice engine...',
    startedAt: Date.now(),
    error: null,
  });
  try {
    if (job.provider === 'elevenlabs') {
      await runElevenLabsJob(job);
      return;
    }
    if (!job.engineJobId) await startEngineJob(job);
    else patch(job, { status: 'generating', statusMessage: 'Generating...' });
    const finished = await pollEngineJob(job);
    if (!finished) {
      await startEngineJob(job);
      const retry = await pollEngineJob(job);
      if (!retry?.file && !(job.streamedChunks > 0)) throw new Error('Generation finished without producing a file.');
      if ((job.streamedChunks || 0) > 0 && job.streamChunks !== false) {
        patch(job, { status: 'done', statusMessage: totalDoneMessage(job), error: null });
        return;
      }
      if (!retry?.file) throw new Error('Generation finished without producing a file.');
      const wavPath = await finishTakeAudio(job, retry.file);
      await placeTake(job, wavPath, 0);
      return;
    }
    if ((job.streamedChunks || 0) > 0 && job.streamChunks !== false) {
      patch(job, { status: 'done', statusMessage: totalDoneMessage(job), error: null });
      return;
    }
    const wavPath = await finishTakeAudio(job, finished.file);
    await placeTake(job, wavPath, 0);
  } catch (err) {
    // A failed local poll must not leave its engine job producing more work
    // while newer regenerations wait behind it.
    if (job.engineJobId) {
      await fetchJson(`/job/${encodeURIComponent(job.engineJobId)}/cancel`, {
        method: 'POST', timeoutMs: 8000,
      }).catch(() => undefined);
    }
    if (
      job.cancelled ||
      err?.cancelled ||
      err?.name === 'AbortError' ||
      /cancelled|aborted/i.test(err instanceof Error ? err.message : '')
    ) {
      patch(job, {
        status: 'cancelled',
        statusMessage: 'Cancelled.',
        error: null,
        engineJobId: null,
      });
      return;
    }
    patch(job, {
      status: 'error',
      error: err instanceof Error ? err.message : String(err),
      statusMessage: '',
    });
    logLine(`job ${job.id} failed: ${err instanceof Error ? err.message : err}`);
  }
}

async function runElevenLabsJob(job) {
  await waitForSupersededJobs(job);
  throwIfCancelled(job);
  const processedPath = job.readyPath && fs.existsSync(job.readyPath) ? job.readyPath : null;
  let audioPath = job.wavPath && fs.existsSync(job.wavPath) ? job.wavPath : processedPath;
  if (!audioPath) {
    // A crashed request might have consumed credits. Never silently charge it twice.
    if (job.remoteRequestStartedAt) throw new Error('ElevenLabs request was interrupted. Check your ElevenLabs history before generating again.');
    const format = String(job.elevenLabsOptions?.outputFormat || 'mp3_44100_128');
    const extension = format.startsWith('wav_') ? '.wav' : '.mp3';
    const dir = projects.ensureFolder(job.projectPath, 'voiceover');
    const target = projects.uniqueFile(dir, `elevenlabs-${job.id}`, extension);
    const controller = new AbortController();
    pollAbortByJob.set(job.id, controller);
    try {
      const generated = await elevenLabsQueue.run(() => {
        throwIfCancelled(job);
        patch(job, { status: 'generating', statusMessage: 'Generating with ElevenLabs...', remoteRequestStartedAt: Date.now() });
        return elevenLabs.generate({
          voiceId: job.voiceId, text: job.elevenLabsText || job.text, options: job.elevenLabsOptions,
          outputPath: target, signal: controller.signal,
        });
      }, {
        signal: controller.signal,
        onQueued: () => patch(job, { status: 'queued', statusMessage: 'Queued for an ElevenLabs request slot...' }),
        onRateLimited: () => patch(job, {
          status: 'queued',
          statusMessage: 'Waiting for an ElevenLabs request slot...',
          remoteRequestStartedAt: null,
        }),
      });
      audioPath = generated.path;
      patch(job, {
        wavPath: audioPath,
        resultFile: audioPath,
        creditCost: generated.creditCost,
        requestId: generated.requestId,
        statusMessage: generated.creditCost == null ? 'Speech generated. Checking audio...' : `Speech generated · ${generated.creditCost} credits used.`,
      });
    } finally {
      if (pollAbortByJob.get(job.id) === controller) pollAbortByJob.delete(job.id);
    }
  }
  throwIfCancelled(job);
  const readyPath = processedPath || await processTakeAudio(job, audioPath);
  patch(job, { readyPath, resultFile: readyPath });
  await placeTake(job, readyPath, 0);
}

function startPendingJobs() {
  load();
  for (const job of jobs) {
    if (!jobNeedsRun(job) || inflight.has(job.id)) continue;
    const running = runJob(job).finally(() => {
      inflight.delete(job.id);
    });
    inflight.set(job.id, running);
  }
}

async function pump() {
  startPendingJobs();
  if (pumping) return;
  pumping = true;
  try {
    while (inflight.size) {
      await Promise.allSettled([...inflight.values()]);
      startPendingJobs();
    }
  } finally {
    pumping = false;
    startPendingJobs();
    if (inflight.size) void pump();
  }
}

function enqueue(payload) {
  load();
  const text = String(payload?.text || '').trim();
  if (!text) return { ok: false, error: 'Need the script for this take.' };
  const prepared = payload?.provider === 'elevenlabs' ? elevenLabs.prepareText(text, payload.elevenLabsOptions?.modelId) : null;
  if (prepared && !prepared.spokenText) return { ok: false, error: 'Add spoken words to the ElevenLabs script.' };
  if (!payload?.projectPath) return { ok: false, error: 'Save the project before generating audio.' };
  const id = String(payload.id || crypto.randomUUID());
  const existing = jobs.find((job) =>
    job.id === id && !['done', 'error', 'cancelled'].includes(job.status));
  if (existing) return { ok: true, job: publicJob(existing), already: true };
  const replaceClipId = payload.replaceClipId || null;
  let superseded = 0;
  if (replaceClipId) {
    for (const prior of unfinished()) {
      if (String(prior.replaceClipId || '') !== String(replaceClipId)) continue;
      cancel(prior.id);
      superseded += 1;
    }
  }
  const job = {
    id,
    engineJobId: null,
    status: 'starting',
    statusMessage: superseded ? 'Stopping the previous take...' : 'Starting...',
    chunksDone: 0,
    chunksTotal: 0,
    chunksRendered: 0,
    eta: null,
    error: null,
    createdAt: Date.now(),
    startedAt: Date.now(),
    projectPath: payload.projectPath,
    sequenceId: payload.sequenceId || '',
    replaceClipId,
    startFrame: Number.isFinite(Number(payload.startFrame)) ? Math.max(0, Math.round(Number(payload.startFrame))) : 0,
    trackId: payload.trackId || '',
    volume: payload.volume ?? 1,
    fps: Number(payload.fps) || 30,
    text,
    provider: payload.provider === 'elevenlabs' ? 'elevenlabs' : 'local',
    spokenText: prepared?.spokenText || null,
    elevenLabsText: prepared?.requestText || null,
    voiceId: payload.voiceId || '',
    voiceName: payload.voiceName || '',
    voiceParams: payload.voiceParams || {},
    elevenLabsOptions: payload.provider === 'elevenlabs' ? (payload.elevenLabsOptions || {}) : null,
    wavPath: null,
    resultFile: null,
    placedClipId: null,
    placedAssetId: null,
    audioMix: payload.audioMix && typeof payload.audioMix === 'object' ? payload.audioMix : null,
  };
  jobs.push(job);
  persist();
  broadcast(job);
  void pump();
  return { ok: true, job: publicJob(job) };
}

function findActiveJob(id) {
  load();
  const want = String(id || '');
  return jobs.find((job) =>
    (job.id === want || job.replaceClipId === want)
    && !['done', 'error', 'cancelled'].includes(job.status)
    && !job.cancelled);
}

function cancel(id) {
  const job = findActiveJob(id);
  if (!job) return { ok: false, error: 'That take is not generating.' };
  job.cancelled = true;
  const engineJobId = job.engineJobId;
  abortJobPoll(job.id);
  patch(job, {
    status: 'cancelled',
    statusMessage: 'Cancelled.',
    error: null,
  });
  if (engineJobId) {
    void fetchJson(`/job/${encodeURIComponent(engineJobId)}/cancel`, {
      method: 'POST',
      timeoutMs: 8000,
    }).catch(() => undefined);
  }
  return { ok: true, job: publicJob(job) };
}

function listJobs(projectPath) {
  load();
  const root = String(projectPath || '').replace(/\\/g, '/').toLowerCase();
  return jobs
    .filter((job) => !root || String(job.projectPath || '').replace(/\\/g, '/').toLowerCase() === root)
    .map(publicJob);
}

function configure(opts) {
  if (typeof opts.getLiveProjectPath === 'function') getLiveProjectPath = opts.getLiveProjectPath;
  if (typeof opts.getEditorAlive === 'function') getEditorAlive = opts.getEditorAlive;
  if (typeof opts.authorizeRequest === 'function') authorizeRequest = opts.authorizeRequest;
  if (typeof opts.beforeSpeech === 'function') beforeSpeech = opts.beforeSpeech;
}

function spawnWorker() {
  load();
  if (!hasUnfinished()) return false;
  persist();
  const exe = process.execPath;
  const args = app.isPackaged ? ['--cuetwin-voice-worker'] : ['.', '--cuetwin-voice-worker'];
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(exe, args, {
    cwd: app.isPackaged ? path.dirname(exe) : path.join(__dirname, '..'),
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env,
  });
  child.unref();
  logLine(`spawned worker pid=${child.pid}`);
  return true;
}

async function runUntilIdle() {
  load();
  await pump();
}

module.exports = {
  configure,
  enqueue,
  cancel,
  listJobs,
  hasUnfinished,
  spawnWorker,
  runUntilIdle,
  publicJob,
};
