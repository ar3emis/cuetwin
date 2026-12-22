/**
 * Title styles for the Text tab.
 *
 * A style is only a look for a plain text clip - the words, size, colour and
 * timing stay ordinary clip fields the user can edit. Everything is sized in
 * `em`, so a style reads the same at any font size and canvas; the one
 * absolute number is the font size a new title starts with, which is a
 * fraction of the canvas height so it is as big in a 4K project as in 1080p.
 *
 * Titles export through the same Remotion component the preview uses (the
 * overlay pass renders it frame by frame), so a style needs no ffmpeg twin.
 * Fonts are ones Windows installs everywhere, with fallbacks for macOS.
 */
import type { CSSProperties } from 'react';
import type { TimelineClip } from '../types';

export interface TextLookStyle {
  /** The words. */
  text: CSSProperties;
  /** Optional box behind the words. */
  box?: CSSProperties;
}

export interface TextLookSpec {
  id: string;
  label: string;
  describe: string;
  /** What a new title says until edited. */
  sample: string;
  /** A word short enough to show whole on the tile. */
  tile: string;
  /** Font size of a new title as a fraction of canvas height. */
  sizeRatio: number;
  seconds: number;
  motion: NonNullable<TimelineClip['textMotion']>;
  /** Where a title added from the timeline sits (fractions of the canvas, like posX/posY). */
  posX?: number;
  posY?: number;
  color: string;
  accent: string;
  style: (color: string, accent: string) => TextLookStyle;
}

const SANS = '"Segoe UI", "Helvetica Neue", Arial, sans-serif';
const CONDENSED = 'Bahnschrift, "DIN Alternate", "Arial Narrow", sans-serif';
const IMPACT = 'Impact, "Haettenschweiler", "Arial Black", sans-serif';
const SERIF = 'Georgia, "Times New Roman", serif';
const MONO = 'Consolas, "SF Mono", Menlo, monospace';
const SCRIPT = '"Segoe Script", "Segoe Print", "Bradley Hand", cursive';

const soft = '0 0.06em 0.3em rgba(0,0,0,0.55)';

export const TEXT_LOOKS: TextLookSpec[] = [
  {
    id: 'title', label: 'Title', describe: 'Clean bold title with a soft shadow.', sample: 'Your Title', tile: 'Title',
    sizeRatio: 0.075, seconds: 4, motion: 'rise', color: '#f4f7fb', accent: '#b9e881',
    style: (color) => ({ text: { fontFamily: SANS, fontWeight: 700, color, letterSpacing: '-0.02em', textShadow: soft } }),
  },
  {
    id: 'caption', label: 'Caption', describe: 'Subtitle on a dark box near the bottom.', sample: 'Caption text here', tile: 'Caption',
    sizeRatio: 0.042, seconds: 3, motion: 'none', posY: 0.36, color: '#ffffff', accent: '#000000',
    style: (color) => ({
      text: { fontFamily: SANS, fontWeight: 600, color, lineHeight: 1.3 },
      box: { background: 'rgba(0,0,0,0.66)', padding: '0.18em 0.5em', borderRadius: '0.18em' },
    }),
  },
  {
    id: 'caption-clean', label: 'Clean caption', describe: 'White subtitle with a thin dark outline, no box.', sample: 'Caption text here', tile: 'Clean',
    sizeRatio: 0.045, seconds: 3, motion: 'none', posY: 0.36, color: '#ffffff', accent: '#000000',
    style: (color, accent) => ({
      text: {
        fontFamily: SANS, fontWeight: 700, color, lineHeight: 1.3,
        WebkitTextStroke: `0.06em ${accent}`, paintOrder: 'stroke fill', textShadow: `0 0.05em 0.25em rgba(0,0,0,0.6)`,
      },
    }),
  },
  {
    id: 'caption-pop', label: 'Pop caption', describe: 'Bold yellow short-form subtitle with a heavy outline.', sample: 'CAPTION TEXT', tile: 'POP',
    sizeRatio: 0.06, seconds: 2, motion: 'none', posY: 0.3, color: '#ffe14d', accent: '#000000',
    style: (color, accent) => ({
      text: {
        fontFamily: SANS, fontWeight: 900, color, textTransform: 'uppercase', lineHeight: 1.2, letterSpacing: '0.01em',
        WebkitTextStroke: `0.09em ${accent}`, paintOrder: 'stroke fill', textShadow: `0 0.06em 0 ${accent}`,
      },
    }),
  },
  {
    id: 'impact', label: 'Impact', describe: 'Loud outlined capitals, thumbnail style.', sample: 'NO WAY!', tile: 'WOW!',
    sizeRatio: 0.11, seconds: 3, motion: 'scale', color: '#ffffff', accent: '#000000',
    style: (color, accent) => ({
      text: {
        fontFamily: IMPACT, fontWeight: 400, color, textTransform: 'uppercase', letterSpacing: '0.01em',
        WebkitTextStroke: `0.07em ${accent}`, paintOrder: 'stroke fill', textShadow: `0.05em 0.07em 0 ${accent}`,
      },
    }),
  },
  {
    id: 'neon', label: 'Neon', describe: 'Glowing tube lettering.', sample: 'Neon Nights', tile: 'Neon',
    sizeRatio: 0.085, seconds: 4, motion: 'none', color: '#ffffff', accent: '#2ef2ff',
    style: (color, accent) => ({
      text: {
        fontFamily: CONDENSED, fontWeight: 600, color, letterSpacing: '0.04em',
        textShadow: `0 0 0.04em #fff, 0 0 0.12em ${accent}, 0 0 0.3em ${accent}, 0 0 0.6em ${accent}`,
      },
    }),
  },
  {
    id: 'highlight', label: 'Highlight', describe: 'Black words on a marker-yellow block.', sample: 'Key Point', tile: 'Key Point',
    sizeRatio: 0.065, seconds: 3, motion: 'slide', color: '#111111', accent: '#ffd400',
    style: (color, accent) => ({
      text: { fontFamily: SANS, fontWeight: 800, color, letterSpacing: '-0.01em' },
      box: { background: accent, padding: '0.1em 0.38em', borderRadius: '0.08em', boxShadow: '0 0.08em 0.3em rgba(0,0,0,0.35)' },
    }),
  },
  {
    id: 'outline', label: 'Outline', describe: 'Hollow capitals, just the stroke.', sample: 'OUTLINE', tile: 'OUTLINE',
    sizeRatio: 0.1, seconds: 4, motion: 'rise', color: '#ffffff', accent: '#ffffff',
    style: (color) => ({
      text: {
        fontFamily: CONDENSED, fontWeight: 700, color: 'transparent', textTransform: 'uppercase',
        letterSpacing: '0.05em', WebkitTextStroke: `0.03em ${color}`,
      },
    }),
  },
  {
    id: 'cinema', label: 'Cinematic', describe: 'Wide-spaced serif capitals.', sample: 'THE BEGINNING', tile: 'BEGIN',
    sizeRatio: 0.055, seconds: 5, motion: 'rise', color: '#f2ece2', accent: '#c9a96e',
    style: (color) => ({
      text: { fontFamily: SERIF, fontWeight: 400, color, textTransform: 'uppercase', letterSpacing: '0.32em', textShadow: soft },
    }),
  },
  {
    id: 'gradient', label: 'Gradient', describe: 'Heavy type filled with a sunset gradient.', sample: 'Gradient', tile: 'Gradient',
    sizeRatio: 0.1, seconds: 4, motion: 'scale', color: '#ff5f6d', accent: '#ffc371',
    style: (color, accent) => ({
      text: {
        fontFamily: SANS, fontWeight: 900, letterSpacing: '-0.03em', color: 'transparent',
        backgroundImage: `linear-gradient(90deg, ${color}, ${accent})`,
        WebkitBackgroundClip: 'text', backgroundClip: 'text',
        filter: 'drop-shadow(0 0.04em 0.12em rgba(0,0,0,0.45))',
      },
    }),
  },
  {
    id: 'label', label: 'Label', describe: 'Small spaced capitals for a corner tag.', sample: 'EPISODE 01', tile: 'EP 01',
    sizeRatio: 0.03, seconds: 4, motion: 'slide', posX: -0.32, posY: -0.38, color: '#b9e881', accent: '#b9e881',
    style: (color) => ({
      text: { fontFamily: CONDENSED, fontWeight: 600, color, textTransform: 'uppercase', letterSpacing: '0.3em', textShadow: soft },
    }),
  },
  {
    id: 'typewriter', label: 'Typewriter', describe: 'Monospaced words typed out letter by letter.', sample: 'Loading...', tile: 'Typing_',
    sizeRatio: 0.05, seconds: 4, motion: 'typewriter', color: '#e8f0e8', accent: '#b9e881',
    style: (color) => ({ text: { fontFamily: MONO, fontWeight: 400, color, textShadow: soft } }),
  },
  {
    id: 'script', label: 'Handwritten', describe: 'Flowing handwritten script.', sample: 'with love', tile: 'hello',
    sizeRatio: 0.08, seconds: 4, motion: 'rise', color: '#ffffff', accent: '#ffb3c7',
    style: (color) => ({ text: { fontFamily: SCRIPT, fontWeight: 400, color, textShadow: soft } }),
  },
  {
    id: 'quote', label: 'Quote', describe: 'Italic serif with an accent rule.', sample: 'Simplicity is the soul of efficiency.', tile: 'Quote',
    sizeRatio: 0.048, seconds: 5, motion: 'slide', color: '#f4efe6', accent: '#b9e881',
    style: (color, accent) => ({
      text: { fontFamily: SERIF, fontStyle: 'italic', fontWeight: 400, color, lineHeight: 1.35 },
      box: { borderLeft: `0.12em solid ${accent}`, padding: '0.2em 0 0.2em 0.6em', background: 'rgba(0,0,0,0.35)' },
    }),
  },
];

const BY_ID = new Map(TEXT_LOOKS.map((look) => [look.id, look]));

/** Looks offered for Auto captions (all bottom-centred, no motion). */
export const CAPTION_LOOK_IDS = ['caption', 'caption-clean', 'caption-pop'] as const;

export function textLookSpec(id: string | undefined): TextLookSpec | undefined {
  return id ? BY_ID.get(id) : undefined;
}

/**
 * A new title in this style, as a template clip: `addTemplateClips` places it.
 * `canvasHeight` sizes the font; `at` overrides the style's default position
 * (a drop on the preview puts the words where they were dropped).
 */
export function textClipFromLook(
  look: TextLookSpec,
  fps: number,
  canvasHeight: number,
  at?: { posX: number; posY: number },
): Omit<TimelineClip, 'id' | 'trackId'> {
  const clip: Omit<TimelineClip, 'id' | 'trackId'> = {
    kind: 'text',
    name: look.label,
    text: look.sample,
    textLook: look.id,
    textMotion: look.motion,
    fontSize: Math.max(12, Math.round(look.sizeRatio * Math.max(1, canvasHeight))),
    color: look.color,
    accentColor: look.accent,
    startFrame: 0,
    durationFrames: Math.max(1, Math.round(look.seconds * fps)),
    trimBefore: 0,
    volume: 1,
  };
  const posX = at ? at.posX : look.posX;
  const posY = at ? at.posY : look.posY;
  if (posX) clip.posX = Math.round(posX * 10000) / 10000;
  if (posY) clip.posY = Math.round(posY * 10000) / 10000;
  return clip;
}
