import { placeAudioClips, syncSectionHolders, packSequencesForMagnet, useProjectStore, type ProjectSnapshot } from '../store/projectStore';
import { normalizeProjectPath } from '../store/projectScope';
import type { MediaAsset, TimelineClip } from '../types';
import { openProjectPath } from './voiceLibrary';

type VoiceProjectState = Pick<ProjectSnapshot,
  'settings' | 'assets' | 'tracks' | 'clips' | 'sequences' | 'activeSequenceId' | 'playhead' | 'magnet' | 'relink'>;
type VoiceProjectPatch = Pick<VoiceProjectState, 'assets' | 'tracks' | 'clips' | 'sequences'> & {
  selectedClipId?: string;
  selectedClipIds?: string[];
};

export interface VoiceProjectTarget {
  projectPath: string;
  read: () => VoiceProjectState;
  update: (edit: (state: VoiceProjectState) => VoiceProjectPatch, historyLabel?: string) => void;
}

let captureProjectTarget: (() => VoiceProjectTarget) | undefined;

/** App owns the parked project tabs; a take keeps its tab even when focus changes. */
export function setVoiceProjectTargetCapture(capture: () => VoiceProjectTarget) {
  captureProjectTarget = capture;
  return () => { if (captureProjectTarget === capture) captureProjectTarget = undefined; };
}

function captureLiveProject(): VoiceProjectTarget {
  const projectPath = openProjectPath();
  const read = () => {
    if (normalizeProjectPath(openProjectPath()) !== normalizeProjectPath(projectPath)) {
      throw new Error('The original speech project is no longer open. The audio and script are saved in its voiceover folder.');
    }
    return useProjectStore.getState();
  };
  return {
    projectPath, read,
    update(edit, label) {
      const state = read();
      const patch = edit(state);
      if (label) state.commit(label);
      useProjectStore.setState(patch);
    },
  };
}

/** Capture synchronously at Approve/Generate, before engine warmup or any await. */
export function captureVoiceDestination(args: { start_seconds?: number; replaceClipIds?: string[] }) {
  const target = captureProjectTarget?.() || captureLiveProject();
  const requested = target.read();
  const sequenceId = requested.activeSequenceId;
  const replaceIds = new Set(args.replaceClipIds || []);
  const replacement = (args.replaceClipIds || [])
    .map(id => requested.clips.find(clip => clip.id === id && clip.kind === 'audio'))
    .find(Boolean);
  const startSeconds = typeof args.start_seconds === 'number' && Number.isFinite(args.start_seconds)
    ? Math.max(0, args.start_seconds)
    : Math.max(0, replacement?.startFrame ?? requested.playhead) / requested.settings.fps;
  const trackId = replacement?.trackId || requested.tracks.find(track => track.kind === 'audio')?.id || '';
  let firstClipId: string | undefined;

  return {
    projectPath: target.projectPath, sequenceId, startSeconds, trackId,
    get fps() { return target.read().settings.fps; },
    place(asset: MediaAsset, incoming: TimelineClip | null, sourceFps: number, stripSpanFrames: number, label?: string) {
      let placedAsset = asset;
      let placedClip: TimelineClip | null = null;
      target.update(state => {
        const onActive = state.activeSequenceId === sequenceId;
        const sequence = state.sequences?.find(seq => seq.id === sequenceId);
        if (incoming && !onActive && !sequence) {
          throw new Error('The original speech timeline or section was removed. The audio and script are saved in its voiceover folder.');
        }
        const scale = state.settings.fps / sourceFps;
        placedAsset = scale === 1 ? asset : { ...asset, durationFrames: Math.max(1, Math.round(asset.durationFrames * scale)) };
        const assets = [...state.assets, placedAsset];
        if (!incoming) return { assets, tracks: state.tracks, clips: state.clips, sequences: state.sequences };

        const clip = { ...incoming, startFrame: Math.round(incoming.startFrame * scale), durationFrames: placedAsset.durationFrames };
        const existing = onActive ? state.clips : sequence!.clips || [];
        const tracks = onActive ? state.tracks : sequence!.tracks || [];
        const withoutReplaced = existing.filter(item => !replaceIds.has(item.id)
          || item.startFrame + item.durationFrames <= clip.startFrame
          || clip.startFrame + Math.round(stripSpanFrames * scale) <= item.startFrame);
        const placement = placeAudioClips(tracks, withoutReplaced, [clip]);
        placedClip = placement.placed[0];

        // Keep a section's holder on Main current without navigating away from the user's view.
        let sequences = (state.sequences || []).map(seq => {
          if (seq.id === sequenceId) return { ...seq, tracks: placement.tracks, clips: placement.clips };
          if (seq.id === state.activeSequenceId) return { ...seq, tracks: state.tracks, clips: state.clips };
          return seq;
        });
        const synced = syncSectionHolders(sequences, sequenceId || '', placement.clips);
        const holderResized = synced.some((seq, index) => seq !== sequences[index]);
        sequences = state.magnet && holderResized
          ? packSequencesForMagnet(synced, state.relink, sequenceId) : synced;
        const active = sequences.find(seq => seq.id === state.activeSequenceId);
        const patch: VoiceProjectPatch = {
          assets, sequences,
          tracks: onActive ? placement.tracks : active?.tracks || state.tracks,
          clips: onActive ? placement.clips : active?.clips || state.clips,
        };
        if (onActive && !firstClipId) {
          patch.selectedClipId = placedClip.id;
          patch.selectedClipIds = [placedClip.id];
        }
        return patch;
      }, label);
      if (placedClip && !firstClipId) firstClipId = (placedClip as TimelineClip).id;
      return { asset: placedAsset, clip: placedClip as TimelineClip | null };
    },
  };
}
