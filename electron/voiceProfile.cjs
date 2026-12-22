/**
 * Reading and writing a cloned voice's profile from the app.
 *
 * A Qwen3 voice's quality is decided almost entirely by two things that lived
 * only in a JSON file the user had no way to reach: which reference clip it
 * speaks from, and how brand names are respelled for it. Both were chosen once
 * by hand and then frozen. This exposes them, plus the sampling, so the Audio
 * tab can offer them as ordinary settings.
 *
 * The profile is `voices/<id>/qwen3.json`:
 *
 *     { ref_wav, ref_text, params: {...}, respell: { Flova: "Flowva" } }
 *
 * Writes are merged rather than replacing the file, so a field this app does
 * not know about survives being edited here.
 */
const fs = require('fs');
const path = require('path');

const ROOT = require('./voiceRuntime.cjs').getVoiceRoot();
const VOICES = path.join(ROOT, 'voices');
/** Clips the engine's own benchmark scored as reference candidates. */
const REF_LIBRARY = path.join(ROOT, '..', 'CueTwin', 'VoiceSamples', 'bench', 'refs');

function profilePath(voiceId) {
  return path.join(VOICES, path.basename(voiceId || ''), 'qwen3.json');
}

function readJson(file, fallback = null) {
  try {
    // utf-8-sig: anything that rewrites these from PowerShell leaves a BOM,
    // and plain JSON.parse then throws on a perfectly good file.
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return fallback;
  }
}

function durationOf(file) {
  try {
    // WAV header: sample rate at byte 24, byte rate at 28. Enough to show the
    // user how long a candidate clip is without shelling out to ffprobe for
    // every entry in a list.
    const fd = fs.openSync(file, 'r');
    const head = Buffer.alloc(44);
    fs.readSync(fd, head, 0, 44, 0);
    fs.closeSync(fd);
    if (head.toString('ascii', 0, 4) !== 'RIFF') return null;
    const byteRate = head.readUInt32LE(28);
    if (!byteRate) return null;
    return Math.round(((fs.statSync(file).size - 44) / byteRate) * 10) / 10;
  } catch {
    return null;
  }
}

/** Reference clips the user can pick from: the voice's own, plus the bench set. */
function referenceOptions(voiceId) {
  const out = [];
  const seen = new Set();
  const add = (file, label, text, note = '') => {
    const key = path.resolve(file).toLowerCase();
    if (seen.has(key) || !fs.existsSync(file)) return;
    seen.add(key);
    out.push({ path: file, label, text: text || '', note, seconds: durationOf(file) });
  };

  const dir = path.join(VOICES, path.basename(voiceId || ''));
  const profile = readJson(path.join(dir, 'qwen3.json'), {});
  const current = path.resolve(dir, profile.ref_wav || 'qwen3_ref.wav');
  add(current, 'Current reference', profile.ref_text, 'in use');
  let referenceText = '';
  try { referenceText = fs.readFileSync(path.join(dir, 'reference.txt'), 'utf8').trim(); } catch {}
  if (referenceText) add(path.join(dir, 'reference.wav'), 'Voice reference clip', referenceText);

  try {
    for (const name of fs.readdirSync(REF_LIBRARY)) {
      if (!name.endsWith('.json')) continue;
      const meta = readJson(path.join(REF_LIBRARY, name));
      if (!meta || !meta.ref_wav) continue;
      const wav = path.isAbsolute(meta.ref_wav)
        ? meta.ref_wav
        : path.join(REF_LIBRARY, meta.ref_wav);
      if (meta.ref_text) add(wav, name.replace(/\.json$/, ''), meta.ref_text);
    }
  } catch {
    // The bench folder is optional; the voice's own clips are enough.
  }
  return out;
}

function getProfile(voiceId) {
  const file = profilePath(voiceId);
  const profile = readJson(file);
  if (!profile) {
    return { ok: false, error: 'This voice has no Qwen3 profile.', references: referenceOptions(voiceId) };
  }
  let refPath = profile.ref_wav || '';
  if (refPath && !path.isAbsolute(refPath)) refPath = path.join(path.dirname(file), refPath);
  return {
    ok: true,
    path: file,
    refPath,
    refText: profile.ref_text || '',
    refSource: profile.ref_source || '',
    params: profile.params || {},
    respell: profile.respell || {},
    note: profile._note || '',
    adaptation: profile.adapter?.weights ? {
      enabled: profile.adapter.enabled !== false,
      minutes: profile.adapter.training_minutes,
      clips: profile.adapter.training_clips,
    } : null,
    references: referenceOptions(voiceId),
  };
}

/**
 * Merge a change into the profile.
 *
 * `reference` copies the chosen clip in as the voice's own `qwen3_ref.wav`
 * rather than pointing at wherever it came from, so the voice keeps working if
 * that folder is moved or cleared. The engine caches its clone prompt by path,
 * so the file is replaced in place and the service is asked to forget it.
 */
function setProfile(voiceId, patch) {
  const file = profilePath(voiceId);
  const current = readJson(file);
  if (!current) return { ok: false, error: 'This voice has no Qwen3 profile to change.' };
  const next = { ...current };
  if (typeof patch?.useFineTune === 'boolean' && current.adapter?.weights) {
    next.adapter = { ...current.adapter, enabled: patch.useFineTune };
  }

  if (patch && typeof patch.params === 'object' && patch.params) {
    next.params = { ...(current.params || {}), ...patch.params };
  }
  if (patch && typeof patch.respell === 'object' && patch.respell) {
    const clean = {};
    for (const [k, v] of Object.entries(patch.respell)) {
      const word = String(k || '').trim();
      const spelling = String(v || '').trim();
      if (word && spelling && !word.startsWith('_')) clean[word] = spelling;
    }
    next.respell = clean;
  }
  if (patch && patch.reference) {
    const src = String(patch.reference.path || '');
    if (!fs.existsSync(src)) return { ok: false, error: `No such clip: ${src}` };
    // Use the stored full transcript, never a truncated display note.
    const option = referenceOptions(voiceId).find((r) => path.resolve(r.path).toLowerCase() === path.resolve(src).toLowerCase());
    const transcript = (option?.text || patch.reference.text || '').trim();
    if (!transcript) return { ok: false, error: 'A reference clip needs its complete transcript.' };
    const dest = path.join(path.dirname(file), 'qwen3_ref.wav');
    try {
      if (path.resolve(src).toLowerCase() !== path.resolve(dest).toLowerCase()) fs.copyFileSync(src, dest);
    } catch (err) {
      return { ok: false, error: `Could not use that clip: ${err.message}` };
    }
    next.ref_wav = 'qwen3_ref.wav';
    next.ref_source = src;
    next.ref_text = transcript;
  }

  try {
    fs.writeFileSync(file, JSON.stringify(next, null, 1), 'utf8');
  } catch (err) {
    return { ok: false, error: `Could not save the voice profile: ${err.message}` };
  }
  return { ...getProfile(voiceId), changedReference: !!(patch && patch.reference) };
}

module.exports = { getProfile, setProfile, referenceOptions };
