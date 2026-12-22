import React from 'react';
import { AbsoluteFill, interpolate, spring, useCurrentFrame, useVideoConfig } from 'remotion';
import type { CardItem, TimelineClip } from '../types';
import { CanvasWidthContext } from './canvasWidth';

/**
 * Designed overlays (end card, creator link card, product call-out, lower
 * third). Everything is laid out in the project's canvas units and scaled by
 * `unit`, so the preview and the 4K export draw the same picture.
 */

const FONT = 'Outfit, "Segoe UI", sans-serif';

type Timing = {
  frame: number;
  fps: number;
  unit: number;
  /** 0..1 entrance, spring-eased; 1 when the motion is off. */
  enter: number;
  /** 1 while on screen, fading to 0 over the last animation frames. */
  leave: number;
  anim: number;
  dur: number;
};

function useCardTiming(clip: TimelineClip): Timing {
  const frame = useCurrentFrame();
  const { fps, width } = useVideoConfig();
  const canvasWidth = React.useContext(CanvasWidthContext) || width;
  const unit = width / canvasWidth;
  const dur = Math.max(1, clip.durationFrames);
  const anim = Math.max(1, Math.min(clip.animationFrames || 18, Math.floor(dur / 2)));
  const still = clip.textMotion === 'none';
  const enter = still
    ? 1
    : Math.min(1, spring({ frame, fps, config: { damping: 16, stiffness: 110, mass: 0.9 }, durationInFrames: Math.round(anim * 1.6) }));
  const leave = still
    ? 1
    : interpolate(frame, [Math.max(0, dur - anim), dur - 1], [1, 0], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
  return { frame, fps, unit, enter, leave, anim, dur };
}

/** Staggered spring for the n-th element of a card. */
function useStagger(t: Timing, index: number, every = 5) {
  if (t.enter >= 1 && t.frame > t.anim * 3) return 1;
  return Math.min(
    1,
    spring({ frame: t.frame, fps: t.fps, delay: index * every, config: { damping: 15, stiffness: 120, mass: 0.8 } }),
  );
}

const BRAND: Record<string, { bg: string; fg: string }> = {
  linkedin: { bg: '#0a66c2', fg: '#ffffff' },
  x: { bg: '#0f1115', fg: '#ffffff' },
  artstation: { bg: '#171c24', fg: '#13aff0' },
  instagram: { bg: 'linear-gradient(135deg,#f9ce34 0%,#ee2a7b 50%,#6228d7 100%)', fg: '#ffffff' },
  patreon: { bg: '#ff424d', fg: '#ffffff' },
  youtube: { bg: '#ff0000', fg: '#ffffff' },
  link: { bg: '#1d2a3a', fg: '#7fd6ff' },
  arrow: { bg: 'transparent', fg: '#ff424d' },
};

const PATHS: Record<string, string> = {
  linkedin:
    'M7.5 8.2a1.4 1.4 0 1 0 0-2.8 1.4 1.4 0 0 0 0 2.8zM6.3 10h2.4v8H6.3zm4.4 0h2.3v1.1c.4-.7 1.3-1.3 2.6-1.3 2.4 0 2.9 1.6 2.9 3.6V18h-2.4v-4.1c0-1 0-2.2-1.4-2.2s-1.6 1-1.6 2.1V18h-2.4z',
  x: 'M17.5 3h3l-7.3 8.3L21.8 21h-6.6l-4.4-5.7L5.7 21H2.7l7.8-8.9L2.2 3h6.8l4 5.2L17.5 3zm-1.2 16.2h1.7L7.2 4.7H5.4l10.9 14.5z',
  artstation:
    'M2 17.6l1.9 3.3c.4.7 1.1 1.1 1.9 1.1h12.5L15.6 17.6H2zm20-.1c0-.4-.1-.8-.4-1.2L14.3 3.6A2.2 2.2 0 0 0 12.4 2.5H8.5l11.3 19.5 1.8-3.1c.3-.6.4-.9.4-1.4zM12.8 12.7L8 4.3 3.1 12.7h9.7z',
  instagram:
    'M12 7.3a4.7 4.7 0 1 0 0 9.4 4.7 4.7 0 0 0 0-9.4zm0 7.7a3 3 0 1 1 0-6 3 3 0 0 1 0 6zm5.9-7.9a1.1 1.1 0 1 1-2.2 0 1.1 1.1 0 0 1 2.2 0zM7.8 3h8.4A4.8 4.8 0 0 1 21 7.8v8.4a4.8 4.8 0 0 1-4.8 4.8H7.8A4.8 4.8 0 0 1 3 16.2V7.8A4.8 4.8 0 0 1 7.8 3zm0 1.7a3.1 3.1 0 0 0-3.1 3.1v8.4a3.1 3.1 0 0 0 3.1 3.1h8.4a3.1 3.1 0 0 0 3.1-3.1V7.8a3.1 3.1 0 0 0-3.1-3.1H7.8z',
  patreon: 'M15 3.5a6 6 0 1 1 0 12 6 6 0 0 1 0-12zM3 3.5h3.8v17H3z',
  youtube:
    'M21.6 7.2a2.5 2.5 0 0 0-1.8-1.8C18.2 5 12 5 12 5s-6.2 0-7.8.4A2.5 2.5 0 0 0 2.4 7.2 26 26 0 0 0 2 12a26 26 0 0 0 .4 4.8 2.5 2.5 0 0 0 1.8 1.8C5.8 19 12 19 12 19s6.2 0 7.8-.4a2.5 2.5 0 0 0 1.8-1.8A26 26 0 0 0 22 12a26 26 0 0 0-.4-4.8zM10 15V9l5.2 3L10 15z',
  link: 'M10.6 13.4a1 1 0 0 1 0-1.4l2.8-2.8a1 1 0 0 1 1.4 1.4L12 13.4a1 1 0 0 1-1.4 0zm-2.1 4.2a3 3 0 0 1 0-4.2l2.1-2.1a1 1 0 0 0-1.4-1.4l-2.1 2.1a5 5 0 0 0 7 7l2.1-2.1a1 1 0 0 0-1.4-1.4l-2.1 2.1a3 3 0 0 1-4.2 0zm7-11.2a3 3 0 0 1 4.2 4.2l-2.1 2.1a1 1 0 0 0 1.4 1.4l2.1-2.1a5 5 0 0 0-7-7l-2.1 2.1a1 1 0 0 0 1.4 1.4l2.1-2.1z',
  arrow: 'M4 11h12.2l-4.6-4.6L13 5l7 7-7 7-1.4-1.4 4.6-4.6H4z',
  thumb: 'M7 10v11H3V10h4zm2 11h8.5a2 2 0 0 0 2-1.6l1.4-7A2 2 0 0 0 19 10h-5V5.5A2.5 2.5 0 0 0 11.5 3L9 10z',
  play: 'M8 5v14l11-7z',
  bell: 'M12 22a2 2 0 0 0 2-2h-4a2 2 0 0 0 2 2zm6-6V11a6 6 0 0 0-5-5.9V4a1 1 0 0 0-2 0v1.1A6 6 0 0 0 6 11v5l-2 2v1h16v-1z',
};

const Glyph: React.FC<{ name?: string; size: number; color?: string }> = ({ name, size, color }) => {
  const key = (name || 'link').toLowerCase();
  const d = PATHS[key] || PATHS.link;
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden style={{ display: 'block', flex: 'none' }}>
      <path d={d} fill={color || '#fff'} />
    </svg>
  );
};

/** Brand tile: rounded square in the network's colour with its glyph. */
const BrandTile: React.FC<{ icon?: string; size: number; radius?: number }> = ({ icon, size, radius }) => {
  const key = (icon || 'link').toLowerCase();
  const brand = BRAND[key] || BRAND.link;
  return (
    <div
      style={{
        width: size,
        height: size,
        borderRadius: radius ?? size * 0.22,
        background: brand.bg,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        flex: 'none',
      }}
    >
      <Glyph name={key} size={size * 0.62} color={brand.fg} />
    </div>
  );
};

function horizontal(position: TimelineClip['cardPosition'], unit: number, inset: number): React.CSSProperties {
  if (position === 'center') return { left: 0, right: 0, alignItems: 'center' };
  if (position === 'right') return { right: inset * unit, alignItems: 'flex-end' };
  return { left: inset * unit, alignItems: 'flex-start' };
}

/* ------------------------------------------------------------------ end card */

const EndCard: React.FC<{ clip: TimelineClip; t: Timing }> = ({ clip, t }) => {
  const { unit, frame, fps } = t;
  const accent = clip.accentColor || '#8fb4ff';
  const items: CardItem[] = clip.items || [];
  const opacity = Math.min(t.enter, t.leave);
  const titlePop = useStagger(t, 1, 5);
  const pills = useStagger(t, 7, 5);
  // A short press on Subscribe a couple of seconds in, the way the old cards did.
  const pressAt = Math.round(fps * 2.2);
  const press = interpolate(frame, [pressAt, pressAt + 4, pressAt + 10], [1, 0.93, 1], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });
  const stagger = items.map((_, i) => useStagger(t, i + 2, 6));
  return (
    <AbsoluteFill style={{ pointerEvents: 'none', opacity, fontFamily: FONT }}>
      <AbsoluteFill
        style={{
          background:
            'linear-gradient(90deg, rgba(4,8,16,0.86) 0%, rgba(4,8,16,0.55) 36%, rgba(4,8,16,0.35) 60%, rgba(4,8,16,0.62) 100%)',
        }}
      />
      {/* channel links */}
      <div
        style={{
          position: 'absolute',
          left: 150 * unit,
          top: 0,
          bottom: 260 * unit,
          width: 1560 * unit,
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'center',
          gap: 26 * unit,
        }}
      >
        {items.map((item, i) => {
          const s = stagger[i];
          return (
            <div
              key={i}
              style={{
                height: 150 * unit,
                display: 'flex',
                alignItems: 'center',
                gap: 34 * unit,
                padding: `0 ${44 * unit}px`,
                borderRadius: 24 * unit,
                background: 'rgba(10,16,28,0.92)',
                border: `${2 * unit}px solid rgba(255,255,255,0.08)`,
                boxShadow: `0 ${14 * unit}px ${40 * unit}px rgba(0,0,0,0.35)`,
                transform: `translateX(${(1 - s) * -560 * unit}px)`,
                opacity: s,
              }}
            >
              <BrandTile icon={item.icon} size={94 * unit} />
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 * unit, minWidth: 0 }}>
                {item.label && (
                  <div style={{ fontSize: 34 * unit, fontWeight: 700, color: '#dfe7f5', letterSpacing: '0.02em', lineHeight: 1.1 }}>
                    {item.label}
                  </div>
                )}
                {item.value && (
                  <div style={{ fontSize: 48 * unit, fontWeight: 500, color: '#ffffff', lineHeight: 1.1, whiteSpace: 'nowrap' }}>
                    {item.value}
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>
      {/* thanks panel */}
      <div
        style={{
          position: 'absolute',
          right: 190 * unit,
          top: '45%',
          width: 1480 * unit,
          transform: `translateY(-50%) scale(${0.9 + 0.1 * titlePop})`,
          opacity: titlePop,
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
        }}
      >
        <div
          style={{
            width: '100%',
            padding: `${64 * unit}px ${80 * unit}px ${56 * unit}px`,
            borderRadius: 32 * unit,
            background: 'rgba(10,18,40,0.90)',
            border: `${2 * unit}px solid rgba(140,170,255,0.28)`,
            boxShadow: `0 ${24 * unit}px ${90 * unit}px rgba(0,0,0,0.45)`,
            textAlign: 'center',
          }}
        >
          <div style={{ fontSize: 46 * unit, fontWeight: 700, letterSpacing: '0.3em', color: '#e6ecff', textTransform: 'uppercase' }}>
            {clip.eyebrow || 'THANKS FOR'}
          </div>
          <div
            style={{
              fontSize: 224 * unit,
              fontWeight: 700,
              lineHeight: 1,
              letterSpacing: '-0.02em',
              marginTop: 6 * unit,
              background: `linear-gradient(180deg, #ffffff 0%, ${accent} 100%)`,
              WebkitBackgroundClip: 'text',
              backgroundClip: 'text',
              color: 'transparent',
            }}
          >
            {clip.text || 'Watching'}
          </div>
        </div>
        <div
          style={{
            width: '86%',
            height: 6 * unit,
            marginTop: 40 * unit,
            borderRadius: 999,
            background: 'linear-gradient(90deg, rgba(76,125,255,0) 0%, #4c7dff 25%, #a04cff 55%, #ff3b3b 80%, rgba(255,59,59,0) 100%)',
          }}
        />
        {clip.subtitle && (
          <div
            style={{
              marginTop: 40 * unit,
              fontSize: 54 * unit,
              fontWeight: 600,
              color: '#ffffff',
              lineHeight: 1.35,
              textAlign: 'center',
              textShadow: `0 ${6 * unit}px ${30 * unit}px rgba(0,0,0,0.6)`,
              maxWidth: 1300 * unit,
            }}
          >
            {clip.subtitle}
          </div>
        )}
      </div>
      {/* like / subscribe */}
      <div
        style={{
          position: 'absolute',
          left: 0,
          right: 0,
          bottom: 120 * unit,
          display: 'flex',
          justifyContent: 'center',
          gap: 50 * unit,
          transform: `translateY(${(1 - pills) * 180 * unit}px)`,
          opacity: pills,
        }}
      >
        <div
          style={{
            height: 150 * unit,
            padding: `0 ${74 * unit}px`,
            borderRadius: 999,
            background: '#ffffff',
            display: 'flex',
            alignItems: 'center',
            gap: 30 * unit,
            boxShadow: `0 ${14 * unit}px ${40 * unit}px rgba(0,0,0,0.35)`,
          }}
        >
          <Glyph name="thumb" size={66 * unit} color="#2f6bff" />
          <div style={{ fontSize: 58 * unit, fontWeight: 800, color: '#111318', letterSpacing: '0.04em' }}>LIKE</div>
        </div>
        <div
          style={{
            height: 150 * unit,
            padding: `0 ${70 * unit}px`,
            borderRadius: 999,
            background: '#ff1f1f',
            display: 'flex',
            alignItems: 'center',
            gap: 34 * unit,
            boxShadow: `0 0 ${70 * unit}px rgba(255,40,40,0.55)`,
            transform: `scale(${press})`,
          }}
        >
          <div
            style={{
              width: 82 * unit,
              height: 82 * unit,
              borderRadius: 999,
              background: '#ffffff',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            <Glyph name="play" size={54 * unit} color="#ff1f1f" />
          </div>
          <div style={{ fontSize: 58 * unit, fontWeight: 800, color: '#ffffff', letterSpacing: '0.04em' }}>SUBSCRIBE</div>
          <Glyph name="bell" size={56 * unit} color="#ffffff" />
        </div>
      </div>
    </AbsoluteFill>
  );
};

/* ------------------------------------------------------------ creator card */

const LinkCard: React.FC<{ clip: TimelineClip; t: Timing }> = ({ clip, t }) => {
  const { unit } = t;
  const accent = clip.accentColor || '#ff424d';
  const items = clip.items || [];
  const primary = items[0];
  const pill = items[1];
  const slide = t.enter;
  const pillIn = useStagger(t, 4, 5);
  const opacity = Math.min(1, t.leave);
  const initials = (clip.text || '')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase() || '')
    .join('');
  return (
    <AbsoluteFill style={{ pointerEvents: 'none', opacity, fontFamily: FONT }}>
      <div
        style={{
          position: 'absolute',
          bottom: 300 * unit,
          display: 'flex',
          flexDirection: 'column',
          gap: 34 * unit,
          ...horizontal(clip.cardPosition || 'left', unit, 160),
        }}
      >
        <div
          style={{
            width: 1900 * unit,
            padding: `${44 * unit}px ${60 * unit}px`,
            borderRadius: 34 * unit,
            background: 'rgba(14,22,48,0.94)',
            borderTop: `${8 * unit}px solid ${accent}`,
            boxShadow: `0 ${20 * unit}px ${70 * unit}px rgba(0,0,0,0.45)`,
            display: 'flex',
            alignItems: 'center',
            gap: 44 * unit,
            transform: `translateX(${(1 - slide) * -2300 * unit}px)`,
          }}
        >
          <BrandTile icon={clip.eyebrow?.toLowerCase() || primary?.icon || 'patreon'} size={190 * unit} radius={40 * unit} />
          <div
            style={{
              width: 190 * unit,
              height: 190 * unit,
              borderRadius: 999,
              background: `linear-gradient(135deg, ${accent} 0%, #2b3b7a 100%)`,
              border: `${6 * unit}px solid rgba(255,255,255,0.85)`,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              fontSize: 78 * unit,
              fontWeight: 700,
              color: '#fff',
              flex: 'none',
            }}
          >
            {initials || '•'}
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0, flex: 1 }}>
            <div style={{ fontSize: 80 * unit, fontWeight: 700, color: '#ffffff', lineHeight: 1.05 }}>{clip.text}</div>
            {clip.subtitle && (
              <div style={{ fontSize: 40 * unit, fontWeight: 500, color: '#d8e0f0', marginTop: 8 * unit, lineHeight: 1.2 }}>
                {clip.subtitle}
              </div>
            )}
            <div style={{ height: 4 * unit, background: accent, margin: `${22 * unit}px 0 ${18 * unit}px`, borderRadius: 999, width: '92%' }} />
            {primary?.value && (
              <div style={{ fontSize: 58 * unit, fontWeight: 700, color: accent, lineHeight: 1.1, whiteSpace: 'nowrap' }}>
                {primary.value}
              </div>
            )}
          </div>
        </div>
        {pill?.label && (
          <div
            style={{
              alignSelf: 'flex-start',
              height: 124 * unit,
              padding: `0 ${56 * unit}px 0 ${40 * unit}px`,
              borderRadius: 999,
              background: '#ffffff',
              display: 'flex',
              alignItems: 'center',
              gap: 26 * unit,
              boxShadow: `0 ${14 * unit}px ${40 * unit}px rgba(0,0,0,0.35)`,
              transform: `translateX(${(1 - pillIn) * -900 * unit}px)`,
              opacity: pillIn,
            }}
          >
            <Glyph name={pill.icon || 'arrow'} size={56 * unit} color={accent} />
            <div style={{ fontSize: 50 * unit, fontWeight: 700, color: '#10131a' }}>{pill.label}</div>
          </div>
        )}
      </div>
    </AbsoluteFill>
  );
};

/* ------------------------------------------------------------ product CTA */

const CtaCard: React.FC<{ clip: TimelineClip; t: Timing }> = ({ clip, t }) => {
  const { unit } = t;
  const accent = clip.accentColor || '#46d6ff';
  const items = clip.items || [];
  const pop = t.enter;
  const boxIn = useStagger(t, 3, 5);
  const opacity = Math.min(1, t.leave);
  return (
    <AbsoluteFill style={{ pointerEvents: 'none', opacity, fontFamily: FONT }}>
      <div
        style={{
          position: 'absolute',
          bottom: 250 * unit,
          display: 'flex',
          flexDirection: 'column',
          ...horizontal(clip.cardPosition || 'left', unit, 260),
        }}
      >
        <div
          style={{
            width: 1500 * unit,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: 26 * unit,
            transform: `scale(${0.85 + 0.15 * pop})`,
            transformOrigin: 'center bottom',
            opacity: pop,
          }}
        >
          <div
            style={{
              height: 116 * unit,
              padding: `0 ${52 * unit}px`,
              borderRadius: 999,
              background: 'rgba(8,12,24,0.92)',
              border: `${2 * unit}px solid rgba(120,200,255,0.35)`,
              display: 'flex',
              alignItems: 'center',
              gap: 26 * unit,
              boxShadow: `0 ${12 * unit}px ${40 * unit}px rgba(0,0,0,0.4)`,
            }}
          >
            <Glyph name={items[0]?.icon || 'link'} size={56 * unit} color={accent} />
            <div style={{ fontSize: 50 * unit, fontWeight: 700, letterSpacing: '0.2em', textTransform: 'uppercase', color: '#ffffff' }}>
              {clip.eyebrow}
            </div>
          </div>
          {clip.text && (
            <div
              style={{
                fontSize: 50 * unit,
                fontWeight: 700,
                letterSpacing: '0.22em',
                textTransform: 'uppercase',
                color: accent,
                textShadow: `0 0 ${26 * unit}px ${accent}66`,
              }}
            >
              {clip.text}
            </div>
          )}
          <div
            style={{
              width: '100%',
              padding: `${44 * unit}px ${56 * unit}px`,
              borderRadius: 40 * unit,
              background: 'rgba(8,12,24,0.94)',
              border: `${3 * unit}px solid rgba(120,200,255,0.4)`,
              boxShadow: `0 0 ${90 * unit}px ${accent}33, 0 ${16 * unit}px ${50 * unit}px rgba(0,0,0,0.45)`,
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              gap: 22 * unit,
              transform: `translateY(${(1 - boxIn) * 80 * unit}px)`,
              opacity: boxIn,
            }}
          >
            {clip.subtitle && (
              <div style={{ fontSize: 56 * unit, fontWeight: 600, color: '#ffffff', textAlign: 'center', lineHeight: 1.25 }}>
                {clip.subtitle}
              </div>
            )}
            {items.map((item, i) => (
              <div key={i} style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10 * unit, width: '100%' }}>
                {item.label && (
                  <div style={{ fontSize: 32 * unit, fontWeight: 600, letterSpacing: '0.3em', textTransform: 'uppercase', color: '#9fb7c9' }}>
                    {item.label}
                  </div>
                )}
                {item.value && (
                  <div
                    style={{
                      width: '100%',
                      padding: `${24 * unit}px ${30 * unit}px`,
                      borderRadius: 24 * unit,
                      border: `${2 * unit}px solid rgba(120,200,255,0.35)`,
                      background: 'rgba(20,30,52,0.9)',
                      fontSize: 66 * unit,
                      fontWeight: 700,
                      letterSpacing: '0.16em',
                      textTransform: 'uppercase',
                      color: '#ffffff',
                      textAlign: 'center',
                    }}
                  >
                    {item.value}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      </div>
    </AbsoluteFill>
  );
};

/* ------------------------------------------------------------ lower third */

const LowerThird: React.FC<{ clip: TimelineClip; t: Timing }> = ({ clip, t }) => {
  const { unit } = t;
  const accent = clip.accentColor || '#3dd6c6';
  const opacity = Math.min(1, t.leave);
  return (
    <AbsoluteFill style={{ pointerEvents: 'none', opacity, fontFamily: FONT }}>
      <div
        style={{
          position: 'absolute',
          bottom: 260 * unit,
          display: 'flex',
          ...horizontal(clip.cardPosition || 'left', unit, 160),
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'stretch',
            transform: `translateX(${(1 - t.enter) * -1600 * unit}px)`,
            boxShadow: `0 ${16 * unit}px ${50 * unit}px rgba(0,0,0,0.4)`,
            borderRadius: 18 * unit,
            overflow: 'hidden',
          }}
        >
          <div style={{ width: 16 * unit, background: accent }} />
          <div style={{ padding: `${28 * unit}px ${54 * unit}px`, background: 'rgba(10,16,28,0.92)' }}>
            <div style={{ fontSize: 74 * unit, fontWeight: 700, color: '#ffffff', lineHeight: 1.1 }}>{clip.text}</div>
            {clip.subtitle && (
              <div style={{ fontSize: 40 * unit, fontWeight: 500, color: '#cfd8e6', marginTop: 8 * unit }}>{clip.subtitle}</div>
            )}
          </div>
        </div>
      </div>
    </AbsoluteFill>
  );
};

const CardOverlayBase: React.FC<{ clip: TimelineClip }> = ({ clip }) => {
  const t = useCardTiming(clip);
  switch (clip.preset) {
    case 'endcard':
      return <EndCard clip={clip} t={t} />;
    case 'linkcard':
      return <LinkCard clip={clip} t={t} />;
    case 'ctacard':
      return <CtaCard clip={clip} t={t} />;
    case 'lowerthird':
      return <LowerThird clip={clip} t={t} />;
    default:
      return null;
  }
};

export const CardOverlay = React.memo(CardOverlayBase);
