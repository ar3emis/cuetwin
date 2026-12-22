import type { TransitionKind } from '../types';

/**
 * The transition catalogue: what each one is called, how it reads, and the
 * colour the timeline band uses.
 *
 * `describe` is deliberately literal about what the effect does - "morph" in
 * particular is a soft blurred dissolve rather than true feature morphing,
 * which needs optical flow this editor does not have. Naming it honestly here
 * beats a label that promises something the render cannot deliver.
 */
export type TransitionDomain = 'video' | 'audio';

export interface TransitionSpec {
  kind: TransitionKind;
  label: string;
  describe: string;
  /** Single glyph for the panel tile and the timeline band. */
  glyph: string;
  color: string;
  /** Which cut kinds this tile may land on. */
  domain: TransitionDomain;
}

export const VIDEO_TRANSITIONS: TransitionSpec[] = [
  {
    kind: 'dissolve',
    label: 'Dissolve',
    describe: 'Cross-fades one shot into the next.',
    glyph: '',
    color: '#7aa2ff',
    domain: 'video',
  },
  {
    kind: 'fade',
    label: 'Fade',
    describe: 'Falls to black, then rises into the next shot.',
    glyph: '',
    color: '#94a3b8',
    domain: 'video',
  },
  {
    kind: 'morph',
    label: 'Morph',
    describe: 'A soft, blurred dissolve - smoother than a straight cross-fade.',
    glyph: '',
    color: '#c084fc',
    domain: 'video',
  },
  {
    kind: 'box',
    label: 'Box',
    describe: 'The next shot opens out of the centre as a growing rectangle.',
    glyph: '',
    color: '#34d399',
    domain: 'video',
  },
  {
    kind: 'wipe',
    label: 'Wipe',
    describe: 'A hard edge sweeps across, revealing the next shot.',
    glyph: '',
    color: '#fbbf24',
    domain: 'video',
  },
  {
    kind: 'slide',
    label: 'Slide',
    describe: 'The next shot pushes in from the right.',
    glyph: '',
    color: '#f0a05a',
    domain: 'video',
  },
  {
    kind: 'zoom',
    label: 'Zoom',
    describe: 'The next shot scales up into place as the last one falls away.',
    glyph: '',
    color: '#f87171',
    domain: 'video',
  },
  {
    kind: 'fastzoom',
    label: 'Fast Zoom',
    describe: 'A snappy zip: the outgoing shot punches in and the next shot snaps into place.',
    glyph: '',
    color: '#fb923c',
    domain: 'video',
  },
];

/** Audio cuts only support volume shapes - wipe/slide/etc. do not apply. */
export const AUDIO_TRANSITIONS: TransitionSpec[] = [
  {
    kind: 'dissolve',
    label: 'Crossfade',
    describe: 'Cross-fades one take into the next.',
    glyph: '',
    color: '#7aa2ff',
    domain: 'audio',
  },
  {
    kind: 'fade',
    label: 'Fade',
    describe: 'Falls to silence, then rises into the next take.',
    glyph: '',
    color: '#94a3b8',
    domain: 'audio',
  },
];

/** Flat list for lookups (video entries win for shared kinds). */
export const TRANSITIONS: TransitionSpec[] = [...VIDEO_TRANSITIONS, ...AUDIO_TRANSITIONS];

export const transitionSpec = (kind: TransitionKind, domain?: TransitionDomain): TransitionSpec => {
  if (domain === 'audio') {
    return AUDIO_TRANSITIONS.find((t) => t.kind === kind) || AUDIO_TRANSITIONS[0];
  }
  return VIDEO_TRANSITIONS.find((t) => t.kind === kind) || VIDEO_TRANSITIONS[0];
};

/** Drag payload key, so the timeline can tell a transition from an asset. */
export const TRANSITION_DND_TYPE = 'application/cuetwin-transition';
export const TRANSITION_DOMAIN_DND_TYPE = 'application/cuetwin-transition-domain';

/**
 * Chromium often strips custom MIME types on drop between panels. Keep the
 * kind here too so Timeline can still land the transition.
 */
let pendingTransitionDrag: { kind: TransitionKind; domain: TransitionDomain } | null = null;

export function setPendingTransitionDrag(
  kind: TransitionKind | null,
  domain: TransitionDomain = 'video',
): void {
  pendingTransitionDrag = kind ? { kind, domain } : null;
}

export function takePendingTransitionDrag(): { kind: TransitionKind; domain: TransitionDomain } | null {
  const v = pendingTransitionDrag;
  pendingTransitionDrag = null;
  return v;
}

export function peekPendingTransitionDrag(): { kind: TransitionKind; domain: TransitionDomain } | null {
  return pendingTransitionDrag;
}
