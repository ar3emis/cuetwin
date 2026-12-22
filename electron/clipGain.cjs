/**
 * Audio fades and volume keys for the file renderer - the same curve as
 * src/edit/clipGain.ts clipEnvelopeGain, as an ffmpeg `volume` expression of
 * the clip's own clock. Payload fields are seconds: fadeInSeconds,
 * fadeOutSeconds, gainKeys [{ atSeconds, gain, ease }], and bodySeconds (the
 * clip's timeline length). `offsetSeconds` is how far into the audio chain the
 * clip's first frame sits (a transition handle in front of it).
 */
'use strict';

const { channelExpression, easeProgress } = require('./transformKeys.cjs');

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const fmt = (n) => Number(n).toFixed(6);

function gainPoints(clip) {
  return (Array.isArray(clip?.gainKeys) ? clip.gainKeys : [])
    .filter((k) => k && isNum(k.atSeconds) && isNum(k.gain))
    .map((k) => ({ at: k.atSeconds, v: Math.max(0, k.gain), ease: k.ease }))
    .sort((a, b) => a.at - b.at);
}

function fades(clip) {
  const d = Math.max(0, Number(clip?.bodySeconds) || 0);
  const f = (v) => (isNum(v) && v > 0 ? Math.min(v, d || v) : 0);
  return { d, fadeIn: f(clip?.fadeInSeconds), fadeOut: f(clip?.fadeOutSeconds) };
}

function hasEnvelope(clip) {
  const { fadeIn, fadeOut } = fades(clip);
  return fadeIn > 0 || fadeOut > 0 || gainPoints(clip).length > 0;
}

/** JS twin of the expression (tests; same arithmetic as the preview). */
function envelopeGainAt(clip, localSeconds, { skipIn = false, skipOut = false } = {}) {
  const { d, fadeIn, fadeOut } = fades(clip);
  let g = 1;
  if (fadeIn > 0 && !skipIn) g *= Math.max(0, Math.min(1, localSeconds / fadeIn));
  if (fadeOut > 0 && !skipOut) g *= Math.max(0, Math.min(1, (d - localSeconds) / fadeOut));
  const pts = gainPoints(clip);
  if (pts.length) {
    const at = Math.max(0, Math.min(d, localSeconds));
    let v = pts[pts.length - 1].v;
    if (at <= pts[0].at) v = pts[0].v;
    else if (at < pts[pts.length - 1].at) {
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i], b = pts[i + 1];
        if (at >= a.at && at <= b.at) { v = a.v + (b.v - a.v) * easeProgress(a.ease, (at - a.at) / (b.at - a.at || 1)); break; }
      }
    }
    g *= v;
  }
  return g;
}

/**
 * `volume=...:eval=frame` filter for the clip's envelope, or null when it has
 * none. Edges a transition owns (skipIn / skipOut) keep the transition curve.
 */
function envelopeFilter(clip, { offsetSeconds = 0, skipIn = false, skipOut = false } = {}) {
  if (!hasEnvelope(clip)) return null;
  const { d, fadeIn, fadeOut } = fades(clip);
  const L = offsetSeconds ? `(t-${fmt(offsetSeconds)})` : 't';
  const terms = [];
  if (fadeIn > 0 && !skipIn) terms.push(`clip(${L}/${fmt(fadeIn)},0,1)`);
  if (fadeOut > 0 && !skipOut) terms.push(`clip((${fmt(d)}-${L})/${fmt(fadeOut)},0,1)`);
  const pts = gainPoints(clip);
  if (pts.length) {
    const constant = pts.every((p) => Math.abs(p.v - pts[0].v) < 1e-9);
    terms.push(constant ? fmt(pts[0].v) : `(${channelExpression({ points: pts }, `clip(${L},0,${fmt(d)})`)})`);
  }
  if (!terms.length) return null;
  return `volume=volume='${terms.join('*')}':eval=frame`;
}

module.exports = { envelopeFilter, envelopeGainAt, hasEnvelope };
