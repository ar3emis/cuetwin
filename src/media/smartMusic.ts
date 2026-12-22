import { v4 as uuid } from 'uuid';
import { useProjectStore, flattenCompounds, applyTrackFlags } from '../store/projectStore';
import { openProjectPath } from './voiceLibrary';
import type { MediaAsset, MusicGenerationMeta, MusicTimelineInput, SmartMusicResult } from '../types';

export function musicTimeline(startSeconds: number, endSeconds: number): MusicTimelineInput {
  const state = useProjectStore.getState();
  const fps = state.settings.fps;
  const sequences = state.sequences.map(s => s.id === state.activeSequenceId ? { ...s, clips: state.clips, tracks: state.tracks } : s);
  const tracks = [...state.tracks, ...sequences.filter(s => s.id !== state.activeSequenceId).flatMap(s => s.tracks)];
  const visible = applyTrackFlags(flattenCompounds(state.clips, sequences, 0, state.tracks), state.tracks);
  const byAsset = new Map(state.assets.map(a => [a.id, a]));
  return {
    fps, startFrame: Math.max(0, Math.round(startSeconds * fps)), endFrame: Math.round(endSeconds * fps),
    clips: visible.filter(c => c.kind === 'audio' || c.kind === 'video' || c.kind === 'image').map(c => {
      const asset = c.assetId ? byAsset.get(c.assetId) : undefined;
      const track = tracks.find(t => t.id === c.trackId);
      const music = c.musicGeneration || asset?.musicGeneration || /\b(bgm|music|soundtrack)\b/i.test(`${c.name} ${track?.name}`);
      return { id: c.id, kind: c.kind, name: c.name, path: asset?.path || '', startFrame: c.startFrame, durationFrames: c.durationFrames, trimBefore: c.trimBefore, playbackRate: c.playbackRate, freeze: c.freeze, volume: c.kind === 'audio' ? c.volume : 0, isNarration: c.kind === 'audio' && !music && !!(c.voiceGeneration || asset?.voiceGeneration || /\b(voice|narration|dialogue|speech)\b/i.test(`${c.name} ${track?.name}`)) };
    }),
  };
}

export function musicTimelineKey(timeline: MusicTimelineInput): string {
  return JSON.stringify({ ...timeline, clips: timeline.clips.filter(c => c.kind !== 'audio' || c.isNarration) });
}

export function insertSmartMusic(result: SmartMusicResult, projectPath: string, sequenceId: string): void {
  const state = useProjectStore.getState();
  if (openProjectPath() !== projectPath || state.activeSequenceId !== sequenceId) throw new Error('Return to the timeline where this music was generated before adding it.');
  if (state.assets.some(a => a.path === result.path) && state.clips.some(c => c.src === result.url)) throw new Error('This music is already on the timeline.');
  const generation: MusicGenerationMeta = result.generation;
  const existing = state.assets.find(a => a.path === result.path);
  const asset: MediaAsset = existing || { id: uuid(), name: generation.plan.title, kind: 'audio', path: result.path, url: result.url, durationFrames: result.durationFrames, hasAudio: true, probed: true, thumbColor: '#4fd1c5', musicGeneration: generation };
  const track = { id: uuid(), kind: 'audio' as const, name: 'Smart BGM', locked: false, muted: false };
  // One undo step. A dedicated track keeps the exact requested range intact.
  state.commit('Add Smart BGM');
  const clipId = uuid();
  useProjectStore.setState(s => ({ assets: existing ? s.assets : [...s.assets, asset], tracks: [...s.tracks, track], clips: [...s.clips, { id: clipId, assetId: asset.id, kind: 'audio', trackId: track.id, name: asset.name, startFrame: generation.plan.startFrame, durationFrames: result.durationFrames, trimBefore: 0, volume: 1, src: result.url, color: asset.thumbColor, musicGeneration: generation }], selectedClipId: clipId, selectedClipIds: [clipId] }));
}
