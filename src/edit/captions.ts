/**
 * Auto captions: word timings from the local transcriber (asrWorker, faster-
 * whisper word_timestamps) grouped into readable cues, placed on the timeline
 * as ordinary text clips (editable, styled by a Text look, burned in by the
 * overlay export exactly as the preview draws them) and written out as
 * SubRip (.srt) or WebVTT (.vtt).
 *
 * Pure functions only; the store and the transcription bridge call these.
 */
import type { TimelineClip } from '../types';

export type CaptionWord = { start: number; end: number; text: string };
export type CaptionCue = { start: number; end: number; text: string };

export type CueOptions = {
  /** Longest cue text (characters) before a new cue starts. */
  maxChars?: number;
  /** Longest cue on screen, seconds. */
  maxSeconds?: number;
  /** A pause at least this long always starts a new cue, seconds. */
  pauseSeconds?: number;
  /** Shortest cue on screen (extended into the gap after it when there is room). */
  minSeconds?: number;
};

const DEFAULTS: Required<CueOptions> = { maxChars: 42, maxSeconds: 4, pauseSeconds: 0.6, minSeconds: 0.8 };

/** Join word tokens the way they are spoken: no space before punctuation. */
export function joinWords(words: string[]): string {
  let out = '';
  for (const raw of words) {
    const w = raw.trim();
    if (!w) continue;
    if (!out) out = w;
    else if (/^[,.;:!?%)\]}'’”…]/.test(w) || /^['’](s|t|re|ve|ll|d|m)\b/i.test(w)) out += w;
    else out += ` ${w}`;
  }
  return out;
}

/**
 * Group words (seconds, sorted or not) into caption cues. A cue ends at a long
 * pause, when it would run past maxChars or maxSeconds, or after a sentence
 * end once it has been up long enough to read.
 */
export function wordsToCues(input: CaptionWord[], options: CueOptions = {}): CaptionCue[] {
  const o = { ...DEFAULTS, ...options };
  const words = input
    .filter((w) => w && Number.isFinite(w.start) && Number.isFinite(w.end) && String(w.text || '').trim())
    .map((w) => ({ start: w.start, end: Math.max(w.start, w.end), text: String(w.text).trim() }))
    .sort((a, b) => a.start - b.start);
  const cues: CaptionCue[] = [];
  let cur: { start: number; end: number; words: string[] } | null = null;
  const flush = () => {
    if (cur && cur.words.length) cues.push({ start: cur.start, end: cur.end, text: joinWords(cur.words) });
    cur = null;
  };
  for (const w of words) {
    if (cur) {
      const c: { start: number; end: number; words: string[] } = cur;
      const nextText = joinWords([...c.words, w.text]);
      const pause = w.start - c.end;
      const lastWord = c.words[c.words.length - 1] || '';
      const sentenceEnd = /[.!?…]["'’”)]*$/.test(lastWord) && c.end - c.start >= 1.2;
      const clauseEnd = /[,;:]$/.test(lastWord) && joinWords(c.words).length >= o.maxChars * 0.6;
      if (pause >= o.pauseSeconds || nextText.length > o.maxChars || w.end - c.start > o.maxSeconds || sentenceEnd || clauseEnd) {
        flush();
      }
    }
    if (!cur) cur = { start: w.start, end: w.end, words: [w.text] };
    else {
      cur.words.push(w.text);
      cur.end = Math.max(cur.end, w.end);
    }
  }
  flush();
  // Minimum on-screen time, never running into the next cue.
  for (let i = 0; i < cues.length; i++) {
    const cue = cues[i]!;
    const next = cues[i + 1];
    if (cue.end - cue.start < o.minSeconds) {
      cue.end = Math.min(cue.start + o.minSeconds, next ? next.start : Infinity);
    }
  }
  return cues;
}

/**
 * Segment-only transcripts (the CLI fallback has no word timings): spread each
 * segment's words evenly over it, then group as usual.
 */
export function segmentsToWords(segments: CaptionWord[]): CaptionWord[] {
  const out: CaptionWord[] = [];
  for (const s of segments) {
    const tokens = String(s.text || '').trim().split(/\s+/).filter(Boolean);
    if (!tokens.length || !(s.end > s.start)) continue;
    const step = (s.end - s.start) / tokens.length;
    tokens.forEach((t, i) => out.push({ start: s.start + i * step, end: s.start + (i + 1) * step, text: t }));
  }
  return out;
}

/**
 * Source-time words of one clip (seconds in the media file) to timeline
 * seconds, dropping words outside what the clip plays.
 */
export function clipWordsToTimeline(words: CaptionWord[], clip: Pick<TimelineClip, 'startFrame' | 'durationFrames' | 'trimBefore' | 'playbackRate'>, fps: number): CaptionWord[] {
  const rate = clip.playbackRate && clip.playbackRate > 0 ? clip.playbackRate : 1;
  const srcIn = clip.trimBefore / fps;
  const srcOut = srcIn + (clip.durationFrames * rate) / fps;
  const toTimeline = (t: number) => clip.startFrame / fps + (t - srcIn) / rate;
  return words
    .filter((w) => w.end > srcIn && w.start < srcOut)
    .map((w) => ({
      start: toTimeline(Math.max(srcIn, w.start)),
      end: toTimeline(Math.min(srcOut, w.end)),
      text: w.text,
    }));
}

/**
 * Words from several clips on one timeline: sorted, and a word that overlaps
 * one already kept (the same speech heard on two tracks) is dropped.
 */
export function mergeTimelineWords(lists: CaptionWord[][]): CaptionWord[] {
  const all = lists.flat().sort((a, b) => a.start - b.start);
  const out: CaptionWord[] = [];
  for (const w of all) {
    const last = out[out.length - 1];
    if (last && w.start < last.end - 0.05) continue;
    out.push(w);
  }
  return out;
}

function stamp(seconds: number, sep: ',' | '.'): string {
  const ms = Math.max(0, Math.round(seconds * 1000));
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  const r = ms % 1000;
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${p(h)}:${p(m)}:${p(s)}${sep}${p(r, 3)}`;
}

/** Break a long cue into at most two balanced lines for the subtitle file. */
export function wrapCueText(text: string, maxLine = 42): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLine || clean.includes('\n')) return clean;
  const mid = clean.length / 2;
  let best = -1;
  for (let i = 0; i < clean.length; i++) {
    if (clean[i] === ' ' && (best < 0 || Math.abs(i - mid) < Math.abs(best - mid))) best = i;
  }
  return best < 0 ? clean : `${clean.slice(0, best)}\n${clean.slice(best + 1)}`;
}

export function cuesToSrt(cues: CaptionCue[]): string {
  return cues
    .filter((c) => c.end > c.start && c.text.trim())
    .map((c, i) => `${i + 1}\n${stamp(c.start, ',')} --> ${stamp(c.end, ',')}\n${wrapCueText(c.text)}\n`)
    .join('\n');
}

export function cuesToVtt(cues: CaptionCue[]): string {
  const body = cues
    .filter((c) => c.end > c.start && c.text.trim())
    .map((c) => `${stamp(c.start, '.')} --> ${stamp(c.end, '.')}\n${wrapCueText(c.text).replace(/-->/g, '->')}\n`)
    .join('\n');
  return `WEBVTT\n\n${body}`;
}

/** The caption clips on a timeline as cues (timeline seconds), in order. */
export function captionCuesFromClips(clips: TimelineClip[], fps: number): CaptionCue[] {
  return clips
    .filter((c) => c.kind === 'text' && c.caption && c.durationFrames > 0)
    .sort((a, b) => a.startFrame - b.startFrame)
    .map((c) => ({ start: c.startFrame / fps, end: (c.startFrame + c.durationFrames) / fps, text: String(c.text || '').trim() }))
    .filter((c) => c.text);
}

/** Cues (seconds) to whole timeline frames; touching cues stay touching. */
export function cuesToFrames(cues: CaptionCue[], fps: number): { startFrame: number; durationFrames: number; text: string }[] {
  const out: { startFrame: number; durationFrames: number; text: string }[] = [];
  for (const c of cues) {
    let start = Math.round(c.start * fps);
    const end = Math.round(c.end * fps);
    const prev = out[out.length - 1];
    if (prev && start < prev.startFrame + prev.durationFrames) start = prev.startFrame + prev.durationFrames;
    if (end - start < 1) continue;
    out.push({ startFrame: start, durationFrames: end - start, text: c.text });
  }
  return out;
}
