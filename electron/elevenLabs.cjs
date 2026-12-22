const { app, safeStorage } = require('electron');
const fs = require('fs');
const path = require('path');

const BASE_URL = 'https://api.elevenlabs.io';
const FORMATS = new Set(['mp3_22050_32', 'mp3_44100_128', 'mp3_44100_192', 'wav_44100']);
const NORMALIZATION = new Set(['auto', 'on', 'off']);

function keyPath() {
  return path.join(app.getPath('userData'), 'elevenlabs-key.bin');
}

function hasKey() {
  try { return fs.statSync(keyPath()).isFile(); } catch { return false; }
}

function readKey() {
  if (!hasKey()) throw new Error('Connect an ElevenLabs API key in Settings first.');
  if (!safeStorage.isEncryptionAvailable()) throw new Error('Windows secure storage is unavailable.');
  try { return safeStorage.decryptString(fs.readFileSync(keyPath())).trim(); }
  catch { throw new Error('Could not unlock the ElevenLabs API key. Save it again in Settings.'); }
}

function connection() {
  return { connected: hasKey(), secureStorageAvailable: safeStorage.isEncryptionAvailable() };
}

async function request(route, { key = readKey(), signal, timeoutMs = 30000, ...init } = {}) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal && typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeout]) : signal || timeout;
  const res = await fetch(`${BASE_URL}${route}`, {
    ...init,
    signal: combined,
    headers: { 'xi-api-key': key, ...(init.headers || {}) },
  });
  if (!res.ok) {
    const raw = (await res.text()).slice(0, 1000);
    let message = raw;
    try {
      const body = JSON.parse(raw);
      message = typeof body.detail === 'string' ? body.detail : body.detail?.message || body.message || raw;
    } catch { /* Keep the response text. */ }
    const error = new Error(`ElevenLabs ${res.status}: ${String(message).slice(0, 300)}`);
    error.status = res.status;
    throw error;
  }
  return res;
}

async function subscription() {
  const data = await (await request('/v1/user/subscription')).json();
  const used = Number(data.character_count);
  const limit = Number(data.character_limit);
  return {
    tier: String(data.tier || ''),
    status: String(data.status || ''),
    hasOpenInvoices: data.has_open_invoices === true,
    used: Number.isFinite(used) ? used : null,
    limit: Number.isFinite(limit) ? limit : null,
    remaining: Number.isFinite(used) && Number.isFinite(limit) ? Math.max(0, limit - used) : null,
    resetAt: Number(data.next_character_count_reset_unix) || null,
  };
}

async function saveKey(value) {
  const key = String(value || '').trim();
  if (!key || /[\r\n]/.test(key)) throw new Error('Enter a valid ElevenLabs API key.');
  if (!safeStorage.isEncryptionAvailable()) throw new Error('Windows secure storage is unavailable.');
  await request('/v1/user/subscription', { key });
  const file = keyPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  fs.writeFileSync(temp, safeStorage.encryptString(key), { mode: 0o600 });
  fs.renameSync(temp, file);
  return connection();
}

function clearKey() {
  try { fs.unlinkSync(keyPath()); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  return connection();
}

async function pagedVoices(voiceType) {
  const voices = [];
  let token = '';
  const seen = new Set();
  for (let page = 0; page < 50; page += 1) {
    const query = new URLSearchParams({ page_size: '100', voice_type: voiceType });
    if (token) query.set('next_page_token', token);
    const data = await (await request(`/v2/voices?${query}`)).json();
    for (const voice of data.voices || []) {
      if (!voice.voice_id || seen.has(voice.voice_id)) continue;
      seen.add(voice.voice_id);
      voices.push({
        id: voice.voice_id,
        name: voice.name || voice.voice_id,
        category: voice.category || '',
        group: voiceType === 'default' ? 'preset' : voiceType === 'community' ? 'library' : 'mine',
        isOwner: voice.is_owner === true,
        description: voice.description || '',
        previewUrl: voice.preview_url || '',
        labels: voice.labels || {},
        settings: voice.settings || null,
        fineTuningState: voice.fine_tuning?.state || null,
      });
    }
    if (!data.has_more || !data.next_page_token || data.next_page_token === token) break;
    token = data.next_page_token;
  }
  return voices;
}

async function pagedDictionaries() {
  const dictionaries = [];
  let cursor = '';
  for (let page = 0; page < 20; page += 1) {
    const query = new URLSearchParams({ page_size: '100' });
    if (cursor) query.set('cursor', cursor);
    const data = await (await request(`/v1/pronunciation-dictionaries?${query}`)).json();
    dictionaries.push(...(data.pronunciation_dictionaries || []));
    if (!data.has_more || !data.next_cursor || data.next_cursor === cursor) break;
    cursor = data.next_cursor;
  }
  return dictionaries;
}

async function catalog() {
  const [usage, voices, models, dictionaries] = await Promise.all([
    subscription(),
    Promise.all([
      pagedVoices('default'),
      pagedVoices('non-community'),
      pagedVoices('community').catch(() => []),
    ]).then(groups => {
      const seen = new Set();
      return groups.flat().filter(voice => !seen.has(voice.id) && seen.add(voice.id));
    }),
    request('/v1/models').then(res => res.json()),
    pagedDictionaries().catch(() => []),
  ]);
  return {
    usage,
    voices,
    models: (Array.isArray(models) ? models : []).filter(model => model.can_do_text_to_speech).map(model => ({
      id: model.model_id,
      name: model.name || model.model_id,
      description: model.description || '',
      canUseStyle: model.can_use_style === true,
      canUseSpeakerBoost: model.can_use_speaker_boost === true,
      maxTextLength: Number(model.maximum_text_length_per_request) || null,
      languages: (model.languages || []).map(language => ({ id: language.language_id, name: language.name })),
    })),
    dictionaries: dictionaries.map(dictionary => ({
      id: dictionary.id, versionId: dictionary.latest_version_id, name: dictionary.name,
    })),
  };
}

function inRange(value, fallback, min, max) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(min, Math.min(max, number)) : fallback;
}

function prepareText(text, modelId) {
  const source = String(text || '').trim();
  const plain = source.replace(/\[\s*P\s+\d+(?:\.\d+)?\s*\]/gi, ' ')
    .replace(/<break\s+time=["'][^"']+["']\s*\/>/gi, ' ');
  return {
    requestText: source.replace(/\[\s*P\s+(\d+(?:\.\d+)?)\s*\]/gi, (_match, seconds) =>
      modelId === 'eleven_v3' ? '[pause]'
        : `<break time="${Math.min(3, Math.max(0.1, Number(seconds))).toFixed(1)}s" />`),
    spokenText: (modelId === 'eleven_v3' ? plain.replace(/\[[^\]]+\]/g, ' ') : plain)
      .replace(/\s+/g, ' ').trim(),
  };
}

function speechBody(text, options) {
  const modelId = String(options?.modelId || 'eleven_multilingual_v2');
  if (!/^[a-zA-Z0-9_-]+$/.test(modelId)) throw new Error('Choose a valid ElevenLabs model.');
  const settings = options?.voiceSettings || {};
  const body = {
    text,
    model_id: modelId,
    voice_settings: {
      stability: inRange(settings.stability, 0.5, 0, 1),
      similarity_boost: inRange(settings.similarityBoost, 0.75, 0, 1),
    },
  };
  if (options?.canUseStyle !== false && modelId !== 'eleven_v3') body.voice_settings.style = inRange(settings.style, 0, 0, 1);
  if (options?.canUseSpeakerBoost !== false && modelId !== 'eleven_v3') body.voice_settings.use_speaker_boost = settings.speakerBoost !== false;
  if (modelId !== 'eleven_v3') body.voice_settings.speed = inRange(settings.speed, 1, 0.7, 1.2);
  const language = String(options?.languageCode || '').trim();
  if (language && modelId !== 'eleven_multilingual_v2') {
    if (!/^[a-z]{2}$/i.test(language)) throw new Error('Choose a valid language.');
    body.language_code = language.toLowerCase();
  }
  if (options?.seed !== null && options?.seed !== undefined && options?.seed !== '') {
    const seed = Number(options.seed);
    if (!Number.isInteger(seed) || seed < 0 || seed > 4294967295) throw new Error('Seed must be between 0 and 4294967295.');
    body.seed = seed;
  }
  if (options?.previousText) body.previous_text = String(options.previousText).slice(0, 5000);
  if (options?.nextText) body.next_text = String(options.nextText).slice(0, 5000);
  const requestIds = (value) => String(value || '').split(/[\s,]+/).map(id => id.trim()).filter(Boolean).slice(0, 3);
  if (!options?.zeroRetention) {
    const previous = requestIds(options?.previousRequestIds);
    const next = requestIds(options?.nextRequestIds);
    if (previous.length) body.previous_request_ids = previous;
    if (next.length) body.next_request_ids = next;
  }
  const normalization = String(options?.normalization || 'auto');
  if (!NORMALIZATION.has(normalization)) throw new Error('Invalid text normalization option.');
  body.apply_text_normalization = normalization;
  if (options?.japaneseNormalization) body.apply_language_text_normalization = true;
  if (options?.usePvcAsIvc) body.use_pvc_as_ivc = true;
  if (Array.isArray(options?.dictionaries) && options.dictionaries.length) {
    body.pronunciation_dictionary_locators = options.dictionaries.slice(0, 3)
      .filter(dictionary => dictionary?.id && dictionary?.versionId)
      .map(dictionary => ({ pronunciation_dictionary_id: dictionary.id, version_id: dictionary.versionId }));
  }
  return body;
}

async function generate({ voiceId, text, options, outputPath, signal }) {
  if (!/^[a-zA-Z0-9_-]+$/.test(String(voiceId || ''))) throw new Error('Choose an ElevenLabs voice.');
  const script = String(text || '').trim();
  if (!script) throw new Error('Enter a script.');
  const format = String(options?.outputFormat || 'mp3_44100_128');
  if (!FORMATS.has(format)) throw new Error('Choose a supported audio format.');
  const query = new URLSearchParams({ output_format: format });
  if (options?.zeroRetention) query.set('enable_logging', 'false');
  const res = await request(`/v1/text-to-speech/${encodeURIComponent(voiceId)}?${query}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(speechBody(script, options)),
    signal,
    timeoutMs: 300000,
  });
  const bytes = Buffer.from(await res.arrayBuffer());
  if (!bytes.length) throw new Error('ElevenLabs returned empty audio.');
  fs.writeFileSync(outputPath, bytes);
  const cost = Number(res.headers.get('character-cost'));
  return {
    path: outputPath,
    creditCost: Number.isFinite(cost) && cost >= 0 ? cost : null,
    requestId: res.headers.get('request-id') || null,
  };
}

async function generateMusic({ prompt, durationMs, modelId = 'music_v2_5', outputPath, signal }) {
  const caption = String(prompt || '').trim();
  if (!caption || caption.length > 4100) throw new Error('Enter a music prompt of up to 4100 characters.');
  if (!Number.isInteger(durationMs) || durationMs < 3000 || durationMs > 600000) throw new Error('ElevenLabs music takes must be between 3 seconds and 10 minutes.');
  if (!['music_v1', 'music_v2', 'music_v2_5'].includes(modelId)) throw new Error('Choose a supported ElevenLabs music model.');
  const res = await request('/v1/music?output_format=mp3_44100_128', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: caption, music_length_ms: durationMs, model_id: modelId, force_instrumental: true }),
    signal, timeoutMs: 20 * 60 * 1000,
  });
  const bytes = Buffer.from(await res.arrayBuffer());
  if (!bytes.length) throw new Error('ElevenLabs returned empty music audio.');
  fs.writeFileSync(outputPath, bytes);
  return { path: outputPath, songId: res.headers.get('song-id'), requestId: res.headers.get('request-id') };
}

module.exports = { connection, saveKey, clearKey, subscription, catalog, generate, generateMusic, speechBody, prepareText };
