import type { MediaAsset, MediaKind } from '../types';

/** Same-project folder moves and timeline drops (asset ids in the live store). */
export const ASSET_MIME = 'application/cuetwin-asset';
/** Portable file records so a drop into another project can copy the media. */
export const ASSET_FILES_MIME = 'application/cuetwin-asset-files';

export type AssetFilePayload = {
  path: string;
  name: string;
  url: string;
  ext: string;
  kind: MediaKind;
  durationFrames?: number;
  width?: number;
  height?: number;
  fps?: number;
  frameRate?: number;
  hasAudio?: boolean;
  probed?: boolean;
  thumbnailUrl?: string;
  thumbColor?: string;
  recording?: boolean;
  /** Timeline rate of the source project: durationFrames is counted at it. */
  timelineFps?: number;
  voiceGeneration?: MediaAsset['voiceGeneration'];
};

let liveIds: string[] = [];
let liveFiles: AssetFilePayload[] = [];

export function beginAssetDrag(ids: string[], files: AssetFilePayload[]) {
  liveIds = ids.slice();
  liveFiles = files.slice();
}

export function endAssetDrag() {
  liveIds = [];
  liveFiles = [];
}

export function peekDragIds() {
  return liveIds.slice();
}

export function peekDragFiles() {
  return liveFiles.slice();
}

export function isAssetDragTypes(types: readonly string[]) {
  return types.includes(ASSET_MIME) || types.includes(ASSET_FILES_MIME);
}

export function extOfMedia(name: string, filePath: string) {
  const base = name || filePath;
  const m = /\.[a-z0-9]+$/i.exec(base);
  return (m ? m[0] : '').toLowerCase();
}

export function payloadFromAssets(assets: MediaAsset[], timelineFps?: number): AssetFilePayload[] {
  return assets
    .filter((asset) => asset.path)
    .map((asset) => ({
      path: asset.path,
      name: asset.name,
      url: asset.url,
      ext: extOfMedia(asset.name, asset.path),
      kind: asset.kind,
      durationFrames: asset.durationFrames,
      width: asset.width,
      height: asset.height,
      fps: asset.fps,
      frameRate: asset.frameRate,
      hasAudio: asset.hasAudio,
      probed: asset.probed,
      thumbnailUrl: asset.thumbnailUrl,
      thumbColor: asset.thumbColor,
      recording: Boolean(asset.recordingStatus),
      timelineFps: timelineFps && timelineFps > 0 ? timelineFps : undefined,
      voiceGeneration: asset.voiceGeneration,
    }));
}

export function parseAssetIds(raw: string): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.map(String).filter(Boolean);
    if (parsed && Array.isArray(parsed.ids)) return parsed.ids.map(String).filter(Boolean);
    return [String(parsed)];
  } catch {
    return raw ? [raw] : [];
  }
}

export function parseAssetFiles(raw: string): AssetFilePayload[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed) ? parsed : parsed?.files;
    if (!Array.isArray(list)) return [];
    return list
      .map((row) => ({
        path: String(row?.path || ''),
        name: String(row?.name || ''),
        url: String(row?.url || ''),
        ext: String(row?.ext || extOfMedia(String(row?.name || ''), String(row?.path || ''))),
        kind: (row?.kind === 'audio' || row?.kind === 'image' ? row.kind : 'video') as MediaKind,
        durationFrames: Number(row?.durationFrames) || undefined,
        width: Number(row?.width) || undefined,
        height: Number(row?.height) || undefined,
        fps: Number(row?.fps) || undefined,
        frameRate: Number(row?.frameRate) || undefined,
        hasAudio: typeof row?.hasAudio === 'boolean' ? row.hasAudio : undefined,
        probed: Boolean(row?.probed) || undefined,
        thumbnailUrl: row?.thumbnailUrl ? String(row.thumbnailUrl) : undefined,
        thumbColor: row?.thumbColor ? String(row.thumbColor) : undefined,
        recording: Boolean(row?.recording),
        timelineFps: Number(row?.timelineFps) || undefined,
        voiceGeneration: row?.voiceGeneration?.kind === 'voice' && typeof row.voiceGeneration.script === 'string'
          ? row.voiceGeneration as MediaAsset['voiceGeneration'] : undefined,
      }))
      .filter((row) => row.path);
  } catch {
    return [];
  }
}

export function filesFromDragEvent(event: { dataTransfer: DataTransfer | null }): AssetFilePayload[] {
  const dt = event.dataTransfer;
  const fromMime = parseAssetFiles(dt?.getData(ASSET_FILES_MIME) || '');
  return fromMime.length ? fromMime : peekDragFiles();
}

export function idsFromDragEvent(event: { dataTransfer: DataTransfer | null }): string[] {
  const dt = event.dataTransfer;
  const fromMime = parseAssetIds(dt?.getData(ASSET_MIME) || '');
  return fromMime.length ? fromMime : peekDragIds();
}
