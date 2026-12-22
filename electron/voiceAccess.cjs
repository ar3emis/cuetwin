const fs = require('fs');
const path = require('path');
const { signVoiceRequest } = require('./voiceAuthorization.cjs');

function readJson(file, optional = false) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }
  catch (error) {
    if (optional && error.code === 'ENOENT') return null;
    throw new Error('The selected voice profile is missing or unreadable. Open Voice Studio and select a ready voice.');
  }
}

/** Read the saved profile in main; renderer-provided engine/mode is not authority. */
function readVoiceAccess(root, voiceId) {
  if (typeof voiceId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,199}$/.test(voiceId)) {
    throw new Error('Select a saved voice before generating speech.');
  }
  const voiceDir = path.join(root, 'voices', voiceId);
  const profile = readJson(path.join(voiceDir, 'voice.json'));
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)) {
    throw new Error('The selected voice profile is invalid.');
  }
  const qwen = readJson(path.join(voiceDir, 'qwen3.json'), true);
  // Older trained profiles lack a mode. Only explicitly instant/designed voices
  // get free access; fine-tuned assets remain paid even if a mode says instant.
  const professional = !['instant', 'designed'].includes(profile.mode)
    || profile.engine === 'gptsovits' || Boolean(profile.qwen_training)
    || Boolean(qwen?.adapter?.weights) || fs.existsSync(path.join(voiceDir, 'model.pt'));
  return { voiceId, professional };
}

function createVoiceAccessGuard({ license, getVoiceRoot }) {
  async function requireVoice(voiceId) {
    const access = readVoiceAccess(getVoiceRoot(), voiceId);
    if (access.professional) await license.requireProfessionalClone();
    else await license.requireInstantClone();
    return access;
  }
  async function requireRequest(payload = {}) {
    const { route, method = 'GET', body } = payload;
    if (method !== 'POST') return;
    if (route === '/train') {
      await license.requireProfessionalClone();
      return signVoiceRequest(getVoiceRoot(), payload);
    } else if (route === '/generate') {
      let params;
      try { params = JSON.parse(body || '{}'); }
      catch { throw new Error('Invalid voice generation request.'); }
      const access = await requireVoice(params?.voice);
      if (access.professional) return signVoiceRequest(getVoiceRoot(), payload);
    } else if (route === '/clone') {
      await license.requireInstantClone();
    }
    return {};
  }
  return { requireVoice, requireRequest };
}

module.exports = { readVoiceAccess, createVoiceAccessGuard };
