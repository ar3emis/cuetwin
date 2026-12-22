import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { MediaAsset, Sequence, TimelineClip } from '../types';
import {
  useFilmstrip,
  useWaveformEntry,
  retryWaveform,
  primeFilmstrip,
  nearestFilmstripUrl,
  subscribeFilmstrips,
  type SourceRange,
} from '../media/timelinePreview';
import { clipSourceSecondsAt } from '../media/clipFrameRange';
import { flattenCompounds, useProjectStore } from '../store/projectStore';

/**
 * The insides of a timeline clip: a filmstrip for picture, an amplitude
 * envelope for sound.
 *
 * Both are drawn against the *visible* slice of the clip rather than its whole
 * width. A ten-minute clip at full zoom is tens of thousands of pixels wide, so
 * rendering the entire body would mean thousands of DOM nodes or a canvas far
 * past the browser's maximum bitmap size. The timeline hands down the window it
 * is actually showing and these draw only that, which keeps the cost flat no
 * matter how far in you zoom.
 */
export interface ClipViewport {
  /** Screen pixels per timeline frame at the current zoom. */
  pxPerFrame: number;
  /** Project frame rate - converts trim/rate into source seconds. */
  fps: number;
  /** Full clip width in pixels. */
  width: number;
  /** Body height in pixels. */
  height: number;
  /** Visible window, in pixels relative to the clip's left edge. */
  viewStart: number;
  viewEnd: number;
}

/** Source time shown at a given pixel offset into the clip. */
function sourceSecondsAt(
  clip: TimelineClip,
  xPx: number,
  pxPerFrame: number,
  fps: number,
  clipWidthPx?: number,
): number {
  return clipSourceSecondsAt(clip, xPx, pxPerFrame, fps, clipWidthPx);
}

/** The span of the source file a clip draws from, in seconds. */
export function clipSourceRange(clip: TimelineClip, fps: number): SourceRange {
  const start = clip.trimBefore / fps;
  if (clip.freeze) return { startSeconds: start, endSeconds: start };
  const rate = clip.playbackRate || 1;
  return { startSeconds: start, endSeconds: (clip.trimBefore + clip.durationFrames * rate) / fps };
}

/** Index of the sampled tile nearest a moment. Tiles are ascending by time. */
function nearestTile(tiles: Array<{ seconds: number }>, seconds: number): number {
  let lo = 0;
  let hi = tiles.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (tiles[mid].seconds < seconds) lo = mid + 1;
    else hi = mid;
  }
  // lo is the first sample at or after `seconds`; the one before it may be closer.
  if (lo > 0 && Math.abs(tiles[lo - 1].seconds - seconds) <= Math.abs(tiles[lo].seconds - seconds)) {
    return lo - 1;
  }
  return lo;
}

// ---------------------------------------------------------------------------
// Filmstrip
// ---------------------------------------------------------------------------

/** Never draw a tile narrower than this - below it the strip is just noise. */
const MIN_TILE_WIDTH = 28;

export const ClipFilmstrip: React.FC<{ asset?: MediaAsset; clip: TimelineClip; view: ClipViewport }> = ({
  asset,
  clip,
  view,
}) => {
  const { pxPerFrame, fps, width, height, viewStart, viewEnd } = view;
  const scrubbing = useProjectStore((s) => s.scrubbing);
  const strip = useFilmstrip(asset, clipSourceRange(clip, fps), scrubbing);
  if (!strip || !strip.tiles.length) return null;

  const tileWidth = Math.max(MIN_TILE_WIDTH, Math.round(height * strip.aspect));

  // Clamp the window to the clip, then walk whole tiles across it so tiles keep
  // their positions as you scroll instead of sliding under the cursor.
  const from = Math.max(0, viewStart);
  const to = Math.min(width, viewEnd);
  if (to <= from) return null;

  const firstTile = Math.floor(from / tileWidth);
  const lastTile = Math.ceil(to / tileWidth) - 1;

  const nodes: React.ReactNode[] = [];
  for (let i = firstTile; i <= lastTile; i++) {
    const left = i * tileWidth;
    const seconds = sourceSecondsAt(clip, left + tileWidth / 2, pxPerFrame, fps, width);
    const index = nearestTile(strip.tiles, seconds);
    nodes.push(
      <div
        key={i}
        className="clip-tile"
        style={{ left, width: tileWidth, backgroundImage: `url("${strip.tiles[index].url}")` }}
      />,
    );
  }

  return <div className="clip-film">{nodes}</div>;
};

/**
 * Filmstrip for a section/compound clip: sample nested video/image children
 * across the compound's source window and reuse their tile cache.
 */
export const CompoundFilmstrip: React.FC<{
  clip: TimelineClip;
  sequences: Sequence[];
  assets: MediaAsset[];
  view: ClipViewport;
}> = ({ clip, sequences, assets, view }) => {
  const { pxPerFrame, fps, width, height, viewStart, viewEnd } = view;
  const scrubbing = useProjectStore((s) => s.scrubbing);
  const flat = useMemo(
    () =>
      flattenCompounds([{ ...clip, startFrame: 0 }], sequences).filter(
        (c) => (c.kind === 'video' || c.kind === 'image') && c.assetId,
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [clip.id, clip.trimBefore, clip.durationFrames, clip.playbackRate, clip.sequenceId, sequences],
  );

  const [, bump] = useState(0);
  useEffect(() => subscribeFilmstrips(() => bump((n) => n + 1)), []);

  useEffect(() => {
    if (scrubbing) return;
    for (const child of flat) {
      const asset = assets.find((a) => a.id === child.assetId);
      if (!asset) continue;
      const rate = child.playbackRate || 1;
      primeFilmstrip(asset, {
        startSeconds: child.trimBefore / fps,
        endSeconds: (child.trimBefore + child.durationFrames * rate) / fps,
      });
    }
  }, [flat, assets, fps, scrubbing]);

  if (!flat.length) return null;

  const aspect = (() => {
    for (const child of flat) {
      const a = assets.find((x) => x.id === child.assetId);
      if (a?.width && a?.height) return a.width / a.height;
    }
    return 16 / 9;
  })();
  const tileWidth = Math.max(MIN_TILE_WIDTH, Math.round(height * aspect));
  const from = Math.max(0, viewStart);
  const to = Math.min(width, viewEnd);
  if (to <= from) return null;

  const rate = clip.playbackRate && clip.playbackRate > 0 ? clip.playbackRate : 1;
  const firstTile = Math.floor(from / tileWidth);
  const lastTile = Math.ceil(to / tileWidth) - 1;
  const nodes: React.ReactNode[] = [];

  for (let i = firstTile; i <= lastTile; i++) {
    const left = i * tileWidth;
    const seconds = sourceSecondsAt(clip, left + tileWidth / 2, pxPerFrame, fps, width);
    const local = (seconds * fps - clip.trimBefore) / rate;
    let child =
      flat.find((c) => local >= c.startFrame && local < c.startFrame + c.durationFrames) || null;
    if (!child && flat.length) {
      child = flat.reduce((best, c) => {
        const mid = c.startFrame + c.durationFrames / 2;
        const bestMid = best.startFrame + best.durationFrames / 2;
        return Math.abs(mid - local) < Math.abs(bestMid - local) ? c : best;
      });
    }
    if (!child) continue;
    const asset = assets.find((a) => a.id === child!.assetId);
    if (!asset) continue;
    const childRate = child.playbackRate || 1;
    const localInChild = Math.max(0, local - child.startFrame);
    const childSrc = (child.trimBefore + localInChild * childRate) / fps;
    const childStart = child.trimBefore / fps;
    const childEnd = (child.trimBefore + child.durationFrames * childRate) / fps;
    let url: string | null = null;
    if (asset.kind === 'image') {
      url = asset.url;
    } else {
      url = nearestFilmstripUrl(asset.path, childSrc, {
        minSeconds: childStart,
        maxSeconds: childEnd,
        // Long sections sample coarsely; never blank the strip for drift.
        maxDriftSeconds: Math.max(120, childEnd - childStart + 1),
      });
      if (!url) {
        url = nearestFilmstripUrl(asset.path, childSrc, {
          maxDriftSeconds: 1e9,
        });
      }
    }
    if (!url) continue;
    nodes.push(
      <div
        key={i}
        className="clip-tile"
        style={{ left, width: tileWidth, backgroundImage: `url("${url}")` }}
      />,
    );
  }

  if (!nodes.length) return null;
  return <div className="clip-film">{nodes}</div>;
};

// ---------------------------------------------------------------------------
// Waveform
// ---------------------------------------------------------------------------

/** Chromium refuses canvases past ~65k px on a side; stay well clear. */
const MAX_CANVAS_WIDTH = 8192;

export const ClipWaveform: React.FC<{ asset?: MediaAsset; clip: TimelineClip; view: ClipViewport }> = ({
  asset,
  clip,
  view,
}) => {
  const waveformJob = useWaveformEntry(asset, true);
  const waveform = waveformJob?.status === 'ready' ? waveformJob.value : null;
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const isPlaying = useProjectStore((s) => s.isPlaying);

  const { pxPerFrame, fps, width, height, viewStart, viewEnd } = view;
  // Keep the sampled window stable during small clip moves. Repainting a HiDPI
  // waveform on every pointer frame can block the timeline's drag handler.
  const from = Math.max(0, Math.floor(viewStart / 64) * 64);
  const to = Math.min(width, Math.ceil(viewEnd / 64) * 64);
  const drawWidth = Math.min(MAX_CANVAS_WIDTH, Math.max(0, to - from));

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !waveform || drawWidth <= 0) return;

    let cancelled = false;
    let raf = 0;

    const paint = () => {
      if (cancelled) return;
      const el = canvasRef.current;
      if (!el || !waveform) return;

      // While playing, paint at 1x DPR and step columns so zoom/scroll remounts
      // still show a wave without hitching the audio clock. Never skip paint —
      // skipping left blank canvases when clips re-entered the viewport mid-play.
      const dpr = isPlaying ? 1 : Math.min(2, window.devicePixelRatio || 1);
      const step = isPlaying && drawWidth > 900 ? 2 : 1;
      const pixelWidth = Math.max(1, Math.round(drawWidth * dpr));
      const pixelHeight = Math.max(1, Math.round(height * dpr));
      if (el.width !== pixelWidth) el.width = pixelWidth;
      if (el.height !== pixelHeight) el.height = pixelHeight;

      const ctx = el.getContext('2d');
      if (!ctx) return;
      ctx.clearRect(0, 0, pixelWidth, pixelHeight);
      ctx.fillStyle = 'rgba(4, 24, 30, 0.68)';

      const peaks = waveform.peaks;
      const duration = waveform.durationSeconds || 1;
      const gain = Math.max(0.05, Math.min(2, clip.volume ?? 1));
      const mid = pixelHeight / 2;
      for (let x = 0; x < pixelWidth; x += step) {
        const leftPx = from + x / dpr;
        const rightPx = from + (x + step) / dpr;
        const startSec = sourceSecondsAt(clip, leftPx, pxPerFrame, fps, width);
        const endSec = sourceSecondsAt(clip, rightPx, pxPerFrame, fps, width);

        const a = Math.max(0, Math.min(peaks.length - 1, Math.floor((startSec / duration) * peaks.length)));
        const b = Math.max(a, Math.min(peaks.length - 1, Math.floor((endSec / duration) * peaks.length)));

        let peak = 0;
        for (let i = a; i <= b; i++) if (peaks[i] > peak) peak = peaks[i];

        const half = Math.max(dpr / 2, (peak * gain * pixelHeight * 0.92) / 2);
        ctx.fillRect(x, mid - half, step, half * 2);
      }
    };

    // Defer one frame so playhead/zoom layout settles before we touch the canvas.
    raf = requestAnimationFrame(paint);
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
    };
  }, [waveform, clip.trimBefore, clip.playbackRate, clip.freeze, clip.volume, drawWidth, from, height, pxPerFrame, fps, isPlaying, width]);

  if (drawWidth <= 0) return null;
  if (!waveform) {
    const failed = waveformJob?.status === 'failed';
    return (
      <div className="clip-wave" style={{ left: from, width: drawWidth, height, display: 'flex', alignItems: 'center', padding: '0 6px', color: '#142c32', fontSize: 10 }}>
        {failed && asset ? (
          <button type="button" title={waveformJob.error} style={{ fontSize: 'inherit', pointerEvents: 'auto' }}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => { e.stopPropagation(); retryWaveform(asset); }}>
            Retry waveform
          </button>
        ) : <span role="status">{asset ? 'Loading waveform…' : 'Audio source missing'}</span>}
      </div>
    );
  }

  return (
    <canvas
      ref={canvasRef}
      className="clip-wave"
      style={{ left: from, width: drawWidth, height }}
    />
  );
};
