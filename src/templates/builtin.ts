import type { TemplateClip, TimelineTemplate } from '../types';

const FPS = 30;

const textClip = (
  name: string,
  startFrame: number,
  durationFrames: number,
  fields: Partial<TemplateClip>,
): TemplateClip => ({
  kind: 'text',
  name,
  startFrame,
  durationFrames,
  trimBefore: 0,
  volume: 1,
  color: '#f4f7fb',
  textMotion: 'rise',
  ...fields,
});

/** Personal channel details come from the untracked channel.local.json (see vite.config.ts). */
declare const __CHANNEL__: {
  links: { icon: string; label: string; value: string }[];
  creatorName: string;
  creatorTagline: string;
  patreon: string;
} | null | undefined;

const CHANNEL = (typeof __CHANNEL__ !== 'undefined' && __CHANNEL__) || {
  links: [
    { icon: 'youtube', label: 'YouTube', value: 'youtube.com/@your-channel' },
    { icon: 'x', label: 'X', value: 'x.com/your-handle' },
    { icon: 'patreon', label: 'Patreon', value: 'patreon.com/your-page' },
  ],
  creatorName: 'Your Name',
  creatorTagline: 'Exclusive tutorials and assets',
  patreon: 'patreon.com/your-page',
};

export const CHANNEL_LINKS = CHANNEL.links;

/**
 * Templates that ship with CueTwin. They are read-only in the panel; dropping
 * one on the timeline makes ordinary clips that can be edited in Properties, and
 * "Save selection as template" turns an edited set back into a user template.
 */
export const BUILTIN_TEMPLATES: TimelineTemplate[] = [
  {
    id: 'builtin-thanks-for-watching',
    name: 'Thanks for watching',
    description: 'End card: channel links on the left, THANKS FOR Watching on the right, like and subscribe below.',
    builtin: true,
    createdAt: 0,
    fps: FPS,
    durationFrames: FPS * 12,
    clips: [
      textClip('Thanks for watching', 0, FPS * 12, {
        preset: 'endcard',
        eyebrow: 'THANKS FOR',
        text: 'Watching',
        subtitle: 'More Unreal tools, workflows, and breakdowns coming your way.',
        items: CHANNEL_LINKS,
        accentColor: '#8fb4ff',
        cardPosition: 'center',
        animationFrames: 18,
      }),
    ],
  },
  {
    id: 'builtin-patreon-card',
    name: 'Patreon card',
    description: 'Creator card with avatar, tagline and patreon.com link, plus a "link in the description" pill.',
    builtin: true,
    createdAt: 0,
    fps: FPS,
    durationFrames: FPS * 7,
    clips: [
      textClip('Patreon card', 0, FPS * 7, {
        preset: 'linkcard',
        eyebrow: 'Patreon',
        text: CHANNEL.creatorName,
        subtitle: CHANNEL.creatorTagline,
        items: [
          { icon: 'patreon', label: 'patreon.com', value: CHANNEL.patreon },
          { icon: 'arrow', label: 'Link in the description' },
        ],
        accentColor: '#ff424d',
        cardPosition: 'left',
        animationFrames: 16,
      }),
    ],
  },
  {
    id: 'builtin-link-in-description',
    name: 'Link in the description',
    description: 'Product call-out: brand pill, LINK IN THE DESCRIPTION, and an offer box.',
    builtin: true,
    createdAt: 0,
    fps: FPS,
    durationFrames: FPS * 7,
    clips: [
      textClip('Link in the description', 0, FPS * 7, {
        preset: 'ctacard',
        eyebrow: 'Product name',
        text: 'LINK IN THE DESCRIPTION',
        subtitle: 'What it does, in one line',
        items: [{ icon: 'link', label: 'Available now', value: 'For Unreal Engine 5' }],
        accentColor: '#46d6ff',
        cardPosition: 'left',
        animationFrames: 16,
      }),
    ],
  },
  {
    id: 'builtin-lower-third',
    name: 'Lower third',
    description: 'Name and role bar in the lower left.',
    builtin: true,
    createdAt: 0,
    fps: FPS,
    durationFrames: FPS * 5,
    clips: [
      textClip('Lower third', 0, FPS * 5, {
        preset: 'lowerthird',
        text: CHANNEL.creatorName,
        subtitle: 'Unreal Engine Developer',
        accentColor: '#3dd6c6',
        cardPosition: 'left',
        animationFrames: 14,
      }),
    ],
  },
];
