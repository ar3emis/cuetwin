'use strict';
/**
 * Editor (renderer) health for the main window.
 *
 * Why this exists (hang of 2026-09-25): with the PC at 100% CPU and the GPU
 * shared with Unreal, the editor renderer stalled for a few seconds. Main then
 * force-reloaded the page 8 s after Chromium's 'unresponsive' event. The
 * reload threw away the live editor, never finished booting on the starved
 * renderer, and left a window that looked fine but ignored input. Because
 * the update bell lives in that renderer, a staged update also "never came
 * through". Nothing was written to disk, so the cause had to be reconstructed.
 *
 * Policy now:
 *  - never auto-reload: a stall is only logged, and it may clear by itself;
 *  - after UNRESPONSIVE_PROMPT_MS unresponsive, or BOOT_STUCK_MS after a page
 *    load started without the editor reporting ready, main asks the user
 *    natively (it does not depend on the renderer): Keep waiting / Reload
 *    editor / Install update & restart (when one is staged);
 *  - a CRASHED renderer (not a stall) is reloaded at once, within a budget;
 *  - every transition is appended to <userData>/logs/app-health.log.
 */
const fs = require('fs');
const path = require('path');

const UNRESPONSIVE_PROMPT_MS = 20000;
const BOOT_STUCK_MS = 90000;
const HEALTH_LOG_MAX_BYTES = 1024 * 1024;

function createRendererHealth({
  now = () => Date.now(),
  unresponsivePromptMs = UNRESPONSIVE_PROMPT_MS,
  bootStuckMs = BOOT_STUCK_MS,
} = {}) {
  let unresponsiveSince = 0;
  let loadingSince = 0;
  let ready = false;
  let episode = 0;
  let promptedEpisode = -1;

  const newEpisode = () => { episode += 1; };
  const compute = () => {
    const t = now();
    if (unresponsiveSince && t - unresponsiveSince >= unresponsivePromptMs) {
      return { stuck: true, reason: 'unresponsive', forMs: t - unresponsiveSince };
    }
    if (!ready && loadingSince && t - loadingSince >= bootStuckMs) {
      return { stuck: true, reason: 'boot', forMs: t - loadingSince };
    }
    return { stuck: false, reason: '', forMs: 0 };
  };

  const api = {
    unresponsive() {
      if (!unresponsiveSince) { unresponsiveSince = now(); newEpisode(); }
    },
    responsive() {
      unresponsiveSince = 0;
      if (!loadingSince) newEpisode();
    },
    startLoading() {
      loadingSince = now();
      ready = false;
      newEpisode();
    },
    /** The editor mounted and can take IPC again (automation:ready). */
    ready() {
      ready = true;
      loadingSince = 0;
      if (!unresponsiveSince) newEpisode();
    },
    gone() {
      unresponsiveSince = 0;
      loadingSince = now();
      ready = false;
      newEpisode();
    },
    /**
     * @returns {{ stuck: boolean, reason: ''|'unresponsive'|'boot', forMs: number, shouldPrompt: boolean }}
     * shouldPrompt is true once per stuck episode; the caller shows the dialog.
     */
    evaluate() {
      const state = compute();
      const shouldPrompt = state.stuck && promptedEpisode !== episode;
      if (shouldPrompt) promptedEpisode = episode;
      return { ...state, shouldPrompt };
    },
    /** True while the editor cannot be expected to answer IPC (close request, update notice). */
    isStuck() {
      return compute().stuck;
    },
    /** Snooze: "Keep waiting" re-arms the prompt for the same episode after another full interval. */
    snooze() {
      const t = now();
      if (unresponsiveSince) unresponsiveSince = t;
      if (loadingSince) loadingSince = t;
      newEpisode();
    },
    isReady() { return ready; },
  };
  return api;
}

/**
 * A crashed renderer (render-process-gone) is not a stall: its page is already
 * lost, so waiting only leaves a black window (crashes of 2026-09-26 sat black
 * for 90 s, then asked). Reload it straight away, but at most `max` times per
 * `windowMs` so a page that crashes on boot falls back to the user prompt.
 */
function createCrashReloadBudget({ now = () => Date.now(), max = 3, windowMs = 10 * 60 * 1000 } = {}) {
  let stamps = [];
  return {
    /** @returns {boolean} true when an automatic reload may run now (and counts it). */
    take() {
      const t = now();
      stamps = stamps.filter(s => t - s < windowMs);
      if (stamps.length >= max) return false;
      stamps.push(t);
      return true;
    },
  };
}

/** Buttons for the native "editor is not responding" dialog. */
function stuckDialogButtons({ updateReady }) {
  const buttons = ['Keep waiting', 'Reload editor'];
  if (updateReady) buttons.push('Install update & restart');
  return buttons;
}

function stuckDialogMessage({ reason, forMs, updateTitle }) {
  const secs = Math.max(1, Math.round((forMs || 0) / 1000));
  const what = reason === 'boot'
    ? `The CueTwin editor has not finished loading after ${secs} s.`
    : `The CueTwin editor has not responded for ${secs} s.`;
  const tail = updateTitle ? `\n\nA CueTwin update is ready: ${updateTitle}.` : '';
  return {
    message: what,
    detail: 'This usually means the PC or GPU is very busy (for example a game engine or a large render). '
      + 'You can keep waiting, or reload the editor - your project reopens from its last autosave, '
      + `so edits from the last few seconds may be lost.${tail}`,
  };
}

function healthLogPath(userData) {
  return path.join(userData, 'logs', 'app-health.log');
}

/** Append one line; rotates to app-health.log.1 past 1 MB. Never throws. */
function appendHealthLog(userData, message, { now = () => new Date(), maxBytes = HEALTH_LOG_MAX_BYTES } = {}) {
  try {
    const file = healthLogPath(userData);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      if (fs.statSync(file).size > maxBytes) fs.renameSync(file, `${file}.1`);
    } catch { /* no log yet */ }
    fs.appendFileSync(file, `${now().toISOString()} ${String(message).replace(/[\r\n]+/g, ' ')}\n`);
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  UNRESPONSIVE_PROMPT_MS,
  BOOT_STUCK_MS,
  createRendererHealth,
  createCrashReloadBudget,
  stuckDialogButtons,
  stuckDialogMessage,
  appendHealthLog,
  healthLogPath,
};
