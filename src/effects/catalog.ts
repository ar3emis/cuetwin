/**
 * Filters and video effects - the Filters and VFX tabs.
 *
 * The preview draws a clip with CSS inside Remotion; the export renders it
 * with ffmpeg. An effect that only existed on one side would look right while
 * editing and then vanish (or change) in the finished file, so every entry
 * here is built from a small set of primitive stages, and each stage knows
 * both of its renderings:
 *
 *   colour stages   CSS filter functions   <->  colorchannelmixer / lutrgb,
 *                   using the matrices the Filter Effects spec defines for
 *                   saturate/hue-rotate/sepia/grayscale, so the numbers match
 *   blur, sharpen,  SVG filters            <->  gblur, convolution,
 *   colour split                                 rgbashift
 *   mirror / flip   CSS transform          <->  hflip / vflip
 *   tint, vignette, overlays drawn above   <->  lutrgb, vignette, noise,
 *   grain, bars     the picture                  drawbox
 *
 * Both renderers apply the stages in the same order: everything that works on
 * the picture element first (in list order, flips last), then the overlays in
 * list order. Pixel-sized parameters are fractions of the picture width, so a
 * blur looks the same in a 960px preview and a 4K export.
 */
import type { ClipEffect, TimelineClip } from '../types';

export type EffectKind = 'filter' | 'vfx';

type Rgb = [number, number, number];

/** One primitive both renderers can draw. Every strength is at amount = 1. */
export type Stage =
  | { op: 'brightness'; v: number }
  | { op: 'contrast'; v: number }
  | { op: 'saturate'; v: number }
  | { op: 'hue'; deg: number }
  | { op: 'sepia'; v: number }
  | { op: 'grayscale'; v: number }
  | { op: 'invert'; v: number }
  /** Gaussian blur; `w` is the standard deviation as a fraction of picture width. */
  | { op: 'blur'; w: number }
  /** 3x3 sharpen; `k` is the neighbour weight. */
  | { op: 'sharpen'; k: number }
  /** Red left, blue right, `w` as a fraction of picture width. */
  | { op: 'split'; w: number }
  | { op: 'mirror' }
  | { op: 'flip' }
  /** Flat colour laid over the picture at `alpha`. */
  | { op: 'tint'; color: Rgb; alpha: number }
  /** ffmpeg's vignette curve: angle in radians, darkness cos(angle*d)^4. */
  | { op: 'vignette'; angle: number }
  /** Film grain, ffmpeg `noise` strength (0-100). */
  | { op: 'grain'; strength: number }
  /** Letterbox bars, each this fraction of the picture height. */
  | { op: 'bars'; h: number };

export interface EffectSpec {
  id: string;
  kind: EffectKind;
  label: string;
  describe: string;
  stages: Stage[];
  /** Strength the tile applies when dropped; the Properties slider starts here. */
  defaultAmount: number;
  /** On/off effects (mirror) have no strength slider. */
  toggle?: boolean;
}

const f = (id: string, label: string, describe: string, stages: Stage[]): EffectSpec =>
  ({ id, kind: 'filter', label, describe, stages, defaultAmount: 1 });
const v = (id: string, label: string, describe: string, stages: Stage[], defaultAmount = 0.6, toggle = false): EffectSpec =>
  ({ id, kind: 'vfx', label, describe, stages, defaultAmount, toggle });

/** Colour looks. One per clip - a new filter replaces the old one. */
export const FILTERS: EffectSpec[] = [
  f('vivid', 'Vivid', 'Richer colour and a little more punch.', [
    { op: 'saturate', v: 1.4 }, { op: 'contrast', v: 1.1 }]),
  f('warm', 'Warm', 'Golden, sunlit skin tones.', [
    { op: 'sepia', v: 0.18 }, { op: 'saturate', v: 1.15 }, { op: 'tint', color: [255, 150, 60], alpha: 0.08 }]),
  f('cool', 'Cool', 'Crisp blue daylight.', [
    { op: 'saturate', v: 0.95 }, { op: 'contrast', v: 1.05 }, { op: 'tint', color: [60, 140, 255], alpha: 0.09 }]),
  f('bw', 'Black & White', 'Neutral monochrome.', [
    { op: 'grayscale', v: 1 }, { op: 'contrast', v: 1.1 }]),
  f('noir', 'Noir', 'Hard, dark monochrome.', [
    { op: 'grayscale', v: 1 }, { op: 'contrast', v: 1.45 }, { op: 'brightness', v: 0.88 }]),
  f('sepia', 'Sepia', 'Old photograph brown.', [
    { op: 'sepia', v: 0.85 }, { op: 'contrast', v: 1.05 }]),
  f('vintage', 'Vintage', 'Faded, warm, low contrast.', [
    { op: 'sepia', v: 0.35 }, { op: 'contrast', v: 0.88 }, { op: 'saturate', v: 0.85 },
    { op: 'brightness', v: 1.06 }, { op: 'tint', color: [255, 200, 140], alpha: 0.08 }]),
  f('matte', 'Matte', 'Lifted blacks, soft colour.', [
    { op: 'contrast', v: 0.8 }, { op: 'brightness', v: 1.08 }, { op: 'saturate', v: 0.85 }]),
  f('cinematic', 'Cinematic', 'Contrasty with a teal cast.', [
    { op: 'contrast', v: 1.18 }, { op: 'saturate', v: 1.1 }, { op: 'hue', deg: -6 },
    { op: 'tint', color: [0, 128, 128], alpha: 0.07 }]),
  f('dramatic', 'Dramatic', 'Deep shadows, muted colour.', [
    { op: 'contrast', v: 1.35 }, { op: 'saturate', v: 0.8 }, { op: 'brightness', v: 0.94 }]),
  f('bright', 'Bright', 'Lift a dim recording.', [
    { op: 'brightness', v: 1.18 }, { op: 'contrast', v: 1.04 }]),
  f('moody', 'Moody', 'Dark and blue.', [
    { op: 'brightness', v: 0.86 }, { op: 'saturate', v: 0.7 }, { op: 'contrast', v: 1.12 },
    { op: 'tint', color: [30, 60, 120], alpha: 0.1 }]),
  f('golden', 'Golden Hour', 'Late-afternoon glow.', [
    { op: 'sepia', v: 0.22 }, { op: 'saturate', v: 1.3 }, { op: 'hue', deg: -8 },
    { op: 'brightness', v: 1.05 }, { op: 'tint', color: [255, 170, 60], alpha: 0.1 }]),
  f('invert', 'Invert', 'Photographic negative.', [{ op: 'invert', v: 1 }]),
];

/** Video effects. Several can sit on one clip; each appears once. */
export const VFX: EffectSpec[] = [
  v('blur', 'Blur', 'Soft Gaussian blur - a background plate or a censor.', [{ op: 'blur', w: 0.012 }], 0.5),
  v('sharpen', 'Sharpen', 'Crisper edges on soft footage.', [{ op: 'sharpen', k: 1 }], 0.5),
  v('vignette', 'Vignette', 'Darken the corners to pull focus in.', [{ op: 'vignette', angle: Math.PI * 0.45 }], 0.6),
  v('grain', 'Film Grain', 'Moving film grain.', [{ op: 'grain', strength: 30 }], 0.5),
  v('split', 'Colour Split', 'Red and blue channels pulled apart.', [{ op: 'split', w: 0.006 }], 0.5),
  v('bars', 'Cinema Bars', 'Letterbox bars top and bottom.', [{ op: 'bars', h: 0.14 }], 0.7),
  v('oldfilm', 'Old Film', 'Sepia, grain and a heavy vignette.', [
    { op: 'sepia', v: 0.7 }, { op: 'contrast', v: 0.92 },
    { op: 'vignette', angle: Math.PI * 0.4 }, { op: 'grain', strength: 22 }], 0.8),
  v('dreamy', 'Dreamy', 'Soft focus, lifted and warm.', [
    { op: 'blur', w: 0.003 }, { op: 'brightness', v: 1.08 }, { op: 'saturate', v: 1.1 },
    { op: 'tint', color: [255, 220, 240], alpha: 0.1 }], 0.7),
  v('mirror', 'Mirror', 'Flip left to right.', [{ op: 'mirror' }], 1, true),
  v('flip', 'Flip Vertical', 'Turn the picture upside down.', [{ op: 'flip' }], 1, true),
];

const ALL = [...FILTERS, ...VFX];
const BY_ID = new Map(ALL.map((spec) => [spec.id, spec]));

export function effectSpec(id: string | undefined): EffectSpec | undefined {
  return id ? BY_ID.get(id) : undefined;
}

const clamp01 = (n: number) => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0);

/** Effects that exist in this build, in order, strengths clamped. */
export function clipEffects(clip: Pick<TimelineClip, 'effects'>): Array<ClipEffect & { spec: EffectSpec }> {
  const out: Array<ClipEffect & { spec: EffectSpec }> = [];
  for (const e of clip.effects || []) {
    const spec = effectSpec(e?.id);
    if (!spec) continue;
    out.push({ id: spec.id, amount: spec.toggle ? 1 : clamp01(e.amount), spec });
  }
  return out;
}

/**
 * Apply one tile to a clip's list. A filter replaces any filter already there
 * (a clip has one colour look) and goes first; a video effect is added once
 * and keeps its place if it is already on.
 */
export function withEffect(list: ClipEffect[] | undefined, id: string, amount?: number): ClipEffect[] {
  const spec = effectSpec(id);
  if (!spec) return list ? [...list] : [];
  const strength = spec.toggle ? 1 : clamp01(amount ?? spec.defaultAmount);
  const current = (list || []).filter((e) => effectSpec(e.id));
  if (spec.kind === 'filter') {
    return [{ id, amount: strength }, ...current.filter((e) => effectSpec(e.id)?.kind !== 'filter')];
  }
  if (current.some((e) => e.id === id)) return current.map((e) => (e.id === id ? { id, amount: strength } : e));
  return [...current, { id, amount: strength }];
}

// ---------------------------------------------------------------------------
// Stage scaling: amount 0 is always "no change", amount 1 the catalog value.
// ---------------------------------------------------------------------------

const lerp = (from: number, to: number, t: number) => from + (to - from) * t;

/** The clip's stages at their chosen strengths, in render order. */
export function resolvedStages(clip: Pick<TimelineClip, 'effects'>): Stage[] {
  const out: Stage[] = [];
  for (const { spec, amount } of clipEffects(clip)) {
    if (amount <= 0) continue;
    for (const s of spec.stages) {
      switch (s.op) {
        case 'brightness': case 'contrast': case 'saturate':
          out.push({ ...s, v: lerp(1, s.v, amount) }); break;
        case 'sepia': case 'grayscale': case 'invert':
          out.push({ ...s, v: s.v * amount }); break;
        case 'hue': out.push({ ...s, deg: s.deg * amount }); break;
        case 'blur': case 'split': out.push({ ...s, w: s.w * amount }); break;
        case 'sharpen': out.push({ ...s, k: s.k * amount }); break;
        case 'tint': out.push({ ...s, alpha: s.alpha * amount }); break;
        case 'vignette': out.push({ ...s, angle: s.angle * amount }); break;
        case 'grain': out.push({ ...s, strength: s.strength * amount }); break;
        case 'bars': out.push({ ...s, h: s.h * amount }); break;
        default: out.push(s);
      }
    }
  }
  return out;
}

const ELEMENT_OPS = new Set<Stage['op']>(['brightness', 'contrast', 'saturate', 'hue', 'sepia', 'grayscale', 'invert', 'blur', 'sharpen', 'split']);
const OVERLAY_OPS = new Set<Stage['op']>(['tint', 'vignette', 'grain', 'bars']);

/** The render order both renderers follow: element stages, flips, then overlays. */
export function orderedStages(stages: Stage[]): Stage[] {
  return [
    ...stages.filter((s) => ELEMENT_OPS.has(s.op)),
    ...stages.filter((s) => s.op === 'mirror' || s.op === 'flip'),
    ...stages.filter((s) => OVERLAY_OPS.has(s.op)),
  ];
}

// ---------------------------------------------------------------------------
// Colour matrices (Filter Effects Module Level 1, section 13).
// ---------------------------------------------------------------------------

type M3 = [number, number, number, number, number, number, number, number, number];

export function colourMatrix(s: Stage): M3 | null {
  if (s.op === 'saturate') {
    const k = s.v;
    return [0.213 + 0.787 * k, 0.715 - 0.715 * k, 0.072 - 0.072 * k,
      0.213 - 0.213 * k, 0.715 + 0.285 * k, 0.072 - 0.072 * k,
      0.213 - 0.213 * k, 0.715 - 0.715 * k, 0.072 + 0.928 * k];
  }
  if (s.op === 'hue') {
    const a = (s.deg * Math.PI) / 180;
    const c = Math.cos(a);
    const n = Math.sin(a);
    return [0.213 + c * 0.787 - n * 0.213, 0.715 - c * 0.715 - n * 0.715, 0.072 - c * 0.072 + n * 0.928,
      0.213 - c * 0.213 + n * 0.143, 0.715 + c * 0.285 + n * 0.14, 0.072 - c * 0.072 - n * 0.283,
      0.213 - c * 0.213 - n * 0.787, 0.715 - c * 0.715 + n * 0.715, 0.072 + c * 0.928 + n * 0.072];
  }
  if (s.op === 'sepia') {
    const k = 1 - clamp01(s.v);
    return [0.393 + 0.607 * k, 0.769 - 0.769 * k, 0.189 - 0.189 * k,
      0.349 - 0.349 * k, 0.686 + 0.314 * k, 0.168 - 0.168 * k,
      0.272 - 0.272 * k, 0.534 - 0.534 * k, 0.131 + 0.869 * k];
  }
  if (s.op === 'grayscale') {
    const k = 1 - clamp01(s.v);
    return [0.2126 + 0.7874 * k, 0.7152 - 0.7152 * k, 0.0722 - 0.0722 * k,
      0.2126 - 0.2126 * k, 0.7152 + 0.2848 * k, 0.0722 - 0.0722 * k,
      0.2126 - 0.2126 * k, 0.7152 - 0.7152 * k, 0.0722 + 0.9278 * k];
  }
  return null;
}

/** ffmpeg's vignette darkness at a normalised distance from the centre. */
export function vignetteFactor(angle: number, distance: number): number {
  if (distance > 1) return 0;
  const c = Math.cos(angle * distance);
  return c * c * (c * c);
}

// ---------------------------------------------------------------------------
// Export: ffmpeg filters. `{W:k}` is k times the picture width in pixels and
// `{Wi:k}` the same rounded to a whole pixel; render.cjs fills them in once
// it knows how big the picture is after framing.
// ---------------------------------------------------------------------------

const n6 = (x: number) => (Math.abs(x) < 1e-9 ? '0' : x.toFixed(6));

/** Sharpen weight in hundredths - the resolution ffmpeg's integer kernel has. */
const sharpenSteps = (k: number) => Math.max(0, Math.round(k * 100));

function lutAll(expr: (channel: 0 | 1 | 2) => string): string {
  return `lutrgb=r=${expr(0)}:g=${expr(1)}:b=${expr(2)}`;
}

function ffmpegStage(s: Stage, alpha: boolean): string[] {
  const rgb = alpha ? 'gbrap' : 'gbrp';
  switch (s.op) {
    case 'brightness': return [lutAll(() => `val*${n6(s.v)}`)];
    case 'contrast': return [lutAll(() => `(val-127.5)*${n6(s.v)}+127.5`)];
    case 'invert': return [lutAll(() => `val*${n6(1 - 2 * clamp01(s.v))}+${n6(255 * clamp01(s.v))}`)];
    case 'saturate': case 'hue': case 'sepia': case 'grayscale': {
      const m = colourMatrix(s)!;
      return [`colorchannelmixer=rr=${n6(m[0])}:rg=${n6(m[1])}:rb=${n6(m[2])}` +
        `:gr=${n6(m[3])}:gg=${n6(m[4])}:gb=${n6(m[5])}:br=${n6(m[6])}:bg=${n6(m[7])}:bb=${n6(m[8])}`];
    }
    // steps=6: gblur's default single pass is a rough Gaussian; six passes land
    // within a level of the browser's true one (measured against the preview).
    case 'blur': return s.w > 0 ? [`gblur=sigma={W:${n6(s.w)}}:steps=6`] : [];
    case 'sharpen': {
      // ffmpeg's convolution takes whole numbers only - a fractional kernel is
      // silently truncated - so the kernel is scaled by 100 and divided back.
      const k = sharpenSteps(s.k);
      if (k <= 0) return [];
      const matrix = `0 -${k} 0 -${k} ${100 + 4 * k} -${k} 0 -${k} 0`;
      return [`format=${rgb}`, `convolution=0m=${matrix}:1m=${matrix}:2m=${matrix}:0rdiv=0.01:1rdiv=0.01:2rdiv=0.01`];
    }
    case 'split': return s.w > 0 ? [`rgbashift=rh=-{Wi:${n6(s.w)}}:bh={Wi:${n6(s.w)}}`] : [];
    case 'mirror': return ['hflip'];
    case 'flip': return ['vflip'];
    case 'tint': {
      const a = clamp01(s.alpha);
      return a > 0 ? [lutAll((c) => `val*${n6(1 - a)}+${n6(s.color[c] * a)}`)] : [];
    }
    case 'vignette': return s.angle > 0 ? [`vignette=angle=${n6(Math.min(Math.PI / 2, s.angle))}:dither=0`] : [];
    case 'grain': return s.strength >= 1 ? [`noise=alls=${Math.round(Math.min(100, s.strength))}:allf=t+u`] : [];
    case 'bars': {
      const h = Math.min(0.45, Math.max(0, s.h));
      return h > 0 ? [
        `drawbox=x=0:y=0:w=iw:h=ih*${n6(h)}:color=black:t=fill`,
        `drawbox=x=0:y=ih-ih*${n6(h)}:w=iw:h=ih*${n6(h)}:color=black:t=fill`,
      ] : [];
    }
    default: return [];
  }
}

/**
 * The export's filter chain for a clip, empty when it has no effects. `alpha`
 * keeps transparency for stills laid over footage.
 */
export function exportEffectFilters(clip: Pick<TimelineClip, 'effects'>, opts: { alpha?: boolean } = {}): string[] {
  return orderedStages(resolvedStages(clip)).flatMap((s) => ffmpegStage(s, !!opts.alpha));
}

// ---------------------------------------------------------------------------
// Preview: CSS. `widthPx` is the width of the layer the picture fills.
// ---------------------------------------------------------------------------

export interface SvgPrimitive {
  tag: string;
  attrs: Record<string, string | number>;
  children?: SvgPrimitive[];
}

export interface SvgFilterDef {
  id: string;
  /** Inner primitives for a <filter> element. */
  primitives: SvgPrimitive[];
}

export interface OverlayDef {
  key: string;
  style: Record<string, string | number>;
  /** Grain needs a fresh noise offset every frame. */
  grain?: boolean;
}

export interface PreviewLook {
  /** CSS `filter` for the picture element, or undefined. */
  filter?: string;
  /** CSS `transform` for mirror/flip, or undefined. */
  transform?: string;
  svgFilters: SvgFilterDef[];
  overlays: OverlayDef[];
}

const EMPTY_LOOK: PreviewLook = { svgFilters: [], overlays: [] };

function vignetteGradient(angle: number): string {
  const steps = 16;
  const stops: string[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const dark = 1 - vignetteFactor(angle, t);
    stops.push(`rgba(0,0,0,${dark.toFixed(4)}) ${(t * 100).toFixed(2)}%`);
  }
  return `radial-gradient(circle farthest-corner at 50% 50%, ${stops.join(', ')})`;
}

/** Everything the preview needs to draw a clip's effects. `idBase` must be unique per clip. */
export function previewLook(clip: Pick<TimelineClip, 'effects'>, widthPx: number, idBase: string): PreviewLook {
  const stages = orderedStages(resolvedStages(clip));
  if (!stages.length) return EMPTY_LOOK;
  const safeId = idBase.replace(/[^A-Za-z0-9_-]/g, '_');
  const filters: string[] = [];
  const transforms: string[] = [];
  const svgFilters: SvgFilterDef[] = [];
  const overlays: OverlayDef[] = [];
  stages.forEach((s, i) => {
    switch (s.op) {
      case 'brightness': filters.push(`brightness(${n6(s.v)})`); break;
      case 'contrast': filters.push(`contrast(${n6(s.v)})`); break;
      case 'saturate': filters.push(`saturate(${n6(s.v)})`); break;
      case 'hue': filters.push(`hue-rotate(${n6(s.deg)}deg)`); break;
      case 'sepia': filters.push(`sepia(${n6(clamp01(s.v))})`); break;
      case 'grayscale': filters.push(`grayscale(${n6(clamp01(s.v))})`); break;
      case 'invert': filters.push(`invert(${n6(clamp01(s.v))})`); break;
      case 'blur': {
        if (s.w <= 0) break;
        // Plain CSS blur() fades the edges into the black behind the clip;
        // ffmpeg's gblur repeats them. Re-opaquing after the blur matches it.
        const id = `${safeId}-fx${i}`;
        svgFilters.push({ id, primitives: [
          { tag: 'feGaussianBlur', attrs: { in: 'SourceGraphic', stdDeviation: n6(s.w * widthPx), result: 'b' } },
          { tag: 'feComponentTransfer', attrs: { in: 'b' }, children: [
            { tag: 'feFuncA', attrs: { type: 'table', tableValues: '1 1' } },
          ] },
        ] });
        filters.push(`url(#${id})`);
        break;
      }
      case 'sharpen': {
        // Same hundredths as the export's integer kernel, so both are identical.
        const steps = sharpenSteps(s.k);
        if (steps <= 0) break;
        const id = `${safeId}-fx${i}`;
        svgFilters.push({ id, primitives: [{ tag: 'feConvolveMatrix', attrs: {
          order: 3, kernelMatrix: `0 -${steps} 0 -${steps} ${100 + 4 * steps} -${steps} 0 -${steps} 0`,
          divisor: 100, preserveAlpha: 'true', edgeMode: 'duplicate',
        } }] });
        filters.push(`url(#${id})`);
        break;
      }
      case 'split': {
        const dx = s.w * widthPx;
        if (dx <= 0) break;
        const id = `${safeId}-fx${i}`;
        svgFilters.push({ id, primitives: [
          { tag: 'feColorMatrix', attrs: { in: 'SourceGraphic', type: 'matrix', values: '1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0', result: 'r' } },
          { tag: 'feOffset', attrs: { in: 'r', dx: n6(-dx), dy: 0, result: 'r2' } },
          { tag: 'feColorMatrix', attrs: { in: 'SourceGraphic', type: 'matrix', values: '0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0', result: 'g' } },
          { tag: 'feColorMatrix', attrs: { in: 'SourceGraphic', type: 'matrix', values: '0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0', result: 'bl' } },
          { tag: 'feOffset', attrs: { in: 'bl', dx: n6(dx), dy: 0, result: 'b2' } },
          { tag: 'feBlend', attrs: { in: 'r2', in2: 'g', mode: 'screen', result: 'rg' } },
          { tag: 'feBlend', attrs: { in: 'rg', in2: 'b2', mode: 'screen' } },
        ] });
        filters.push(`url(#${id})`);
        break;
      }
      case 'mirror': transforms.push('scaleX(-1)'); break;
      case 'flip': transforms.push('scaleY(-1)'); break;
      case 'tint': {
        const a = clamp01(s.alpha);
        if (a > 0) overlays.push({ key: `tint${i}`, style: { background: `rgba(${s.color.join(',')},${n6(a)})` } });
        break;
      }
      case 'vignette':
        if (s.angle > 0) overlays.push({ key: `vig${i}`, style: { background: vignetteGradient(Math.min(Math.PI / 2, s.angle)) } });
        break;
      case 'grain':
        if (s.strength >= 1) overlays.push({ key: `grain${i}`, grain: true, style: { opacity: n6(Math.min(1, s.strength / 100) * 1.6) } });
        break;
      case 'bars': {
        const h = Math.min(0.45, Math.max(0, s.h));
        if (h > 0) {
          const pct = `${n6(h * 100)}%`;
          overlays.push({ key: `bars${i}`, style: {
            background: `linear-gradient(180deg, #000 0, #000 ${pct}, transparent ${pct}, transparent calc(100% - ${pct}), #000 calc(100% - ${pct}), #000 100%)`,
          } });
        }
        break;
      }
      default: break;
    }
  });
  return {
    filter: filters.length ? filters.join(' ') : undefined,
    transform: transforms.length ? transforms.join(' ') : undefined,
    svgFilters,
    overlays,
  };
}

// ---------------------------------------------------------------------------
// Copy effects / Paste effects.
// ---------------------------------------------------------------------------

/**
 * What "Copy effects" carries: how the picture looks and where it sits - never
 * how long it runs, how fast or how loud. A new visual property belongs here
 * so it copies too.
 */
export const EFFECT_PROPERTY_KEYS = [
  'scale', 'posX', 'posY', 'rotation', 'opacity', 'cropL', 'cropR', 'cropT', 'cropB', 'keyframes', 'effects', 'mask',
] as const;
export type EffectPropertyKey = (typeof EFFECT_PROPERTY_KEYS)[number];
const STYLE_ONLY_KEYS = new Set<string>(['rotation', 'opacity', 'cropL', 'cropR', 'cropT', 'cropB']);
export type CopiedEffects = Partial<Pick<TimelineClip, EffectPropertyKey>>;

/** Kinds whose picture a filter or video effect can change. */
export function takesEffects(clip: Pick<TimelineClip, 'kind'>): boolean {
  return clip.kind === 'video' || clip.kind === 'image' || clip.kind === 'compound';
}

/** Kinds that have a transform at all. */
function takesTransform(clip: Pick<TimelineClip, 'kind'>): boolean {
  return clip.kind !== 'audio';
}

export function copyEffectsFrom(clip: TimelineClip): CopiedEffects {
  const out: CopiedEffects = {};
  for (const key of EFFECT_PROPERTY_KEYS) {
    const value = clip[key];
    if (value === undefined) continue;
    (out as Record<string, unknown>)[key] = Array.isArray(value)
      ? value.map((item) => ({ ...item }))
      : value && typeof value === 'object' ? { ...value } : value;
  }
  return out;
}

/**
 * Lay copied effects onto a clip. Whatever the source did not have is cleared
 * on the target, so pasting from an untouched clip resets it. Keyframes past
 * the target's end are dropped rather than left hanging off it.
 */
export function pasteEffectsOnto(clip: TimelineClip, copied: CopiedEffects): TimelineClip {
  if (!takesTransform(clip)) return clip;
  const next: Record<string, unknown> = { ...clip };
  for (const key of EFFECT_PROPERTY_KEYS) {
    if ((key === 'effects' || key === 'mask') && !takesEffects(clip)) continue;
    // Rotation, opacity and crop are picture-only (text and compounds skip them).
    if (STYLE_ONLY_KEYS.has(key) && clip.kind !== 'video' && clip.kind !== 'image') continue;
    const value = copied[key];
    if (value === undefined) {
      delete next[key];
      continue;
    }
    if (key === 'keyframes') {
      const keys = (value as NonNullable<TimelineClip['keyframes']>)
        .filter((k) => k.at < clip.durationFrames)
        .map((k) => ({ ...k }));
      if (keys.length) next.keyframes = keys;
      else delete next.keyframes;
      continue;
    }
    next[key] = Array.isArray(value)
      ? value.map((item) => ({ ...item }))
      : value && typeof value === 'object' ? { ...value } : value;
  }
  return next as unknown as TimelineClip;
}
