import React, { useEffect, useState } from 'react';
import { flushSync } from 'react-dom';
import { Thumbnail } from '@remotion/player';
import { OverlayComposition } from './Composition';
import type { OverlayRenderPayload } from '../types';

declare global {
  interface Window {
    /** Set by the overlay render page: show this absolute frame, resolve once it is painted. */
    __cuetwinOverlaySeek?: (frame: number) => Promise<number>;
    __cuetwinOverlayState?: 'loading' | 'ready' | 'failed';
  }
}

/**
 * The page a hidden export window loads to draw titles and cards frame by
 * frame. The main process asks for a frame through `__cuetwinOverlaySeek`,
 * then captures the transparent window; nothing else of the editor runs here.
 */
export const OverlayRenderRoot: React.FC = () => {
  const [payload, setPayload] = useState<OverlayRenderPayload | null>(null);
  const [frame, setFrame] = useState(0);

  useEffect(() => {
    window.__cuetwinOverlayState = 'loading';
    for (const el of [document.documentElement, document.body, document.getElementById('root')]) {
      if (el) {
        el.style.background = 'transparent';
        el.style.margin = '0';
        el.style.overflow = 'hidden';
      }
    }
    let cancelled = false;
    (async () => {
      try {
        const p = await window.cuetwin?.overlayPayload?.();
        if (cancelled) return;
        try {
          await document.fonts.ready;
          await Promise.all(['400', '500', '600', '700', '800'].map((w) => document.fonts.load(`${w} 64px Outfit`)));
        } catch {
          /* system font fallback */
        }
        setPayload(p || { width: 1920, height: 1080, fps: 30, clips: [] });
      } catch {
        window.__cuetwinOverlayState = 'failed';
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!payload) return;
    window.__cuetwinOverlaySeek = (f: number) =>
      new Promise<number>((resolve) => {
        flushSync(() => setFrame(f));
        requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(() => resolve(f), 0)));
      });
    window.__cuetwinOverlayState = 'ready';
    window.cuetwin?.overlayReady?.();
  }, [payload]);

  if (!payload) return null;
  const total = Math.max(1, ...payload.clips.map((c) => c.startFrame + c.durationFrames));
  return (
    <div style={{ width: payload.width, height: payload.height, background: 'transparent', overflow: 'hidden' }}>
      <Thumbnail
        component={OverlayComposition}
        inputProps={{ clips: payload.clips, canvasWidth: payload.canvasWidth || payload.width }}
        frameToDisplay={Math.min(Math.max(0, frame), total - 1)}
        durationInFrames={total}
        compositionWidth={payload.width}
        compositionHeight={payload.height}
        fps={payload.fps}
        style={{ width: payload.width, height: payload.height }}
      />
    </div>
  );
};
