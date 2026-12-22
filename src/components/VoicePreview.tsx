import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useProjectStore } from '../store/projectStore';
import { stopAllAuditionExcept } from '../media/previewAudio';
import { isPreviewAudioMuted, subscribePreviewAudioMute } from '../media/playbackHold';

/**
 * Compact player for a freshly generated take: waveform, playhead, and
 * click-to-seek, so a line can be judged without leaving the Voice Clone tab
 * or adding it to the timeline first.
 *
 * Peaks are computed in the renderer from the decoded audio rather than asked
 * of ffmpeg: the take is already being downloaded to play it, decoding it costs
 * a few milliseconds, and it avoids needing the file's path on disk - the
 * engine serves generated audio over HTTP, not from the project folder.
 */

const BUCKETS = 320;

function useWaveform(src: string | null) {
  const [peaks, setPeaks] = useState<number[] | null>(null);

  useEffect(() => {
    if (!src) {
      setPeaks(null);
      return;
    }
    let cancelled = false;
    setPeaks(null);

    (async () => {
      try {
        const res = await fetch(src);
        const bytes = await res.arrayBuffer();
        const Ctx: typeof AudioContext =
          window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        const ctx = new Ctx();
        const buffer = await ctx.decodeAudioData(bytes);
        const data = buffer.getChannelData(0);
        const per = Math.max(1, Math.floor(data.length / BUCKETS));
        const out: number[] = [];
        let max = 0;
        for (let i = 0; i < BUCKETS; i++) {
          let peak = 0;
          const start = i * per;
          for (let j = start; j < start + per && j < data.length; j += 4) {
            const v = Math.abs(data[j]);
            if (v > peak) peak = v;
          }
          out.push(peak);
          if (peak > max) max = peak;
        }
        void ctx.close();
        if (!cancelled) setPeaks(max > 0 ? out.map((p) => p / max) : out);
      } catch {
        if (!cancelled) setPeaks(null);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [src]);

  return peaks;
}

function clock(seconds: number) {
  if (!Number.isFinite(seconds)) return '0:00';
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

export const VoicePreview: React.FC<{
  src: string | null;
  variant?: 'clone' | 'studio';
  compact?: boolean;
}> = ({ src, variant = 'clone', compact }) => {
  const audioRef = useRef<HTMLAudioElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const peaks = useWaveform(src);
  const previewMuted = useSyncExternalStore(subscribePreviewAudioMute, isPreviewAudioMuted, () => false);

  // A new take replaces whatever was playing.
  useEffect(() => {
    const element = audioRef.current;
    element?.pause();
    setPlaying(false);
    setTime(0);
    setDuration(0);
    return () => { element?.pause(); };
  }, [src]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    canvas.width = Math.max(1, Math.floor(w * dpr));
    canvas.height = Math.max(1, Math.floor(h * dpr));
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);

    const studio = variant === 'studio';
    if (!peaks) {
      ctx.fillStyle = studio ? 'rgba(61,214,198,0.18)' : 'rgba(192,132,252,0.18)';
      ctx.fillRect(0, h / 2 - 1, w, 2);
      return;
    }

    const played = duration > 0 ? (time / duration) * w : 0;
    const barW = w / peaks.length;
    for (let i = 0; i < peaks.length; i++) {
      const x = i * barW;
      // A floor keeps silence visible as a thin line rather than a gap.
      const bar = Math.max(1.5, peaks[i] * (h * 0.86));
      ctx.fillStyle = x < played
        ? (studio ? '#3dd6c6' : '#c084fc')
        : (studio ? 'rgba(61,214,198,0.32)' : 'rgba(192,132,252,0.32)');
      ctx.fillRect(x, (h - bar) / 2, Math.max(1, barW - 1), bar);
    }
  }, [peaks, time, duration, variant]);

  useEffect(() => {
    const el = audioRef.current;
    if (!el) return;
    el.muted = previewMuted;
    if (previewMuted) el.pause();
  }, [previewMuted, src]);

  if (!src) return null;

  const toggle = () => {
    const el = audioRef.current;
    if (!el) return;
    if (previewMuted) {
      el.pause();
      return;
    }
    if (el.paused) {
      useProjectStore.getState().setPlaying(false);
      stopAllAuditionExcept('voice', el);
      void el.play().catch(() => setPlaying(false));
    }
    else el.pause();
  };

  const seek = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const el = audioRef.current;
    const canvas = canvasRef.current;
    if (!el || !canvas || !duration) return;
    const rect = canvas.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    el.currentTime = ratio * duration;
    setTime(el.currentTime);
  };

  return (
    <div className={`voice-preview${variant === 'studio' ? ' studio' : ''}${compact ? ' compact' : ''}`}>
      <button
        type="button"
        className="voice-preview-play"
        onClick={toggle}
        title={playing ? 'Pause' : 'Play'}
        aria-label={playing ? 'Pause preview' : 'Play preview'}
      >
 {playing ? '' : ''}
      </button>
      <canvas ref={canvasRef} className="voice-preview-wave" onClick={seek} />
      <span className="voice-preview-time">
        {clock(time)} / {clock(duration)}
      </span>
      <audio
        ref={audioRef}
        src={src}
        muted={previewMuted}
        preload="metadata"
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)}
        onTimeUpdate={(e) => setTime(e.currentTarget.currentTime)}
        onLoadedMetadata={(e) => setDuration(e.currentTarget.duration)}
      />
    </div>
  );
};
