import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { toast } from '../ui/toast';
import { useProjectStore } from '../store/projectStore';
import { decodeAudioPeaks, drawAudioSpectrum, grabVideoPoster } from '../media/mediaThumbs';
import { useWaveform, useWaveformEntry } from '../media/timelinePreview';
import { TransitionsPanel } from './TransitionsPanel';
import { TemplatesPanel } from './TemplatesPanel';
import { EffectsPanel } from './EffectsPanel';
import { TextPanel } from './TextPanel';
import type { MediaAsset, MediaFolder } from '../types';
import {
  ASSET_FILES_MIME,
  ASSET_MIME,
  beginAssetDrag,
  endAssetDrag,
  filesFromDragEvent,
  payloadFromAssets,
  peekDragIds,
} from '../media/assetDrag';

export type ImportedMediaFile = { path: string; name: string; url: string; ext: string; voiceGeneration?: MediaAsset['voiceGeneration'] };

const ALL_ID = '__all__';
const ROOT_ID = '__root__';
const KIND_VIDEO = '__kind_video__';
const KIND_AUDIO = '__kind_audio__';
const KIND_IMAGE = '__kind_image__';
const KIND_VIEWS: { id: string; label: string; kind: MediaAsset['kind'] }[] = [
  { id: KIND_VIDEO, label: 'Videos', kind: 'video' },
  { id: KIND_AUDIO, label: 'Audios', kind: 'audio' },
  { id: KIND_IMAGE, label: 'Images', kind: 'image' },
];
const FOLDER_MIME = 'application/cuetwin-folder';
const fileThumbRetries = new Set<string>();

function isKindView(viewId: string): boolean {
  return viewId === KIND_VIDEO || viewId === KIND_AUDIO || viewId === KIND_IMAGE;
}

function kindForView(viewId: string): MediaAsset['kind'] | null {
  const row = KIND_VIEWS.find((k) => k.id === viewId);
  return row ? row.kind : null;
}

/**
 * Cards per block of the media grid. A block that is scrolled out of view
 * skips style, layout and paint (content-visibility in app.css), so a bin of a
 * thousand items costs about what one screenful costs. One grid of every card
 * made the browser re-lay-out all of them on each playhead tick: 40-70 ms a
 * frame with 1,017 assets, and playback crawled at a third of real speed.
 */
const MEDIA_GRID_PAGE = 24;

function pageMediaCards(cards: React.ReactElement[]): React.ReactElement[] {
  const pages: React.ReactElement[] = [];
  for (let i = 0; i < cards.length; i += MEDIA_GRID_PAGE) {
    pages.push(
      <div key={i} className="media-grid-page">
        {cards.slice(i, i + MEDIA_GRID_PAGE)}
      </div>,
    );
  }
  return pages;
}

function mediaThumbAspectStyle(asset: MediaAsset): React.CSSProperties | undefined {
  const w = Number(asset.width);
  const h = Number(asset.height);
  if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
    return { ['--media-thumb-aspect' as string]: `${w} / ${h}` } as React.CSSProperties;
  }
  return undefined;
}

const MediaThumbBadges: React.FC<{
  asset: MediaAsset;
  inUse?: boolean;
  statusLabel: string | null;
}> = ({ asset, inUse, statusLabel }) => (
  <>
    {statusLabel ? (
      <span className={'media-thumb-status' + (asset.recordingStatus === 'recording' ? ' rec' : ' saving')}>
        {asset.recordingStatus === 'recording' ? <i className="media-thumb-rec-dot" aria-hidden /> : null}
        {statusLabel}
      </span>
    ) : asset.kind !== 'audio' ? (
      <span className="media-thumb-kind">{asset.kind.toUpperCase()}</span>
    ) : null}
    {inUse ? (
      <span className="media-thumb-inuse" title="Used on a timeline" aria-label="In use">
 
      </span>
    ) : null}
  </>
);

const AudioSpectrumThumb: React.FC<{ asset: MediaAsset; inUse?: boolean; live?: boolean }> = ({
  asset,
  inUse,
  live,
}) => {
  const thumbRef = useRef<HTMLDivElement>(null);
  const [nearViewport, setNearViewport] = useState(false);
  useEffect(() => {
    const element = thumbRef.current;
    if (!element) return;
    const observer = new IntersectionObserver(([entry]) => setNearViewport(entry.isIntersecting), { rootMargin: '200px' });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const waveform = useWaveform(nearViewport ? asset : undefined);
  const waveJob = useWaveformEntry(nearViewport ? asset : undefined);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [localPeaks, setLocalPeaks] = useState<number[] | null>(null);

  useEffect(() => {
    if (!nearViewport) return;
    if (waveform?.peaks?.length) {
      setLocalPeaks(null);
      return;
    }
    if (waveJob?.status === 'loading') return;
    if (!asset.url) return;
    let cancelled = false;
    void decodeAudioPeaks(asset.url).then((peaks) => {
      if (!cancelled && peaks?.length) setLocalPeaks(peaks);
    });
    return () => {
      cancelled = true;
    };
  }, [asset.url, waveform, waveJob?.status, nearViewport]);

  const peaks = waveform?.peaks?.length ? waveform.peaks : localPeaks;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const paint = () => drawAudioSpectrum(canvas, peaks);
    paint();
    const ro = new ResizeObserver(paint);
    ro.observe(canvas);
    return () => ro.disconnect();
  }, [peaks]);

  return (
    <div
      className={'media-thumb has-image media-thumb-audio' + (live ? ' media-thumb-live' : '')}
      ref={thumbRef}
      style={mediaThumbAspectStyle(asset)}
      role="img"
      aria-label={asset.name + ' audio spectrum'}
    >
      <canvas ref={canvasRef} className="media-thumb-spectrum" aria-hidden />
      <MediaThumbBadges asset={asset} inUse={inUse} statusLabel={null} />
    </div>
  );
};

const MediaThumb: React.FC<{ asset: MediaAsset; inUse?: boolean }> = ({ asset, inUse }) => {
  const updateAsset = useProjectStore((s) => s.updateAsset);
  const [failed, setFailed] = useState(false);
  const live = asset.recordingStatus === 'recording' || asset.recordingStatus === 'saving';

  useEffect(() => {
    setFailed(false);
  }, [asset.id, asset.thumbnailUrl, asset.url]);

  useEffect(() => {
    // Skip poster grab while the take is live / converting, or when there is
    // no finished file yet - extractFrames would fail or fight the live stills.
    if (live || asset.kind !== 'video' || asset.thumbnailUrl) return;
    if (!asset.path && !asset.url) return;
    const id = asset.id;
    void grabVideoPoster(asset).then((url) => {
      // Write even if this card remounted (React Strict Mode). The previous
      // alive-ref + attemptedThumbs set dropped the JPEG on the first unmount.
      if (url) updateAsset(id, { thumbnailUrl: url });
    });
  }, [asset, asset.id, asset.kind, asset.path, asset.url, asset.thumbnailUrl, updateAsset, live]);

  const statusLabel =
    asset.recordingStatus === 'recording'
      ? 'Recording'
      : asset.recordingStatus === 'saving'
        ? 'Saving?'
        : null;

  if (asset.kind === 'audio' && !live) {
    return <AudioSpectrumThumb asset={asset} inUse={inUse} />;
  }

  const src = asset.kind === 'image' ? asset.url : asset.thumbnailUrl;
  if (src && !failed) {
    return (
      <div
        className={'media-thumb has-image' + (live ? ' media-thumb-live' : '')}
        style={mediaThumbAspectStyle(asset)}
      >
        <img
          src={src}
          alt=""
          loading="lazy"
          draggable={false}
          onError={() => {
            setFailed(true);
            // Stale file:// cache URLs: drop once so the grab runs again as a data URL.
            if (
              asset.kind === 'video' &&
              asset.thumbnailUrl &&
              !asset.thumbnailUrl.startsWith('data:') &&
              !fileThumbRetries.has(asset.id)
            ) {
              fileThumbRetries.add(asset.id);
              updateAsset(asset.id, { thumbnailUrl: undefined });
            }
          }}
        />
        <MediaThumbBadges asset={asset} inUse={inUse} statusLabel={statusLabel} />
      </div>
    );
  }

  return (
    <div
      className={'media-thumb' + (live ? ' media-thumb-live' : '')}
      style={{ background: asset.thumbColor, ...mediaThumbAspectStyle(asset) }}
    >
      <MediaThumbBadges asset={asset} inUse={inUse} statusLabel={statusLabel} />
    </div>
  );
};

interface Props {
  onImport: (folderId?: string | null) => void;
  onImportFiles: (files: ImportedMediaFile[], folderId?: string | null) => void;
  onCopiedAssets?: (created: MediaAsset[]) => void;
  onRequestRemoveAssets: (ids: string[]) => void;
  onRequestDeleteFolder: (folderId: string) => void;
  projectPath?: string;
}

function folderChildren(folders: MediaFolder[], parentId: string | null) {
  return folders
    .filter((f) => (f.parentId ?? null) === parentId)
    .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));
}

function breadcrumbPath(folders: MediaFolder[], folderId: string | null): MediaFolder[] {
  if (!folderId) return [];
  const byId = new Map(folders.map((f) => [f.id, f]));
  const chain: MediaFolder[] = [];
  let walk: string | null = folderId;
  while (walk) {
    const f = byId.get(walk);
    if (!f) break;
    chain.unshift(f);
    walk = f.parentId ?? null;
  }
  return chain;
}

export function collectDescendantFolderIds(folders: MediaFolder[], rootId: string): Set<string> {
  const byParent = new Map<string | null, MediaFolder[]>();
  for (const f of folders) {
    const key = f.parentId ?? null;
    const list = byParent.get(key) || [];
    list.push(f);
    byParent.set(key, list);
  }
  const out = new Set<string>();
  const stack = [rootId];
  while (stack.length) {
    const id = stack.pop()!;
    if (out.has(id)) continue;
    out.add(id);
    for (const child of byParent.get(id) || []) stack.push(child.id);
  }
  return out;
}

function mediaViewStorageKey(projectPath: string): string {
  return 'cuetwin_media_view:' + (projectPath || '__untitled__');
}

function readStoredMediaView(projectPath: string): string {
  try {
    return sessionStorage.getItem(mediaViewStorageKey(projectPath)) || ALL_ID;
  } catch {
    return ALL_ID;
  }
}

export const MediaLibrary: React.FC<Props> = ({
  onImport,
  onImportFiles,
  onCopiedAssets,
  onRequestRemoveAssets,
  onRequestDeleteFolder,
  projectPath = '',
}) => {
  const assets = useProjectStore((s) => s.assets);
  const mediaFolders = useProjectStore((s) => s.mediaFolders);
  const selectedAssetIds = useProjectStore((s) => s.selectedAssetIds);
  const setSelectedAsset = useProjectStore((s) => s.setSelectedAsset);
  const setSelectedAssets = useProjectStore((s) => s.setSelectedAssets);
  const mediaLocateAssetId = useProjectStore((s) => s.mediaLocateAssetId);
  const mediaLocateToken = useProjectStore((s) => s.mediaLocateToken);
  const mediaBinTimelineLinkMarker = '__media_bin_timeline_link__';
  const toggleSelectedAsset = useProjectStore((s) => s.toggleSelectedAsset);
  const selectAssetRangeTo = useProjectStore((s) => s.selectAssetRangeTo);
  const addClipFromAsset = useProjectStore((s) => s.addClipFromAsset);
  const createMediaFolder = useProjectStore((s) => s.createMediaFolder);
  const moveAssetsToFolder = useProjectStore((s) => s.moveAssetsToFolder);
  const moveMediaFolder = useProjectStore((s) => s.moveMediaFolder);
  const renameMediaFolder = useProjectStore((s) => s.renameMediaFolder);
  const selectedMediaFolderId = useProjectStore((s) => s.selectedMediaFolderId);
  const setSelectedMediaFolderId = useProjectStore((s) => s.setSelectedMediaFolderId);

  const [viewId, setViewIdState] = useState<string>(() => readStoredMediaView(projectPath));
  const [dragActive, setDragActive] = useState(false);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [tab, setTab] = useState<'media' | 'transitions' | 'templates' | 'vfx' | 'text' | 'filters'>('media');
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const mediaGridRef = useRef<HTMLDivElement | null>(null);
  const [assetContextMenu, setAssetContextMenu] = useState<{
    x: number;
    y: number;
    assetId: string;
  } | null>(null);
  const assetMenuRef = useRef<HTMLDivElement | null>(null);

  // Clamp the media-bin context menu into the viewport (bin sits mid-left).
  useLayoutEffect(() => {
    const el = assetMenuRef.current;
    if (!assetContextMenu || !el) return;
    const pad = 8;
    el.style.left = `${assetContextMenu.x}px`;
    el.style.top = `${assetContextMenu.y}px`;
    el.style.transform = 'none';
    el.style.visibility = 'hidden';
    const rect = el.getBoundingClientRect();
    let left = assetContextMenu.x;
    let top = assetContextMenu.y;
    if (left + rect.width > window.innerWidth - pad) {
      left = Math.max(pad, window.innerWidth - rect.width - pad);
    }
    if (left < pad) left = pad;
    if (top + rect.height > window.innerHeight - pad) {
      top = Math.max(pad, window.innerHeight - rect.height - pad);
    }
    if (top < pad) top = pad;
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
    el.style.visibility = 'visible';
  }, [assetContextMenu]);

  const setViewId = (id: string) => {
    setViewIdState(id);
    try {
      sessionStorage.setItem(mediaViewStorageKey(projectPath), id);
    } catch {
      /* ignore */
    }
  };

  // Keep the store in sync so new recordings land in the open folder.
  // Re-run after hydrate (which clears selectedMediaFolderId) so Saving...
  // reattach still sees the folder the user is looking at.
  useEffect(() => {
    if (
      viewId !== ALL_ID &&
      viewId !== ROOT_ID &&
      !isKindView(viewId) &&
      mediaFolders.length > 0 &&
      !mediaFolders.some((f) => f.id === viewId)
    ) {
      setViewId(ALL_ID);
      return;
    }
    const folderId =
      viewId === ALL_ID || viewId === ROOT_ID || isKindView(viewId) ? null : viewId;
    if (folderId !== (selectedMediaFolderId ?? null)) {
      setSelectedMediaFolderId(folderId);
    }
  }, [viewId, selectedMediaFolderId, mediaFolders, setSelectedMediaFolderId, projectPath]);

  // Clip timing changes do not change library badges. Subscribe to the asset
  // sets so dragging a clip does not redraw every thumbnail in the project.
  const usedAssetIds = useProjectStore(useShallow((s) => {
    const ids = new Set<string>();
    const absorb = (list: { assetId?: string }[] | undefined) => {
      if (!list) return;
      for (const c of list) if (c.assetId) ids.add(c.assetId);
    };
    for (const seq of s.sequences) {
      absorb(seq.id === s.activeSequenceId ? s.clips : seq.clips || []);
    }
    // Live open timeline in case sequences[] is briefly stale.
    absorb(s.clips);
    return ids;
  }));

  const timelineLinkedAssetIds = useProjectStore(useShallow((s) => {
    const ids = new Set<string>();
    if (!s.selectedClipIds.length) return ids;
    const selected = new Set(s.selectedClipIds);
    for (const c of s.clips) {
      if (selected.has(c.id) && c.assetId) ids.add(c.assetId);
    }
    return ids;
  }));

  useEffect(() => {
    if (!mediaLocateToken || !mediaLocateAssetId) return;
    const asset = assets.find((a) => a.id === mediaLocateAssetId);
    if (!asset) return;
    setTab('media');
    if (asset.folderId) setViewId(asset.folderId);
    else {
      const kindRow = KIND_VIEWS.find((k) => k.kind === asset.kind);
      if (kindRow) setViewId(kindRow.id);
      else setViewId(ALL_ID);
    }
    setSelectedAsset(asset.id);
    const id = asset.id;
    // Wait for view filter + selection paint, then scroll the card into view.
    const t1 = window.setTimeout(() => {
      const root = mediaGridRef.current;
      const card =
        root?.querySelector('[data-asset-id="' + id + '"]') ||
        document.querySelector('[data-asset-id="' + id + '"]');
      if (card && 'scrollIntoView' in card) {
        (card as HTMLElement).scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
      }
    }, 40);
    return () => window.clearTimeout(t1);
  }, [mediaLocateToken, mediaLocateAssetId, assets, setSelectedAsset]);

  const selectedSet = new Set(selectedAssetIds);
  const currentFolderId: string | null =
    viewId === ALL_ID || viewId === ROOT_ID || isKindView(viewId) ? null : viewId;
  const activeKind = kindForView(viewId);

  const crumbs = useMemo(
    () => breadcrumbPath(mediaFolders, currentFolderId),
    [mediaFolders, currentFolderId],
  );

  const childFolders = useMemo(() => {
    // Kind categories show a flat type list (no folder cards mixed in).
    if (viewId === ALL_ID || isKindView(viewId)) return [] as MediaFolder[];
    return folderChildren(mediaFolders, currentFolderId);
  }, [mediaFolders, viewId, currentFolderId]);

  const visibleAssets = useMemo(() => {
    if (viewId === ALL_ID) return assets;
    if (activeKind) return assets.filter((a) => a.kind === activeKind);
    return assets.filter((a) => (a.folderId ?? null) === currentFolderId);
  }, [assets, viewId, currentFolderId, activeKind]);

  const orderedAssetIds = visibleAssets.map((a) => a.id);
  const importTargetFolderId: string | null =
    viewId === ALL_ID || viewId === ROOT_ID || isKindView(viewId) ? null : viewId;

  const filesFromDrop = (files: FileList | File[]) =>
    Array.from(files)
      .map((file) => {
        const dropped = file as File & { path?: string };
        const path =
          (typeof window.cuetwin?.getPathForFile === 'function'
            ? window.cuetwin.getPathForFile(dropped)
            : undefined) ||
          dropped.path ||
          dropped.name;
        return {
          path,
          name: dropped.name,
          url: URL.createObjectURL(dropped),
          ext: ('.' + (dropped.name.split('.').pop() || '')).toLowerCase(),
        };
      })
      .filter((file) =>
        /\.(mp4|webm|mov|mkv|png|jpg|jpeg|gif|webp|mp3|wav|aac|m4a|ogg)$/i.test(file.ext),
      );

  const handleOsDrop = async (event: React.DragEvent, folderId: string | null) => {
    event.preventDefault();
    event.stopPropagation();
    setDragActive(false);
    setDropTarget(null);

    const folderMime = event.dataTransfer.getData(FOLDER_MIME);
    const assetMime = event.dataTransfer.getData(ASSET_MIME);

    if (folderMime) {
      try {
        const parsed = JSON.parse(folderMime) as { id: string };
        if (parsed.id && parsed.id !== folderId) moveMediaFolder(parsed.id, folderId);
      } catch {
        // ignore bad payload
      }
      return;
    }

    if (assetMime) {
      try {
        const ids = JSON.parse(assetMime) as string[];
        const known = Array.isArray(ids) ? ids.filter((id) => assets.some((a) => a.id === id)) : [];
        if (known.length) {
          moveAssetsToFolder(known, folderId);
          return;
        }
      } catch {
        // Cross-project drops carry ids from the other store - import the files.
      }
    }

    const copied = filesFromDragEvent(event).filter((f) => !f.recording);
    if (copied.length) {
      const created = useProjectStore.getState().importCopiedAssets(copied, { folderId });
      if (created.length) onCopiedAssets?.(created);
      return;
    }

    const fileList = event.dataTransfer.files;
    if (!fileList?.length) return;

    const bridge = window.cuetwin;
    const first = fileList[0] as File & { path?: string };
    const firstPath =
      (typeof bridge?.getPathForFile === 'function' ? bridge.getPathForFile(first) : undefined) ||
      first.path;
    const baseName = (firstPath || '').split(/[/\\]/).pop() || '';
    if (bridge?.listVideos && firstPath && !/\.[a-z0-9]+$/i.test(baseName)) {
      try {
        const listed = await bridge.listVideos(firstPath);
        if (listed?.length) {
          onImportFiles(
            listed.map((f) => ({ ...f, ext: f.ext.toLowerCase() })),
            folderId,
          );
          return;
        }
      } catch {
        // fall through
      }
    }

    const media = filesFromDrop(fileList);
    if (media.length) onImportFiles(media, folderId);
  };

  const onCreateFolder = () => {
    const parent = viewId === ALL_ID || viewId === ROOT_ID || isKindView(viewId) ? null : viewId;
    const folder = createMediaFolder('New folder', parent);
    setViewId(folder.id);
    setRenamingId(folder.id);
    setRenameDraft(folder.name);
  };

  const renderFolderRow = (folder: MediaFolder, depth: number): React.ReactNode => {
    const kids = folderChildren(mediaFolders, folder.id);
    const active = viewId === folder.id;
    const isDrop = dropTarget === folder.id;
    return (
      <div key={folder.id} className="media-folder-tree-block">
        <div
          className={
            'media-folder-row' + (active ? ' active' : '') + (isDrop ? ' drop-target' : '')
          }
          style={{ paddingLeft: 8 + depth * 12 }}
          draggable
          onDragStart={(e) => {
            e.dataTransfer.setData(FOLDER_MIME, JSON.stringify({ id: folder.id }));
            e.dataTransfer.effectAllowed = 'move';
          }}
          onDragOver={(e) => {
            e.preventDefault();
            e.stopPropagation();
            const localIds = peekDragIds();
            const local = localIds.length > 0 && localIds.every((id) => assets.some((a) => a.id === id));
            e.dataTransfer.dropEffect = local ? 'move' : 'copy';
            setDropTarget(folder.id);
          }}
          onDragLeave={() => setDropTarget((t) => (t === folder.id ? null : t))}
          onDrop={(e) => void handleOsDrop(e, folder.id)}
          onClick={() => setViewId(folder.id)}
          onDoubleClick={() => {
            setRenamingId(folder.id);
            setRenameDraft(folder.name);
          }}
        >
          <span className="media-folder-icon" aria-hidden>
            []
          </span>
          {renamingId === folder.id ? (
            <input
              className="media-folder-rename"
              autoFocus
              value={renameDraft}
              onChange={(e) => setRenameDraft(e.target.value)}
              onClick={(e) => e.stopPropagation()}
              onBlur={() => {
                renameMediaFolder(folder.id, renameDraft || folder.name);
                setRenamingId(null);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  renameMediaFolder(folder.id, renameDraft || folder.name);
                  setRenamingId(null);
                } else if (e.key === 'Escape') {
                  setRenamingId(null);
                }
              }}
            />
          ) : (
            <span className="media-folder-name">{folder.name}</span>
          )}
          <button
            type="button"
            className="media-folder-delete"
            title="Delete folder and its media from the project"
            aria-label={'Delete folder ' + folder.name}
            onClick={(e) => {
              e.stopPropagation();
              onRequestDeleteFolder(folder.id);
            }}
          >
            x
          </button>
        </div>
        {kids.map((k) => renderFolderRow(k, depth + 1))}
      </div>
    );
  };

  return (
    <aside className="panel" data-feature={mediaBinTimelineLinkMarker}>
      <div className="panel-header panel-tabs">
        <button
          type="button"
          className={'panel-tab ' + (tab === 'media' ? 'active' : '')}
          onClick={() => setTab('media')}
        >
          Media
        </button>
        <button
          type="button"
          className={'panel-tab ' + (tab === 'transitions' ? 'active' : '')}
          onClick={() => setTab('transitions')}
        >
          Transitions
        </button>
        <button
          type="button"
          className={'panel-tab ' + (tab === 'templates' ? 'active' : '')}
          onClick={() => setTab('templates')}
          title="Reusable titles and cards, shared by every project"
        >
          Templates
        </button>
        <button
          type="button"
          className={'panel-tab ' + (tab === 'vfx' ? 'active' : '')}
          onClick={() => setTab('vfx')}
          title="Video effects: blur, vignette, grain, bars and more - drag onto a clip"
        >
          VFX
        </button>
        <button
          type="button"
          className={'panel-tab ' + (tab === 'text' ? 'active' : '')}
          onClick={() => setTab('text')}
          title="Title styles - drag onto the preview or the timeline"
        >
          Text
        </button>
        <button
          type="button"
          className={'panel-tab ' + (tab === 'filters' ? 'active' : '')}
          onClick={() => setTab('filters')}
          title="Colour filters - drag onto a clip"
        >
          Filters
        </button>
        {tab === 'media' && (
          <div className="media-header-actions">
            <button
              className="btn"
              style={{ height: 26, padding: '0 8px', fontSize: 12 }}
              onClick={onCreateFolder}
              title="Create folder"
            >
              New folder
            </button>
            <button
              className="btn"
              style={{ height: 26, padding: '0 8px', fontSize: 12 }}
              onClick={() => onImport(importTargetFolderId)}
              title="Import media"
            >
              +
            </button>
          </div>
        )}
      </div>
      {tab === 'transitions' ? (
        <TransitionsPanel />
      ) : tab === 'templates' ? (
        <TemplatesPanel />
      ) : tab === 'vfx' ? (
        <EffectsPanel kind="vfx" />
      ) : tab === 'filters' ? (
        <EffectsPanel kind="filter" />
      ) : tab === 'text' ? (
        <TextPanel />
      ) : (
        <div className="panel-body media-library-body">
          <div className="media-library-layout">
            <div className="media-folder-sidebar">
              <button
                type="button"
                className={
                  'media-folder-row' +
                  (viewId === ALL_ID ? ' active' : '') +
                  (dropTarget === ALL_ID ? ' drop-target' : '')
                }
                onClick={() => setViewId(ALL_ID)}
                onDragOver={(e) => {
                  e.preventDefault();
                  setDropTarget(ALL_ID);
                }}
                onDragLeave={() => setDropTarget((t) => (t === ALL_ID ? null : t))}
                onDrop={(e) => {
                  e.preventDefault();
                  const folderMime = e.dataTransfer.getData(FOLDER_MIME);
                  if (folderMime) {
                    try {
                      const parsed = JSON.parse(folderMime) as { id: string };
                      if (parsed.id) moveMediaFolder(parsed.id, null);
                    } catch {
                      // ignore
                    }
                  }
                  const assetMime = e.dataTransfer.getData(ASSET_MIME);
                  if (assetMime) {
                    try {
                      const ids = JSON.parse(assetMime) as string[];
                      // All media view: leave membership unchanged on drop here.
                      void ids;
                    } catch {
                      // ignore
                    }
                  }
                  setDropTarget(null);
                }}
              >
                <span className="media-folder-icon" aria-hidden>
                  #
                </span>
                <span className="media-folder-name">All media</span>
              </button>
              <button
                type="button"
                className={
                  'media-folder-row' +
                  (viewId === ROOT_ID ? ' active' : '') +
                  (dropTarget === ROOT_ID ? ' drop-target' : '')
                }
                onClick={() => setViewId(ROOT_ID)}
                onDragOver={(e) => {
                  e.preventDefault();
                  setDropTarget(ROOT_ID);
                }}
                onDragLeave={() => setDropTarget((t) => (t === ROOT_ID ? null : t))}
                onDrop={(e) => void handleOsDrop(e, null)}
              >
                <span className="media-folder-icon" aria-hidden>
                  /
                </span>
                <span className="media-folder-name">Library root</span>
              </button>
              <div className="media-folder-section-label">By type</div>
              {KIND_VIEWS.map((k) => {
                const count = assets.filter((a) => a.kind === k.kind).length;
                return (
                  <button
                    key={k.id}
                    type="button"
                    className={
                      'media-folder-row media-kind-row' + (viewId === k.id ? ' active' : '')
                    }
                    onClick={() => setViewId(k.id)}
                    title={k.label + ' in this project'}
                  >
                    <span className="media-folder-icon" aria-hidden>
                      {k.kind === 'video' ? 'V' : k.kind === 'audio' ? 'A' : 'I'}
                    </span>
                    <span className="media-folder-name">{k.label}</span>
                    <span className="media-kind-count">{count}</span>
                  </button>
                );
              })}
              <div className="media-folder-section-label">Folders</div>
              {folderChildren(mediaFolders, null).map((f) => renderFolderRow(f, 0))}
            </div>

            <div className="media-library-main">
              <div className="media-breadcrumb">
                <button type="button" className="media-crumb" onClick={() => setViewId(ALL_ID)}>
                  All media
                </button>
                {viewId === ROOT_ID && (
                  <>
                    <span className="media-crumb-sep">/</span>
                    <span className="media-crumb current">Library root</span>
                  </>
                )}
                {activeKind && (
                  <>
                    <span className="media-crumb-sep">/</span>
                    <span className="media-crumb current">
                      {KIND_VIEWS.find((k) => k.id === viewId)?.label || activeKind}
                    </span>
                  </>
                )}
                {crumbs.map((c) => (
                  <React.Fragment key={c.id}>
                    <span className="media-crumb-sep">/</span>
                    <button
                      type="button"
                      className={
                        'media-crumb' + (c.id === currentFolderId ? ' current' : '')
                      }
                      onClick={() => setViewId(c.id)}
                    >
                      {c.name}
                    </button>
                  </React.Fragment>
                ))}
              </div>

              <div
                className={
                  'media-dropzone' +
                  (dragActive ? ' dragging' : '') +
                  (dropTarget === 'main' ? ' drop-target' : '')
                }
                onDragEnter={(event) => {
                  event.preventDefault();
                  setDragActive(true);
                }}
                onDragOver={(event) => {
                  event.preventDefault();
                  const types = Array.from(event.dataTransfer.types || []);
                  event.dataTransfer.dropEffect =
                    types.includes(FOLDER_MIME) ||
                    (types.includes(ASSET_MIME) &&
                      peekDragIds().every((id) => assets.some((a) => a.id === id)))
                      ? 'move'
                      : 'copy';
                  setDragActive(true);
                  setDropTarget('main');
                }}
                onDragLeave={(event) => {
                  if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                    setDragActive(false);
                    setDropTarget(null);
                  }
                }}
                onDrop={(e) => void handleOsDrop(e, importTargetFolderId)}
              >
                <button type="button" onClick={() => onImport(importTargetFolderId)}>
                  <span className="media-dropzone-plus" aria-hidden>
                    +
                  </span>
                  <span className="media-dropzone-title">Import Media</span>
                  <span className="media-dropzone-hint">
                    Click to browse or drag files/folders here
                    {importTargetFolderId ? ' into this folder' : ''}
                  </span>
                </button>
              </div>

              {(childFolders.length > 0 || visibleAssets.length > 0) && (
                <div className="media-grid media-grid-paged" ref={mediaGridRef}>
                  {pageMediaCards([
                  ...childFolders.map((folder) => (
                    <div
                      key={folder.id}
                      className={
                        'media-card media-folder-card' +
                        (dropTarget === folder.id ? ' drop-target' : '')
                      }
                      draggable
                      tabIndex={0}
                      role="button"
                      onDragStart={(e) => {
                        e.dataTransfer.setData(FOLDER_MIME, JSON.stringify({ id: folder.id }));
                        e.dataTransfer.effectAllowed = 'move';
                      }}
                      onDragOver={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        setDropTarget(folder.id);
                      }}
                      onDragLeave={() => setDropTarget((t) => (t === folder.id ? null : t))}
                      onDrop={(e) => void handleOsDrop(e, folder.id)}
                      onClick={() => setViewId(folder.id)}
                      onDoubleClick={() => setViewId(folder.id)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') setViewId(folder.id);
                        if (e.key === 'Delete' || e.key === 'Backspace') {
                          e.preventDefault();
                          e.stopPropagation();
                          onRequestDeleteFolder(folder.id);
                        }
                      }}
                      title="Open folder. Drag media onto it to move."
                    >
                      <div className="media-thumb media-folder-thumb">FOLDER</div>
                      <div className="media-meta">
                        <div className="name">{folder.name}</div>
                        <div className="kind">folder</div>
                      </div>
                      <button
                        type="button"
                        className="media-card-remove"
                        title="Delete folder and its media from the project"
                        aria-label={'Delete folder ' + folder.name}
                        onClick={(e) => {
                          e.stopPropagation();
                          onRequestDeleteFolder(folder.id);
                        }}
                      >
                        x
                      </button>
                    </div>
                  )),
                  ...visibleAssets.map((asset) => (
                    <div
                      key={asset.id}
                      data-asset-id={asset.id}
                      className={
                        'media-card' +
                        (selectedSet.has(asset.id) ? ' selected' : '') +
                        (timelineLinkedAssetIds.has(asset.id) ? ' timeline-linked' : '') +
                        (usedAssetIds.has(asset.id) ? ' in-use' : '')
                      }
                      draggable
                      tabIndex={0}
                      role="option"
                      aria-selected={selectedSet.has(asset.id)}
                      onDragStart={(e) => {
                        let ids: string[];
                        if (selectedSet.has(asset.id) && selectedAssetIds.length > 0) {
                          ids = selectedAssetIds;
                        } else {
                          setSelectedAsset(asset.id);
                          ids = [asset.id];
                        }
                        const dragged = ids
                          .map((id) => assets.find((a) => a.id === id))
                          .filter((a): a is MediaAsset => Boolean(a));
                        // Lengths are in this project's timeline frames; say at what rate.
                        const filePayload = payloadFromAssets(dragged, useProjectStore.getState().settings.fps);
                        beginAssetDrag(ids, filePayload);
                        e.dataTransfer.setData(ASSET_MIME, JSON.stringify(ids));
                        e.dataTransfer.setData(ASSET_FILES_MIME, JSON.stringify(filePayload));
                        const kinds = new Set(
                          dragged.map((a) => (a.kind === 'audio' ? 'audio' : 'video')),
                        );
                        for (const k of kinds) {
                          e.dataTransfer.setData('application/cuetwin-asset-kind-' + k, '1');
                        }
                        e.dataTransfer.effectAllowed = 'copyMove';
                      }}
                      onDragEnd={() => endAssetDrag()}
                      onClick={(e) => {
                        if (e.shiftKey) selectAssetRangeTo(asset.id, orderedAssetIds);
                        else if (e.ctrlKey || e.metaKey) toggleSelectedAsset(asset.id);
                        else setSelectedAsset(asset.id);
                      }}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        if (selectedSet.has(asset.id) && selectedAssetIds.length > 0) {
                          // Keep multi-select; preview the right-clicked card.
                          setSelectedAssets(
                            selectedAssetIds.includes(asset.id)
                              ? selectedAssetIds
                              : [...selectedAssetIds, asset.id],
                            asset.id,
                          );
                        } else {
                          setSelectedAsset(asset.id);
                        }
                        setAssetContextMenu({ x: e.clientX, y: e.clientY, assetId: asset.id });
                      }}
                      onFocus={() => {
                        // Intentionally do not change selection on focus.
                        // Focus runs before click; setSelectedAsset here races Shift/Ctrl
                        // multi-select and collapses the bin back to a single item.
                      }}
                      onDoubleClick={() => {
                        if (asset.recordingStatus) return;
                        addClipFromAsset(asset.id);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Delete' || e.key === 'Backspace') {
                          e.preventDefault();
                          e.stopPropagation();
                          const ids =
                            selectedSet.has(asset.id) && selectedAssetIds.length > 0
                              ? selectedAssetIds
                              : [asset.id];
                          onRequestRemoveAssets(ids);
                        } else if (e.key === 'Enter') {
                          e.preventDefault();
                          addClipFromAsset(asset.id);
                        }
                      }}
                      title="Drag to timeline or folder. Delete removes from the project, not disk."
                    >
                      <MediaThumb asset={asset} inUse={usedAssetIds.has(asset.id)} />
                      <div className="media-meta">
                        <div className="name">{asset.name}</div>
                        <div className="kind">
                          {asset.recordingStatus ? '' : asset.kind}
                        </div>
                      </div>
                      <button
                        type="button"
                        className="media-card-remove"
                        title="Remove from this project (file on disk is untouched)"
                        aria-label={'Remove ' + asset.name + ' from the project'}
                        onClick={(e) => {
                          e.stopPropagation();
                          onRequestRemoveAssets([asset.id]);
                        }}
                      >
                        x
                      </button>
                    </div>
                  )),
                  ])}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
      {assetContextMenu && (() => {
        const menuAsset = assets.find((a) => a.id === assetContextMenu.assetId) || null;
        const close = () => setAssetContextMenu(null);
        const revealPath = menuAsset?.path || '';
        const canReveal = Boolean(revealPath);
        const title =
          menuAsset && menuAsset.name.length > 40
            ? menuAsset.name.slice(0, 40) + '...'
            : menuAsset?.name || 'Media';
        return (
          <>
            <div
              className="context-backdrop"
              onPointerDown={close}
              onContextMenu={(e) => {
                e.preventDefault();
                close();
              }}
            />
            <div
              ref={assetMenuRef}
              className="context-menu"
              style={{ left: assetContextMenu.x, top: assetContextMenu.y, visibility: 'hidden' as const }}
              role="menu"
            >
              <div className="context-title" title={menuAsset?.name || ''}>
                {title}
              </div>
              <button
                type="button"
                className="context-item"
                disabled={!canReveal}
                onPointerDown={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  if (!canReveal) return;
                  void (async () => {
                    const res = await window.cuetwin?.revealInFolder?.(revealPath);
                    if (res && !res.ok) toast(res.error || 'Could not reveal that file.', 'error');
                  })();
                  close();
                }}
              >
                Reveal in Explorer
              </button>
              <button
                type="button"
                className="context-item"
                disabled={Boolean(menuAsset?.recordingStatus)}
                onPointerDown={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  if (!menuAsset || menuAsset.recordingStatus) return;
                  addClipFromAsset(menuAsset.id);
                  close();
                }}
              >
                Add to timeline
              </button>
              <button
                type="button"
                className="context-item danger"
                onPointerDown={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  const ids =
                    selectedAssetIds.includes(assetContextMenu.assetId) && selectedAssetIds.length > 0
                      ? selectedAssetIds
                      : [assetContextMenu.assetId];
                  onRequestRemoveAssets(ids);
                  close();
                }}
              >
                Remove from project
              </button>
            </div>
          </>
        );
      })()}
    </aside>
  );
};
