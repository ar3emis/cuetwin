import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { v4 as uuid } from 'uuid';
import type { CaptureResult, MediaAsset, TimelineClip } from './types';
import { TopBar } from './components/TopBar';
import { ProjectTabs, type ProjectTabView } from './components/ProjectTabs';
import { WorkspaceTree } from './components/WorkspaceTree';
import { reorderProjectTabs } from './projectTabsOrder';
import {
  DEFAULT_WORKSPACE_ID,
  cleanWorkspaceName,
  defaultWorkspace,
  followTabPaths,
  moveWorkspacePath,
  parseWorkspacesFile,
  removeWorkspacePath,
  samePath,
  syncWorkspacePaths,
  toWorkspacesFile,
  uniqueWorkspaceName,
  withActivePath,
  workspaceForPath,
  workspaceOfPath,
  workspaceTree,
  type Workspace,
  type WorkspaceTreeProject,
} from './workspaces';
import { MediaLibrary, collectDescendantFolderIds, type ImportedMediaFile } from './components/MediaLibrary';
import { filesFromDragEvent } from './media/assetDrag';
import { PreviewPanel } from './components/PreviewPanel';
import { Timeline } from './components/Timeline';
import { AIAssistant } from './components/AIAssistant';
import { useChatStore } from './store/chatStore';
import { getChatTasks, subscribeChatTasks } from './ai/chatRuntime';
import { installExternalControl } from './ai/externalControl';
import { installSectionHost, releaseSectionEditor } from './ai/shadowHost';
import { isTextEntry } from './ui/keyboard';
import { dispatchAppShortcut } from './ui/dispatchAppShortcut';
import { isShortcutCapture } from './ui/shortcuts';
import { nativeToKeyboardEvent, takeShortcutStroke } from './ui/shortcutInput';
import { ShortcutsDialog } from './components/ShortcutsDialog';
import { RECORD_VOICE_EVENT, setVoiceRecorderOpen, isVoiceRecorderOpen, toggleVoiceRecorderCapture } from './media/recordVoice';
import { installVoiceJobBridge, isVoiceJobRunning } from './media/voiceJobBridge';
import { ExportModal } from './components/ExportModal';
import { VoiceRecorder } from './components/VoiceRecorder';
import { ScreenRecorder } from './components/ScreenRecorder';
import {
  clearInflight,
  getInflight,
  isDiscardedCapture,
  isRecording,
  listInflightForProject,
  loadCaptureSettings,
  onRecordingFailed,
  onRecordingFinished,
  onRecordingSaving,
  onRecordingStarted,
  onRecordingThumb,
  pauseResumeRecording,
  pinRecordingFolderId,
  registerInflight,
  stopAndWaitRecording,
  toggleRecording,
  updateInflight,
  type ActiveRecordingInfo,
  type FinishedRecording,
} from './media/recorderController';
import { VoiceDesignStudio } from './components/VoiceDesignStudio';
import { StyleStudio } from './components/StyleStudio';
import { Resizer } from './components/Resizer';
import { useProjectStore, isDismissedRecording, normalizeMediaPath, flattenCompounds, type ProjectSnapshot } from './store/projectStore';
import {
  loadAISettings,
  saveAISettings,
  providerDefaults,
  probeOllama,
  detectAgents,
  listOllamaModels,
  pickBestLocalModel,
  buildLocalModelOptions,
  LOCAL_MODELS,
  EFFORT_LEVELS,
  PROVIDER_LABELS,
  providerSupportsEffort,
  type AIProviderId,
  type AISettings,
  type EffortLevel,
  DEEPSEEK_MODELS,
} from './ai/config';
import { cleanPullStatus } from './ai/ollamaPullStatus';
import {
  getProjectSnapshot,
  createEmptyProjectSnapshot,
  isolateSnapshotForProject,
  cloneProjectSnapshot,
  dedupeRecentProjects,
  projectNameFromPath,
  normalizeProjectPath,
  installAutosave,
  installBackupHistory,
  restoreProject,
  saveProjectAs,
  saveProjectTo,
  saveSnapshotTo,
  isProjectSnapshot,
  snapshotClipCount,
  setAutosavePathGetter,
  lockAutosaveToPath,
  isProjectDirty,
  markProjectClean,
  flushAutosave,
  saveProjectNow,
  discardUnsavedCaches,
} from './store/persist';
import { withReleasedProjectMedia } from './media/releaseProjectMedia';
import { useProjectPack } from './edit/useProjectPack';
import { setVoiceProjectTargetCapture } from './media/voicePlacement';
import './styles/app.css';
import { dismissNoticeKey, showNotice, toast } from './ui/toast';
import { ToastHost } from './components/ToastHost';
import { AppUpdateBanner } from './components/AppUpdateBanner';
import { BugReportButton, BugReportDialog } from './components/BugReportDialog';
import { ModelSetupDialog } from './components/ModelSetupDialog';
import { AudioOutputSettings } from './components/AudioOutputSettings';
import { ElevenLabsSettings } from './components/ElevenLabsSettings';
import { installAudioOutputRouting } from './media/audioOutput';
import {
  ensurePreviewCacheLoop,
  setPreviewCacheScopes,
  setPreviewCacheTransport,
  setPreviewProxyHandler,
  warmMissingWindows,
  isGpuCacheEnabled,
} from './media/scrubCache';
import {
  scopesFromProject,
  proxyHeightFromUrl,
  proxySeeksFast,
  sourceSeeksFast,
  sourceBuildFailed,
  markSourceSeeksFast,
  markSourceFailed,
} from './media/previewCachePlan';
import { setPreviewCacheRunner, requestPreviewCache, cancelPreviewCache, isPreviewCacheRunning } from './media/previewCacheControl';
import { getSelectedVoiceId } from './media/voiceLibrary';
import { installTimelineFpsAutoAdopt } from './edit/timelineFpsAuto';

const RECENT_PROJECTS_KEY = 'cuetwin_recent_projects_v1';
type RecentProject = { path: string; name: string; openedAt: number };

/** An open project. Every tab belongs to a workspace; the tab bar shows the active one's. */
type ProjectTabState = ProjectTabView & { snapshot: ProjectSnapshot; workspaceId: string };

function projectTabName(filePath: string, explicitName?: string) {
  const named = (explicitName || '').trim();
  const fromPath = projectNameFromPath(filePath);
  const isPlaceholder = !named || /^untitled(\s+project)...$/i.test(named);
  if (!isPlaceholder && named.toLowerCase() === fromPath.toLowerCase()) return named;
  // Ignore names copied out of another project's snapshot; the folder/file wins.
  if (!filePath) return named || 'Untitled project';
  return fromPath || named || 'Untitled project';
}

function emptyProjectSnapshot(name?: string): ProjectSnapshot {
  return createEmptyProjectSnapshot(name);
}

function loadTabSnapshot(snapshot: ProjectSnapshot, projectPath: string): ProjectSnapshot {
  return isolateSnapshotForProject(cloneProjectSnapshot(snapshot), projectPath);
}

/**
 * Wait for a step of a project switch, but never forever. A hidden editor that
 * does not answer, a save to a slow drive or an automation handoff that never
 * settles used to leave the click doing nothing at all.
 */
function settleWithin<T>(work: Promise<T>, ms: number, fallback: T, what: string): Promise<T> {
  return new Promise<T>((resolve) => {
    const timer = window.setTimeout(() => {
      console.warn(`[switch] ${what} took longer than ${ms} ms; continuing without it`);
      resolve(fallback);
    }, ms);
    work.then(
      (value) => { window.clearTimeout(timer); resolve(value); },
      () => { window.clearTimeout(timer); resolve(fallback); },
    );
  });
}

function hydrateOpenProject(snapshot: ProjectSnapshot, projectPath: string) {
  useProjectStore.getState().hydrate(loadTabSnapshot(snapshot, projectPath));
  lockAutosaveToPath(projectPath);
}

function readRecentProjects(): RecentProject[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(RECENT_PROJECTS_KEY) || '[]');
    return dedupeRecentProjects(Array.isArray(parsed) ? parsed : [], 12);
  } catch {
    return [];
  }
}

/**
 * Module scope, set synchronously: StrictMode mounts effects twice in dev, and
 * both passes would clear the await on bootstrapProject() before either had
 * marked the work as started - opening the project twice. Unlike a
 * sessionStorage flag this resets on a real page reload, so a reload that
 * emptied the timeline still re-opens the project.
 */
let bootstrapStarted = false;

/** False until launch restore finishes so partial tab opens do not overwrite the saved session. */
let openTabsPersistReady = false;
let openTabsPersistTimer: number | undefined;

function persistOpenTabsSessionNow(tabs: ProjectTabState[], activeId: string) {
  if (!openTabsPersistReady) return;
  const bridge = window.cuetwin as any;
  if (!bridge?.setOpenTabs) return;
  const paths = tabs
    .map((tab) => (tab.path || '').trim())
    .filter(Boolean)
    .map((path) => ({ path }));
  const activePath = (tabs.find((tab) => tab.id === activeId)?.path || '').trim();
  try {
    void bridge.setOpenTabs({
      version: 1,
      tabs: paths,
      activePath,
      savedAt: Date.now(),
    });
  } catch {
    // Session write must never break editing.
  }
}

function schedulePersistOpenTabs(tabs: ProjectTabState[], activeId: string) {
  window.clearTimeout(openTabsPersistTimer);
  openTabsPersistTimer = window.setTimeout(() => {
    persistOpenTabsSessionNow(tabs, activeId);
  }, 200);
}

// workspaces.json waits for the same launch restore as open-tabs.json.
let workspacesPersistTimer: number | undefined;

function persistWorkspacesNow(workspaces: Workspace[], activeWorkspaceId: string) {
  if (!openTabsPersistReady) return;
  window.clearTimeout(workspacesPersistTimer);
  try {
    void window.cuetwin?.setWorkspaces?.(toWorkspacesFile(workspaces, activeWorkspaceId));
  } catch {
    // Session write must never break editing.
  }
}

function schedulePersistWorkspaces(workspaces: Workspace[], activeWorkspaceId: string) {
  window.clearTimeout(workspacesPersistTimer);
  workspacesPersistTimer = window.setTimeout(() => persistWorkspacesNow(workspaces, activeWorkspaceId), 200);
}

const WORKSPACE_TREE_OPEN_KEY = 'cuetwin_workspace_tree_open';

const PREVIEW_HEIGHT_KEY = 'cuetwin_preview_height';
const PREVIEW_HEIGHT_MIGRATED_KEY = 'cuetwin_preview_height_v2';
const DEFAULT_PREVIEW_HEIGHT = 720;
const PREVIEW_HEIGHTS = [360, 540, 720, 1080, 1440] as const;

/** 4K in the top bar is composition size; the preview still played a 540p proxy. */
function readPreviewHeight(): number {
  try {
    const raw = localStorage.getItem(PREVIEW_HEIGHT_KEY);
    const n = Number(raw);
    if (!localStorage.getItem(PREVIEW_HEIGHT_MIGRATED_KEY)) {
      localStorage.setItem(PREVIEW_HEIGHT_MIGRATED_KEY, '1');
      if (!raw || n === 540) {
        localStorage.setItem(PREVIEW_HEIGHT_KEY, String(DEFAULT_PREVIEW_HEIGHT));
        return DEFAULT_PREVIEW_HEIGHT;
      }
    }
    if ((PREVIEW_HEIGHTS as readonly number[]).includes(n)) return n;
  } catch {
    /* ignore */
  }
  return DEFAULT_PREVIEW_HEIGHT;
}

// proxyHeightFromUrl / proxySeeksFast live in previewCachePlan so the filename
// format has exactly one reader; a second copy here went stale when the proxy
// gained its keyframe tag.

/**
 * What the open section still needs before it plays smoothly, in the order it
 * will be played.
 *
 * Ordered from the playhead onwards - the part the user is about to watch - and
 * then the rest, so the first thing the bar turns green is the first thing
 * playback reaches. A source counts as work when it has no fast proxy, or has
 * one shorter than the preview height the user chose. Sources the builder
 * already declined (small and seeks fast) or failed on are left alone, which is
 * what stops the automatic start from retrying the same file forever.
 */
function sectionProxyWork(previewHeight: number): Array<{ id: string; path: string; name: string }> {
  const state = useProjectStore.getState();
  const live = flattenCompounds(state.clips, state.sequences);
  const playhead = state.playhead;
  const byAsset = new Map<string, { id: string; path: string; name: string; at: number }>();
  for (const clip of live) {
    if (clip.kind !== 'video' || !clip.assetId) continue;
    // Where playback will next reach this source: its first use at or after the
    // playhead, else its earliest use (which is behind us, so it sorts last).
    const ahead = clip.startFrame + clip.durationFrames > playhead;
    const at = ahead ? Math.max(0, clip.startFrame - playhead) : 1e12 + clip.startFrame;
    const known = byAsset.get(clip.assetId);
    if (known) {
      known.at = Math.min(known.at, at);
      continue;
    }
    const asset = state.assets.find((a) => a.id === clip.assetId);
    if (!asset?.path || sourceBuildFailed(asset.path)) continue;
    const have = proxyHeightFromUrl(asset.url);
    const tooSmall = have != null && have < previewHeight && proxySeeksFast(asset.url);
    if (sourceSeeksFast(asset) && !tooSmall) continue;
    byAsset.set(clip.assetId, { id: asset.id, path: asset.path, name: asset.name, at });
  }
  return [...byAsset.values()].sort((a, b) => a.at - b.at);
}

export default function App() {
  useEffect(installAudioOutputRouting, []);
  useEffect(() => {
    const voiceId = getSelectedVoiceId();
    void window.cuetwin?.ensureVoiceEngine?.(voiceId || undefined);
  }, []);
  useEffect(() => {
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      // Chromium page-zoom (Ctrl+wheel / Windows pinch) resizes the player
      // and Remotion's shared VO tags restart underneath the live take.
      e.preventDefault();
    };
    window.addEventListener('wheel', onWheel, { capture: true, passive: false });
    return () => window.removeEventListener('wheel', onWheel, { capture: true });
  }, []);
  const importAssets = useProjectStore((s) => s.importAssets);
  const updateAsset = useProjectStore((s) => s.updateAsset);

  const addTextClip = useProjectStore((s) => s.addTextClip);
  const [previewCacheClipRevision, setPreviewCacheClipRevision] = useState(0);
  useEffect(() => {
    let timer: number | null = null;
    const unsubscribe = useProjectStore.subscribe((state, previous) => {
      if (state.clips === previous.clips) return;
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        setPreviewCacheClipRevision((revision) => revision + 1);
      }, 280);
    });
    return () => {
      unsubscribe();
      if (timer !== null) window.clearTimeout(timer);
    };
  }, []);
  const sequences = useProjectStore((s) => s.sequences);
  const assets = useProjectStore((s) => s.assets);
  const settingsFps = useProjectStore((s) => s.settings.fps);
  const activeSequenceId = useProjectStore((s) => s.activeSequenceId);
  const [exportOpen, setExportOpen] = useState(false);
  // A new timeline takes the frame rate of the first video placed on it.
  useEffect(() => installTimelineFpsAutoAdopt((message) => toast(message, 'info')), []);
  /** Confirm before removing media that is already on the timeline. */
  const [pendingRemove, setPendingRemove] = useState<
    | { kind: 'assets'; ids: string[]; clipCount: number }
    | { kind: 'folder'; folderId: string; assetIds: string[]; clipCount: number; folderName: string }
    | null
  >(null);
  const [recorderOpen, setRecorderOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [bugReportOpen, setBugReportOpen] = useState(false);
  // 'first-run' when the required assistant model is missing at startup.
  const [modelSetup, setModelSetup] = useState<null | 'first-run' | 'menu'>(null);
  useEffect(() => {
    let cancelled = false;
    void window.cuetwin?.modelsStatus?.().then((s) => {
      if (!cancelled && s?.requiredMissing && !s.dismissed) setModelSetup('first-run');
    }).catch(() => {});
    const open = () => setModelSetup('menu');
    window.addEventListener('cuetwin:open-model-setup', open);
    return () => { cancelled = true; window.removeEventListener('cuetwin:open-model-setup', open); };
  }, []);
  const [screenRecorderOpen, setScreenRecorderOpen] = useState(false);
  /** Path of the project a recording should be filed under, read at the moment
   *  it starts - the active tab can change while a long capture runs. */
  const activeProjectPath = () =>
    currentProjectPathRef.current
    || projectTabsRef.current.find((tab) => tab.id === activeTabIdRef.current)?.path
    || '';
  const [newProjectName, setNewProjectName] = useState<string | null>(null);
  const [newProjectSeed, setNewProjectSeed] = useState<{ clip: TimelineClip; asset?: MediaAsset } | null>(null);
  const [projectsRoot, setProjectsRoot] = useState('');
  const [workspaceMode, setWorkspaceMode] = useState<'editor' | 'voice-studio' | 'style-studio'>('editor');
  const chatTasks = useSyncExternalStore(subscribeChatTasks, getChatTasks, getChatTasks);
  // Settled rows (a failed take kept for its message) are not running work.
  const runningChatTasks = chatTasks.filter((task) => !task.settled).length;
  // Height of the preview proxy. Lower = faster scrubbing, blurrier preview.
  // Exports always use the original file, so this only trades preview fidelity.
  // 4K/1080 composition size is independent - old default 540p is why the
  // preview looked mushy even on a 4K timeline.
  const [previewHeight, setPreviewHeight] = useState<number>(readPreviewHeight);
  // Preview cache controls (Settings). The clear-on-exit flag is owned by the
  // main process - it is the one still running when the window has gone.
  const [clearCacheOnExit, setClearCacheOnExit] = useState(false);
  const [cacheSize, setCacheSize] = useState<{ bytes: number; files: number; truncated: boolean } | null>(null);
  const [clearingCache, setClearingCache] = useState(false);
  useEffect(() => {
    let alive = true;
    void (async () => {
      const prefs = await window.cuetwin?.previewCachePrefs?.();
      if (alive && prefs) setClearCacheOnExit(prefs.clearOnExit === true);
      const size = await window.cuetwin?.previewCacheSize?.();
      if (alive && size) setCacheSize(size);
    })();
    return () => { alive = false; };
  }, []);
  const previewHeightRef = useRef(previewHeight);
  previewHeightRef.current = previewHeight;

  // --- Resizable workspace layout -------------------------------------
  // Sizes for the media panel, the right panel (Chat/Voice Clone/Properties),
  // and the timeline. Kept outside the project store deliberately: this is a
  // window-layout preference, not a project edit - it has no business in
  // undo history or a saved .cuetwin.json, and it should stay put across
  // projects and restarts the way a real editor's panel sizes do.
  const LAYOUT_KEY = {
    left: 'cuetwin_layout_left',
    right: 'cuetwin_layout_right',
    timeline: 'cuetwin_layout_timeline',
    dock: 'cuetwin_layout_dock',
    tree: 'cuetwin_layout_workspace_tree',
  };
  /** Side dock (Chat / Audio / Properties) shown, and remembered across restarts. */
  const [dockOpen, setDockOpen] = useState<boolean>(
    () => localStorage.getItem(LAYOUT_KEY.dock) !== '0',
  );
  const [leftWidth, setLeftWidth] = useState<number>(
    () => Number(localStorage.getItem(LAYOUT_KEY.left)) || 200,
  );
  const [rightWidth, setRightWidth] = useState<number>(
    () => Number(localStorage.getItem(LAYOUT_KEY.right)) || 420,
  );
  const [timelineHeight, setTimelineHeight] = useState<number>(() => {
    const saved = Number(localStorage.getItem(LAYOUT_KEY.timeline));
    if (saved) return saved;
    // Matches the CSS clamp(260px, 36vh, 440px) this replaces, so nothing
    // visibly jumps for a user who has never dragged a divider.
    return Math.min(440, Math.max(260, window.innerHeight * 0.36));
  });

  /** Workspaces sidebar: full tree, or a narrow rail of workspace badges. */
  const [treeOpen, setTreeOpen] = useState<boolean>(
    () => localStorage.getItem(WORKSPACE_TREE_OPEN_KEY) !== '0',
  );
  const [treeWidth, setTreeWidth] = useState<number>(
    () => Number(localStorage.getItem(LAYOUT_KEY.tree)) || 220,
  );

  const clampRange = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
  // Bounds are relative to the current window size rather than fixed pixel
  // caps, so the panels stay usable (and the divider stays reachable) after
  // the OS window itself is resized smaller.
  const clampLeft = (v: number) => clampRange(v, 160, Math.max(160, window.innerWidth * 0.4));
  const clampRight = (v: number) => clampRange(v, 280, Math.max(280, window.innerWidth * 0.55));
  const clampTimeline = (v: number) => clampRange(v, 160, Math.max(200, window.innerHeight * 0.75));
  const clampTree = (v: number) => clampRange(v, 170, Math.max(170, Math.min(420, window.innerWidth * 0.3)));

  type PanelId = 'left' | 'right' | 'timeline' | 'tree';
  const PANEL_PROPERTY: Record<PanelId, string> = { left: '--media-w', right: '--dock-w', timeline: '--timeline-h', tree: '--tree-w' };
  const appShellRef = useRef<HTMLDivElement>(null);
  const panelSizesRef = useRef<Partial<Record<PanelId, number>>>({});
  const resizePanel = (panel: PanelId, delta: number) => {
    const saved = { left: leftWidth, right: rightWidth, timeline: timelineHeight, tree: treeWidth }[panel];
    const clamp = { left: clampLeft, right: clampRight, timeline: clampTimeline, tree: clampTree }[panel];
    const size = clamp((panelSizesRef.current[panel] ?? saved) + delta);
    panelSizesRef.current[panel] = size;
    appShellRef.current?.style.setProperty(PANEL_PROPERTY[panel], `${size}px`);
  };
  const finishPanelResize = (panel: PanelId) => {
    const size = panelSizesRef.current[panel];
    if (size === undefined) return;
    delete panelSizesRef.current[panel];
    const save = { left: setLeftWidth, right: setRightWidth, timeline: setTimelineHeight, tree: setTreeWidth }[panel];
    save(size);
  };

  useEffect(() => {
    localStorage.setItem(LAYOUT_KEY.left, String(leftWidth));
  }, [leftWidth]);
  useEffect(() => {
    localStorage.setItem(LAYOUT_KEY.right, String(rightWidth));
  }, [rightWidth]);
  useEffect(() => {
    localStorage.setItem(LAYOUT_KEY.timeline, String(timelineHeight));
  }, [timelineHeight]);
  useEffect(() => {
    localStorage.setItem(LAYOUT_KEY.dock, dockOpen ? '1' : '0');
  }, [dockOpen]);
  useEffect(() => {
    localStorage.setItem(LAYOUT_KEY.tree, String(treeWidth));
  }, [treeWidth]);
  useEffect(() => {
    localStorage.setItem(WORKSPACE_TREE_OPEN_KEY, treeOpen ? '1' : '0');
  }, [treeOpen]);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [updateBannerNonce, setUpdateBannerNonce] = useState(0);
  const [backupsOpen, setBackupsOpen] = useState(false);
  const [backups, setBackups] = useState<Array<{ file: string; savedAt: number }>>([]);
  const [backupsError, setBackupsError] = useState('');
  const [restoringFile, setRestoringFile] = useState<string | null>(null);

  const openBackups = async () => {
    setBackupsOpen(true);
    setBackupsError('');
    const res = await window.cuetwin?.listBackups?.();
    if (res?.ok) setBackups(res.backups);
    else setBackupsError(res?.error || 'Backups are only available in the desktop app.');
  };

  /**
   * Restoring replaces the whole project, which is a bigger swing than the
   * deletions elsewhere in the app now handle with an inline undo - so rather
   * than gate it behind a confirm dialog, the current state is saved as a
   * fresh backup first. Restoring is then itself reversible: the just-saved
   * "before restore" copy is the newest entry the next time this list opens.
   */
  const restoreBackup = async (file: string, savedAt: number) => {
    setRestoringFile(file);
    try {
      await window.cuetwin?.writeTimestampedBackup?.(JSON.stringify(getProjectSnapshot()));
      const res = await window.cuetwin?.readBackupFile?.(file);
      if (!res?.ok || !res.data) {
        setBackupsError(res?.error || 'Could not read that backup.');
        return;
      }
      const parsed = JSON.parse(res.data);
      if (!isProjectSnapshot(parsed)) {
        setBackupsError('That backup file is not a valid project.');
        return;
      }
      useProjectStore.getState().hydrate(
        isolateSnapshotForProject(parsed, currentProjectPathRef.current || projectPath),
      );
      setBackupsOpen(false);
      toast(`Restored the backup from ${new Date(savedAt).toLocaleString()}. Your state right before this is saved as a new backup if you need to go back.`, 'info');
    } catch {
      setBackupsError('Could not restore that backup.');
    } finally {
      setRestoringFile(null);
    }
  };
  const [aiForm, setAiForm] = useState<AISettings>(() => loadAISettings());
  const [ollamaOk, setOllamaOk] = useState<boolean | null>(null);
  const [ollamaModels, setOllamaModels] = useState<string[]>([]);
  const [settingsPulling, setSettingsPulling] = useState<string | null>(null);
  const [settingsPullStatus, setSettingsPullStatus] = useState('');

  useEffect(() => {
    if (!settingsOpen) return;
    let cancelled = false;
    void (async () => {
      const [ok, models] = await Promise.all([probeOllama(), listOllamaModels()]);
      if (cancelled) return;
      setOllamaOk(ok);
      setOllamaModels(models);
      if (
        (aiForm.provider === 'local' || aiForm.provider === 'ollama') &&
        models.length &&
        !models.includes(aiForm.model)
      ) {
        setAiForm((f) => ({ ...f, model: pickBestLocalModel(models) }));
      }
    })();
    return () => {
      cancelled = true;
    };
    // Refresh when the modal opens or the provider flips to local.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settingsOpen, aiForm.provider]);

  useEffect(() => {
    if (!window.cuetwin?.onOllamaPullProgress) return;
    return window.cuetwin.onOllamaPullProgress((payload) => {
      if (payload?.message) setSettingsPullStatus(cleanPullStatus(payload.message));
    });
  }, []);

  const installSettingsModel = async (model: string) => {
    if (!model || ollamaModels.includes(model) || settingsPulling) return;
    if (!window.cuetwin?.pullOllamaModel) {
      toast(`"${model}" is not installed. Run \`ollama pull ${model}\` then press install.`, 'info');
      return;
    }
    setSettingsPulling(model);
    setSettingsPullStatus(`Downloading ${model}...`);
    try {
      const res = await window.cuetwin.pullOllamaModel(model);
      if (!res?.ok) {
        toast(res?.error || `Could not install ${model}.`, 'error');
        return;
      }
      const models = await listOllamaModels();
      setOllamaModels(models);
      setOllamaOk(true);
      toast(`Installed ${model}.`, 'info');
    } catch (err) {
      toast(err instanceof Error ? err.message : `Could not install ${model}.`, 'error');
    } finally {
      setSettingsPulling(null);
      setSettingsPullStatus('');
    }
  };
  const [recentProjects, setRecentProjects] = useState<RecentProject[]>(readRecentProjects);
  const [projectTabs, setProjectTabsState] = useState<ProjectTabState[]>(() => [{
    id: 'project-tab-initial',
    path: '',
    name: 'Untitled project',
    snapshot: getProjectSnapshot(),
    workspaceId: DEFAULT_WORKSPACE_ID,
  }]);
  const [workspaces, setWorkspacesState] = useState<Workspace[]>(() => [defaultWorkspace()]);
  const workspacesRef = useRef(workspaces);
  /** Workspaces whose listed projects were opened this session; the rest open on first visit. */
  const loadedWorkspacesRef = useRef(new Set<string>([DEFAULT_WORKSPACE_ID]));
  /** The tab last in front in each workspace, including unsaved tabs with no file. */
  const lastTabByWorkspaceRef = useRef<Record<string, string>>({});
  const workspaceSwitchingRef = useRef(false);
  const [workspaceSwitching, setWorkspaceSwitching] = useState(false);
  const [renameWorkspaceId, setRenameWorkspaceId] = useState<string | null>(null);
  const [pendingWorkspaceDelete, setPendingWorkspaceDelete] = useState<Workspace | null>(null);
  const [activeTabId, setActiveTabIdState] = useState('project-tab-initial');
  const [closeDialogOpen, setCloseDialogOpen] = useState(false);
  const [closeDialogBusy, setCloseDialogBusy] = useState(false);
  const closeDialogOpenRef = useRef(false);
  /** Quit blocked because a screen recording is still running. */
  const [recordingCloseDialogOpen, setRecordingCloseDialogOpen] = useState(false);
  const [recordingCloseBusy, setRecordingCloseBusy] = useState(false);
  const recordingCloseDialogOpenRef = useRef(false);
  const projectTabsRef = useRef(projectTabs);
  const activeTabIdRef = useRef(activeTabId);
  const currentProjectPathRef = useRef('');
  const activeTab = projectTabs.find((tab) => tab.id === activeTabId) || projectTabs[0];
  const projectPath = activeTab?.path || '';
  // The workspace on screen is always the active tab's.
  const activeWorkspaceId = activeTab?.workspaceId || DEFAULT_WORKSPACE_ID;
  const workspaceTabs = projectTabs.filter((tab) => tab.workspaceId === activeWorkspaceId);

  const activeWorkspaceIdNow = () =>
    projectTabsRef.current.find((tab) => tab.id === activeTabIdRef.current)?.workspaceId
    || workspacesRef.current[0]?.id
    || DEFAULT_WORKSPACE_ID;
  const tabsInWorkspace = (workspaceId: string) =>
    projectTabsRef.current.filter((tab) => tab.workspaceId === workspaceId);

  const commitWorkspaces = (next: Workspace[]) => {
    if (next === workspacesRef.current) return;
    workspacesRef.current = next;
    setWorkspacesState(next);
    schedulePersistWorkspaces(next, activeWorkspaceIdNow());
  };

  const commitProjectTabs = (next: ProjectTabState[]) => {
    const before = projectTabsRef.current;
    projectTabsRef.current = next;
    setProjectTabsState(next);
    schedulePersistOpenTabs(next, activeTabIdRef.current);
    // A renamed or saved-as project keeps its place in its workspace.
    commitWorkspaces(syncWorkspacePaths(followTabPaths(workspacesRef.current, before, next), next));
  };

  const activateProjectTab = (id: string) => {
    activeTabIdRef.current = id;
    setActiveTabIdState(id);
    const tab = projectTabsRef.current.find((item) => item.id === id);
    const path = tab?.path || '';
    currentProjectPathRef.current = path;
    if (path) localStorage.setItem('cuetwin_opened_path', path);
    else localStorage.removeItem('cuetwin_opened_path');
    schedulePersistOpenTabs(projectTabsRef.current, id);
    if (tab) {
      lastTabByWorkspaceRef.current[tab.workspaceId] = id;
      commitWorkspaces(withActivePath(workspacesRef.current, tab.workspaceId, path));
      schedulePersistWorkspaces(workspacesRef.current, tab.workspaceId);
    }
  };

  /**
   * The open workspace's lone blank "Untitled project" tab, which a project
   * opened or created there replaces instead of sitting beside.
   */
  const blankTabIn = (workspaceId: string) => {
    const own = tabsInWorkspace(workspaceId);
    const only = own.length === 1 ? own[0] : null;
    return only && !only.path
      && !only.snapshot.clips.length
      && !only.snapshot.assets.length
      && !(only.snapshot.mediaFolders && only.snapshot.mediaFolders.length)
      ? only
      : null;
  };

  const addProjectTab = (tab: ProjectTabState, replacing: ProjectTabState | null) => {
    commitProjectTabs(
      replacing
        ? projectTabsRef.current.map((item) => (item.id === replacing.id ? tab : item))
        : [...projectTabsRef.current, tab],
    );
  };

  const captureProjectTab = (id = activeTabIdRef.current) => {
    const current = projectTabsRef.current.find((tab) => tab.id === id);
    if (!current) return;
    commitProjectTabs(
      projectTabsRef.current.map((tab) =>
        tab.id === id
          ? { ...tab, snapshot: loadTabSnapshot(getProjectSnapshot(), tab.path) }
          : tab,
      ),
    );
  };

  /**
   * Take a project back from a background automation editor before showing it.
   *
   * Automation edits projects the user is not looking at in hidden editors of
   * their own, saving after every command. The copy parked in a tab here is
   * then older than the file, so it must never be hydrated or written back
   * over it. True when a background editor held the project: re-read the file.
   */
  const claimFromAutomation = async (path: string): Promise<boolean> => {
    const bridge = window.cuetwin as any;
    if (!path || !bridge?.automationHandoff) return false;
    const slow = window.setTimeout(() => {
      toast(`Finishing an external AI edit in **${projectTabName(path)}**...`, 'info');
    }, 800);
    try {
      const res = await bridge.automationHandoff(path);
      return !!res?.held;
    } catch {
      return false;
    } finally {
      window.clearTimeout(slow);
    }
  };

  const readProjectFromDisk = async (path: string): Promise<ProjectSnapshot | null> => {
    const res = await window.cuetwin?.openRecentProject?.(path).catch(() => null);
    return res?.ok && isProjectSnapshot(res.project) ? res.project : null;
  };

  useEffect(() => setVoiceProjectTargetCapture(() => {
    const origin = projectTabsRef.current.find(tab => tab.id === activeTabIdRef.current)!;
    const targetTab = () => {
      const tab = projectTabsRef.current.find(tab => tab.id === origin.id);
      if (!tab) throw new Error('The original speech project was closed. Reopen it to place the saved take.');
      return tab;
    };
    return {
      projectPath: origin.path,
      read: () => targetTab().id === activeTabIdRef.current
        ? useProjectStore.getState() : targetTab().snapshot,
      update: (edit, label) => {
        const tab = targetTab();
        if (tab.id === activeTabIdRef.current) {
          const state = useProjectStore.getState();
          const patch = edit(state);
          if (label) state.commit(label);
          useProjectStore.setState(patch);
        } else {
          const snapshot = { ...tab.snapshot, ...edit(tab.snapshot) };
          commitProjectTabs(projectTabsRef.current.map(item => item.id === tab.id ? { ...item, snapshot } : item));
          if (tab.path) void saveSnapshotTo(tab.path, snapshot).then(result => {
            if (!result.ok) toast(result.error || 'Could not save the generated speech project.', 'error');
          }).catch(() => toast('Could not save the generated speech project.', 'error'));
        }
      },
    };
  }), []);

  const rememberRecentProject = (path: string, name?: string) => {
    const entry: RecentProject = {
      path,
      name: projectTabName(path, name),
      openedAt: Date.now(),
    };
    setRecentProjects((current) => {
      const next = dedupeRecentProjects([entry, ...current], 12);
      localStorage.setItem(RECENT_PROJECTS_KEY, JSON.stringify(next));
      try { void window.cuetwin?.rememberRecentProject?.({ path: entry.path, name: entry.name }); } catch { /* ignore */ }
      return next;
    });
  };

  // Keep the scene saved. Restoring it is handled in the bootstrap effect below,
  // which knows whether an explicit project is being opened instead.
  useEffect(() => {
    setAutosavePathGetter(() =>
      currentProjectPathRef.current
      || projectTabsRef.current.find((tab) => tab.id === activeTabIdRef.current)?.path
      || '',
    );
    return installAutosave();
  }, []);
  // A separate, coarser safety net: a browsable backup every 5 minutes, so a
  // mistake noticed later than the single-slot crash backup covers can still
  // be rolled back to.
  useEffect(() => installBackupHistory(), []);

  useEffect(() => {
    void (async () => {
      try {
        const disk = await window.cuetwin?.listRecentProjects?.();
        if (disk?.ok && Array.isArray(disk.projects) && disk.projects.length) {
          setRecentProjects((current) => {
            const merged = dedupeRecentProjects(
              [...disk.projects, ...current].map((p) => ({
                ...p,
                name: projectTabName(p.path),
              })),
              12,
            );
            localStorage.setItem(RECENT_PROJECTS_KEY, JSON.stringify(merged));
            return merged;
          });
        }
      } catch { /* ignore */ }
    })();
  }, []);

  useEffect(() => {
    window.cuetwin?.setRecentProjects?.(recentProjects);
  }, [recentProjects]);

  useEffect(() => {
    const title = projectTabName(activeTab?.path || '', activeTab?.name);
    if (activeTab && title && title !== activeTab.name) {
      commitProjectTabs(projectTabsRef.current.map((tab) =>
        tab.id === activeTab.id ? { ...tab, name: title } : tab,
      ));
    }
    void window.cuetwin?.setWindowTitle?.(title || '');
  }, [activeTab?.name, activeTab?.path, activeTabId]);

  useEffect(() => {
    void window.cuetwin?.projectsRoot?.().then((r) => setProjectsRoot(r?.root || ''));
  }, []);

  useEffect(() => {
    if (bootstrapStarted) return;
    bootstrapStarted = true;

    void (async () => {
      const finishRestore = () => {
        openTabsPersistReady = true;
        persistOpenTabsSessionNow(projectTabsRef.current, activeTabIdRef.current);
        persistWorkspacesNow(workspacesRef.current, activeWorkspaceIdNow());
      };

      // Workspaces first: they decide which projects launch reopens. Without
      // workspaces.json (older installs) the open tabs below are restored as
      // before and become the first workspace.
      const stored = await window.cuetwin?.getWorkspaces?.().catch(() => null);
      const saved = stored?.ok ? parseWorkspacesFile(stored.session) : null;
      if (saved) {
        loadedWorkspacesRef.current = new Set();
        commitWorkspaces(saved.workspaces);
        // The blank launch tab belongs to the workspace that was open last.
        commitProjectTabs(projectTabsRef.current.map((tab) => ({ ...tab, workspaceId: saved.activeId })));
      }

      // A project passed on the command line wins over the sample title.
      const boot = await window.cuetwin?.bootstrapProject?.();

      if (boot?.ok && boot.project) {
        await openProjectResult(boot);
        finishRestore();
        void recoverInterruptedRecordings();
        return;
      }
      if (boot && !boot.ok) {
        toast(`Could not open the project: ${boot.error}`, 'error');
        return;
      }

      if (saved) {
        await openWorkspace(saved.activeId);
        finishRestore();
        void recoverInterruptedRecordings();
        return;
      }

      // No CLI project: restore EVERY previously open project tab from AppData
      // (open-tabs.json). Missing paths are skipped; Open Recent is untouched.
      try {
        const sessionRes = await (window.cuetwin as any)?.getOpenTabs?.().catch(() => null);
        const session = sessionRes && sessionRes.ok ? sessionRes.session : null;
        const sessionPaths = Array.isArray(session?.tabs)
          ? session.tabs
              .map((item: { path?: string } | string) =>
                typeof item === 'string' ? item : item?.path || '',
              )
              .map((p: string) => String(p || '').trim())
              .filter(Boolean)
          : [];
        if (sessionPaths.length && window.cuetwin?.openRecentProject) {
          const desiredActive = String(session?.activePath || '').trim();
          let opened = 0;
          let skipped = 0;
          // The tab you were on opens first and is the only one that takes the
          // editor; the rest are parked in the background, so nothing switches
          // under you while they load and a tab you click stays selected.
          const lead = desiredActive
            ? sessionPaths.find((p: string) => normalizeProjectPath(p) === normalizeProjectPath(desiredActive))
            : undefined;
          const order = lead ? [lead, ...sessionPaths.filter((p: string) => p !== lead)] : sessionPaths;
          for (const filePath of order) {
            const reopened = await window.cuetwin.openRecentProject(filePath).catch(() => null);
            if (!reopened?.ok) {
              skipped += 1;
              continue;
            }
            await openProjectResult(reopened, { background: opened > 0 });
            opened += 1;
          }
          if (opened > 0) {
            // Put the tabs back in the order they were saved in.
            const rank = (tabPath: string) => {
              const i = sessionPaths.findIndex((p: string) => normalizeProjectPath(p) === normalizeProjectPath(tabPath));
              return i < 0 ? sessionPaths.length : i;
            };
            const sorted = [...projectTabsRef.current].sort((a, b) => rank(a.path || '') - rank(b.path || ''));
            if (sorted.some((tab, i) => tab !== projectTabsRef.current[i])) commitProjectTabs(sorted);
            finishRestore();
            if (skipped > 0) {
              toast(
                `Restored ${opened} project tab${opened === 1 ? '' : 's'}; skipped ${skipped} missing path${skipped === 1 ? '' : 's'}.`,
                'info',
              );
            }
            void recoverInterruptedRecordings();
            return;
          }
        }
      } catch {
        // Fall through to single-path / autosave restore.
      }

      // Legacy single-path fallback (pre open-tabs.json installs).
      const lastPath = localStorage.getItem('cuetwin_opened_path') || '';
      if (lastPath && window.cuetwin?.openRecentProject) {
        const reopened = await window.cuetwin.openRecentProject(lastPath).catch(() => null);
        if (reopened?.ok) {
          await openProjectResult(reopened);
          finishRestore();
          void recoverInterruptedRecordings();
          return;
        }
        // Moved or deleted since last time; fall through to the autosave rather
        // than starting the user in an empty editor with no explanation.
      }
const restored = await restoreProject();
      if (restored) {
        const restoredHasTimeline = snapshotClipCount(restored) > 1;
        const restoredPath = restoredHasTimeline
          ? (localStorage.getItem('cuetwin_opened_path') || '')
          : '';
        currentProjectPathRef.current = restoredPath;
        lockAutosaveToPath(restoredPath);
        if (useProjectStore.getState().clips.length === 0) {
          const playable = useProjectStore
            .getState()
            .assets.some((a) => !!(a.url && String(a.url).trim()) && !a.recordingStatus);
          if (!playable) {
            addTextClip('CueTwin', 15);
            toast(
              'Cleared a stuck recording placeholder from the last session. A sample title is on the timeline - press Play.',
              'info',
            );
          }
        }
        commitProjectTabs([{
          ...projectTabsRef.current[0],
          path: restoredPath,
          name: projectTabName(restoredPath),
          snapshot: getProjectSnapshot(),
        }]);
        finishRestore();
        void recoverInterruptedRecordings();
        return;
      }

      finishRestore();

      if (useProjectStore.getState().clips.length === 0) {
        addTextClip('CueTwin', 15);
        captureProjectTab();
        toast('Welcome to CueTwin. A sample title is on the timeline - press Play, or say "add title My Film".', 'info');
      }
    })().finally(() => {
      void useChatStore.getState().initialize(useProjectStore.getState().aiMessages, currentProjectPathRef.current);
    });
    // intentionally once on mount
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || isShortcutCapture()) return;
      if (!takeShortcutStroke(e)) return;
      if (e.defaultPrevented) return;
      const targetEl = (e.target as HTMLElement | null) || (document.activeElement as HTMLElement | null);
      const typing = isTextEntry(e.target) || isTextEntry(document.activeElement);
      const selectedText = window.getSelection()?.toString() ?? '';
      const inChat =
        !!targetEl?.closest?.('.ai-chat, .ai-composer, .msg, .script-draft-text, .script-draft-editor');
      const nativeCopy = typing || selectedText.length > 0 || inChat;
      dispatchAppShortcut(e, { typing, nativeCopy });
    };
    window.addEventListener('keydown', onKey, true);
    const stopNative = window.cuetwin?.onNativeKey?.((payload) => {
      if (payload?.type && payload.type !== 'keyDown') return;
      window.dispatchEvent(nativeToKeyboardEvent(payload));
    });
    return () => {
      window.removeEventListener('keydown', onKey, true);
      stopNative?.();
    };
  }, []);

  useEffect(() => {
    const open = () => setRecorderOpen(true);
    window.addEventListener(RECORD_VOICE_EVENT, open);
    return () => window.removeEventListener(RECORD_VOICE_EVENT, open);
  }, []);

  useEffect(() => {
    setVoiceRecorderOpen(recorderOpen);
    return () => {
      if (recorderOpen) setVoiceRecorderOpen(false);
    };
  }, [recorderOpen]);

  useEffect(() => installVoiceJobBridge(), []);

  /**
   * ffprobe every import so the timeline uses real durations, and remux
   * containers Chromium cannot play (.mkv) into an mp4 the preview can.
   */
  /**
   * Probe / remux / proxy imports.
   *
   * `ownedPath` is the project this work belongs to. If the user switches tabs
   * mid-ingest, updates must not land on the wrong project's media bin.
   */
  const ingest = async (
    created: ReturnType<typeof importAssets>,
    ownedPath?: string,
    quiet = false,
  ) => {
    const bridge = window.cuetwin;
    if (!bridge?.probeMedia) return;
    const stillOwned = () =>
      !ownedPath ||
      normalizeProjectPath(currentProjectPathRef.current || '') === normalizeProjectPath(ownedPath);
    let skipProxies = false;
    let ffmpegMissingTold = false;

    for (const asset of created) {
      if (!stillOwned()) return;
      try {
        const probe = await bridge.probeMedia(asset.path);
        if (!stillOwned()) return;
        if (probe.ok) {
          // Stills often probe as a tiny/zero "video" duration (one frame). Keep
          // the default still length so a PNG does not land as a 1-frame blip.
          const isStill = asset.kind === 'image';
          // Read the rate per asset: the first video on a new timeline can
          // switch it (30 -> 60) while the rest of the batch is still probing.
          const fps = useProjectStore.getState().settings.fps;
          const dur =
            !isStill && probe.durationSeconds && probe.durationSeconds > 0.05
              ? Math.max(1, Math.round(probe.durationSeconds * fps))
              : undefined;
          updateAsset(asset.id, {
            ...(dur != null ? { durationFrames: dur } : {}),
            width: probe.width,
            height: probe.height,
            fps: probe.fps,
            frameRate: probe.frameRate,
            hasAudio: probe.hasAudio,
            probed: true,
            ...(!asset.voiceGeneration && probe.voiceGeneration ? { voiceGeneration: probe.voiceGeneration } : {}),
          });
        }

        if (asset.kind === 'video' || asset.kind === 'audio') {
          const prepared = await bridge.prepareMedia(asset.path, { jobId: asset.id });
          if (!stillOwned()) return;
          if (prepared.ok && prepared.playableUrl && (prepared.remuxed || prepared.proxied)) {
            updateAsset(asset.id, { url: prepared.playableUrl });
            if (!quiet) toast(`${asset.name} was remuxed to mp4 so the preview can play it (the original file is untouched).`, 'info');
          } else if (prepared.warning) {
            if (!quiet) toast(`${asset.name}: ${prepared.warning}`, 'info');
          }

          // Back the preview with a small proxy. Scrubbing a 4K source means a
          // full-size decode per seek, which is what makes the player go black.
          // asset.path stays the original, so analysis and export are unaffected.
          if (!skipProxies && asset.kind === 'video' && bridge.makeProxy) {
            const proxyH = previewHeightRef.current;
            const proxy = await bridge.makeProxy(asset.path, {
              jobId: asset.id,
              height: proxyH,
            });
            if (!stillOwned()) return;
            if (proxy.ok && proxy.proxyUrl && !proxy.skipped) {
              updateAsset(asset.id, { url: proxy.proxyUrl });
              if (!quiet) toast(`Preview proxy ready for ${asset.name} (${proxyH}p${proxy.encoder ? `, ${proxy.encoder}` : ''}) - scrubbing should be smooth now. Exports still use the original file.`, 'info');
            } else if (!proxy.ok) {
              const missing = /ffmpeg not found/i.test(proxy.error || '');
              const emptyCapture = /no video frames/i.test(proxy.error || '');
              if (missing) {
                skipProxies = true;
                if (!ffmpegMissingTold) {
                  ffmpegMissingTold = true;
                  toast(
                    'Preview proxies need ffmpeg. Install ffmpeg or add it to PATH - scrubbing will use the full-size files until then.',
                    'error',
                  );
                }
              } else if (emptyCapture) {
                if (!quiet) toast(
                  `${asset.name} is an empty capture (no video frames), so there is nothing to proxy.`,
                  'error',
                );
              } else {
                if (!quiet) toast(
                  `Could not build a preview proxy for ${asset.name}. Scrubbing will decode the full-size file, so it may be slow.`,
                  'error',
                );
              }
            }
          }
        }

        const done = useProjectStore.getState().assets.find((a) => a.id === asset.id);
        if (!quiet && done?.probed) {
          const fps = useProjectStore.getState().settings.fps;
          const mins = Math.floor(done.durationFrames / fps / 60);
          const secs = Math.round((done.durationFrames / fps) % 60);
          toast(`${done.name} - ${mins}m ${secs}s${done.width ? `, ${done.width}x${done.height}` : ''}${
              done.hasAudio ? ', has audio' : ', no audio'
            }. Ask me to cut the useless parts out of it.`, 'info');
        }
      } catch (err) {
        toast(`Could not analyse ${asset.name}: ${err instanceof Error ? err.message : 'unknown error'}`, 'error');
      }
    }
  };

  // The idle proxy builder lives in the preview-cache runner below. It used to
  // be a loop over EVERY video in the project, in the order they were imported:
  // 204 of 345 assets in one real project, with the section on screen sitting at
  // positions 137-204. Each 4K capture takes minutes to encode, so the bar for
  // the section the user was actually editing did not move for hours while the
  // GPU worked through clips from other projects. It now only ever works on the
  // section that is open, in the order it will be played.

  // Keep preview stills filling in the background for every project open in
  // the workspace on screen, but never on the playback hot path - a 4K
  // timeline used to freeze the UI here. Other workspaces wait until shown.
  useEffect(() => {
    ensurePreviewCacheLoop();
    const timer = window.setTimeout(() => {
      const shownWorkspaceId = projectTabs.find((tab) => tab.id === activeTabId)?.workspaceId;
      const shown = projectTabs.filter((tab) => tab.workspaceId === shownWorkspaceId);
      const scopes = shown.flatMap((tab, tabIndex) => {
        const live = tab.id === activeTabId;
        return scopesFromProject({
          tabId: tab.id,
          rankBase: live ? 0 : 100 + tabIndex * 20,
          sequences: live ? sequences : tab.snapshot.sequences || [],
          assets: live ? assets : tab.snapshot.assets || [],
          fps: live ? settingsFps : tab.snapshot.settings?.fps || settingsFps,
          activeSequenceId: live ? activeSequenceId : tab.snapshot.activeSequenceId || '',
          liveClips: live ? useProjectStore.getState().clips : tab.snapshot.clips || [],
        });
      });
      setPreviewCacheScopes(scopes);
      setPreviewCacheTransport({
        previewHeight,
        activeScopeId: `${activeTabId}:${activeSequenceId}`,
      });
    }, 280);
    return () => window.clearTimeout(timer);
  }, [projectTabs, activeTabId, previewCacheClipRevision, sequences, assets, settingsFps, activeSequenceId, previewHeight]);

  useEffect(() => {
    return useProjectStore.subscribe((state) => {
      setPreviewCacheTransport({
        playing: state.isPlaying,
        playhead: state.playhead,
        activeScopeId: `${activeTabIdRef.current}:${state.activeSequenceId}`,
      });
    });
  }, []);

  /**
   * Build the playback proxies for the section on screen and fill its stills.
   *
   * One runner serves both the Cache button and the automatic start below, so
   * there is exactly one place that decides what gets built and in what order,
   * and exactly one progress readout for the bar to show.
   *
   * Only the active section: the bar meters one section, so caching the rest of
   * a multi-section project would be hours of GPU for clips nobody is looking at.
   */
  useEffect(() => {
    const pause = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms));
    setPreviewCacheRunner(async (report, signal) => {
      const bridge = window.cuetwin;
      if (!bridge?.makeProxy) throw new Error('This build cannot build preview proxies.');
      const wanted = sectionProxyWork(previewHeightRef.current);
      let windowsTotal = 0;
      const totalOf = () => wanted.length + windowsTotal;
      report({ done: 0, total: wanted.length, current: '' });
      let built = 0;
      const failed: string[] = [];
      for (let i = 0; i < wanted.length; i++) {
        if (signal.aborted) break;
        const next = wanted[i];
        // Encoding shares the GPU with playback and with voice takes, and both
        // are things the user is waiting on. Hold here rather than compete.
        while (!signal.aborted) {
          const busy = useProjectStore.getState().isPlaying
            ? 'paused while playing'
            : isVoiceJobRunning() ? 'paused while a voice take renders' : '';
          if (!busy) break;
          report({ done: i, total: totalOf(), current: busy });
          await pause(1000);
        }
        if (signal.aborted) break;
        report({ done: i, total: totalOf(), current: next.name });
        // Never downgrade a clip that already has a taller proxy.
        const have = proxyHeightFromUrl(useProjectStore.getState().assets.find((a) => a.id === next.id)?.url);
        const height = Math.max(previewHeightRef.current, have || 0);
        const request = bridge.makeProxy(next.path, { jobId: `cache-${next.id}`, height });
        // Stop waiting the moment the run is cancelled. An encode takes minutes
        // and cannot be interrupted from here; blocking on it would leave the
        // NEXT section unable to start until it finished. The main process hands
        // a repeat request the encode already running, so nothing is duplicated.
        const aborted = new Promise<null>((resolve) => {
          if (signal.aborted) resolve(null);
          else signal.addEventListener('abort', () => resolve(null), { once: true });
        });
        let proxy: Awaited<typeof request> | null = null;
        try {
          proxy = await Promise.race([request, aborted]);
        } catch {
          proxy = { ok: false, error: 'request failed' } as Awaited<typeof request>;
        }
        if (!proxy) {
          // Cancelled mid-encode: keep the result if it lands, so the work is not lost.
          void request
            .then((late) => {
              if (late?.ok && late.proxyUrl && !late.skipped) updateAsset(next.id, { url: late.proxyUrl });
            })
            .catch(() => undefined);
          break;
        }
        if (proxy.ok && proxy.proxyUrl && !proxy.skipped) {
          updateAsset(next.id, { url: proxy.proxyUrl });
          built++;
        } else if (proxy.ok) {
          // Already small and dense with keyframes: it seeks fine as it is.
          markSourceSeeksFast(next.path);
        } else {
          // Do not try this file again this session - a retry loop on a source
          // that cannot be encoded would keep the GPU busy forever.
          markSourceFailed(next.path);
          failed.push(next.name);
        }
        report({ done: i + 1, total: totalOf(), current: '' });
      }
      if (failed.length) {
        toast(
          `Could not build a preview for ${failed.length === 1 ? failed[0] : `${failed.length} clips`}. Playback will decode the original there and may stutter.`,
          'error',
        );
      }
      if (!signal.aborted) {
        // Re-read the store: the proxies just built changed which file each
        // still is extracted from, and a stale asset list would cache the
        // wrong source.
        const after = useProjectStore.getState();
        const stillClips = flattenCompounds(after.clips, after.sequences);
        await warmMissingWindows(
          stillClips,
          after.assets,
          after.settings.fps,
          signal,
          (doneWindows, total) => {
            windowsTotal = total;
            report({
              done: wanted.length + doneWindows,
              total: totalOf(),
              current: total ? `stills ${doneWindows}/${total}` : '',
            });
          },
        );
      }
      return { built };
    });
    return () => setPreviewCacheRunner(null);
  }, [updateAsset]);

  // Start the build on its own for the section that is open, so the bar fills
  // without anyone pressing anything - the whole point of a cache is that it is
  // already there when you press play. Idle only: not while playing, scrubbing,
  // or a voice take is rendering.
  useEffect(() => {
    if (!projectPath) return;
    const timer = window.setInterval(() => {
      if (!isGpuCacheEnabled() || isPreviewCacheRunning()) return;
      const st = useProjectStore.getState();
      if (st.isPlaying || st.scrubbing || isVoiceJobRunning()) return;
      if (!sectionProxyWork(previewHeightRef.current).length) return;
      void requestPreviewCache();
    }, 2500);
    return () => window.clearInterval(timer);
  }, [projectPath]);

  // Moving to another section abandons the build for the one just left, so the
  // new section starts at once instead of queueing behind it.
  useEffect(() => {
    cancelPreviewCache();
  }, [activeSequenceId]);

  useEffect(() => {
    setPreviewProxyHandler(async (assetId, filePath, scopeId) => {
      const bridge = window.cuetwin;
      if (!bridge?.makeProxy) return;
      const proxy = await bridge.makeProxy(filePath, {
        jobId: `bg-proxy-${assetId}`,
        height: previewHeightRef.current,
      });
      if (!proxy.ok || !proxy.proxyUrl || proxy.skipped) return;
      const proxyUrl = proxy.proxyUrl;
      const tabId = scopeId.slice(0, Math.max(0, scopeId.lastIndexOf(':')));
      if (tabId === activeTabIdRef.current) {
        updateAsset(assetId, { url: proxyUrl });
        return;
      }
      commitProjectTabs(
        projectTabsRef.current.map((tab) =>
          tab.id !== tabId
            ? tab
            : {
                ...tab,
                snapshot: {
                  ...tab.snapshot,
                  assets: (tab.snapshot.assets || []).map((asset) =>
                    asset.id === assetId ? { ...asset, url: proxyUrl } : asset,
                  ),
                },
              },
        ),
      );
    });
    return () => setPreviewProxyHandler(null);
  }, [updateAsset]);

  const openProjectResult = async (
    picked: { ok: true; path: string; project: unknown } | { ok: false; error: string },
    opts: { workspaceId?: string; background?: boolean } = {},
  ) => {
    if (!picked.ok) {
      toast(picked.error, 'error');
      return;
    }
    // A project that belongs to another workspace (listed there, or inside its
    // folder) opens there, with that workspace's tabs, rather than appearing
    // in two places.
    const home = workspaceForPath(workspacesRef.current, picked.path);
    const alreadyOpen = projectTabsRef.current.some((tab) => samePath(tab.path, picked.path));
    if (!opts.background && !opts.workspaceId && !alreadyOpen && !workspaceSwitchingRef.current && home && home.id !== activeWorkspaceIdNow()) {
      await openWorkspace(home.id, { focusPath: picked.path });
      return;
    }
    const targetWorkspaceId = opts.workspaceId || (opts.background && home?.id) || activeWorkspaceIdNow();
    // A background automation editor may hold this project; take it back and
    // prefer the file it saved over the copy read before that.
    const heldProject = await claimFromAutomation(picked.path) ? await readProjectFromDisk(picked.path) : null;
    const pickedProject = heldProject || picked.project;
    const currentPath = currentProjectPathRef.current
      || projectTabsRef.current.find((tab) => tab.id === activeTabIdRef.current)?.path
      || '';
    // Never flush the in-memory editor onto the file we are about to open - 
    // a blank boot / parked empty tab would wipe the timeline on disk.
    if (currentPath && normalizeProjectPath(currentPath) !== normalizeProjectPath(picked.path)) {
      // A hidden editor working on another timeline of the project we are
      // leaving finishes its command and merges it here first.
      await releaseSectionEditor();
      await flushAutosave();
    }
    const name = projectTabName(picked.path);
    if (!isProjectSnapshot(pickedProject)) {
      toast(`Could not open ${name} as a CueTwin timeline. The file on disk was left unchanged.`, 'error');
      return;
    }
    const fileSnap = loadTabSnapshot(pickedProject, picked.path);
    const existing = projectTabsRef.current.find(
      (tab) => tab.path && normalizeProjectPath(tab.path) === normalizeProjectPath(picked.path),
    );
    // Background open (session restore): park the project as a tab and leave
    // the user where they are. It loads fully when they click it.
    if (opts.background) {
      if (!existing) {
        addProjectTab({ id: uuid(), path: picked.path, name, snapshot: fileSnap, workspaceId: targetWorkspaceId }, null);
      }
      return;
    }
    if (existing) {
      activateProjectTab(existing.id);
      hydrateOpenProject(fileSnap, picked.path);
      commitProjectTabs(
        projectTabsRef.current.map((tab) =>
          tab.id === existing.id ? { ...tab, name, path: picked.path, snapshot: fileSnap } : tab,
        ),
      );
      markProjectClean();
      void reattachInflightPlaceholders();
      void reconcileRecordingsFromDisk();
      const snapAssets = useProjectStore.getState().assets.filter((a) => a.kind === 'audio' || a.kind === 'video');
      if (snapAssets.length) void ingest(snapAssets, picked.path, true);
      return;
    }

    captureProjectTab();
    const blankTab = blankTabIn(targetWorkspaceId);
    const nextTab: ProjectTabState = {
      id: blankTab ? blankTab.id : uuid(),
      path: picked.path,
      name,
      snapshot: fileSnap,
      workspaceId: targetWorkspaceId,
    };
    addProjectTab(nextTab, blankTab);
    activateProjectTab(nextTab.id);
    hydrateOpenProject(fileSnap, picked.path);
    rememberRecentProject(picked.path, name);
    localStorage.setItem('cuetwin_opened_path', picked.path);
    markProjectClean();
    commitProjectTabs(projectTabsRef.current.map((tab) =>
      tab.id === nextTab.id
        ? { ...tab, name, path: picked.path, snapshot: getProjectSnapshot() }
        : tab,
    ));
    void window.cuetwin?.setWindowTitle?.(name);
    captureProjectTab(nextTab.id);
    void reattachInflightPlaceholders();
    void reconcileRecordingsFromDisk();
    const snapAssets = useProjectStore.getState().assets.filter((a) => a.kind === 'audio' || a.kind === 'video');
    if (snapAssets.length) void ingest(snapAssets, picked.path, true);
  };

  const onSelectProjectTab = (id: string) => {
    if (id === activeTabIdRef.current) return;
    void selectProjectTab(id);
  };

  const selectProjectTab = async (id: string) => {
    if (id === activeTabIdRef.current) return;
    await settleWithin(releaseSectionEditor(), 4000, undefined, 'releasing the section editor');
    await settleWithin(flushAutosave(), 6000, undefined, 'saving before the switch');
    if (id === activeTabIdRef.current) return;
    const wanted = projectTabsRef.current.find((tab) => tab.id === id);
    const heldByAutomation = wanted?.path ? await settleWithin(claimFromAutomation(wanted.path), 5000, false, 'automation handoff') : false;
    if (id === activeTabIdRef.current) return;
    const target = projectTabsRef.current.find((tab) => tab.id === id);
    if (!target) return;
    let snap = loadTabSnapshot(target.snapshot, target.path);
    const fresh = heldByAutomation ? await settleWithin(readProjectFromDisk(target.path), 10000, null, 'reading the project') : null;
    if (fresh) {
      snap = loadTabSnapshot(fresh, target.path);
    } else if (
      target.path &&
      snapshotClipCount(target.snapshot) <= 1 &&
      window.cuetwin?.openRecentProject
    ) {
      const reopened = await window.cuetwin.openRecentProject(target.path).catch(() => null);
      if (
        reopened?.ok &&
        isProjectSnapshot(reopened.project) &&
        snapshotClipCount(reopened.project) > snapshotClipCount(target.snapshot)
      ) {
        snap = loadTabSnapshot(reopened.project, target.path);
      }
    }
    // Speech can update a parked tab while its file is being read. Keep that
    // newer snapshot, and change active identity only when hydration is ready.
    const latest = projectTabsRef.current.find(tab => tab.id === id);
    if (!latest || id === activeTabIdRef.current) return;
    if (latest.snapshot !== target.snapshot) snap = loadTabSnapshot(latest.snapshot, latest.path);
    captureProjectTab();
    commitProjectTabs(projectTabsRef.current.map(tab => tab.id === id ? { ...tab, snapshot: snap } : tab));
    activateProjectTab(id);
    hydrateOpenProject(snap, target.path);
    markProjectClean();
    void reattachInflightPlaceholders();
    void reconcileRecordingsFromDisk();
  };

  const onReorderProjectTabs = (fromId: string, toId: string, side: 'before' | 'after') => {
    const current = projectTabsRef.current;
    const next = reorderProjectTabs(current, fromId, toId, side);
    if (next === current) return;
    commitProjectTabs(next);
  };

  // --- Workspaces --------------------------------------------------------

  /** Park the open project and show a new blank "Untitled project" tab in a workspace. */
  const addBlankTab = async (workspaceId: string) => {
    await settleWithin(releaseSectionEditor(), 4000, undefined, 'releasing the section editor');
    await settleWithin(flushAutosave(), 6000, undefined, 'saving before the switch');
    captureProjectTab();
    const tab: ProjectTabState = {
      id: uuid(),
      path: '',
      name: 'Untitled project',
      snapshot: emptyProjectSnapshot(),
      workspaceId,
    };
    commitProjectTabs([...projectTabsRef.current, tab]);
    activateProjectTab(tab.id);
    hydrateOpenProject(tab.snapshot, '');
    markProjectClean();
    void window.cuetwin?.setWindowTitle?.(tab.name);
  };

  /**
   * Show a workspace with its tabs. The first visit in a session opens every
   * project it lists (the way launch restores tabs); after that it is just a
   * tab switch. A workspace with nothing to show gets a blank project.
   */
  const openWorkspace = async (id: string, opts: { focusPath?: string; focusTabId?: string } = {}) => {
    const workspace = workspacesRef.current.find((ws) => ws.id === id);
    if (!workspace || workspaceSwitchingRef.current) return;
    workspaceSwitchingRef.current = true;
    setWorkspaceSwitching(true);
    // The sidebar ignores clicks while this runs. If a step never settles (a
    // hidden editor that does not answer, a hung project read), give the
    // sidebar back after a while instead of leaving it dead until a restart.
    let gaveUp = false;
    const release = () => {
      workspaceSwitchingRef.current = false;
      setWorkspaceSwitching(false);
    };
    const watchdog = window.setTimeout(() => {
      gaveUp = true;
      release();
      toast(
        `Opening **${workspace.name}** is taking too long, so the sidebar is free again. `
          + 'The project may still be loading; click it again in a moment.',
        'error',
      );
    }, 20_000);
    try {
      const hasTab = (filePath: string) => tabsInWorkspace(id).some((tab) => samePath(tab.path, filePath));
      // Read before opening anything: every project opened below becomes the
      // workspace's front tab for a moment.
      const wantedTabId = opts.focusTabId || lastTabByWorkspaceRef.current[id] || '';
      const wantedPath = opts.focusPath || workspace.activePath;
      const pending = loadedWorkspacesRef.current.has(id) ? [] : workspace.paths.filter((p) => !hasTab(p));
      loadedWorkspacesRef.current.add(id);
      if (opts.focusPath && !hasTab(opts.focusPath) && !pending.some((p) => samePath(p, opts.focusPath!))) {
        pending.push(opts.focusPath);
      }
      if (pending.length > 1) {
        toast(`Opening **${workspace.name}** (${pending.length} projects)...`, 'info');
      }
      const missing: string[] = [];
      // Projects load in the background; only the final pick below switches
      // tabs, and not at all if you chose a different tab while they loaded.
      const activeAtStart = activeTabIdRef.current;
      for (const filePath of pending) {
        const reopened = await settleWithin(Promise.resolve(window.cuetwin?.openRecentProject?.(filePath)).catch(() => null), 15000, null, 'opening a project file');
        if (!reopened?.ok || !isProjectSnapshot(reopened.project)) {
          missing.push(filePath);
          continue;
        }
        await openProjectResult(reopened, { workspaceId: id, background: true });
      }
      if (!tabsInWorkspace(id).length) await addBlankTab(id);
      const own = tabsInWorkspace(id);
      const target = (wantedPath && own.find((tab) => samePath(tab.path, wantedPath)))
        || own.find((tab) => tab.id === wantedTabId)
        || own[0];
      if (target && target.id !== activeTabIdRef.current && activeTabIdRef.current === activeAtStart) await selectProjectTab(target.id);
      if (missing.length) {
        toast(
          `Could not open ${missing.length === 1 ? projectTabName(missing[0]) : `${missing.length} projects`} in **${workspace.name}**. `
            + `${missing.length === 1 ? 'It stays' : 'They stay'} listed in the sidebar; remove ${missing.length === 1 ? 'it' : 'them'} there if the file${missing.length === 1 ? ' is' : 's are'} gone.`,
          'error',
        );
      }
    } finally {
      window.clearTimeout(watchdog);
      // A late finish must not clear a newer switch that started after the watchdog fired.
      if (!gaveUp) release();
    }
  };

  // The tab row already shows the open workspace's projects, so choosing one
  // does not unfold it in the sidebar too.
  const onSelectWorkspace = (id: string) => {
    if (id === activeWorkspaceIdNow() && loadedWorkspacesRef.current.has(id)) return;
    void openWorkspace(id);
  };

  const onSelectWorkspaceProject = (workspaceId: string, project: WorkspaceTreeProject) => {
    if (project.tabId && loadedWorkspacesRef.current.has(workspaceId)) {
      if (project.tabId !== activeTabIdRef.current && !workspaceSwitchingRef.current) {
        void selectProjectTab(project.tabId);
      }
      return;
    }
    void openWorkspace(workspaceId, { focusPath: project.path, focusTabId: project.tabId });
  };

  const onCreateWorkspace = () => {
    if (workspaceSwitchingRef.current) return;
    // Its folder is made with its first project, so it takes the name the
    // workspace has by then rather than "Workspace 2".
    const workspace: Workspace = {
      id: `workspace-${uuid()}`,
      name: uniqueWorkspaceName(workspacesRef.current),
      folder: '',
      paths: [],
      activePath: '',
      expanded: false,
    };
    commitWorkspaces([...workspacesRef.current, workspace]);
    setTreeOpen(true);
    setRenameWorkspaceId(workspace.id);
    void openWorkspace(workspace.id);
  };

  const onRenameWorkspace = (id: string, nextName: string) => {
    const name = cleanWorkspaceName(nextName);
    if (!name) return;
    commitWorkspaces(workspacesRef.current.map((ws) => (ws.id === id ? { ...ws, name } : ws)));
  };

  const onToggleWorkspaceExpanded = (id: string) => {
    commitWorkspaces(workspacesRef.current.map((ws) => (ws.id === id ? { ...ws, expanded: !ws.expanded } : ws)));
  };

  const onReorderWorkspaces = (fromId: string, toId: string, side: 'before' | 'after') => {
    commitWorkspaces(reorderProjectTabs(workspacesRef.current, fromId, toId, side));
  };

  /** "+" on a workspace: show it, then ask for the new project's name there. */
  const onNewProjectInWorkspace = async (id: string) => {
    if (id !== activeWorkspaceIdNow() || !loadedWorkspacesRef.current.has(id)) await openWorkspace(id);
    if (activeWorkspaceIdNow() !== id) return;
    setNewProjectSeed(null);
    setNewProjectName('');
  };

  /**
   * Move a project to another workspace. An open project keeps its tab and
   * parked edits; if it was the one on screen, its new workspace opens with it.
   */
  const onMoveProjectToWorkspace = async (target: { path: string; tabId: string }, toId: string) => {
    if (workspaceSwitchingRef.current) return;
    const tab = projectTabsRef.current.find((item) =>
      target.tabId ? item.id === target.tabId : samePath(item.path, target.path));
    const filePath = tab?.path || target.path;
    const fromId = tab?.workspaceId || workspaceOfPath(workspacesRef.current, filePath)?.id || '';
    const to = workspacesRef.current.find((ws) => ws.id === toId);
    if (!to || !fromId || fromId === toId) return;
    const name = tab?.name || projectTabName(filePath);
    commitWorkspaces(moveWorkspacePath(workspacesRef.current, filePath, toId));
    if (tab) {
      // Last in the global order is last in its new workspace's tab bar.
      commitProjectTabs([...projectTabsRef.current.filter((item) => item.id !== tab.id), { ...tab, workspaceId: toId }]);
      // A workspace left with no open tab opens its remaining projects next visit.
      if (!tabsInWorkspace(fromId).length) loadedWorkspacesRef.current.delete(fromId);
      if (tab.id === activeTabIdRef.current) {
        delete lastTabByWorkspaceRef.current[fromId];
        activateProjectTab(tab.id);
        await openWorkspace(toId, { focusTabId: tab.id, focusPath: tab.path });
      }
    }
    toast(`Moved **${name}** to **${to.name}**.`, 'info');
  };

  const onRemoveWorkspaceProject = (workspaceId: string, project: WorkspaceTreeProject) => {
    if (project.tabId) {
      void onCloseProjectTab(project.tabId);
      return;
    }
    commitWorkspaces(removeWorkspacePath(workspacesRef.current, project.path));
    toast(`Removed **${project.name}** from **${workspacesRef.current.find((ws) => ws.id === workspaceId)?.name || 'the workspace'}**. The project folder was not touched.`, 'info');
  };

  /**
   * Remove a workspace: show another one if it is on screen, save and close its
   * open projects, then drop it from the list. Project files stay on disk.
   */
  const deleteWorkspace = async (id: string) => {
    const list = workspacesRef.current;
    const workspace = list.find((ws) => ws.id === id);
    if (!workspace || list.length < 2) return;
    if (activeWorkspaceIdNow() === id) {
      const at = list.findIndex((ws) => ws.id === id);
      const other = list[at + 1] || list[at - 1];
      await openWorkspace(other.id);
      if (activeWorkspaceIdNow() === id) return;
    }
    if (workspaceSwitchingRef.current) return;
    const closing = tabsInWorkspace(id);
    for (const tab of closing) {
      // A parked tab's file may have been edited by automation since; the file
      // is the newer copy then, so it is left as it is.
      const diskIsNewer = !!tab.path && await claimFromAutomation(tab.path);
      if (tab.path && !diskIsNewer && snapshotClipCount(tab.snapshot) > 1) {
        const res = await saveSnapshotTo(tab.path, tab.snapshot);
        if (!res.ok) {
          toast(`Kept **${workspace.name}**: could not save ${tab.name}: ${res.error}`, 'error');
          return;
        }
      }
      if (tab.path) void window.cuetwin?.dismissProjectExportJobs?.(tab.path);
    }
    const closingIds = new Set(closing.map((tab) => tab.id));
    commitProjectTabs(projectTabsRef.current.filter((tab) => !closingIds.has(tab.id)));
    commitWorkspaces(workspacesRef.current.filter((ws) => ws.id !== id));
    loadedWorkspacesRef.current.delete(id);
    delete lastTabByWorkspaceRef.current[id];
    toast(`Removed workspace **${workspace.name}**. Its projects were saved and are still on disk (File > Open Recent).`, 'info');
  };

  const workspaceTreeNodes = workspaceTree(workspaces, projectTabs, activeTabId);
  const activeWorkspace = workspaces.find((ws) => ws.id === activeWorkspaceId);
  // Where onCreateProject will put a new project folder (see the comment there).
  const newProjectParentLabel = activeWorkspace?.folder
    || (activeWorkspace && activeWorkspace.id !== DEFAULT_WORKSPACE_ID && projectsRoot
      ? `${projectsRoot.replace(/[\\/]+$/, '')}\\${activeWorkspace.name}`
      : projectsRoot || 'your projects folder');
  const onWorkspaceRenameStarted = useCallback(() => setRenameWorkspaceId(null), []);

  const copyMediaOntoProjectTab = (tabId: string, event: React.DragEvent) => {
    const incoming = filesFromDragEvent(event).filter((f) => !f.recording);
    if (!incoming.length) {
      toast('That item is still recording, so it cannot be copied yet.', 'error');
      return;
    }
    if (tabId === activeTabIdRef.current) return;
    void (async () => {
      await releaseSectionEditor();
      await flushAutosave();
      const wanted = projectTabsRef.current.find((tab) => tab.id === tabId);
      const fresh = wanted?.path && await claimFromAutomation(wanted.path) ? await readProjectFromDisk(wanted.path) : null;
      captureProjectTab();
      const target = projectTabsRef.current.find((tab) => tab.id === tabId);
      if (!target) return;
      activateProjectTab(tabId);
      hydrateOpenProject(fresh || target.snapshot, target.path);
      markProjectClean();
      const created = useProjectStore.getState().importCopiedAssets(incoming);
      captureProjectTab(tabId);
      if (!created.length) {
        toast(`Those files are already in **${target.name}**.`, 'info');
        return;
      }
      toast(`Copied ${created.length} file${created.length === 1 ? '' : 's'} into **${target.name}**.`, 'info');
      void ingest(created, target.path);
      void reattachInflightPlaceholders();
      void reconcileRecordingsFromDisk();
    })();
  };

  const onCopiedAssets = (created: MediaAsset[]) => {
    if (!created.length) return;
    toast(`Copied ${created.length} file${created.length === 1 ? '' : 's'} into this project.`, 'info');
    void ingest(created, activeProjectPath());
  };

  /**
   * Put a finished recording into the library and on the timeline.
   *
   * Shared by a normal stop and by a recording recovered after a crash, so a
   * take the app was killed in the middle of arrives exactly the way a clean
   * one does rather than as a file the user has to go and find.
   */
  /** captureId  ->  media-bin asset id for in-progress / saving takes. */
  const captureAssetIdsRef = useRef(new Map<string, string>());

  const upsertRecordingPlaceholder = useCallback((info: ActiveRecordingInfo, status: 'recording' | 'saving') => {
    const store = useProjectStore.getState();
    const cleanName = (() => {
      const raw = (info.name || info.sourceName || 'Take').trim() || 'Take';
      return raw
        .replace(/\s*\((recording|saving\.\.\.)\)\s*$/i, '')
        .replace(/^recording$/i, 'Take')
        .trim() || 'Take';
    })();
    const inflight = getInflight(info.captureId);
    const mappedId = captureAssetIdsRef.current.get(info.captureId);
    let existingAsset = mappedId ? store.assets.find((a) => a.id === mappedId) : undefined;
    if (!existingAsset) {
      existingAsset = store.assets.find((a) => a.captureId === info.captureId);
      if (existingAsset) captureAssetIdsRef.current.set(info.captureId, existingAsset.id);
      else captureAssetIdsRef.current.delete(info.captureId);
    }
    // Pin to the folder from record start. Later Saving... / reattach must not
    // follow whatever the media bin has selected now (often null after hydrate).
    const folderId = pinRecordingFolderId({
      hasExisting: !!existingAsset,
      existingFolderId: existingAsset?.folderId,
      inflightFolderId: inflight?.folderId !== undefined ? inflight.folderId : info.folderId,
      selectedFolderId: store.selectedMediaFolderId ?? null,
      knownFolderIds: store.mediaFolders.map((f) => f.id),
    });
    if (existingAsset) {
      store.updateAsset(existingAsset.id, {
        recordingStatus: status,
        captureId: info.captureId,
        name: cleanName,
        ...(info.partPath ? { path: info.partPath } : {}),
      });
      updateInflight(info.captureId, {
        status,
        assetId: existingAsset.id,
        partPath: info.partPath,
        projectPath: info.projectPath || inflight?.projectPath || activeProjectPath(),
        name: cleanName,
        sourceName: info.sourceName || cleanName,
        folderId: existingAsset.folderId ?? folderId,
      });
      return existingAsset.id;
    }
    const id = uuid();
    captureAssetIdsRef.current.set(info.captureId, id);
    const asset: MediaAsset = {
      id,
      name: cleanName,
      kind: 'video',
      path: info.partPath || '',
      url: '',
      durationFrames: 1,
      hasAudio: true,
      probed: false,
      thumbColor: status === 'recording' ? '#ef4444' : '#f59e0b',
      recordingStatus: status,
      captureId: info.captureId,
      folderId,
    };
    useProjectStore.setState((prev) => ({ assets: [...prev.assets, asset] }));
    registerInflight({
      captureId: info.captureId,
      projectPath: info.projectPath || inflight?.projectPath || activeProjectPath(),
      name: cleanName,
      sourceName: info.sourceName || cleanName,
      partPath: info.partPath,
      status,
      assetId: id,
      folderId,
    });
    return id;
  }, []);

  /**
   * Put a finished recording into the library and on the timeline.
   *
   * Shared by a normal stop and by a recording recovered after a crash, so a
   * take the app was killed in the middle of arrives exactly the way a clean
   * one does rather than as a file the user has to go and find.
   *
   * When a live placeholder already exists for this captureId, it is updated
   * in place (Saving?  ->  ready) instead of adding a second card.
   */
    /**
   * Re-attach in-flight / Saving... thumbs for the active project from the live
   * registry and from .part.json sidecars on disk. Called after every hydrate
   * so opening another Recent project cannot erase placeholders.
   */
  const reattachInflightPlaceholders = useCallback(async () => {
    const projectPath = activeProjectPath();
    const store = useProjectStore.getState();
    const liveIds = new Set(listInflightForProject(projectPath).map((r) => r.captureId));
    let pendingIds = new Set<string>();
    try {
      const res = await window.cuetwin?.pendingCaptures?.(projectPath);
      if (res?.ok) {
        for (const p of res.pending) {
          if (!projectPath || (p.projectPath || '').toLowerCase() === projectPath.toLowerCase()) {
            pendingIds.add(p.id);
          }
        }
      }
    } catch { /* ignore */ }

    const keep = new Set([...liveIds, ...pendingIds]);
    const stale = store.assets.filter((a) => a.recordingStatus && a.captureId && !keep.has(a.captureId));
    if (stale.length) {
      const staleIds = new Set(stale.map((x) => x.id));
      useProjectStore.setState((prev) => ({
        assets: prev.assets.filter((x) => !staleIds.has(x.id)),
        selectedAssetIds: prev.selectedAssetIds.filter((id) => !staleIds.has(id)),
      }));
      for (const s of stale) {
        if (s.captureId) captureAssetIdsRef.current.delete(s.captureId);
      }
    }

    for (const item of listInflightForProject(projectPath)) {
      const live = useProjectStore.getState();
      if (
        isDiscardedCapture(item.captureId)
        || isDismissedRecording(live.dismissedMediaPaths, live.dismissedCaptureIds, {
          captureId: item.captureId,
          path: item.partPath,
          name: item.name,
        })
      ) {
        continue;
      }
      upsertRecordingPlaceholder(
        {
          captureId: item.captureId,
          name: item.name,
          sourceName: item.sourceName,
          partPath: item.partPath,
          projectPath: item.projectPath,
          folderId: item.folderId,
        },
        item.status,
      );
    }

    try {
      const res = await window.cuetwin?.pendingCaptures?.(projectPath);
      if (!res?.ok) return;
      for (const item of res.pending) {
        if (projectPath && (item.projectPath || '').toLowerCase() !== projectPath.toLowerCase()) continue;
        if (liveIds.has(item.id)) continue;
        const live = useProjectStore.getState();
        if (
          isDiscardedCapture(item.id)
          || isDismissedRecording(live.dismissedMediaPaths, live.dismissedCaptureIds, {
            captureId: item.id,
            path: item.partFile,
            name: item.name,
          })
        ) {
          continue;
        }
        upsertRecordingPlaceholder(
          {
            captureId: item.id,
            name: item.name || 'recording',
            sourceName: item.name || 'recording',
            partPath: item.partFile,
            projectPath: item.projectPath || projectPath,
            folderId: item.folderId ?? getInflight(item.id)?.folderId,
          },
          'saving',
        );
      }
    } catch { /* ignore */ }
  }, [upsertRecordingPlaceholder]);

  /**
   * Scan the open project's recordings/ folder and add any finished files that
   * are not yet in the media bin (media root). Prevents Saving? / project
   * switch from leaving takes stranded on disk with no thumb.
   */
  const reconcileRecordingsFromDisk = useCallback(async () => {
    const projectPath = activeProjectPath();
    const bridge = window.cuetwin;
    if (!projectPath || !bridge?.projectFolders || !bridge?.listVideos) return;
    try {
      const folders = await bridge.projectFolders(projectPath);
      // Tab may have switched while we awaited disk I/O - never import into another project.
      if (normalizeProjectPath(activeProjectPath()) !== normalizeProjectPath(projectPath)) return;
      const recDir = folders?.recordings;
      if (!recDir) return;
      const listed = await bridge.listVideos(recDir);
      if (normalizeProjectPath(activeProjectPath()) !== normalizeProjectPath(projectPath)) return;
      if (!Array.isArray(listed) || !listed.length) return;
      const inflight = listInflightForProject(projectPath);
      const inflightIds = new Set(inflight.map((r) => r.captureId.toLowerCase()));
      const inflightFolderById = new Map<string, string | null>(
        inflight.map((r) => [r.captureId.toLowerCase(), r.folderId ?? null]),
      );
      const existing = new Set(
        useProjectStore.getState().assets
          .map((x) => (x.path || '').replace(/\\/g, '/').toLowerCase())
          .filter(Boolean),
      );
      const dismissedPaths = useProjectStore.getState().dismissedMediaPaths;
      const dismissedIds = useProjectStore.getState().dismissedCaptureIds;
      const missing = listed.filter((f) => {
        const filePath = (f.path || '').replace(/\\/g, '/');
        const name = f.name || '';
        if (!filePath) return false;
        if (/\.part\.webm$/i.test(filePath) || /\.part\.webm$/i.test(name)) return false;
        if (/\.part\.json$/i.test(filePath)) return false;
        const stem = name.replace(/\.[^.]+$/, '').toLowerCase();
        // Still converting - the Saving... placeholder owns this take.
        if (inflightIds.has(stem)) return false;
        if (
          isDismissedRecording(dismissedPaths, dismissedIds, {
            path: filePath,
            captureId: stem,
            name,
          })
        ) {
          return false;
        }
        return !existing.has(filePath.toLowerCase());
      });
      if (!missing.length) return;
      if (normalizeProjectPath(activeProjectPath()) !== normalizeProjectPath(projectPath)) return;
      const binFolderIds = useProjectStore.getState().mediaFolders.map((f) => f.id);
      const selected = useProjectStore.getState().selectedMediaFolderId ?? null;
      const created = missing.flatMap((f) => {
        const stem = (f.name || '').replace(/\.[^.]+$/, '').toLowerCase();
        return importAssets(
          [{
            path: f.path,
            name: f.name,
            url: f.url,
            ext: f.ext || `.${(f.name.split('.').pop() || 'mp4')}`,
          }],
          {
            folderId: pinRecordingFolderId({
              inflightFolderId: inflightFolderById.has(stem)
                ? inflightFolderById.get(stem)
                : undefined,
              selectedFolderId: selected,
              knownFolderIds: binFolderIds,
            }),
          },
        );
      });
      if (created.length) {
        toast(`Found ${created.length} recording(s) on disk and added them to the media bin.`, 'info');
        void ingest(created, projectPath);
      }
    } catch {
      // Disk scan must never block opening a project.
    }
  }, [importAssets]);

  /**
   * Build the preview proxy for a take that has just been saved.
   *
   * Deliberately quiet on the common failures: a recording lands on the
   * timeline whether or not a proxy can be made, and the only thing a proxy
   * changes is how smoothly it scrubs. Worth one toast when there is nothing
   * the user can do but know about it.
   */
  const proxyRecordedTake = useCallback(async (assetId: string, filePath: string, name: string) => {
    const bridge = window.cuetwin;
    if (!bridge?.makeProxy || !filePath) return;
    try {
      const proxy = await bridge.makeProxy(filePath, {
        jobId: `take-${assetId}`,
        height: previewHeightRef.current,
      });
      if (proxy.ok && proxy.proxyUrl && !proxy.skipped) {
        updateAsset(assetId, { url: proxy.proxyUrl });
      } else if (!proxy.ok && !/ffmpeg not found/i.test(proxy.error || '')) {
        toast(`Could not build a preview for ${name}. It will still play, but scrubbing may look blocky.`, 'error');
      }
    } catch {
      // The take is saved and on the timeline; a failed proxy is not worth an
      // unhandled rejection.
    }
  }, [updateAsset]);

  const adoptRecording = useCallback((res: FinishedRecording) => {
    const ownedPath = (
      res.projectPath
      || (res.captureId ? getInflight(res.captureId)?.projectPath : '')
      || activeProjectPath()
    ).trim();
    const activePath = activeProjectPath();
    const url = `file:///${res.path.replace(/\\/g, '/')}`;
    const rememberDismissedTake = () => {
      if (res.captureId) {
        captureAssetIdsRef.current.delete(res.captureId);
        clearInflight(res.captureId);
      }
      useProjectStore.setState((s) => ({
        dismissedMediaPaths: [...new Set([...s.dismissedMediaPaths, normalizeMediaPath(res.path)])],
        dismissedCaptureIds: res.captureId
          ? [...new Set([...s.dismissedCaptureIds, res.captureId])]
          : s.dismissedCaptureIds,
      }));
    };
    const takeWasRemoved = (paths?: string[], ids?: string[]) =>
      isDiscardedCapture(res.captureId)
      || isDismissedRecording(paths, ids, {
        path: res.path,
        captureId: res.captureId,
        name: res.name,
      });

    const applyToLiveStore = () => {
      const store = useProjectStore.getState();
      const seconds = res.durationSeconds || 0;
      const durationFrames = Math.max(1, Math.round(seconds * store.settings.fps));
      const inflight = res.captureId ? getInflight(res.captureId) : undefined;

      let assetId = res.captureId ? captureAssetIdsRef.current.get(res.captureId) : undefined;
      let existing = assetId ? store.assets.find((x) => x.id === assetId) : undefined;
      if (!existing && res.captureId) {
        existing = store.assets.find((x) => x.captureId === res.captureId);
        assetId = existing?.id;
      }
      const folderId = pinRecordingFolderId({
        hasExisting: !!existing,
        existingFolderId: existing?.folderId,
        inflightFolderId: inflight?.folderId,
        selectedFolderId: store.selectedMediaFolderId ?? null,
        knownFolderIds: store.mediaFolders.map((f) => f.id),
      });

      if (existing) {
        store.updateAsset(existing.id, {
          name: res.name,
          path: res.path,
          url,
          durationFrames,
          width: res.width,
          height: res.height,
          hasAudio: true,
          probed: !!res.durationSeconds,
          thumbColor: '#38bdf8',
          recordingStatus: undefined,
          captureId: undefined,
        });
        if (res.captureId) captureAssetIdsRef.current.delete(res.captureId);
        assetId = existing.id;
      } else {
        assetId = uuid();
        const asset: MediaAsset = {
          id: assetId,
          name: res.name,
          kind: 'video',
          path: res.path,
          url,
          durationFrames,
          width: res.width,
          height: res.height,
          hasAudio: true,
          probed: !!res.durationSeconds,
          thumbColor: '#38bdf8',
          folderId,
        };
        useProjectStore.setState((prev) => ({ assets: [...prev.assets, asset] }));
      }

      // Place through addClipFromAsset so magnet / non-cutting insert reflow
      // runs immediately - same path as dropping media or nudging a clip.
      // (appendClips alone left the take overlapping until a manual drag.)
      const live = useProjectStore.getState();
      const videoTrack = live.tracks.find((t) => t.kind === 'video') || live.tracks[0];
      if (videoTrack && assetId) {
        live.addRecordingFromAsset(assetId);
      }
      // A take goes straight onto the timeline, so it is the clip the user
      // looks at next - build its preview proxy now. Imported media has always
      // been proxied on the way in; recordings were not, and were left pointing
      // at the raw capture. Scrubbing one showed blocky smear, because a screen
      // recording's keyframes are seconds apart and seeking has to rebuild the
      // picture from the keyframe before. Nothing is duplicated if the section
      // cache reaches the same file: a second request for a file already being
      // encoded is handed the encode that is in flight.
      if (assetId) void proxyRecordedTake(assetId, res.path, res.name);
    };

    const sameProject = !ownedPath || !activePath
      || ownedPath.toLowerCase() === activePath.toLowerCase();

    let filed = true;
    if (sameProject) {
      const live = useProjectStore.getState();
      if (takeWasRemoved(live.dismissedMediaPaths, live.dismissedCaptureIds)) {
        rememberDismissedTake();
        filed = false;
      } else {
        applyToLiveStore();
      }
    } else {
      // Take started under another open tab - park the finished asset there.
      captureProjectTab();
      const target = projectTabsRef.current.find(
        (tab) => tab.path && tab.path.toLowerCase() === ownedPath.toLowerCase(),
      );
      if (target) {
        if (takeWasRemoved(target.snapshot.dismissedMediaPaths, target.snapshot.dismissedCaptureIds)) {
          rememberDismissedTake();
          filed = false;
          const nextSnap = {
            ...target.snapshot,
            dismissedMediaPaths: [...new Set([
              ...(target.snapshot.dismissedMediaPaths || []),
              normalizeMediaPath(res.path),
            ])],
            dismissedCaptureIds: [...new Set([
              ...(target.snapshot.dismissedCaptureIds || []),
              ...(res.captureId ? [res.captureId] : []),
            ])],
          };
          commitProjectTabs(
            projectTabsRef.current.map((tab) =>
              tab.id === target.id ? { ...tab, snapshot: nextSnap } : tab,
            ),
          );
          try { void saveSnapshotTo(ownedPath, nextSnap); } catch { /* best-effort */ }
        } else {
        const seconds = res.durationSeconds || 0;
        const durationFrames = Math.max(1, Math.round(seconds * (target.snapshot.settings?.fps || 30)));
        let assetId = res.captureId ? captureAssetIdsRef.current.get(res.captureId) : undefined;
        const assets = [...(target.snapshot.assets || [])];
        let idx = assetId ? assets.findIndex((x) => x.id === assetId) : -1;
        if (idx < 0 && res.captureId) {
          idx = assets.findIndex((x) => x.captureId === res.captureId);
          if (idx >= 0) assetId = assets[idx].id;
        }
        const parkedFolderId = pinRecordingFolderId({
          hasExisting: idx >= 0,
          existingFolderId: idx >= 0 ? assets[idx].folderId : undefined,
          inflightFolderId: res.captureId ? getInflight(res.captureId)?.folderId : undefined,
          selectedFolderId: null,
          knownFolderIds: (target.snapshot.mediaFolders || []).map((f) => f.id),
        });
        const ready: MediaAsset = {
          id: assetId || uuid(),
          name: res.name,
          kind: 'video',
          path: res.path,
          url,
          durationFrames,
          width: res.width,
          height: res.height,
          hasAudio: true,
          probed: !!res.durationSeconds,
          thumbColor: '#38bdf8',
        };
        if (idx >= 0) {
          assets[idx] = { ...assets[idx], ...ready, recordingStatus: undefined, captureId: undefined };
        } else {
          assets.push({ ...ready, folderId: parkedFolderId });
        }
        if (res.captureId) captureAssetIdsRef.current.delete(res.captureId);
        const nextSnap = { ...target.snapshot, assets };
        commitProjectTabs(
          projectTabsRef.current.map((tab) =>
            tab.id === target.id ? { ...tab, snapshot: nextSnap } : tab,
          ),
        );
        try { void saveSnapshotTo(ownedPath, nextSnap); } catch { /* best-effort */ }
        }
      } else {
        const live = useProjectStore.getState();
        if (takeWasRemoved(live.dismissedMediaPaths, live.dismissedCaptureIds)) {
          rememberDismissedTake();
          filed = false;
        } else {
          applyToLiveStore();
        }
      }
    }

    if (res.captureId) clearInflight(res.captureId);
    if (filed) {
      toast(res.recovered
        ? `Recovered **${res.name}** from a recording that was interrupted, and put it on the timeline.`
        : `Recorded **${res.name}** into the project's recordings folder and put it on the timeline.`, 'info');
    }
  }, []);

  useEffect(() => {
    onRecordingStarted((info) => {
      upsertRecordingPlaceholder(info, 'recording');
    });
    onRecordingThumb(({ captureId, dataUrl }) => {
      const assetId = captureAssetIdsRef.current.get(captureId);
      if (!assetId) return;
      useProjectStore.getState().updateAsset(assetId, { thumbnailUrl: dataUrl });
    });
    onRecordingSaving(({ captureId }) => {
      const assetId = captureAssetIdsRef.current.get(captureId);
      if (!assetId) return;
      useProjectStore.getState().updateAsset(assetId, {
        recordingStatus: 'saving',
      });
    });
    onRecordingFailed(({ captureId, error }) => {
      const assetId = captureAssetIdsRef.current.get(captureId);
      if (assetId) {
        useProjectStore.setState((prev) => ({
          assets: prev.assets.filter((a) => a.id !== assetId),
          selectedAssetIds: prev.selectedAssetIds.filter((id) => id !== assetId),
        }));
        captureAssetIdsRef.current.delete(captureId);
      }
      toast(`Could not save the recording: ${error}`, 'error');
    });
    onRecordingFinished(adoptRecording);
    return () => {
      onRecordingStarted(null);
      onRecordingThumb(null);
      onRecordingSaving(null);
      onRecordingFailed(null);
      onRecordingFinished(null);
    };
  }, [adoptRecording, upsertRecordingPlaceholder]);

  /**
   * Finish any recording a crash cut off.
   *
   * The bytes were streamed to disk as they arrived, so what is on disk is
   * everything up to the moment the app died. This converts it into a normal
   * MP4 and files it like any other take, rather than leaving a .part file for
   * the user to discover. A Saving? thumb appears in the media bin while that
   * convert runs.
   */
  const recoverInterruptedRecordings = useCallback(async () => {
    const bridge = window.cuetwin;
    if (!bridge?.pendingCaptures) return;
    const res = await bridge.pendingCaptures(activeProjectPath()).catch(() => null);
    if (!res?.ok || !res.pending.length) return;
    for (const item of res.pending) {
      const live = useProjectStore.getState();
      if (
        isDiscardedCapture(item.id)
        || isDismissedRecording(live.dismissedMediaPaths, live.dismissedCaptureIds, {
          captureId: item.id,
          path: item.partFile,
          name: item.name,
        })
      ) {
        continue;
      }
      upsertRecordingPlaceholder(
        {
          captureId: item.id,
          name: item.name || 'recording',
          sourceName: item.name || 'recording',
          partPath: undefined,
          folderId: item.folderId ?? null,
        },
        'saving',
      );
      toast(`Finishing a recording that was interrupted (${Math.round(item.bytes / 1e6)} MB).`, 'info');
      const done: CaptureResult = await bridge
        .recoverCapture({ id: item.id, projectPath: item.projectPath })
        .catch((err: unknown) => ({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        }));
      if (done?.ok && done.path) {
        adoptRecording({
          captureId: item.id,
          path: done.path,
          name: done.name || 'recording.mp4',
          durationSeconds: done.durationSeconds,
          width: done.width,
          height: done.height,
          recovered: true,
        });
      } else if (done && !done.ok) {
        const assetId = captureAssetIdsRef.current.get(item.id);
        if (assetId) {
          useProjectStore.setState((prev) => ({
            assets: prev.assets.filter((a) => a.id !== assetId),
            selectedAssetIds: prev.selectedAssetIds.filter((id) => id !== assetId),
          }));
          captureAssetIdsRef.current.delete(item.id);
        }
        toast(`Could not finish that recording: ${done.error || 'unknown error'}`, 'error');
      }
    }
    void reattachInflightPlaceholders();
      void reconcileRecordingsFromDisk();
  }, [adoptRecording, upsertRecordingPlaceholder, reattachInflightPlaceholders]);

    /** Start or stop with the settings chosen last, without opening the window. */
  const onToggleRecord = useCallback(async () => {
    const settings = loadCaptureSettings();
    if (!settings.sourceId && !isRecording()) {
      // Nothing picked yet, so the first press opens the chooser rather than
      // failing with an error the user cannot act on.
      setScreenRecorderOpen(true);
      return;
    }
    const takeLabel = (settings.sourceLabel || '').trim() || 'Take';
    const folderId = useProjectStore.getState().selectedMediaFolderId ?? null;
    const res = await toggleRecording(settings, activeProjectPath(), takeLabel, folderId);
    if (!res.ok && res.error) toast(res.error, 'error');
  }, []);

  // Recording accelerators (Alt+Right toggle, Alt+P pause) are registered as
  // Electron globalShortcut in main so they work while another app is focused.
  // The renderer receives them via onMenuAction - do not also bind them here
  // or a focused window would double-fire.

  /**
   * Make a project folder and open it.
   *
   * A project is a directory, not a loose file: the .cuetwin.json sits beside
   * recordings/, voiceover/, media/ and exports/, so everything the project
   * produces stays together and the whole thing can be moved or handed over.
   */
  const onCreateProject = async (name: string, seed: { clip: TimelineClip; asset?: MediaAsset } | null = newProjectSeed) => {
    const bridge = window.cuetwin;
    if (!bridge?.createProject) {
      toast('Creating a project needs the desktop app.', 'error');
      return;
    }
    await releaseSectionEditor();
    await flushAutosave();
    captureProjectTab();
    const blank = emptyProjectSnapshot(name);
    const tracks = [
      { id: 'track-v1', name: 'V1', kind: 'video' as const, locked: false, muted: false },
      { id: 'track-v2', name: 'V2', kind: 'video' as const, locked: false, muted: false },
      { id: 'track-a1', name: 'A1', kind: 'audio' as const, locked: false, muted: false },
      { id: 'track-t1', name: 'T1', kind: 'text' as const, locked: false, muted: false },
    ];
    const seededClip = seed ? {
      ...seed.clip,
      id: uuid(),
      startFrame: 0,
      trackId: seed.clip.kind === 'audio' ? 'track-a1' : seed.clip.kind === 'text' ? 'track-t1' : 'track-v1',
    } : null;
    const initial = seededClip ? {
      ...blank,
      assets: seed?.asset ? [{ ...seed.asset, folderId: null }] : [],
      tracks,
      clips: [seededClip],
      sequences: [{
        id: 'sequence-root', name: 'Timeline 1', role: 'timeline' as const,
        tracks, clips: [seededClip], transitions: [], dividers: [],
      }],
      activeSequenceId: 'sequence-root',
      playhead: 0,
    } : blank;
    // New projects live in their workspace's folder. A workspace made in the
    // sidebar gets that folder now; the first workspace of an install that
    // predates workspaces keeps using the projects root.
    const workspaceId = activeWorkspaceIdNow();
    const workspace = workspacesRef.current.find((ws) => ws.id === workspaceId);
    let parentDir = workspace?.folder || '';
    if (workspace && !parentDir && workspace.id !== DEFAULT_WORKSPACE_ID && bridge.createWorkspaceFolder) {
      const made = await bridge.createWorkspaceFolder(workspace.name).catch(() => null);
      if (made?.ok && made.dir) {
        parentDir = made.dir;
        commitWorkspaces(workspacesRef.current.map((ws) => (ws.id === workspace.id ? { ...ws, folder: made.dir! } : ws)));
      }
    }
    const res = await bridge.createProject({ name, snapshot: initial, ...(parentDir ? { parentDir } : {}) });
    if (!res?.ok || !res.path) {
      toast(res?.error || 'Could not create the project.', 'error');
      return;
    }
    const tabName = projectTabName(res.path);
    const blankTab = blankTabIn(workspaceId);
    const nextTab: ProjectTabState = {
      id: blankTab ? blankTab.id : uuid(),
      path: res.path,
      name: tabName,
      snapshot: { ...initial, name: tabName, mediaFolders: [], assets: initial.assets, clips: initial.clips },
      workspaceId,
    };
    addProjectTab(nextTab, blankTab);
    activateProjectTab(nextTab.id);
    hydrateOpenProject(nextTab.snapshot, res.path);
    currentProjectPathRef.current = res.path;
    localStorage.setItem('cuetwin_opened_path', res.path);
    rememberRecentProject(res.path, tabName);
    markProjectClean();
    captureProjectTab(nextTab.id);
    toast(`Created **${tabName}** in \`${res.dir}\`. Recordings, voiceovers, imported media and exports all go in that folder.`, 'info');
  };

  const onCreateProjectFromClip = (clip: TimelineClip) => {
    const asset = clip.assetId
      ? useProjectStore.getState().assets.find((candidate) => candidate.id === clip.assetId)
      : undefined;
    setNewProjectSeed({ clip, ...(asset ? { asset } : {}) });
    setNewProjectName('');
  };

  const onChooseProjectsRoot = async () => {
    const res = await window.cuetwin?.chooseProjectsRoot?.();
    if (res?.ok && res.root) {
      setProjectsRoot(res.root);
      toast(`New projects will be created in \`${res.root}\`.`, 'info');
    } else if (res && !res.ok && !res.cancelled) {
      toast(res.error || 'Could not use that folder.', 'error');
    }
  };

  const onRevealProject = async () => {
    const target = currentProjectPathRef.current
      || projectTabsRef.current.find((tab) => tab.id === activeTabIdRef.current)?.path
      || '';
    const res = await window.cuetwin?.revealProject?.(target);
    if (res && !res.ok) toast(res.error || 'Could not open the folder.', 'error');
  };

  /**
   * Save a project and close its tab.
   *
   * Saving first is deliberate: the cross is the only close affordance, so it
   * must never be the thing that loses work. The active tab's live state is
   * captured before anything moves, because the store holds the open timeline
   * rather than the tab record.
   */
  const onCloseProjectTab = async (id: string) => {
    // Closing must work even while background probe/proxy work is running -
    // locking the x behind that made a missing-ffmpeg toast storm also trap
    // the user in a tab they could not leave.
    // Each workspace keeps at least one tab: the tab bar never goes empty.
    const siblingsOf = (tabId: string) => {
      const workspaceId = projectTabsRef.current.find((tab) => tab.id === tabId)?.workspaceId;
      return workspaceId ? tabsInWorkspace(workspaceId) : [];
    };
    if (siblingsOf(id).length < 2) return;
    // Closing the open project: a hidden editor on another of its timelines
    // finishes and merges here before the tab's contents are captured.
    if (id === activeTabIdRef.current) await releaseSectionEditor();
    const tabs = projectTabsRef.current;
    const siblings = siblingsOf(id);
    if (siblings.length < 2) return;
    const closing = tabs.find((tab) => tab.id === id);
    if (!closing) return;

    const wasActive = id === activeTabIdRef.current;
    if (wasActive) captureProjectTab();
    const snapshot = wasActive ? getProjectSnapshot() : closing.snapshot;
    // A background tab's file may have been edited by automation since it was
    // parked; the file is the newer copy then, so leave it as it is.
    const diskIsNewer = !wasActive && !!closing.path && await claimFromAutomation(closing.path);

    if (closing.path && !diskIsNewer && snapshotClipCount(snapshot) > 1) {
      const res = await saveSnapshotTo(closing.path, snapshot);
      if (!res.ok) {
        toast(`Did not close ${closing.name}: ${res.error}`, 'error');
        return;
      }
    }

    if (closing.path) {
      void window.cuetwin?.dismissProjectExportJobs?.(closing.path);
    }

    const remaining = projectTabsRef.current.filter((tab) => tab.id !== id);
    commitWorkspaces(removeWorkspacePath(workspacesRef.current, closing.path));
    commitProjectTabs(remaining);
    if (wasActive) {
      const at = siblings.findIndex((tab) => tab.id === id);
      const stay = siblings.filter((tab) => tab.id !== id);
      const neighbour = stay[Math.min(at, stay.length - 1)];
      const next = projectTabsRef.current.find((tab) => tab.id === neighbour.id) || neighbour;
      const nextFresh = next.path && await claimFromAutomation(next.path) ? await readProjectFromDisk(next.path) : null;
      activateProjectTab(next.id);
      hydrateOpenProject(nextFresh || next.snapshot, next.path);
      currentProjectPathRef.current = next.path;
      localStorage.setItem('cuetwin_opened_path', next.path);
    }
    toast(`Saved and closed **${closing.name}**.`, 'info');
  };

  const onOpenProject = async () => {
    const bridge = window.cuetwin;
    if (!bridge?.openProjectFile) {
      toast('Opening a project needs the desktop app.', 'error');
      return;
    }
    const picked = await bridge.openProjectFile();
    if (!picked) return; // cancelled
    await openProjectResult(picked);
  };

  const onOpenRecent = async (path: string) => {
    const bridge = window.cuetwin;
    if (!bridge?.openRecentProject) return;
    await openProjectResult(await bridge.openRecentProject(path));
  };

  const projectPack = useProjectPack(() => currentProjectPathRef.current || '', openProjectResult);


  const onRenameProject = async (id: string, nextName: string) => {
    const name = nextName.trim();
    if (!name) return;
    const tab = projectTabsRef.current.find((t) => t.id === id);
    if (!tab || tab.name === name) return;

    // Unsaved tab: rename in memory only; the next Save As / Create uses this label.
    if (!tab.path) {
      commitProjectTabs(
        projectTabsRef.current.map((t) => (t.id === id ? { ...t, name } : t)),
      );
      if (id === activeTabIdRef.current) {
        void window.cuetwin?.setWindowTitle?.(name);
      }
      return;
    }

    const bridge = window.cuetwin;
    if (!bridge?.renameProject) {
      toast('Renaming a project needs the desktop app.', 'error');
      return;
    }
    if (isRecording()) {
      toast('Stop the recording before renaming this project.', 'error');
      return;
    }

    const projectDir = tab.path.replace(/[/\\][^/\\]+$/, '');
    await withReleasedProjectMedia(projectDir, async () => {
    // Persist the live edit under the current path first so nothing is lost mid-rename.
    if (id === activeTabIdRef.current) {
      captureProjectTab(id);
      const saved = await saveProjectTo(tab.path);
      if (!saved.ok) {
        toast(saved.error || 'Could not save before renaming.', 'error');
        return;
      }
    } else {
      const saved = await saveSnapshotTo(tab.path, tab.snapshot);
      if (!saved.ok) {
        toast(saved.error || 'Could not save before renaming.', 'error');
        return;
      }
    }

    const res = await bridge.renameProject({ path: tab.path, name });
    if (!res?.ok || !res.path) {
      toast(res?.error || 'Could not rename the project.', 'error');
      return;
    }

    const newPath = res.path;
    const newName = res.name || name;
    const oldPath = tab.path;
    const prevDirForMap = String(res.previousDir || '').replace(/[\\/]+$/, '');
    const nextDirForMap = String(res.dir || '').replace(/[\\/]+$/, '');
    const remapStored = (value?: string) => {
      if (!value || !prevDirForMap || !nextDirForMap) return value;
      if (value.toLowerCase().startsWith(prevDirForMap.toLowerCase())) {
        return nextDirForMap + value.slice(prevDirForMap.length);
      }
      const prevUrl = `file:///${prevDirForMap.replace(/\\/g, '/')}`;
      if (value.toLowerCase().startsWith(prevUrl.toLowerCase())) {
        return `file:///${nextDirForMap.replace(/\\/g, '/')}` + value.slice(prevUrl.length);
      }
      return value;
    };
    const remapSnapshot = (snap: ProjectSnapshot): ProjectSnapshot => {
      if (!prevDirForMap || !nextDirForMap || prevDirForMap.toLowerCase() === nextDirForMap.toLowerCase()) {
        return snap;
      }
      return {
        ...snap,
        assets: snap.assets.map((asset) => ({
          ...asset,
          path: remapStored(asset.path) || asset.path,
          url: remapStored(asset.url) || asset.url,
          thumbnailUrl: remapStored(asset.thumbnailUrl) || asset.thumbnailUrl,
        })),
      };
    };

    commitProjectTabs(
      projectTabsRef.current.map((t) =>
        t.id === id
          ? {
              ...t,
              path: newPath,
              name: newName,
              snapshot: id === activeTabIdRef.current ? t.snapshot : remapSnapshot(t.snapshot),
            }
          : t,
      ),
    );

    if (id === activeTabIdRef.current) {
      currentProjectPathRef.current = newPath;
      localStorage.setItem('cuetwin_opened_path', newPath);
      void window.cuetwin?.setWindowTitle?.(newName);
      const prevDir = String(res.previousDir || '').replace(/[\\/]+$/, '');
      const nextDir = String(res.dir || '').replace(/[\\/]+$/, '');
      if (prevDir && nextDir && prevDir.toLowerCase() !== nextDir.toLowerCase()) {
        const remap = (value?: string) => {
          if (!value) return value;
          if (value.toLowerCase().startsWith(prevDir.toLowerCase())) {
            return nextDir + value.slice(prevDir.length);
          }
          const prevUrl = `file:///${prevDir.replace(/\\/g, '/')}`;
          if (value.toLowerCase().startsWith(prevUrl.toLowerCase())) {
            return `file:///${nextDir.replace(/\\/g, '/')}` + value.slice(prevUrl.length);
          }
          return value;
        };
        for (const asset of useProjectStore.getState().assets) {
          const patch: { path?: string; url?: string; thumbnailUrl?: string } = {};
          const p = remap(asset.path);
          const u = remap(asset.url);
          const t = remap(asset.thumbnailUrl);
          if (p && p !== asset.path) patch.path = p;
          if (u && u !== asset.url) patch.url = u;
          if (t && t !== asset.thumbnailUrl) patch.thumbnailUrl = t;
          if (Object.keys(patch).length) updateAsset(asset.id, patch);
        }
      }
      await saveProjectTo(newPath);
    }

    setRecentProjects((current) => {
      const next = dedupeRecentProjects(
        current
          .map((p) =>
            p.path.toLowerCase() === oldPath.toLowerCase()
              ? { ...p, path: newPath, name: newName, openedAt: Date.now() }
              : p,
          ),
        8,
      );
      const ensured = next.some((p) => p.path.toLowerCase() === newPath.toLowerCase())
        ? next
        : dedupeRecentProjects([{ path: newPath, name: newName, openedAt: Date.now() }, ...next], 8);
      localStorage.setItem(RECENT_PROJECTS_KEY, JSON.stringify(ensured));
      return ensured;
    });
    });
  };


  // OS close / Quit: intercept in main. Recording-in-progress takes priority over
  // unsaved-project prompts - never silently discard a take on intentional quit.
  useEffect(() => {
    const bridge = window.cuetwin;
    if (!bridge?.onCloseRequest) return;
    return bridge.onCloseRequest(() => {
      void (async () => {
        if (closeDialogOpenRef.current || recordingCloseDialogOpenRef.current) return;
        await flushAutosave();
        if (isRecording()) {
          recordingCloseDialogOpenRef.current = true;
          setRecordingCloseDialogOpen(true);
          return;
        }
        if (!isProjectDirty()) {
          bridge.confirmClose?.();
          return;
        }
        closeDialogOpenRef.current = true;
        setCloseDialogOpen(true);
      })();
    });
  }, []);

  const finishCloseWithoutSaving = () => {
    discardUnsavedCaches();
    closeDialogOpenRef.current = false;
    setCloseDialogOpen(false);
    setCloseDialogBusy(false);
    window.cuetwin?.confirmClose?.();
  };

  const cancelAppClose = () => {
    closeDialogOpenRef.current = false;
    setCloseDialogOpen(false);
    setCloseDialogBusy(false);
    window.cuetwin?.cancelClose?.();
  };

  const cancelRecordingClose = () => {
    recordingCloseDialogOpenRef.current = false;
    setRecordingCloseDialogOpen(false);
    setRecordingCloseBusy(false);
    window.cuetwin?.cancelClose?.();
  };

  /** Stop the take, wait for it to land on disk, then continue the quit flow. */
  const stopSaveAndQuit = async () => {
    setRecordingCloseBusy(true);
    try {
      await stopAndWaitRecording();
      recordingCloseDialogOpenRef.current = false;
      setRecordingCloseDialogOpen(false);
      setRecordingCloseBusy(false);
      await flushAutosave();
      if (isProjectDirty()) {
        closeDialogOpenRef.current = true;
        setCloseDialogOpen(true);
        // Keep main's pendingCloseDecision armed - dirty dialog will confirm/cancel.
        return;
      }
      window.cuetwin?.confirmClose?.();
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not save the recording before quitting.', 'error');
      setRecordingCloseBusy(false);
    }
  };

  const saveAndCloseApp = async () => {
    setCloseDialogBusy(true);
    try {
      const currentPath = currentProjectPathRef.current
        || projectTabsRef.current.find((tab) => tab.id === activeTabIdRef.current)?.path
        || '';
      const res = await (currentPath ? saveProjectTo(currentPath) : saveProjectAs());
      if (!res.ok) {
        if (res.error) toast(res.error, 'error');
        setCloseDialogBusy(false);
        // Keep the dialog open and leave main\'s pending close armed until Save/Don\'t save/Cancel.
        return;
      }
      if (res.path) {
        const id = activeTabIdRef.current;
        const name = projectTabName(res.path);
        currentProjectPathRef.current = res.path;
        commitProjectTabs(projectTabsRef.current.map((tab) =>
          tab.id === id ? { ...tab, path: res.path!, name, snapshot: getProjectSnapshot() } : tab,
        ));
        rememberRecentProject(res.path, name);
      }
      markProjectClean();
      closeDialogOpenRef.current = false;
      setCloseDialogOpen(false);
      setCloseDialogBusy(false);
      window.cuetwin?.confirmClose?.();
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not save before closing.', 'error');
      setCloseDialogBusy(false);
    }
  };


    const onSaveProject = async () => {
    const currentPath = currentProjectPathRef.current ||
      projectTabsRef.current.find((tab) => tab.id === activeTabIdRef.current)?.path || '';
    const res = await (currentPath ? saveProjectTo(currentPath) : saveProjectAs());
    if (res.ok && res.path) {
      const id = activeTabIdRef.current;
      const name = projectTabName(res.path);
      currentProjectPathRef.current = res.path;
      commitProjectTabs(projectTabsRef.current.map((tab) =>
        tab.id === id ? { ...tab, path: res.path!, name, snapshot: getProjectSnapshot() } : tab,
      ));
      activateProjectTab(id);
      rememberRecentProject(res.path, name);
      markProjectClean();
    } else if (res.error) {
      toast(res.error, 'error');
    }
  };

  const onSaveProjectAs = async () => {
    const res = await saveProjectAs();
    if (res.ok && res.path) {
      const id = activeTabIdRef.current;
      const name = projectTabName(res.path);
      currentProjectPathRef.current = res.path;
      commitProjectTabs(projectTabsRef.current.map((tab) =>
        tab.id === id ? { ...tab, path: res.path!, name, snapshot: getProjectSnapshot() } : tab,
      ));
      activateProjectTab(id);
      rememberRecentProject(res.path, name);
      markProjectClean();
    } else if (res.error) {
      toast(res.error, 'error');
    }
  };

    const assetsOnTimeline = (ids: string[]) => {
    const drop = new Set(ids);
    return useProjectStore.getState().clips.filter((c) => c.assetId && drop.has(c.assetId)).length;
  };

  const forgetCaptureRefs = (ids: string[]) => {
    const drop = new Set(ids.filter(Boolean));
    if (!drop.size) return;
    for (const asset of useProjectStore.getState().assets) {
      if (drop.has(asset.id) && asset.captureId) {
        captureAssetIdsRef.current.delete(asset.captureId);
      }
    }
  };

  const requestRemoveAssets = (ids: string[]) => {
    const unique = Array.from(new Set(ids.filter(Boolean)));
    if (!unique.length) return;
    const clipCount = assetsOnTimeline(unique);
    if (clipCount > 0) {
      setPendingRemove({ kind: 'assets', ids: unique, clipCount });
      return;
    }
    forgetCaptureRefs(unique);
    useProjectStore.getState().removeAssets(unique);
  };

  const requestDeleteFolder = (folderId: string) => {
    const state = useProjectStore.getState();
    const folder = state.mediaFolders.find((f) => f.id === folderId);
    if (!folder) return;
    const doomed = collectDescendantFolderIds(state.mediaFolders, folderId);
    const assetIds = state.assets
      .filter((a) => a.folderId && doomed.has(a.folderId))
      .map((a) => a.id);
    const clipCount = assetsOnTimeline(assetIds);
    if (clipCount > 0) {
      setPendingRemove({
        kind: 'folder',
        folderId,
        assetIds,
        clipCount,
        folderName: folder.name,
      });
      return;
    }
    forgetCaptureRefs(assetIds);
    state.deleteMediaFolder(folderId);
  };

  const confirmPendingRemove = () => {
    if (!pendingRemove) return;
    if (pendingRemove.kind === 'assets') {
      forgetCaptureRefs(pendingRemove.ids);
      useProjectStore.getState().removeAssets(pendingRemove.ids);
    } else {
      forgetCaptureRefs(pendingRemove.assetIds);
      useProjectStore.getState().deleteMediaFolder(pendingRemove.folderId);
    }
    setPendingRemove(null);
  };

  const onImportFiles = (files: ImportedMediaFile[], folderId?: string | null) => {
    if (!files.length) return;
    const created = importAssets(files, { folderId: folderId ?? null });
    toast(`Imported ${created.length} file(s). Analysing...`, 'info');
    void ingest(created);
  };

  // A background automation editor saved a project. If it is parked in a tab
  // here, replace the parked copy with the file, so switching to that tab
  // shows the new edit and never writes the stale copy back over it.
  useEffect(() => {
    const bridge = window.cuetwin as any;
    if (!bridge?.onAutomationProjectSaved) return;
    return bridge.onAutomationProjectSaved(({ path }: { path: string }) => {
      if (!path) return;
      const key = normalizeProjectPath(path);
      const tab = projectTabsRef.current.find((t) => t.path && normalizeProjectPath(t.path) === key);
      if (!tab || tab.id === activeTabIdRef.current) return;
      void readProjectFromDisk(tab.path).then((project) => {
        if (!project) return;
        const snap = loadTabSnapshot(project, tab.path);
        commitProjectTabs(projectTabsRef.current.map((t) =>
          t.id === tab.id && t.id !== activeTabIdRef.current ? { ...t, snapshot: snap } : t,
        ));
      });
    });
    // commitProjectTabs / readProjectFromDisk only read refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    // The editor window's side of headless section editing: a hidden editor
    // works on a timeline of this project the user is not viewing, and hands
    // it back here to be merged and saved (ai/shadowHost.ts).
    const sectionHost = installSectionHost({
      path: () => currentProjectPathRef.current,
      save: () => saveProjectNow(),
      notify: message => toast(message, 'info'),
      release: projectPath => (window.cuetwin as any)?.automationSectionRelease?.(projectPath) ?? Promise.resolve(),
      onAssetsAdded: assets => { void ingest(assets, currentProjectPathRef.current, true); },
    });
    const offControl = installExternalControl({
    pushAIMessage: (...args) => useChatStore.getState().pushAIMessage(...args),
    path: () => currentProjectPathRef.current,
    ready: () => openTabsPersistReady,
    busy: () => isRecording() || getChatTasks().some((task) => !task.settled) || ['queued', 'preparing', 'rendering'].includes(useProjectStore.getState().exportJob.status),
    activity: message => toast(message, 'info'),
    save: async () => {
      const target = currentProjectPathRef.current;
      if (!target) throw new Error('Save this new project in CueTwin once to choose its folder.');
      const result = await saveProjectTo(target);
      if (result.ok) markProjectClean();
      return result;
    },
    open: async path => {
      const existing = projectTabsRef.current.find(tab => normalizeProjectPath(tab.path) === normalizeProjectPath(path));
      if (existing) {
        if (existing.id !== activeTabIdRef.current) {
          await releaseSectionEditor();
          await flushAutosave();
          const fresh = await claimFromAutomation(existing.path) ? await readProjectFromDisk(existing.path) : null;
          captureProjectTab(); activateProjectTab(existing.id);
          hydrateOpenProject(loadTabSnapshot(fresh || existing.snapshot, existing.path), existing.path);
          markProjectClean();
        }
        return;
      }
      const picked = await window.cuetwin!.openRecentProject(path);
      if (!picked.ok) throw new Error(picked.error);
      if (!isProjectSnapshot(picked.project)) throw new Error('Not a CueTwin project.');
      await openProjectResult(picked);
    },
    importMedia: async paths => {
      const ownedPath = currentProjectPathRef.current;
      const files = await (window.cuetwin as any).automationMediaFiles(paths);
      const created = importAssets(files, { folderId: null });
      await ingest(created, ownedPath);
      return { ok: true, assetIds: created.map(asset => asset.id) };
    },
    }, { methods: sectionHost.methods });
    return () => { offControl(); sectionHost.dispose(); };
  }, []);

  const onImport = async (folderId?: string | null) => {
    try {
      if (window.cuetwin?.openMedia) {
        const files = await window.cuetwin.openMedia();
        if (!files.length) return;
        const created = importAssets(files, { folderId: folderId ?? null });
        toast(`Imported ${created.length} file(s). Analysing...`, 'info');
        void ingest(created);
      } else {
        const input = document.createElement('input');
        input.type = 'file';
        input.multiple = true;
        input.accept = 'video/*,image/*,audio/*';
        input.onchange = () => {
          const list = Array.from(input.files || []).map((f) => ({
            path: f.name,
            name: f.name,
            url: URL.createObjectURL(f),
            ext: `.${f.name.split('.').pop() || ''}`,
          }));
          const created = importAssets(list, { folderId: folderId ?? null });
          toast(`Imported ${created.length} file(s).`, 'info');
        };
        input.click();
      }
    } catch (err) {
      toast(`Import failed: ${err instanceof Error ? err.message : 'unknown error'}`, 'error');
    }
  };

useEffect(() => {
    const unsubscribe = window.cuetwin?.onMenuAction?.((payload) => {
      if (payload.action.startsWith('media-')) {
        if (isRecording() || document.querySelector('.modal-backdrop, #root[inert]') || isTextEntry(document.activeElement)) return;
        if (isVoiceRecorderOpen()) {
          if (payload.action === 'media-toggle') toggleVoiceRecorderCapture();
          return;
        }
        const state = useProjectStore.getState();
        const playing = payload.action === 'media-toggle' ? !state.isPlaying : payload.action === 'media-play';
        // Keep media-bin selection so transport plays the source preview.
        state.setPlaying(playing);
        return;
      }
      if (payload.action === 'import') void onImport();
      else if (payload.action === 'new-project') {
        setNewProjectSeed(null);
        setNewProjectName('');
      }
      else if (payload.action === 'record-screen') setScreenRecorderOpen(true);
      else if (payload.action === 'toggle-record') void onToggleRecord();
      else if (payload.action === 'pause-record') pauseResumeRecording();
      else if (payload.action === 'record-voice') setRecorderOpen(true);
      else if (payload.action === 'keyboard-shortcuts') setShortcutsOpen(true);
      // Settings and Backups moved off the top bar into the menus.
      else if (payload.action === 'open-settings') setSettingsOpen(true);
      else if (payload.action === 'project-backups') void openBackups();
      else if (payload.action === 'reveal-project') void onRevealProject();
      else if (payload.action === 'choose-projects-root') void onChooseProjectsRoot();
      else if (payload.action === 'open-project') void onOpenProject();
      else if (payload.action === 'open-recent' && payload.path) void onOpenRecent(payload.path);
      else if (payload.action === 'save-project') void onSaveProject();
      else if (payload.action === 'save-project-as') void onSaveProjectAs();
      else if (payload.action === 'export-project-pack') void projectPack.exportPack();
      else if (payload.action === 'import-project-pack') void projectPack.importPack();
      else if (payload.action === 'report-bug') setBugReportOpen(true);
      else if (payload.action === 'model-setup') setModelSetup('menu');
      else if (payload.action === 'check-for-updates') {
        if (payload.ready && payload.update?.id) setUpdateBannerNonce((n) => n + 1);
        else {
          dismissNoticeKey('app-update');
          showNotice('No newer build is waiting to install.', {
            kind: 'success',
            title: 'CueTwin is up to date',
            ttl: 4500,
          });
        }
      }
    });
    return unsubscribe;
    // Menu callbacks are intentionally registered once for the app lifetime.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The bell lives in the top bar's action cluster; nothing floats over the
  // editor unless the user opens it.
  const updateNotice = (
    <>
      <BugReportButton onClick={() => setBugReportOpen(true)} />
      <AppUpdateBanner openToken={updateBannerNonce} />
    </>
  );
  // Dialogs live outside the editor shell: it is display:none while a studio
  // workspace is open, and a modal inside it could not be shown from the menu.
  const updateChrome = (
    <>
      <ToastHost />
      <BugReportDialog open={bugReportOpen} onClose={() => setBugReportOpen(false)} />
      <ModelSetupDialog open={modelSetup !== null} firstRun={modelSetup === 'first-run'} onClose={() => setModelSetup(null)} />
    </>
  );

  return (
    <>
      {updateChrome}
      {workspaceMode === 'voice-studio' && (
        <VoiceDesignStudio
          onBack={() => setWorkspaceMode('editor')}
          onOpenStyleStudio={() => setWorkspaceMode('style-studio')}
        />
      )}
      {workspaceMode === 'style-studio' && (
        <StyleStudio
          onBack={() => setWorkspaceMode('editor')}
          onOpenVoiceStudio={() => setWorkspaceMode('voice-studio')}
        />
      )}
      <div
        ref={appShellRef}
        className={`app-shell${workspaceMode === 'editor' ? '' : ' workspace-hidden'}`}
        style={{ ['--timeline-h' as string]: `${timelineHeight}px`, ['--media-w' as string]: `${leftWidth}px`, ['--dock-w' as string]: `${rightWidth}px`, ['--tree-w' as string]: `${treeWidth}px` }}
        aria-hidden={workspaceMode !== 'editor'}
      >
      <TopBar
        onExportProject={projectPack.exportPack}
        onImportProject={projectPack.importPack}
        projectPackBusy={projectPack.busy}
        projectPackStatus={projectPack.status}
        onCancelProjectPack={projectPack.cancelPack}
        onNewProject={() => { setNewProjectSeed(null); setNewProjectName(''); }}
        onToggleRecord={() => void onToggleRecord()}
        onRecordSettings={() => setScreenRecorderOpen((v) => !v)}
        recordSettingsOpen={screenRecorderOpen}
        onImport={onImport}
        onExport={() => setExportOpen(true)}
        dockOpen={dockOpen}
        onToggleDock={() => setDockOpen((v) => !v)}
        onOpenStudio={() => setWorkspaceMode('voice-studio')}
        aiRunningCount={chatTasks.length}
        updateNotice={updateNotice}
      />
      {/* Workspaces down the left, beside both the project tabs and the
          editor: picking a workspace swaps the whole tab set. */}
      <div className="app-frame">
      <WorkspaceTree
        nodes={workspaceTreeNodes}
        busy={workspaceSwitching}
        open={treeOpen}
        renameId={renameWorkspaceId}
        onRenameStarted={onWorkspaceRenameStarted}
        onToggleOpen={() => setTreeOpen((v) => !v)}
        onSelectWorkspace={onSelectWorkspace}
        onSelectProject={onSelectWorkspaceProject}
        onToggleExpanded={onToggleWorkspaceExpanded}
        onCreateWorkspace={onCreateWorkspace}
        onRenameWorkspace={onRenameWorkspace}
        onDeleteWorkspace={(id) => setPendingWorkspaceDelete(workspacesRef.current.find((ws) => ws.id === id) || null)}
        onNewProject={(id) => void onNewProjectInWorkspace(id)}
        onRemoveProject={onRemoveWorkspaceProject}
        onMoveProject={(target, toId) => void onMoveProjectToWorkspace(target, toId)}
        onReorderWorkspace={onReorderWorkspaces}
      />
      {treeOpen && (
        <Resizer
          orientation="vertical"
          title="Drag to resize the workspaces panel"
          onDrag={(dx) => resizePanel('tree', dx)}
          onDragEnd={() => finishPanelResize('tree')}
        />
      )}
      <div className="app-main">
      <ProjectTabs
        tabs={workspaceTabs}
        activeId={activeTabId}
        disabled={workspaceSwitching}
        onSelect={onSelectProjectTab}
        onClose={(id) => void onCloseProjectTab(id)}
        onRename={(id, name) => void onRenameProject(id, name)}
        onDropMedia={copyMediaOntoProjectTab}
        onReorder={onReorderProjectTabs}
      />
      {/* Editor and side dock sit side by side, so the dock owns the full
          window height instead of stopping where the timeline begins. The
          timeline then spans only the editor column, which is what makes it
          line up with the preview above it. */}
      <div className="app-body">
        <div className="editor-column">
          <div
            className="workspace"
            style={{ gridTemplateColumns: 'var(--media-w) 6px minmax(0, 1fr)' }}
          >
            <MediaLibrary
              key={`${activeTabId}:${projectPath}`}
              projectPath={projectPath}
              onImport={onImport}
              onImportFiles={onImportFiles}
              onCopiedAssets={onCopiedAssets}
              onRequestRemoveAssets={requestRemoveAssets}
              onRequestDeleteFolder={requestDeleteFolder}
            />
            <Resizer
              orientation="vertical"
              title="Drag to resize the media panel"
              onDrag={(dx) => resizePanel('left', dx)}
              onDragEnd={() => finishPanelResize('left')}
            />
            <PreviewPanel />
          </div>
          <Resizer
            orientation="horizontal"
            title="Drag to resize the timeline"
            onDrag={(dy) => resizePanel('timeline', -dy)}
            onDragEnd={() => finishPanelResize('timeline')}
          />
          <Timeline onCreateProjectFromClip={onCreateProjectFromClip} />
        </div>
        {dockOpen && (
          <Resizer
            orientation="vertical"
            title="Drag to resize the side panel"
            onDrag={(dx) => resizePanel('right', -dx)}
            onDragEnd={() => finishPanelResize('right')}
          />
        )}
        <aside
          className={`side-dock ${dockOpen ? '' : 'collapsed'}`}
          style={dockOpen ? { flexBasis: 'var(--dock-w)' } : undefined}
        >
          <div className={`side-dock-panel${dockOpen ? '' : ' dock-hidden'}`} aria-hidden={!dockOpen}>
            <AIAssistant />
          </div>
          {!dockOpen && (
            <button
              type="button"
              className={`side-dock-reopen${runningChatTasks ? ' running' : ''}`}
              onClick={() => setDockOpen(true)}
              title={
                runningChatTasks
                  ? `${runningChatTasks} CueTwin ${runningChatTasks === 1 ? 'task is' : 'tasks are'} still running`
                  : 'Show the CueTwin panel'
              }
            >
 <span></span>
              <span className="side-dock-reopen-label">CueTwin</span>
              {runningChatTasks > 0 && (
                <span className="side-dock-reopen-running">{runningChatTasks}</span>
              )}
            </button>
          )}
        </aside>
      </div>
      </div>
      </div>
      <VoiceRecorder open={recorderOpen} onClose={() => setRecorderOpen(false)} />
      <ShortcutsDialog open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />
      <ScreenRecorder
        open={screenRecorderOpen}
        onClose={() => setScreenRecorderOpen(false)}
      />
      {newProjectName !== null && (
        <div className="modal-backdrop" onClick={() => { setNewProjectName(null); setNewProjectSeed(null); }}>
          <div className="modal new-project-modal" onClick={(e) => e.stopPropagation()}>
            <h2>New project</h2>
            <div className="field">
              <label>Name</label>
              <input
                className="voice-clone-seed"
                autoFocus
                value={newProjectName}
                placeholder="Untitled project"
                onChange={(e) => setNewProjectName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    const name = newProjectName;
                    setNewProjectName(null);
                    void onCreateProject(name);
                  }
                }}
              />
            </div>
            <p className="voice-clone-hint">
              {activeWorkspace && activeWorkspace.id !== DEFAULT_WORKSPACE_ID && <>It goes in the <b>{activeWorkspace.name}</b> workspace. </>}
              A folder is created in <b>{newProjectParentLabel}</b> holding the
              project file plus <b>recordings</b>, <b>voiceover</b>, <b>media</b> and <b>exports</b>.
            </p>
            <footer className="modal-actions">
              <button className="btn ghost" onClick={() => void onChooseProjectsRoot()}>Change folder...</button>
              <button className="btn ghost" onClick={() => { setNewProjectName(null); setNewProjectSeed(null); }}>Cancel</button>
              <button
                className="btn primary"
                onClick={() => {
                  const name = newProjectName;
                  setNewProjectName(null);
                  void onCreateProject(name);
                }}
              >
                Create
              </button>
            </footer>
          </div>
        </div>
      )}
      {pendingWorkspaceDelete && (
        <div className="modal-backdrop" onClick={() => setPendingWorkspaceDelete(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()} style={{ width: 'min(440px, 94vw)' }}>
            <h2>Remove workspace?</h2>
            <p>
              <b>{pendingWorkspaceDelete.name}</b> and its list of{' '}
              {pendingWorkspaceDelete.paths.length} project{pendingWorkspaceDelete.paths.length === 1 ? '' : 's'} will
              be removed from the sidebar. Open projects are saved and closed first. No project folder or file is
              deleted - they stay on disk and in File &gt; Open Recent.
            </p>
            <footer className="modal-actions">
              <button className="btn ghost" onClick={() => setPendingWorkspaceDelete(null)}>
                Cancel
              </button>
              <button
                className="btn primary"
                onClick={() => {
                  const id = pendingWorkspaceDelete.id;
                  setPendingWorkspaceDelete(null);
                  void deleteWorkspace(id);
                }}
              >
                Remove workspace
              </button>
            </footer>
          </div>
        </div>
      )}
      {pendingRemove && (
        <div className="modal-backdrop" onClick={() => setPendingRemove(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()} style={{ width: 'min(440px, 94vw)' }}>
            <h2>Remove from project?</h2>
            <p>
              {pendingRemove.kind === 'folder'
                ? `Folder "${pendingRemove.folderName}" contains media used on the timeline (${pendingRemove.clipCount} clip${pendingRemove.clipCount === 1 ? '' : 's'}). Removing it will also remove those clips from the timeline. Files on disk are not deleted.`
                : `This media is used on the timeline (${pendingRemove.clipCount} clip${pendingRemove.clipCount === 1 ? '' : 's'}). Removing it will also remove those clips from the timeline. Files on disk are not deleted.`}
            </p>
            <footer className="modal-actions">
              <button className="btn ghost" onClick={() => setPendingRemove(null)}>
                Cancel
              </button>
              <button className="btn primary" onClick={confirmPendingRemove}>
                Remove
              </button>
            </footer>
          </div>
        </div>
      )}
      <ExportModal open={exportOpen} onClose={() => setExportOpen(false)} projectPath={projectPath} />
      {settingsOpen && (
        <div className="modal-backdrop" onClick={() => setSettingsOpen(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()} style={{ width: 'min(520px, 94vw)', maxHeight: '90vh', overflowY: 'auto' }}>
            <h2>Settings</h2>
            <AudioOutputSettings />
            <ElevenLabsSettings />
            <h3>AI Settings</h3>
            <p>
              CueTwin drives the editor through tools. Pick a backend: the Claude Code or Cursor CLI you
              already have installed, a local Ollama model, or any OpenAI-compatible API. Model and effort
              are also switchable inline above the chat box.
            </p>
            <div className="form-grid">
              <div className="field">
                <label>Provider</label>
                <select
                  value={aiForm.provider}
                  onChange={(e) => {
                    const provider = e.target.value as AIProviderId;
                    const d = providerDefaults(provider);
                    setAiForm((f) => ({
                      ...f,
                      provider,
                      baseUrl: d.baseUrl,
                      model:
                        provider === 'local' || provider === 'ollama'
                          ? pickBestLocalModel(ollamaModels)
                          : d.model,
                    }));
                    if (provider === 'deepseek') {
                      void (async () => {
                        const fromEnv = await window.cuetwin?.getEnvApiKey?.('DEEPSEEK_API_KEY');
                        const stored = localStorage.getItem('cuetwin_deepseek_key') || '';
                        const key = (fromEnv || stored || '').trim();
                        if (!key) return;
                        setAiForm((f) => (f.provider === 'deepseek' && !f.apiKey ? { ...f, apiKey: key } : f));
                      })();
                    }
                  }}
                >
                  {(
                    [
                      'claude',
                      'cursor',
                      'grok',
                      'local',
                      'openai',
                      'openrouter',
                      'groq',
                      'deepseek',
                      'custom',
                    ] as AIProviderId[]
                  ).map((p) => (
                    <option key={p} value={p}>
                      {PROVIDER_LABELS[p]}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label>Model</label>
                {aiForm.provider === 'local' || aiForm.provider === 'ollama' ? (
                  <>
                    <select
                      value={aiForm.model}
                      onChange={(e) => setAiForm((f) => ({ ...f, model: e.target.value }))}
                      disabled={!!settingsPulling}
                    >
                      {buildLocalModelOptions(ollamaModels).map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.label}
                        </option>
                      ))}
                      {!LOCAL_MODELS.some((m) => m.id === aiForm.model) &&
                      !ollamaModels.includes(aiForm.model) ? (
                        <option value={aiForm.model}>{aiForm.model} - not installed</option>
                      ) : null}
                    </select>
                    {aiForm.model && !ollamaModels.includes(aiForm.model) ? (
                      <>
                        <button
                          className="btn primary"
                          type="button"
                          style={{ marginTop: 8 }}
                          disabled={!!settingsPulling}
                          onClick={() => void installSettingsModel(aiForm.model)}
                        >
                          {settingsPulling ? 'Installing...' : `Install ${aiForm.model}`}
                        </button>
                        {settingsPulling ? (
                          <span style={{ fontSize: 12, color: 'var(--muted)', marginTop: 6, display: 'block' }}>
                            {settingsPullStatus || `Downloading ${settingsPulling}...`}
                          </span>
                        ) : null}
                      </>
                    ) : null}
                  </>
                ) : (
                  <input
                    value={aiForm.model}
                    onChange={(e) => setAiForm((f) => ({ ...f, model: e.target.value }))}
                    placeholder="claude-opus-5"
                  />
                )}
              </div>
            </div>

            <div className="field" style={{ marginBottom: 12 }}>
              <label>Preview quality (proxy height)</label>
              <select
                value={previewHeight}
                onChange={(e) => {
                  const h = Number(e.target.value);
                  setPreviewHeight(h);
                  localStorage.setItem(PREVIEW_HEIGHT_KEY, String(h));
                }}
              >
                <option value={360}>360p - fastest scrubbing</option>
                <option value={540}>540p - lighter</option>
                <option value={720}>720p - balanced (default)</option>
                <option value={1080}>1080p - sharp</option>
                <option value={1440}>1440p - extra sharp, heavier</option>
              </select>
              <span style={{ fontSize: 11, color: 'var(--muted)', marginTop: 4, display: 'block' }}>
                This is the picture you see while editing. 4K / 1080 in the top bar is the
                export canvas, not the preview decode. Existing clips rebuild automatically.
                Exports always use the original file.
              </span>
            </div>

            <div className="field" style={{ marginBottom: 12 }}>
              <label>Preview cache</label>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 400 }}>
                <input
                  type="checkbox"
                  checked={clearCacheOnExit}
                  onChange={(e) => {
                    const next = e.target.checked;
                    setClearCacheOnExit(next);
                    // The main process honours this after the window is gone,
                    // so it has to live on disk, not in localStorage.
                    void window.cuetwin?.previewCachePrefs?.({ clearOnExit: next });
                  }}
                />
                Clear the preview cache when CueTwin closes
              </label>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 8 }}>
                <button
                  className="btn"
                  type="button"
                  disabled={clearingCache}
                  onClick={async () => {
                    setClearingCache(true);
                    try {
                      const res = await window.cuetwin?.clearPreviewCache?.();
                      const freed = res?.bytes ? (res.bytes / 1e9).toFixed(2) : '0';
                      toast(
                        res?.ok
                          ? `Preview cache cleared - ${res.removed || 0} files, ${freed} GB freed.${res.failedCount ? ` ${res.failedCount} in use and kept.` : ''} It rebuilds as you play and scrub.`
                          : `Could not clear the preview cache: ${res?.error || 'unknown error'}`,
                        res?.ok ? 'info' : 'error',
                      );
                      setCacheSize(await window.cuetwin?.previewCacheSize?.() || null);
                    } finally {
                      setClearingCache(false);
                    }
                  }}
                >
                  {clearingCache ? 'Clearing...' : 'Clear now'}
                </button>
                <span style={{ fontSize: 11, color: 'var(--muted)' }}>
                  {cacheSize
                    ? `${(cacheSize.bytes / 1e9).toFixed(2)} GB${cacheSize.truncated ? '+' : ''} in ${cacheSize.files}${cacheSize.truncated ? '+' : ''} files`
                    : 'Measuring...'}
                </span>
              </div>
              <span style={{ fontSize: 11, color: 'var(--muted)', marginTop: 4, display: 'block' }}>
                Playback proxies and scrub stills. Nothing here is your work - clearing it
                only costs the time to build it again, and playback stutters until it is
                rebuilt. Use Cache on the preview bar to build the current section now.
              </span>
            </div>

            <div className="form-grid">
              <div className="field">
                <label>
                  Effort {providerSupportsEffort(aiForm.provider) ? '' : '(not supported here)'}
                </label>
                <select
                  value={aiForm.effort}
                  disabled={!providerSupportsEffort(aiForm.provider)}
                  onChange={(e) => setAiForm((f) => ({ ...f, effort: e.target.value as EffortLevel }))}
                >
                  {EFFORT_LEVELS.map((level) => (
                    <option key={level} value={level}>
                      {level}
                    </option>
                  ))}
                </select>
              </div>
              {aiForm.provider === 'claude' && (
                <div className="field">
                  <label>Claude transport</label>
                  <select
                    value={aiForm.claudeTransport}
                    onChange={(e) =>
                      setAiForm((f) => ({
                        ...f,
                        claudeTransport: e.target.value === 'api' ? 'api' : 'cli',
                      }))
                    }
                  >
                    <option value="cli">Claude Code CLI (uses your login)</option>
                    <option value="api">Anthropic API key</option>
                  </select>
                </div>
              )}
              {(aiForm.provider === 'local' || aiForm.provider === 'ollama') && (
                <div className="field">
                  <label>
                    <input
                      type="checkbox"
                      checked={aiForm.localThink === true}
                      onChange={(e) => setAiForm((f) => ({ ...f, localThink: e.target.checked }))}
                    />
                    Let the local model think first (slower, uses more context)
                  </label>
                </div>
              )}
              <div className="field">
                <label>
                  <input
                    type="checkbox"
                    checked={aiForm.trainingCapture === true}
                    onChange={(e) => setAiForm((f) => ({ ...f, trainingCapture: e.target.checked }))}
                  />
                  Keep approved rewrites and successful edits on this PC as CueTwin training data
                </label>
              </div>
            </div>

            {aiForm.provider === 'claude' && aiForm.claudeTransport === 'cli' && (
              <div className="field" style={{ marginBottom: 12 }}>
                <label>Claude CLI path (optional - auto-detected)</label>
                <input
                  value={aiForm.claudeBinPath}
                  onChange={(e) => setAiForm((f) => ({ ...f, claudeBinPath: e.target.value }))}
                  placeholder="C:\\Users\\you\\.local\\bin\\claude.exe"
                />
              </div>
            )}
            {aiForm.provider === 'cursor' && (
              <div className="field" style={{ marginBottom: 12 }}>
                <label>cursor-agent path (optional - auto-detected)</label>
                <input
                  value={aiForm.cursorBinPath}
                  onChange={(e) => setAiForm((f) => ({ ...f, cursorBinPath: e.target.value }))}
                  placeholder="C:\\Users\\you\\.local\\bin\\cursor-agent.exe"
                />
              </div>
            )}

            {aiForm.provider === 'grok' && (
              <div className="field" style={{ marginBottom: 12 }}>
                <label>grok CLI path (optional - auto-detected)</label>
                <input
                  value={aiForm.grokBinPath}
                  onChange={(e) => setAiForm((f) => ({ ...f, grokBinPath: e.target.value }))}
                  placeholder="C:\\Users\\you\\.grok\\bin\\grok.exe"
                />
              </div>
            )}

            {aiForm.provider !== 'grok' &&
            (aiForm.provider !== 'claude' || aiForm.claudeTransport === 'api') ? (
              <div className="field" style={{ marginBottom: 12 }}>
                <label>Base URL</label>
                <input
                  value={aiForm.baseUrl}
                  onChange={(e) => setAiForm((f) => ({ ...f, baseUrl: e.target.value }))}
                  placeholder="https://api.openai.com/v1"
                />
              </div>
            ) : null}

            {aiForm.provider !== 'cursor' &&
              aiForm.provider !== 'grok' &&
              aiForm.provider !== 'local' &&
              !(aiForm.provider === 'claude' && aiForm.claudeTransport === 'cli') && (
                <div className="field" style={{ marginBottom: 12 }}>
                  <label>API Key</label>
                  <input
                    type="password"
                    value={aiForm.apiKey}
                    onChange={(e) => setAiForm((f) => ({ ...f, apiKey: e.target.value }))}
                    placeholder={aiForm.provider === 'claude' ? 'sk-ant-...' : 'sk-...'}
                  />
                </div>
              )}

            <div className="toolbar" style={{ marginBottom: 12, gap: 8, flexWrap: 'wrap' }}>
              <button
                className="btn"
                onClick={async () => {
                  const found = await detectAgents({
                    claude: aiForm.claudeBinPath,
                    cursor: aiForm.cursorBinPath,
                  });
                  toast([
                      `Claude Code CLI: ${found.claude.available ? `${found.claude.version || 'found'} (${found.claude.path})` : 'not found - npm i -g @anthropic-ai/claude-code'}`,
                      `Cursor CLI: ${found.cursor.available ? `${found.cursor.version || 'found'} (${found.cursor.path})` : 'not found - see cursor.com/cli'}`,
                      `Ollama: ${found.ollama.available ? `found, models: ${found.ollama.models.join(', ') || 'none pulled'}` : 'not found'}`,
                    ].join('\n'), 'info');
                }}
              >
                Detect CLIs
              </button>
              <button
                className="btn"
                onClick={async () => {
                  const ok = await probeOllama();
                  setOllamaOk(ok);
                  toast(ok
                      ? 'Ollama is reachable on 127.0.0.1:11434.'
                      : 'Ollama not detected. Run `ollama serve` and pull a model first.', 'info');
                }}
              >
                Test Ollama
              </button>
              {ollamaOk !== null && (
                <span style={{ fontSize: 12, color: ollamaOk ? 'var(--accent)' : 'var(--danger)' }}>
                  {ollamaOk ? 'Ollama online' : 'Ollama offline'}
                </span>
              )}
            </div>
            <div className="toolbar" style={{ justifyContent: 'flex-end' }}>
              <button
                className="btn"
                onClick={() => {
                  setAiForm(loadAISettings());
                  setSettingsOpen(false);
                }}
              >
                Cancel
              </button>
              <button
                className="btn primary"
                onClick={() => {
                  saveAISettings(aiForm);
                  setSettingsOpen(false);
                  toast(`AI connected: ${aiForm.provider} / ${aiForm.model}. Talk to me normally - I can chat and call editing tools.`, 'info');
                }}
              >
                Save
              </button>
            </div>
          </div>
        </div>
      )}
      {backupsOpen && (
        <div className="modal-backdrop" onClick={() => setBackupsOpen(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()} style={{ width: 'min(480px, 94vw)' }}>
            <h2>Backups</h2>
            <p>
              A snapshot of the whole project is saved every 5 minutes whenever something has
              changed. Restoring one saves your current state as a fresh backup first, so restoring
              is itself never a one-way trip.
            </p>
            {backupsError && <p className="recorder-error">{backupsError}</p>}
            {!backupsError && backups.length === 0 && (
              <p style={{ color: 'var(--muted)', fontSize: 13 }}>
                No backups yet - the first one is written a few minutes after your first edit.
              </p>
            )}
            <div className="backup-list">
              {backups.map((b) => (
                <div key={b.file} className="backup-row">
                  <span>{new Date(b.savedAt).toLocaleString()}</span>
                  <button
                    className="btn"
                    disabled={restoringFile === b.file}
                    onClick={() => restoreBackup(b.file, b.savedAt)}
                  >
                    {restoringFile === b.file ? 'Restoring...' : 'Restore'}
                  </button>
                </div>
              ))}
            </div>
            <div className="toolbar" style={{ justifyContent: 'flex-end', marginTop: 12 }}>
              <button className="btn" onClick={() => setBackupsOpen(false)}>
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {recordingCloseDialogOpen && (
        <div className="modal-backdrop" onClick={(e) => e.stopPropagation()}>
          <div className="modal" onClick={(e) => e.stopPropagation()} style={{ width: 'min(460px, 94vw)' }}>
            <h2>Recording in progress</h2>
            <p>
              A screen recording is still running. Stop and save it before quitting, or cancel to keep recording.
              Closing without stopping would interrupt the take - CueTwin will try to recover it on next launch, but stopping here is safer.
            </p>
            <div className="toolbar" style={{ justifyContent: 'flex-end', gap: 8, marginTop: 12, flexWrap: 'wrap' }}>
              <button className="btn" disabled={recordingCloseBusy} onClick={cancelRecordingClose}>
                Cancel
              </button>
              <button className="btn primary" disabled={recordingCloseBusy} onClick={() => void stopSaveAndQuit()}>
                {recordingCloseBusy ? 'Saving recording...' : 'Stop & save, then quit'}
              </button>
            </div>
          </div>
        </div>
      )}

      {closeDialogOpen && (
        <div className="modal-backdrop" onClick={(e) => e.stopPropagation()}>
          <div className="modal" onClick={(e) => e.stopPropagation()} style={{ width: 'min(420px, 94vw)' }}>
            <h2>Save changes?</h2>
            <p>
              This project has unsaved changes. Save before closing, discard them, or cancel to keep editing.
            </p>
            <div className="toolbar" style={{ justifyContent: 'flex-end', gap: 8, marginTop: 12, flexWrap: 'wrap' }}>
              <button className="btn" disabled={closeDialogBusy} onClick={cancelAppClose}>
                Cancel
              </button>
              <button className="btn" disabled={closeDialogBusy} onClick={finishCloseWithoutSaving}>
                Don&apos;t save
              </button>
              <button className="btn primary" disabled={closeDialogBusy} onClick={() => void saveAndCloseApp()}>
                {closeDialogBusy ? 'Saving?' : 'Save'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
    </>
  );
}
