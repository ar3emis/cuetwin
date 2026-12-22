/**
 * Transform keyframes (scale / posX / posY) for the file renderer.
 *
 * Mirrors src/edit/transformKeyframes.ts sampleTransformAt exactly: each
 * channel uses only the keys that carry it; before the first key and after
 * the last the value holds; between keys it follows the earlier key's `ease`
 * curve (linear when absent, see easeProgress); a channel with no
 * keys uses the clip's static field. Keys are clip-local frames (0 = the
 * clip's first frame on the timeline), so speed and trim do not move them.
 *
 * The renderer turns an animated channel into a per-frame ffmpeg expression
 * of the local frame number, so the export follows the same curve the preview
 * draws instead of freezing at the static value.
 */
'use strict';

const PROPS = ['scale', 'posX', 'posY', 'rotation', 'opacity', 'cropL', 'cropR', 'cropT', 'cropB'];
const DEFAULTS = { scale: 1, posX: 0, posY: 0, rotation: 0, opacity: 1, cropL: 0, cropR: 0, cropT: 0, cropB: 0 };
/** Channels that change how much of the picture covers the frame (drawn by styleFilters). */
const STYLE_PROPS = ['rotation', 'opacity', 'cropL', 'cropR', 'cropT', 'cropB'];
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const EASES = new Set(['linear', 'in', 'out', 'in-out']);

/** Same closed forms as src/edit/easing.ts easeProgress. */
function easeProgress(kind, u) {
  const t = u <= 0 ? 0 : u >= 1 ? 1 : u;
  switch (kind) {
    case 'in': return t * t * t;
    case 'out': return 1 - Math.pow(1 - t, 3);
    case 'in-out': return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
    default: return t;
  }
}

/** ffmpeg expression of easeProgress for a progress expression U (0..1 inside the span). */
function easeExpression(kind, U) {
  switch (kind) {
    case 'in': return `pow(${U},3)`;
    case 'out': return `(1-pow(1-${U},3))`;
    case 'in-out': return `if(lt(${U},0.5),4*pow(${U},3),1-pow(-2*${U}+2,3)/2)`;
    default: return U;
  }
}

/** Keys converted from timeline frames to export frames (ratio = exportFps / timelineFps). */
function keysToExport(keys, ratio = 1) {
  if (!Array.isArray(keys) || !keys.length) return undefined;
  const k = isNum(ratio) && ratio > 0 ? ratio : 1;
  const out = keys
    .filter((key) => key && isNum(Number(key.at)))
    .map((key) => {
      const next = { at: Number(key.at) * k };
      for (const p of PROPS) if (isNum(key[p])) next[p] = key[p];
      if (EASES.has(key.ease)) next.ease = key.ease;
      return next;
    });
  return out.length ? out : undefined;
}

/** One channel's points, in key order (a stable sort, like the preview's). */
function channelPoints(keys, prop) {
  if (!Array.isArray(keys)) return [];
  return keys
    .map((key, i) => ({ key, i }))
    .filter(({ key }) => key && isNum(Number(key.at)) && isNum(key[prop]))
    .sort((a, b) => Number(a.key.at) - Number(b.key.at) || a.i - b.i)
    .map(({ key }) => ({ at: Number(key.at), v: key[prop], ease: EASES.has(key.ease) ? key.ease : undefined }));
}

function baseValue(clip, prop) {
  return isNum(clip?.[prop]) ? clip[prop] : DEFAULTS[prop];
}

/** Same arithmetic as the preview's sampleProp. */
function sampleChannel(pts, at, fallback) {
  if (!pts.length) return fallback;
  if (at <= pts[0].at) return pts[0].v;
  if (at >= pts[pts.length - 1].at) return pts[pts.length - 1].v;
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    if (at >= a.at && at <= b.at) {
      const span = b.at - a.at || 1;
      return a.v + (b.v - a.v) * easeProgress(a.ease, (at - a.at) / span);
    }
  }
  return fallback;
}

function sampleTransform(clip, localFrame) {
  const at = Math.max(0, localFrame);
  const out = {};
  for (const p of PROPS) out[p] = sampleChannel(channelPoints(clip?.keyframes, p), at, baseValue(clip, p));
  return out;
}

const fmt = (n) => {
  const s = Number(n).toFixed(6);
  return s === '-0.000000' ? '0.000000' : s;
};

/**
 * Per-channel plan: `{ value }` when the channel is constant over the clip,
 * `{ points }` when it moves. A keyed channel whose keys all hold one value is
 * constant at that value (not at the static field - the preview ignores the
 * static field once a channel has keys).
 */
function transformPlan(clip) {
  const plan = {};
  let animated = false;
  for (const p of PROPS) {
    const pts = channelPoints(clip?.keyframes, p);
    if (!pts.length) plan[p] = { value: baseValue(clip, p) };
    else if (pts.every((pt) => Math.abs(pt.v - pts[0].v) < 1e-9)) plan[p] = { value: pts[0].v };
    else {
      plan[p] = { points: pts };
      animated = true;
    }
  }
  return { plan, animated };
}

/**
 * ffmpeg expression for one channel as a function of `x` (an expression that
 * evaluates to the clip-local frame). Piecewise linear, clamped at both ends,
 * with the same "first key wins on a zero-length span" rule as the preview.
 * The result contains commas, so callers wrap it in single quotes.
 */
function channelExpression(channel, x, mul = 1) {
  if (!channel.points) return fmt(channel.value * mul);
  const pts = channel.points;
  const X = `(${x})`;
  let expr = fmt(pts[pts.length - 1].v * mul);
  for (let i = pts.length - 2; i >= 0; i--) {
    const a = pts[i];
    const b = pts[i + 1];
    const span = b.at - a.at || 1;
    const u = `(${X}-${fmt(a.at)})/${fmt(span)}`;
    const seg = a.ease && a.ease !== 'linear'
      ? `${fmt(a.v * mul)}+${fmt((b.v - a.v) * mul)}*${easeExpression(a.ease, `(${u})`)}`
      : `${fmt(a.v * mul)}+${fmt((b.v - a.v) * mul)}*${u}`;
    expr = `if(lte(${X},${fmt(b.at)}),${seg},${expr})`;
  }
  // Same order as the preview: before/at the first key, then at/after the
  // last key (so stacked keys on the last frame resolve to the last one),
  // then the first span that contains the frame.
  const last = pts[pts.length - 1];
  return `if(lte(${X},${fmt(pts[0].at)}),${fmt(pts[0].v * mul)},if(gte(${X},${fmt(last.at)}),${fmt(last.v * mul)},${expr}))`;
}

/** True when rotation, opacity or crop is anything but the default somewhere in the clip. */
function planStyled(plan) {
  return STYLE_PROPS.some((p) => {
    const ch = plan[p];
    if (!ch) return false;
    if (ch.points) return true;
    return Math.abs(ch.value - DEFAULTS[p]) > 1e-6;
  });
}

const clampCrop = (v) => Math.min(0.45, Math.max(0, v));

/**
 * Filter chain (comma-joined, one input, one output) that draws rotation,
 * opacity and crop on a fitted picture, matching the preview's CSS on the
 * framing layer: `clip-path: inset(...)` (crop, in the frame box), `opacity`,
 * then `rotate()` about the centre. Scale and position are NOT applied here;
 * the caller scales the result about its centre and places it, which commutes
 * with the rotation because the scale is uniform.
 *
 * `localFor(v)` returns the clip-local export frame as an expression of the
 * named time variable (`t` for rotate, `T` for geq). The output is width x
 * height, or a D x D square (D = the frame diagonal) when the clip rotates, so
 * the corners are never cut off. Transparent outside the picture.
 */
function styleFilters(plan, localFor, width, height, { still = false } = {}) {
  const out = ['format=rgba'];
  // Stills are fitted inside the frame; crop fractions are of the frame box
  // (as in the preview), so centre the still on a transparent frame first.
  if (still) out.push(`pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black@0`);
  const cropKeys = ['cropL', 'cropR', 'cropT', 'cropB'];
  const cropMoves = cropKeys.some((p) => plan[p] && plan[p].points);
  const opacityMoves = !!(plan.opacity && plan.opacity.points);
  if (!cropMoves) {
    const v = (p) => clampCrop(plan[p] ? plan[p].value : 0);
    const l = Math.round(v('cropL') * width);
    const r = Math.round(v('cropR') * width);
    const t = Math.round(v('cropT') * height);
    const b = Math.round(v('cropB') * height);
    if (l || r || t || b) {
      const cw = Math.max(2, width - l - r);
      const ch = Math.max(2, height - t - b);
      out.push(`crop=${cw}:${ch}:${l}:${t}`, `pad=${width}:${height}:${l}:${t}:color=black@0`);
    }
  }
  if (cropMoves || opacityMoves) {
    const L = localFor('T');
    const terms = [];
    if (opacityMoves) terms.push(`clip(${channelExpression(plan.opacity, L)},0,1)`);
    else if (plan.opacity && plan.opacity.value < 1 - 1e-6) terms.push(fmt(Math.max(0, plan.opacity.value)));
    if (cropMoves) {
      const e = (p) => `clip(${channelExpression(plan[p] || { value: 0 }, L)},0,0.45)`;
      terms.push(`gte(X,W*${e('cropL')})*lt(X,W*(1-${e('cropR')}))*gte(Y,H*${e('cropT')})*lt(Y,H*(1-${e('cropB')}))`);
    }
    out.push(`geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='alpha(X,Y)*${terms.join('*')}'`);
  } else if (plan.opacity && plan.opacity.value < 1 - 1e-6) {
    out.push(`colorchannelmixer=aa=${fmt(Math.max(0, plan.opacity.value))}`);
  }
  const rot = plan.rotation;
  if (rot && (rot.points || Math.abs(rot.value) > 1e-6)) {
    const d = Math.ceil(Math.hypot(width, height) / 2) * 2 + 2;
    out.push(
      `pad=${d}:${d}:(ow-iw)/2:(oh-ih)/2:color=black@0`,
      `rotate=a='(${channelExpression(rot, localFor('t'))})*PI/180':c=none:ow=${d}:oh=${d}`,
    );
  }
  return out;
}

module.exports = {
  PROPS,
  STYLE_PROPS,
  DEFAULTS,
  planStyled,
  styleFilters,
  keysToExport,
  channelPoints,
  sampleChannel,
  sampleTransform,
  transformPlan,
  channelExpression,
  easeProgress,
  easeExpression,
};
