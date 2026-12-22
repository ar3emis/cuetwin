const { createHash, randomUUID } = require('crypto');
const fs = require('fs');

const DAY = 86400000;
const FREE_EXPORT_SHORT_EDGE = 1080;
const FREE_EXPORT_LONG_EDGE = 2560; // Includes CueTwin's 21:9 1080p preset.
function entitlementsFor(paid = false) {
  return {
    maxExportShortEdge: paid ? null : FREE_EXPORT_SHORT_EDGE,
    maxExportLongEdge: paid ? null : FREE_EXPORT_LONG_EDGE,
    instantVoiceCloning: true,
    professionalVoiceCloning: paid,
  };
}
function exportSize(payload = {}) {
  const width = payload.width === undefined ? 1920 : payload.width;
  const height = payload.height === undefined ? 1080 : payload.height;
  if (![width, height].every(value => Number.isSafeInteger(value) && value > 0)) {
    throw new Error('Export width and height must be positive whole numbers.');
  }
  return { width, height };
}
function isFreeExport(payload) {
  const { width, height } = exportSize(payload);
  return Math.min(width, height) <= FREE_EXPORT_SHORT_EDGE && Math.max(width, height) <= FREE_EXPORT_LONG_EDGE;
}
function readCommerceConfig(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch { return {}; }
}
function configured(config) {
  return Boolean(config && config.mode === 'commercial' && Number.isSafeInteger(config.storeId) && config.storeId > 0
    && Number.isSafeInteger(config.productId) && config.productId > 0
    && Array.isArray(config.variantIds) && config.variantIds.length > 0
    && config.variantIds.every(id => Number.isSafeInteger(id) && id > 0));
}

// The renderer receives status only. Keys and authoritative checks stay in main.
function createLicenseService({ config, read, write, fetchImpl = fetch, now = Date.now }) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) config = {};
  const fingerprint = createHash('sha256').update(JSON.stringify([
    config.storeId, config.productId, config.variantIds,
  ])).digest('hex');
  let queue = Promise.resolve();
  const serial = fn => (...args) => {
    const next = queue.then(() => fn(...args));
    queue = next.catch(() => {});
    return next;
  };
  const status = (state, message, extra = {}) => {
    // Beta/preview cannot sell Creator yet, so those builds unlock Creator
    // fully (exports + trained voices) instead of nagging with a dead Activate path.
    const paid = ['active', 'offline', 'beta', 'preview'].includes(state);
    const entitlements = entitlementsFor(paid);
    return { state, message, ...extra, canExport: true, tier: paid ? 'creator' : 'free',
      entitlements, purchasesAvailable: configured(config) };
  };
  const required = () => status('required', 'Free includes exports through 1080p and instant voice cloning. Activate Creator for higher resolutions and professional voice cloning.');
  function matches(data, allowInactive = false) {
    const key = data?.license_key;
    const expiry = key?.expires_at == null ? Infinity : Date.parse(key.expires_at);
    return data?.meta?.store_id === config.storeId && data?.meta?.product_id === config.productId
      && config.variantIds.includes(data?.meta?.variant_id)
      && (key?.status === 'active' || (allowInactive && key?.status === 'inactive'))
      && expiry > now();
  }
  async function request(action, values) {
    let response;
    try {
      response = await fetchImpl(`https://api.lemonsqueezy.com/v1/licenses/${action}`, {
        method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(values), signal: AbortSignal.timeout(10000), redirect: 'error',
      });
    } catch { throw new Error('License service unavailable.'); }
    if (response.status === 429 || response.status >= 500) throw new Error('License service temporarily unavailable.');
    let data;
    try { data = await response.json(); } catch { throw new Error('License service returned an unreadable response.'); }
    return { data, ok: response.ok };
  }
  async function refresh(force = false) {
    if (config.mode === 'preview') return status('preview', 'Internal preview: Creator features unlocked. Store purchases are not enabled.');
    if (config.mode === 'beta') return status('beta', 'CueTwin is free for the whole beta: every feature is unlocked, with no trial or time limit.');
    if (!configured(config)) return status('error', 'Free features are available. Creator activation is unavailable because this build is missing its store configuration.');
    const record = await read();
    if (!record || record.fingerprint !== fingerprint) return required();
    const current = now();
    if (![record.verifiedAt, record.lastSeen].every(Number.isFinite) || current + 300000 < record.lastSeen) {
      return status('required', 'Check your computer clock, then refresh your license.');
    }
    const expired = record.expiresAt !== null && (!Number.isFinite(record.expiresAt) || record.expiresAt <= current);
    const age = current - record.verifiedAt;
    const extra = { keyHint: `****${record.key.slice(-4)}`, plan: record.plan };
    if (!force && !expired && !record.invalid && age >= 0 && age < DAY) {
      await write({ ...record, lastSeen: current });
      return status('active', 'Creator license active.', extra);
    }
    let result;
    try { result = await request('validate', { license_key: record.key, instance_id: record.instanceId }); }
    catch {
      const offlineDays = Math.min(7, Math.max(0, Number(config.offlineDays) || 0));
      if (!expired && !record.invalid && age >= 0 && age < offlineDays * DAY) {
        await write({ ...record, lastSeen: current });
        return status('offline', 'License service unavailable. Your verified offline access is active.', {
          ...extra, offlineUntil: new Date(Math.min(record.verifiedAt + offlineDays * DAY, record.expiresAt ?? Infinity)).toISOString(),
        });
      }
      return status('required', 'Connect to the internet and refresh your Creator license. Free exports through 1080p and instant voice cloning remain available.', extra);
    }
    if (!result.ok || !result.data.valid || !matches(result.data)
      || result.data.instance?.id !== record.instanceId) {
      // Retain the instance so renewals and device deactivation remain possible.
      await write({ ...record, invalid: true, lastSeen: current });
      return status('required', 'This license or device activation is no longer valid.', extra);
    }
    await write({ ...record, invalid: false, verifiedAt: current, lastSeen: current,
      expiresAt: result.data.license_key.expires_at == null ? null : Date.parse(result.data.license_key.expires_at) });
    return status('active', 'Creator license active.', extra);
  }
  async function activate(input) {
    if (!configured(config)) throw new Error('Creator purchases and activation are not enabled in this build. Free features remain available.');
    const key = typeof input === 'string' ? input.trim() : '';
    if (!key || key.length > 200 || /\s/.test(key)) throw new Error('Enter the license key from your receipt.');
    const previous = await read();
    if (previous?.key === key && previous.fingerprint === fingerprint) return refresh(true);
    if (previous) throw new Error('Deactivate this device before switching license keys.');
    // Reject keys from other products before consuming an activation slot.
    const check = await request('validate', { license_key: key });
    if (!check.ok || !check.data.valid || !matches(check.data, true)) throw new Error('This is not a valid CueTwin Creator license.');
    const result = await request('activate', { license_key: key, instance_name: `CueTwin Windows ${randomUUID().slice(0, 8)}` });
    if (!result.ok || !result.data.activated || !matches(result.data) || !result.data.instance?.id) {
      throw new Error('Activation failed. Check your license and device limit in the customer portal.');
    }
    const record = { key, instanceId: result.data.instance.id, fingerprint,
      verifiedAt: now(), lastSeen: now(), plan: String(result.data.meta.variant_name || 'Creator'),
      expiresAt: result.data.license_key.expires_at == null ? null : Date.parse(result.data.license_key.expires_at) };
    try { await write(record); }
    catch (error) {
      await request('deactivate', { license_key: key, instance_id: record.instanceId }).catch(() => {});
      throw error;
    }
    return refresh();
  }
  async function deactivate() {
    const record = await read();
    if (record) {
      const result = await request('deactivate', { license_key: record.key, instance_id: record.instanceId });
      if (!result.ok || !result.data.deactivated) throw new Error('Could not deactivate this device. Please try again when online.');
      await write(null);
    }
    return required();
  }
  const api = { getStatus: serial(async force => {
    try { return await refresh(force); }
    catch { return status('error', 'Could not read or refresh the Creator license. Free features remain available.'); }
  }), activate: serial(activate), deactivate: serial(deactivate) };
  api.getEntitlements = async () => (await api.getStatus()).entitlements;
  // Free operations never depend on the store, encrypted storage, or network.
  api.requireExport = async (payload = {}) => {
    if (isFreeExport(payload)) return entitlementsFor();
    const state = await api.getStatus();
    if (state.tier !== 'creator') throw new Error('Exports above 1080p require an active CueTwin Creator license. Choose 1080p or lower to export for free.');
    return state.entitlements;
  };
  api.requireProfessionalClone = async () => {
    const state = await api.getStatus();
    if (!state.entitlements.professionalVoiceCloning) throw new Error('Professional voice cloning requires an active CueTwin Creator license. Instant voice cloning is free.');
    return state.entitlements;
  };
  api.requireInstantClone = async () => entitlementsFor();
  api.requireAudioExport = async () => entitlementsFor();
  return api;
}
module.exports = { createLicenseService, configured, readCommerceConfig, entitlementsFor, exportSize, isFreeExport };
