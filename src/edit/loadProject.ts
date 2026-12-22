/**
 * Open a prepared edit straight into the timeline.
 *
 * An edit computed elsewhere (by `smart_edit`, or offline) is just a list of
 * source spans plus speeds. This imports the referenced files, probes them so
 * durations are real, remuxes anything the preview cannot play, and lays the
 * spans down as clips - so a finished cut can be inspected and tuned instead of
 * being rebuilt by hand every time.
 */
import { useProjectStore } from '../store/projectStore';
import type { TimelineClip } from '../types';
import { v4 as uuid } from 'uuid';

export interface ProjectClipSpec {
  sourcePath: string;
  startSeconds: number;
  /** Source seconds consumed, before playbackRate. */
  durationSeconds: number;
  playbackRate?: number;
  label?: string;
}

export interface ProjectFile {
  version?: number;
  name?: string;
  assets?: Array<{ path: string; name?: string }>;
  clips?: ProjectClipSpec[];
}

export interface LoadResult {
  ok: boolean;
  error?: string;
  clipCount?: number;
  assetCount?: number;
  outputSeconds?: number;
  missing?: string[];
}

function baseName(p: string) {
  const parts = p.split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

function extOf(p: string) {
  const m = /\.([a-z0-9]+)$/i.exec(p);
  return m ? m[1].toLowerCase() : '';
}

export async function loadProject(
  project: ProjectFile,
  onStatus?: (message: string) => void,
): Promise<LoadResult> {
  const bridge = window.cuetwin;
  if (!bridge?.probeMedia) return { ok: false, error: 'Desktop bridge unavailable.' };

  const specs = (project.clips || []).filter((c) => c && c.sourcePath && c.durationSeconds > 0);
  if (!specs.length) return { ok: false, error: 'Project has no clips.' };

  // Every distinct file referenced, whether or not it was listed in `assets`.
  const paths = Array.from(
    new Set([...(project.assets || []).map((a) => a.path), ...specs.map((c) => c.sourcePath)]),
  );

  const store = useProjectStore.getState();
  const fps = store.settings.fps;

  const created = store.importAssets(
    paths.map((p) => ({ path: p, name: baseName(p), url: `file:///${p.replace(/\\/g, '/')}`, ext: extOf(p) })),
  );

  const byPath = new Map<string, (typeof created)[number]>();
  created.forEach((a) => byPath.set(a.path, a));

  const missing: string[] = [];
  for (const asset of created) {
    onStatus?.(`Reading ${asset.name}...`);
    const probe = await bridge.probeMedia(asset.path);
    if (!probe.ok) {
      missing.push(asset.path);
      continue;
    }
    useProjectStore.getState().updateAsset(asset.id, {
      durationFrames: Math.max(1, Math.round((probe.durationSeconds || 0) * fps)),
      width: probe.width,
      height: probe.height,
      fps: probe.fps,
      frameRate: probe.frameRate,
      hasAudio: probe.hasAudio,
      probed: true,
    });
    if (bridge.prepareMedia) {
      const prepared = await bridge.prepareMedia(asset.path, { jobId: asset.id });
      if (
        prepared.ok &&
        prepared.playableUrl &&
        prepared.playablePath &&
        prepared.playablePath !== asset.path
      ) {
        useProjectStore.getState().updateAsset(asset.id, { url: prepared.playableUrl });
      }
    }
  }

  const live = useProjectStore.getState();
  const videoTrack = live.tracks.find((t) => t.kind === 'video')!.id;
  // Audio-only sources (a voiceover bench, music) go on the audio track as
  // audio clips; laying a WAV on V1 as a "video" clip renders nothing and
  // used to leave the preview black for its whole span.
  const audioTrack = (live.tracks.find((t) => t.kind === 'audio') || live.tracks[0]).id;

  live.setPlaying(false);
  live.commit(`Open ${project.name || 'project'}`);
  live.replaceClips([]);

  const clips: TimelineClip[] = [];
  // Each track keeps its own cursor so an audio spec never lands on top of the
  // previous audio clip, while video and audio can still run side by side.
  const cursors: Record<string, number> = {};
  specs.forEach((spec, i) => {
    const asset = byPath.get(spec.sourcePath);
    if (!asset || missing.includes(spec.sourcePath)) return;
    const current = useProjectStore.getState().assets.find((a) => a.id === asset.id) || asset;
    const isAudio = current.kind === 'audio';
    const trackId = isAudio ? audioTrack : videoTrack;
    const rate = spec.playbackRate && spec.playbackRate > 0 ? spec.playbackRate : 1;
    const sourceFrames = Math.max(1, Math.round(spec.durationSeconds * fps));
    const durationFrames = Math.max(1, Math.round(sourceFrames / rate));
    const startFrame = cursors[trackId] ?? 0;
    clips.push({
      id: uuid(),
      assetId: asset.id,
      linkId: `link-${asset.id}-${i}`,
      kind: isAudio ? 'audio' : 'video',
      trackId,
      name: spec.label && isAudio ? spec.label : `${clock(spec.startSeconds)}${rate !== 1 ? ` - ${rate}x` : ''}`,
      startFrame,
      durationFrames,
      trimBefore: Math.round(spec.startSeconds * fps),
      volume: 1,
      playbackRate: rate,
      speedReason: isAudio ? undefined : spec.label,
      src: current.url,
      color: current.thumbColor,
    });
    // A short beat between voice lines so each one can be judged on its own.
    cursors[trackId] = startFrame + durationFrames + (isAudio ? Math.round(fps * 0.5) : 0);
  });
  const cursor = Math.max(0, ...Object.values(cursors));

  if (!clips.length) {
    return { ok: false, error: 'None of the project\'s source files could be read.', missing };
  }

  useProjectStore.getState().appendClips(clips);
  useProjectStore.getState().setPlayhead(0);

  return {
    ok: true,
    clipCount: clips.length,
    assetCount: created.length - missing.length,
    outputSeconds: Number((cursor / fps).toFixed(1)),
    missing: missing.length ? missing : undefined,
  };
}

function clock(seconds: number) {
  const s = Math.max(0, Math.floor(seconds));
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, '0')}`;
}
