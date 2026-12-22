/**
 * Inline SVG icons for the timeline toolbar.
 *
 * Deliberately not an icon package: the app ships no icon dependency, and the
 * toolbar needs six glyphs. Each one is a 16x16 stroke drawing on
 * `currentColor`, so a button's existing text colour - including the `.active`
 * and `.danger` states - carries into the icon with no extra CSS.
 */
import React from 'react';

type IconProps = { size?: number; className?: string };

const base = (size: number): React.SVGProps<SVGSVGElement> => ({
  width: size,
  height: size,
  viewBox: '0 0 16 16',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.5,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
  'aria-hidden': true,
  focusable: false,
});

/** Horseshoe magnet - snapping. */
export const MagnetIcon: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg {...base(size)} className={className}>
    <path d="M3.5 13V7a4.5 4.5 0 0 1 9 0v6" />
    <path d="M3.5 10h3M9.5 10h3" />
  </svg>
);

/** Chain link - linked video+audio moving together. */
export const RelinkIcon: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg {...base(size)} className={className}>
    <path d="M6.5 9.5a2.5 2.5 0 0 0 3.6.1l2-2a2.5 2.5 0 0 0-3.5-3.6l-.9.9" />
    <path d="M9.5 6.5a2.5 2.5 0 0 0-3.6-.1l-2 2a2.5 2.5 0 0 0 3.5 3.6l.9-.9" />
  </svg>
);

/** Scissors - split at playhead. */
export const SplitIcon: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg {...base(size)} className={className}>
    <circle cx="4" cy="12" r="1.8" />
    <circle cx="12" cy="12" r="1.8" />
    <path d="M5.2 10.7 12 2.5M10.8 10.7 4 2.5" />
  </svg>
);

/** Waveform with a cut through it - trim silence from an audio clip. */
export const TrimSilenceIcon: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg {...base(size)} className={className}>
    <path d="M2 8v0M4.5 5.5v5M7 3.5v9" />
    <path d="M11 5.5v5M13.5 7v2" />
    <path d="M8.6 2.5 9.4 13.5" strokeDasharray="2 1.6" opacity="0.75" />
  </svg>
);

/** Level bars evened up to a line - match loudness across clips. */
export const NormalizeIcon: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg {...base(size)} className={className}>
    <path d="M3 13V9M6.5 13V6M10 13V7.5M13.5 13V10" />
    <path d="M1.5 4.5h13" strokeDasharray="2 1.6" opacity="0.8" />
  </svg>
);

/** Plus in a square - add a timeline. */
export const PlusIcon: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg {...base(size)} className={className}>
    <rect x="2.5" y="2.5" width="11" height="11" rx="2.5" />
    <path d="M8 5.5v5M5.5 8h5" />
  </svg>
);

/** Nested rectangles - a compound clip holding its own timeline. */
export const CompoundIcon: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg {...base(size)} className={className}>
    <rect x="1.5" y="4" width="9" height="8" rx="1.5" />
    <path d="M13 5.5v7a1.5 1.5 0 0 1-1.5 1.5H5" opacity="0.6" />
    <path d="M4 7.5h4M4 10h2.5" />
  </svg>
);

/** Vertical pin - a track divider that holds later clips in place. */
export const DividerIcon: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg {...base(size)} className={className}>
    <path d="M8 3.5v11" />
    <path d="M5 8h6" />
    <path d="M8 2.2 10.2 4.4 8 6.6 5.8 4.4Z" fill="currentColor" stroke="none" />
  </svg>
);

/** Microphone - open the voiceover recorder. */
export const MicIcon: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg {...base(size)} className={className}>
    <path d="M8 2.5a2 2 0 0 0-2 2v4a2 2 0 1 0 4 0v-4a2 2 0 0 0-2-2z" />
    <path d="M4.5 7.5a3.5 3.5 0 0 0 7 0M8 11v2.5M5.5 13.5h5" />
  </svg>
);

/** Trash can - delete selected. */
export const TrashIcon: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg {...base(size)} className={className}>
    <path d="M2.5 4.5h11M6 4.5V3a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.5" />
    <path d="M4 4.5 4.6 13a1 1 0 0 0 1 1h4.8a1 1 0 0 0 1-1L12 4.5" />
    <path d="M6.5 7v4.5M9.5 7v4.5" />
  </svg>
);

/** Delete and pull following clips into the gap. */
export const RippleDeleteIcon: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg {...base(size)} className={className}>
    <path d="M1.5 4h9M4 4V2.5h4V4M2.7 4l.5 9h5.6l.5-9M5 6.5v4M7 6.5v4" />
    <path d="M14.5 9h-3.6M12.4 7.5 10.9 9l1.5 1.5" />
  </svg>
);

/** Move clips together to remove an empty stretch. */
export const CloseGapsIcon: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg {...base(size)} className={className}>
    <rect x="1" y="4" width="4" height="8" rx="0.8" />
    <rect x="11" y="4" width="4" height="8" rx="0.8" />
    <path d="M9.8 8H6.4M7.7 6.7 6.4 8l1.3 1.3" />
  </svg>
);

/** Bell - the update notification in the top-right corner. */
export const BellIcon: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg {...base(size)} className={className}>
    <path d="M4 6.8a4 4 0 0 1 8 0c0 2.4.6 3.6 1.3 4.4H2.7C3.4 10.4 4 9.2 4 6.8z" />
    <path d="M6.6 13.2a1.6 1.6 0 0 0 2.8 0" />
  </svg>
);


/** Gear - recording settings beside Record. Stroke gear on 24 viewBox (filled silhouette + stroke looked like nested rings). */
export const GearIcon: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth={1.75}
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    aria-hidden
    focusable={false}
  >
    <circle cx="12" cy="12" r="3" />
    <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" />
  </svg>
);

/** Curved arrow left - undo. */
export const UndoIcon: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg {...base(size)} className={className}>
    <path d="M5 6.5H3.2A5.8 5.8 0 0 1 14 9.5" />
    <path d="M5.8 3.8 3.2 6.5l2.6 2.7" />
  </svg>
);

/** Curved arrow right - redo. */
export const RedoIcon: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg {...base(size)} className={className}>
    <path d="M11 6.5h1.8A5.8 5.8 0 0 0 2 9.5" />
    <path d="M10.2 3.8 12.8 6.5l-2.6 2.7" />
  </svg>
);

/** Archive box - move a whole project between computers. */
export const PackageIcon: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg {...base(size)} className={className}>
    <path d="M2 4.2 8 2l6 2.2v7.6L8 14l-6-2.2z" />
    <path d="M2 4.2 8 6.5l6-2.3" />
    <path d="M8 6.5V14" />
  </svg>
);

/** Page with a plus - new project. */
export const NewFileIcon: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg {...base(size)} className={className}>
    <path d="M9.5 2H4.5A1.5 1.5 0 0 0 3 3.5v9A1.5 1.5 0 0 0 4.5 14h7a1.5 1.5 0 0 0 1.5-1.5V5.5z" />
    <path d="M9.5 2v3.5H13" />
    <path d="M8 8v4M6 10h4" />
  </svg>
);

/** Tray with a down arrow - import media. */
export const ImportIcon: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg {...base(size)} className={className}>
    <path d="M8 2v7.5" />
    <path d="M5 6.8 8 9.8l3-3" />
    <path d="M2.5 10.5v2A1.5 1.5 0 0 0 4 14h8a1.5 1.5 0 0 0 1.5-1.5v-2" />
  </svg>
);

/** Capital T - add a text clip. */
export const TextIcon: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg {...base(size)} className={className}>
    <path d="M3 4.5V3h10v1.5" />
    <path d="M8 3v10M6 13h4" />
  </svg>
);
