/**
 * Auto captions: transcribe what the timeline plays (on-device, word timings)
 * and turn it into caption clips. See src/edit/captions.ts for the grouping
 * and the subtitle file formats.
 */
import type { MediaAsset, TimelineClip } from '../types';
import { applyTrackFlags, flattenCompounds, useProjectStore } from '../store/projectStore';
import {
  captionCuesFromClips,
  clipWordsToTimeline,
  cuesToFrames,
  cuesToSrt,
  cuesToVtt,
  mergeTimelineWords,
  segmentsToWords,
  wordsToCues,
  type CaptionWord,
} from '../edit/captions';

/** Clips whose sound is heard: selected ones when any carry sound, else the whole programme minus music. */
export function captionSources(
  clips: TimelineClip[],
  assets: MediaAsset[],
  selectedIds: string[],
): TimelineClip[] {
  const byId = new Map(assets.map((a) => [a.id, a]));
  const sounding = clips.filter((c) => {
    if ((c.volume ?? 1) <= 0 || c.freeze) return false;
    const asset = byId.get(c.assetId || '');
    if (!asset?.path) return false;
    if (c.kind === 'audio') return true;
    return c.kind === 'video' && !c.audioDetached && asset.hasAudio !== false;
  });
  const picked = selectedIds.length
    ? sounding.filter((c) => selectedIds.includes(c.id) || selectedIds.includes(c.id.split(':')[0] || ''))
    : [];
  if (picked.length) return picked;
  return sounding.filter((c) => !c.musicGeneration && !byId.get(c.assetId || '')?.musicGeneration);
}

export type CaptionProgress = (message: string, done: number, total: number) => void;

/**
 * Transcribe every source clip's own window and place the captions. Returns
 * the number of captions made, or an error.
 */
export async function generateCaptions(lookId: string, onProgress?: CaptionProgress): Promise<{ ok: true; count: number } | { ok: false; error: string }> {
  const bridge = window.cuetwin;
  if (!bridge?.transcribeMedia) return { ok: false, error: 'Auto captions need the CueTwin desktop app.' };
  const state = useProjectStore.getState();
  const fps = state.settings.fps || 30;
  const selected = state.selectedClipIds.length ? state.selectedClipIds : state.selectedClipId ? [state.selectedClipId] : [];
  const playable = applyTrackFlags(flattenCompounds(state.clips, state.sequences, 0, state.tracks), state.tracks);
  const sources = captionSources(playable, state.assets, selected);
  if (!sources.length) return { ok: false, error: 'Nothing on the timeline has speech to caption. Add a voiceover or a clip with sound.' };
  const byId = new Map(state.assets.map((a) => [a.id, a]));
  const lists: CaptionWord[][] = [];
  let failures = 0;
  let lastError = '';
  for (let i = 0; i < sources.length; i++) {
    const clip = sources[i]!;
    const asset = byId.get(clip.assetId || '')!;
    onProgress?.(`Listening to ${clip.name || 'clip'} (${i + 1}/${sources.length})...`, i, sources.length);
    const rate = clip.playbackRate && clip.playbackRate > 0 ? clip.playbackRate : 1;
    const startSeconds = clip.trimBefore / fps;
    const durationSeconds = (clip.durationFrames * rate) / fps;
    const res = await bridge.transcribeMedia(asset.path!, {
      jobId: `captions:${clip.id}`,
      startSeconds,
      durationSeconds,
      wordTimestamps: true,
    }).catch((err: Error) => ({ ok: false as const, error: err.message }));
    if (!res?.ok) {
      failures++;
      lastError = res?.error || 'transcription failed';
      continue;
    }
    const words: CaptionWord[] = Array.isArray(res.words) && res.words.length
      ? res.words.map((w) => ({ start: w.start, end: w.end, text: w.text }))
      : segmentsToWords(res.segments || []);
    lists.push(clipWordsToTimeline(words, clip, fps));
  }
  if (!lists.length) return { ok: false, error: `Could not transcribe: ${lastError}` };
  const cues = wordsToCues(mergeTimelineWords(lists));
  if (!cues.length) return { ok: false, error: 'No speech was detected.' };
  const count = useProjectStore.getState().setCaptions(cuesToFrames(cues, fps), lookId);
  onProgress?.(failures ? `Made ${count} captions (${failures} clip(s) could not be read).` : `Made ${count} captions.`, sources.length, sources.length);
  return { ok: true, count };
}

/** Write the timeline's caption clips to an .srt or .vtt file (asks where). */
export async function saveCaptionFile(format: 'srt' | 'vtt'): Promise<{ ok: boolean; path?: string; error?: string; cancelled?: boolean }> {
  const bridge = window.cuetwin;
  if (!bridge?.saveCaptions) return { ok: false, error: 'Saving captions needs the CueTwin desktop app.' };
  const state = useProjectStore.getState();
  const cues = captionCuesFromClips(state.clips, state.settings.fps || 30);
  if (!cues.length) return { ok: false, error: 'There are no captions yet - generate them first.' };
  const content = format === 'vtt' ? cuesToVtt(cues) : cuesToSrt(cues);
  return bridge.saveCaptions({ content, format, projectPath: null });
}
