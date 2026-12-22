/**
 * The loudness a new voice take should land at: the level the voice already
 * in the project plays at.
 *
 * Takes made inside the app used to be levelled to the Audio tab's Voice level,
 * one global number (-20 LUFS by default). In a project whose narration sits
 * at -16, every line generated or recorded in the app came out 4 dB quieter
 * than the lines around it and had to be found and fixed by hand. Measuring
 * the neighbours instead makes a new take sound like them whatever level the
 * project uses; the Voice level is only the fallback for a project with no
 * voice yet.
 */
const fs = require('fs');
const path = require('path');
const media = require('./media.cjs');

/** Enough neighbours for a stable median without a long wait before the first take. */
const MAX_REFERENCE = 12;
/** Integrated loudness needs a few 400 ms gating blocks to mean anything. */
const MIN_SECONDS = 0.8;
const VOICE_FOLDER = /^(voiceover|voice-?overs?|voices?|narration|vo|recordings?|takes?)$/i;
const VOICE_NAME = /voice|narrat|\bline\b|\btake\b|\bvo\b/i;

/** path|mtime|size|region -> { lufs, truePeakDb } measured at unity gain; null = unmeasurable. */
const measured = new Map();

function clamp(n, min, max) {
  return Math.min(max, Math.max(min, n));
}

function median(values) {
  const v = [...values].sort((a, b) => a - b);
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

function readProject(projectPath) {
  try {
    return JSON.parse(fs.readFileSync(projectPath, 'utf8'));
  } catch {
    return null;
  }
}

/** The open sequence lives at the top level of the file; the others in `sequences`. */
function sequencesOf(data) {
  const active = data.activeSequenceId;
  const out = [{ id: active, clips: data.clips || [], tracks: data.tracks || [] }];
  for (const seq of data.sequences || []) {
    if (seq && seq.id !== active) out.push({ id: seq.id, clips: seq.clips || [], tracks: seq.tracks || [] });
  }
  return out;
}

/**
 * Speech, not music or effects: a take the voice tools made or scripted, or a
 * file kept in one of the project's voice folders.
 */
function isVoice(clip, asset, projectDir) {
  if (clip.voiceGeneration || asset.voiceGeneration) return true;
  const rel = projectDir ? path.relative(projectDir, asset.path) : '';
  const folders = rel && !rel.startsWith('..') && !path.isAbsolute(rel)
    ? rel.split(/[\\/]/).slice(0, -1)
    : [path.basename(path.dirname(asset.path))];
  if (folders.some((name) => VOICE_FOLDER.test(name))) return true;
  return VOICE_NAME.test(asset.name || '') || VOICE_NAME.test(clip.name || '');
}

function candidatesIn(seq, data, exclude, projectDir) {
  const fps = Number(data.settings?.fps) || 30;
  const assets = new Map((data.assets || []).map((a) => [a.id, a]));
  const muted = new Set((seq.tracks || []).filter((t) => t.muted).map((t) => t.id));
  const out = [];
  for (const clip of seq.clips || []) {
    if (!clip || clip.kind !== 'audio' || exclude.has(clip.id) || muted.has(clip.trackId)) continue;
    const volume = clip.volume ?? 1;
    if (!(volume > 0.001)) continue;
    const asset = assets.get(clip.assetId);
    if (!asset?.path || !isVoice(clip, asset, projectDir)) continue;
    const rate = clip.playbackRate > 0 ? clip.playbackRate : 1;
    const durationSeconds = ((clip.durationFrames || 0) * rate) / fps;
    if (durationSeconds < MIN_SECONDS) continue;
    out.push({
      startFrame: clip.startFrame || 0,
      path: asset.path,
      startSeconds: (clip.trimBefore || 0) / fps,
      durationSeconds,
      gainDb: 20 * Math.log10(volume),
    });
  }
  return out;
}

async function measureAsPlayed(c) {
  let stat;
  try {
    stat = fs.statSync(c.path);
  } catch {
    return null;
  }
  const key = `${c.path}|${stat.mtimeMs}|${stat.size}|${c.startSeconds.toFixed(3)}|${c.durationSeconds.toFixed(3)}`;
  if (!measured.has(key)) {
    const res = await media.analyzeLoudness(c.path, {
      startSeconds: c.startSeconds,
      durationSeconds: c.durationSeconds,
    }).catch(() => null);
    const ok = res?.ok && Number.isFinite(res.lufs) && res.lufs > -45;
    if (measured.size > 2000) measured.clear();
    measured.set(key, ok ? { lufs: res.lufs, truePeakDb: Number(res.truePeakDb) } : null);
  }
  const m = measured.get(key);
  if (!m) return null;
  return {
    lufs: m.lufs + c.gainDb,
    truePeakDb: Number.isFinite(m.truePeakDb) ? m.truePeakDb + c.gainDb : null,
  };
}

/** Every `step`-th item, so a whole-project reference covers all of it. */
function spread(list, count) {
  if (list.length <= count) return list;
  const step = list.length / count;
  return Array.from({ length: count }, (_, i) => list[Math.floor(i * step)]);
}

/**
 * Median loudness of the voice clips in a project, measured as they play
 * (trim, speed and clip volume applied). Prefers the clips nearest `nearFrame`
 * in `sequenceId`; falls back to the whole project when that sequence has
 * fewer than two voice clips.
 *
 * `truePeakDb` is the ceiling for a take that should match: the neighbours'
 * own peaks, kept between broadcast -1 dBTP and the Audio tab's -6 floor.
 *
 * @returns {Promise<{ok: true, lufs: number, truePeakDb: number|null, clips: number, scope: 'sequence'|'project'} | {ok: false, error: string}>}
 */
async function projectVoiceLevel({ projectPath, sequenceId, nearFrame, excludeClipIds } = {}) {
  if (!projectPath || !fs.existsSync(projectPath)) return { ok: false, error: 'The project is not saved yet.' };
  const data = readProject(projectPath);
  if (!data) return { ok: false, error: 'Could not read the project file.' };
  const projectDir = path.dirname(projectPath);
  const exclude = new Set((excludeClipIds || []).filter(Boolean));
  const sequences = sequencesOf(data);
  const here = sequences.find((s) => s.id === (sequenceId || data.activeSequenceId));
  let scope = 'sequence';
  let picks = here ? candidatesIn(here, data, exclude, projectDir) : [];
  if (picks.length >= 2) {
    const at = Number.isFinite(Number(nearFrame)) ? Number(nearFrame) : 0;
    picks = picks
      .sort((a, b) => Math.abs(a.startFrame - at) - Math.abs(b.startFrame - at))
      .slice(0, MAX_REFERENCE);
  } else {
    scope = 'project';
    picks = spread(sequences.flatMap((s) => candidatesIn(s, data, exclude, projectDir)), MAX_REFERENCE);
  }
  const levels = [];
  for (let i = 0; i < picks.length; i += 3) {
    const batch = await Promise.all(picks.slice(i, i + 3).map(measureAsPlayed));
    levels.push(...batch.filter(Boolean));
  }
  if (!levels.length) return { ok: false, error: 'This project has no voice to match yet.' };
  const peaks = levels.map((l) => l.truePeakDb).filter(Number.isFinite);
  return {
    ok: true,
    lufs: Math.round(median(levels.map((l) => l.lufs)) * 10) / 10,
    truePeakDb: peaks.length ? clamp(Math.round(median(peaks) * 10) / 10, -6, -1) : null,
    clips: levels.length,
    scope,
  };
}

/**
 * The mix a take should be levelled with. When `mix.matchProject` is not
 * switched off and the take belongs to a saved project with voice in it, the
 * target and the peak ceiling come from that voice; otherwise the Audio-tab
 * settings stand as they are.
 */
async function resolveTakeMix(mix = {}) {
  if (mix.matchProject === false || !mix.projectPath) return { mix, matched: null };
  const level = await projectVoiceLevel({
    projectPath: mix.projectPath,
    sequenceId: mix.sequenceId,
    nearFrame: mix.nearFrame,
    excludeClipIds: mix.excludeClipIds,
  }).catch(() => null);
  if (!level?.ok) return { mix, matched: null };
  return {
    mix: {
      ...mix,
      targetLufs: level.lufs,
      truePeakDb: level.truePeakDb == null ? mix.truePeakDb : level.truePeakDb,
    },
    matched: level,
  };
}

module.exports = { projectVoiceLevel, resolveTakeMix, isVoice };
