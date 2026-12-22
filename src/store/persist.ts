import { healProjectSnapshot, packSequencesForMagnet, removedSequences, syncSectionHolders, useProjectStore, type ProjectSnapshot } from './projectStore';
import { cloneProjectSnapshot, isolateSnapshotForProject, normalizeProjectPath, projectNameFromPath } from './projectScope';
import { toast } from '../ui/toast';
import type { Sequence } from '../types';

export {
  cloneProjectSnapshot,
  isolateSnapshotForProject,
  projectNameFromPath,
  normalizeProjectPath,
} from './projectScope';
export type { RecentProject } from './projectScope';
export { dedupeRecentProjects, isTransientProjectFile, recentProjectKey } from './projectScope';

const PROJECT_KEY = 'cuetwin_project_v1';
const LEGACY_PREFIXES = ['doppelcut_', 'luminacut_'];

function migrateLegacyLocalStorage() {
  try {
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && LEGACY_PREFIXES.some((prefix) => k.startsWith(prefix))) keys.push(k);
    }
    for (const k of keys) {
      const prefix = LEGACY_PREFIXES.find((p) => k.startsWith(p));
      if (!prefix) continue;
      const next = 'cuetwin_' + k.slice(prefix.length);
      if (localStorage.getItem(next) == null) {
        const v = localStorage.getItem(k);
        if (v != null) localStorage.setItem(next, v);
      }
    }
  } catch {
    // Old Chromium profile keys must not block startup.
  }
}
const SAVE_DEBOUNCE_MS = 600;

/**
 * Everything that should survive a restart - not undo history or export jobs.
 * The chat is included: the conversation is part of the project's record of how
 * the edit got to where it is, so reopening restores the thread alongside it.
 */
function projectDisplayName(filePath?: string): string | undefined {
  try {
    const opened = filePath || (typeof localStorage !== 'undefined' ? localStorage.getItem('cuetwin_opened_path') || '' : '');
    if (!opened) return undefined;
    const base = opened.split(/[\\/]/).pop() || '';
    const stem = base.replace(/\.cuetwin\.json$/i, '').replace(/\.doppelcut\.json$/i, '').replace(/\.luminacut\.json$/i, '').replace(/\.json$/i, '');
    if (stem && stem.toLowerCase() !== 'project' && !/^untitled(\s+project)...$/i.test(stem)) return stem;
    const parts = opened.split(/[\\/]/).filter(Boolean);
    if (parts.length >= 2) return parts[parts.length - 2];
    return stem || undefined;
  } catch {
    return undefined;
  }
}

function snapshot(): ProjectSnapshot {
  const s = useProjectStore.getState();
  const filePath =
    (projectPathGetter?.() || '').trim() ||
    (typeof localStorage !== 'undefined' ? localStorage.getItem('cuetwin_opened_path') || '' : '');
  const raw: ProjectSnapshot = {
    version: 1,
    savedAt: Date.now(),
    name: projectDisplayName(filePath) || projectNameFromPath(filePath),
        settings: s.settings,
    // Keep in-flight / Saving... placeholders in tab snapshots so switching
    // projects does not wipe them. Disk sidecars still drive crash recovery;
    // App re-attaches from pendingCaptures + the live inflight registry on hydrate.
    assets: s.assets,
    mediaFolders: s.mediaFolders,
    tracks: s.tracks,
    clips: s.clips,
    transitions: s.transitions,
    dividers: s.dividers,
    // Park the open timeline into its own entry on the way out, so the saved
    // list is complete rather than one-stale - the live copy of the active
    // sequence is the top-level tracks/clips/transitions above.
    sequences: (() => {
      const parked = s.sequences.map((seq) =>
        seq.id === s.activeSequenceId
          ? {
              ...seq,
              tracks: s.tracks,
              clips: s.clips,
              transitions: s.transitions,
              dividers: s.dividers,
              view: { playhead: s.playhead, zoom: s.zoom },
            }
          : seq,
      );
      // Keep parent section/compound lengths in sync even if the user saves
      // without switching away from a section tab. Magnet ON also packs those
      // parents so a longer section does not write overlapping Main clips.
      const synced = syncSectionHolders(parked, s.activeSequenceId, s.clips);
      if (s.magnet === false) return synced;
      return packSequencesForMagnet(synced, s.relink !== false, s.activeSequenceId);
    })(),
    activeSequenceId: s.activeSequenceId,
    playhead: s.playhead,
    zoom: s.zoom,
    magnet: s.magnet,
    relink: s.relink,
    aiMessages: s.aiMessages,
    dismissedMediaPaths: s.dismissedMediaPaths,
    dismissedCaptureIds: s.dismissedCaptureIds,
  };
  return isolateSnapshotForProject(raw, filePath);
}

/** Current editor state for an in-memory project tab. Always a deep copy. */
export function getProjectSnapshot(): ProjectSnapshot {
  return cloneProjectSnapshot(snapshot());
}

/**
 * A brand-new project: empty media bin, empty timeline, no folders copied
 * from whichever tab happened to be open.
 */
export function createEmptyProjectSnapshot(name?: string): ProjectSnapshot {
  const settings = useProjectStore.getState().settings;
  return {
    version: 1,
    savedAt: Date.now(),
    name,
    // A new project picks its rate from the first video placed on it, so it
    // must not inherit "the user chose this" from whichever tab was open.
    settings: { ...settings, fpsManual: false },
    assets: [],
    mediaFolders: [],
    tracks: [],
    clips: [],
    transitions: [],
    dividers: [],
    sequences: [],
    playhead: 0,
    zoom: 1,
    magnet: true,
    relink: true,
    aiMessages: [],
    dismissedMediaPaths: [],
    dismissedCaptureIds: [],
  };
}

export function saveProject(): boolean {
  try {
    localStorage.setItem(PROJECT_KEY, JSON.stringify(snapshot()));
    return true;
  } catch {
    // Quota or serialisation failure - losing the autosave must never break the app.
    return false;
  }
}

/** True for a file written by `saveProjectAs` (full editor state), false for an AI-edit spec file. */
export function isProjectSnapshot(data: unknown): data is ProjectSnapshot {
  const d = data as Partial<ProjectSnapshot> | null;
  if (!d || d.version !== 1 || !d.settings) return false;
  const hasClips = Array.isArray(d.clips);
  const hasSequences = Array.isArray(d.sequences);
  const hasTracks = Array.isArray(d.tracks) || hasSequences;
  return hasTracks && (hasClips || hasSequences);
}

/** Clips on the open timeline, or the richest nested sequence if top-level was not packed. */
export function snapshotClipCount(snapshot: {
  clips?: unknown[] | null;
  sequences?: Array<{ clips?: unknown[] | null }> | null;
} | null | undefined): number {
  if (!snapshot) return 0;
  const top = Array.isArray(snapshot.clips) ? snapshot.clips.length : 0;
  const nested = Array.isArray(snapshot.sequences)
    ? snapshot.sequences.reduce((n, seq) => n + (Array.isArray(seq?.clips) ? seq.clips.length : 0), 0)
    : 0;
  return Math.max(top, nested);
}

export function loadProject(): ProjectSnapshot | null {
  try {
    migrateLegacyLocalStorage();
    const raw = localStorage.getItem(PROJECT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as ProjectSnapshot;
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.clips)) return null;
    const { snapshot, healed } = healProjectSnapshot(parsed);
    if (healed) {
      try {
        localStorage.setItem(PROJECT_KEY, JSON.stringify(snapshot));
      } catch {
        // Clearing a stuck autosave is best-effort; hydrate still gets the healed copy.
      }
    }
    return snapshot;
  } catch {
    try {
      localStorage.removeItem(PROJECT_KEY);
    } catch {
      /* ignore */
    }
    return null;
  }
}

export function clearProject() {
  localStorage.removeItem(PROJECT_KEY);
}

/**
 * Every timeline the open project's file is known to hold: as loaded, then as
 * of each save that reached the file. A save is never allowed to leave one of
 * them out unless the user deleted it (`removedSequences`); it is written back
 * from here instead, and put back in the editor. On 2026-10-19 a project lost
 * its 143-clip main timeline because nothing checked this.
 */
let sequenceLedger: { key: string; sequences: Sequence[] } | null = null;
const reportedKept = new Set<string>();

/** The open project's timelines, with the open one's live contents parked in its entry. */
function liveSequences(): Sequence[] {
  const s = useProjectStore.getState();
  return s.sequences.map((seq) => (seq.id === s.activeSequenceId
    ? { ...seq, tracks: s.tracks, clips: s.clips, transitions: s.transitions, dividers: s.dividers }
    : seq));
}

function rememberSequences(filePath: string, sequences: Sequence[]) {
  sequenceLedger = filePath ? { key: normalizeProjectPath(filePath), sequences: [...sequences] } : null;
  reportedKept.clear();
}

/** Put `missing` back into `list`, each after the timeline it followed in `order`. */
function insertInOrder(list: Sequence[], missing: Sequence[], order: string[]): Sequence[] {
  const out = [...list];
  for (const seq of missing) {
    const before = order.slice(0, order.indexOf(seq.id)).reverse().find((id) => out.some((s) => s.id === id));
    out.splice(before ? out.findIndex((s) => s.id === before) + 1 : 0, 0, seq);
  }
  return out;
}

/**
 * Check a save of `filePath` against the timelines its file is known to hold.
 * `kept`: missing without having been deleted, so put back into the save.
 * `deleted`: removed on purpose, which main is told so it lets the save drop them.
 */
export function guardProjectSequences(filePath: string, snap: ProjectSnapshot): {
  snapshot: ProjectSnapshot;
  kept: Sequence[];
  deleted: string[];
} {
  const ledger = sequenceLedger;
  if (!ledger || !filePath || normalizeProjectPath(filePath) !== ledger.key) return { snapshot: snap, kept: [], deleted: [] };
  const list = Array.isArray(snap.sequences) ? snap.sequences : [];
  const present = new Set(list.map((seq) => seq.id));
  const removed = removedSequences();
  const deleted = [...removed].filter((id) => !present.has(id));
  const kept = ledger.sequences.filter((seq) => !present.has(seq.id) && !removed.has(seq.id));
  if (!kept.length) return { snapshot: snap, kept, deleted };
  const order = ledger.sequences.map((seq) => seq.id);
  return { snapshot: { ...snap, sequences: insertInOrder(list, kept, order) }, kept, deleted };
}

/** A timeline went missing from the editor without being deleted: say so, and show it again. */
function restoreKeptSequences(filePath: string, kept: Sequence[]) {
  const key = normalizeProjectPath(filePath);
  const names = kept.filter((seq) => !reportedKept.has(seq.id)).map((seq) => `"${seq.name}"`);
  kept.forEach((seq) => reportedKept.add(seq.id));
  console.error(`[persist] kept ${kept.length} timeline(s) missing from a save of ${filePath}:`, kept.map((seq) => `${seq.id} ${seq.name}`));
  if (normalizeProjectPath((projectPathGetter?.() || '').trim()) === key) {
    const state = useProjectStore.getState();
    const back = kept.filter((seq) => !state.sequences.some((s) => s.id === seq.id));
    if (back.length) useProjectStore.setState({ sequences: insertInOrder(state.sequences, back, sequenceLedger?.sequences.map((seq) => seq.id) || []) });
  }
  if (names.length) {
    toast(`Kept ${names.join(', ')} in the project. ${names.length > 1 ? 'They' : 'It'} went missing from the editor without being deleted, so CueTwin saved ${names.length > 1 ? 'them' : 'it'} instead of dropping ${names.length > 1 ? 'them' : 'it'}.`, 'error');
  }
}

/**
 * Explicit "Save Project" - writes state to a file the user picks.
 *
 * `state` defaults to the live editor, but closing a background tab has to
 * write *that* tab's parked snapshot instead: the store only ever holds the
 * open timeline, so saving the live state there would write the wrong project
 * over the closing one.
 *
 * `replace`: the user chose to overwrite whatever project is at `filePath`
 * (Save As), so main does not hold it to the timelines that file had.
 */
async function writeProjectFile(
  filePath: string,
  state?: ProjectSnapshot,
  { replace = false }: { replace?: boolean } = {},
): Promise<{ ok: boolean; path?: string; error?: string }> {
  const bridge = window.cuetwin;
  if (!bridge?.writeFile) return { ok: false, error: 'Saving a project needs the desktop app.' };
  const guarded = guardProjectSequences(filePath, state ?? snapshot());
  if (guarded.kept.length) restoreKeptSequences(filePath, guarded.kept);
  const json = JSON.stringify(guarded.snapshot, null, 2);
  const base64 = window.btoa(unescape(encodeURIComponent(json)));
  const res = await bridge.writeFile(filePath, base64, { dropSequenceIds: guarded.deleted, replace });
  if (res.ok && sequenceLedger && normalizeProjectPath(filePath) === sequenceLedger.key) {
    rememberSequences(filePath, guarded.snapshot.sequences || []);
  }
  return res.ok
    ? { ok: true, path: res.path || filePath }
    : { ok: false, error: res.error || 'Could not write the project file.' };
}

export async function saveProjectTo(filePath: string): Promise<{ ok: boolean; path?: string; error?: string }> {
  if (!filePath) return { ok: false, error: 'No current project file.' };
  return writeProjectFile(filePath);
}

/** Save a specific snapshot, for a tab that is not the one currently open. */
export async function saveSnapshotTo(
  filePath: string,
  state: ProjectSnapshot,
): Promise<{ ok: boolean; path?: string; error?: string }> {
  if (!filePath) return { ok: false, error: 'That project has never been saved to a file.' };
  return writeProjectFile(filePath, state);
}

export async function saveProjectAs(): Promise<{ ok: boolean; path?: string; error?: string }> {
  const bridge = window.cuetwin;
  if (!bridge?.saveProjectFile || !bridge?.writeFile) {
    return { ok: false, error: 'Saving to a file needs the desktop app.' };
  }
  const path = await bridge.saveProjectFile();
  if (!path) return { ok: false }; // cancelled
  return writeProjectFile(path, undefined, { replace: true });
}

/** Restore the last scene, if there is one worth restoring. */
function isRestorable(saved: ProjectSnapshot | null): saved is ProjectSnapshot {
  return !!saved && (!!saved.assets.length || !!saved.clips.length);
}

export async function restoreProject(): Promise<ProjectSnapshot | null> {
  const candidates = [loadProject()];
  try {
    const backup = await window.cuetwin?.readBackup?.();
    if (backup?.ok && backup.data) {
      const parsed = JSON.parse(backup.data) as ProjectSnapshot;
      if (isProjectSnapshot(parsed)) candidates.push(parsed);
    }
  } catch {
    // Missing or corrupt disk backup must not block startup.
  }
  const saved = candidates
    .filter(isRestorable)
    .sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0))[0];
  if (!saved) return null;
  const openedPath =
    typeof localStorage !== 'undefined' ? localStorage.getItem('cuetwin_opened_path') || '' : '';
  const { snapshot: healedSaved, healed } = healProjectSnapshot(saved);
  const isolated = isolateSnapshotForProject(healedSaved, openedPath);
  useProjectStore.getState().hydrate(isolated);
  if (healed) {
    try {
      localStorage.setItem(PROJECT_KEY, JSON.stringify(isolated));
    } catch {
      /* ignore */
    }
  }
  return isolated;
}

/** Path of the open project file, supplied by App so autosave can update it in place. */
let projectPathGetter: () => string = () => '';
/** Only this path may receive in-place autosave, and only after it was loaded from disk (or newly created). */
let autosaveLockedPath = '';
let lastGuardToastAt = 0;

export function lockAutosaveToPath(filePath: string) {
  autosaveLockedPath = normalizeProjectPath(filePath || '');
  // Called once the project is in the store: those are the timelines its file holds.
  rememberSequences(filePath || '', filePath ? liveSequences() : []);
}

/** True when the editor has changes not yet written to the project file (or never saved). */
let projectDirty = false;
let autosaveTimer: number | undefined;
let autosavePending = false;
let autosaveInFlight: Promise<void> | null = null;
let autosaveGen = 0;

export function setAutosavePathGetter(getter: () => string) {
  projectPathGetter = getter;
}

export function isProjectDirty(): boolean {
  return projectDirty || autosavePending;
}

export function markProjectDirty() {
  projectDirty = true;
}

export function markProjectClean() {
  projectDirty = false;
  autosavePending = false;
  window.clearTimeout(autosaveTimer);
  autosaveTimer = undefined;
}

/** Clear crash-recovery caches so "Don't save" does not resurrect discarded work. */
export function discardUnsavedCaches() {
  clearProject();
  try {
    const s = useProjectStore.getState();
    window.cuetwin?.writeBackup?.(JSON.stringify({
      version: 1,
      savedAt: Date.now(),
      settings: s.settings,
      assets: [],
      mediaFolders: [],
      tracks: s.tracks,
      clips: [],
      transitions: [],
      sequences: [],
      playhead: 0,
      zoom: s.zoom,
      magnet: s.magnet,
      relink: {},
      aiMessages: [],
    }));
  } catch {
    // Best-effort; closing must still proceed.
  }
  lockAutosaveToPath('');
  markProjectClean();
}

function contentChanged(
  state: ReturnType<typeof useProjectStore.getState>,
  prev: ReturnType<typeof useProjectStore.getState>,
): boolean {
  return (
    state.clips !== prev.clips ||
    state.assets !== prev.assets ||
    state.mediaFolders !== prev.mediaFolders ||
    state.settings !== prev.settings ||
    state.tracks !== prev.tracks ||
    state.transitions !== prev.transitions ||
    state.dividers !== prev.dividers ||
    state.sequences !== prev.sequences ||
    state.activeSequenceId !== prev.activeSequenceId ||
    state.magnet !== prev.magnet ||
    state.relink !== prev.relink ||
    state.aiMessages !== prev.aiMessages ||
    state.dismissedMediaPaths !== prev.dismissedMediaPaths ||
    state.dismissedCaptureIds !== prev.dismissedCaptureIds
  );
}

/**
 * Silent persist: localStorage + AppData autosave backup, and when a project
 * path is known, the real project file on disk (same path - never a new copy).
 * No toasts on success.
 */
async function persistAutosaveNow(gen?: number): Promise<void> {
  const myGen = gen ?? autosaveGen;
  // Capture path + state together so a tab switch mid-await cannot write
  // project A\'s media into project B\'s file (or the reverse).
  const filePath = (projectPathGetter?.() || '').trim();
  const state = snapshot();
  autosavePending = false;
  try {
    localStorage.setItem(PROJECT_KEY, JSON.stringify(state));
  } catch {
    // Quota or serialisation failure - losing the autosave must never break the app.
  }
  try {
    window.cuetwin?.writeBackup?.(JSON.stringify(state));
  } catch {
    // Renderer localStorage remains the fallback if disk backup is unavailable.
  }

  if (!filePath || normalizeProjectPath(filePath) !== autosaveLockedPath) {
    // Untitled, or the live editor has not finished loading this path yet.
    // Never write a blank boot state over the last opened project.
    lastFileSave = { ok: false, error: 'This project has no file to save to yet.' };
    return;
  }

  try {
    const res = await saveSnapshotTo(filePath, state);
    lastFileSave = res.ok ? { ok: true } : { ok: false, error: res.error || 'Could not write the project file.' };
    if (
      res.ok &&
      myGen === autosaveGen &&
      filePath === (projectPathGetter?.() || '').trim()
    ) {
      projectDirty = false;
      autosavePending = false;
    } else if (!res.ok && /Refused to overwrite/i.test(res.error || '')) {
      const now = Date.now();
      if (now - lastGuardToastAt > 8000) {
        lastGuardToastAt = now;
        toast(res.error || 'Did not overwrite that project.', 'error');
      }
    }
  } catch (err) {
    // Stay dirty so close dialog can offer another chance.
    lastFileSave = { ok: false, error: err instanceof Error ? err.message : 'Could not write the project file.' };
  }
}

function scheduleAutosave() {
  projectDirty = true;
  autosavePending = true;
  const gen = ++autosaveGen;
  window.clearTimeout(autosaveTimer);
  autosaveTimer = window.setTimeout(() => {
    autosaveInFlight = persistAutosaveNow(gen).finally(() => {
      autosaveInFlight = null;
    });
  }, SAVE_DEBOUNCE_MS);
}

/** Flush any debounced autosave immediately (e.g. before quit). */
export async function flushAutosave(): Promise<void> {
  window.clearTimeout(autosaveTimer);
  autosaveTimer = undefined;
  if (autosaveInFlight) await autosaveInFlight;
  if (autosavePending || projectDirty) {
    const gen = autosaveGen;
    await persistAutosaveNow(gen);
  }
}

let lastFileSave: { ok: boolean; error?: string } = { ok: true };

/**
 * Write what is in the editor to the project file now and say whether it got
 * there. For a caller that reports the save to someone else (automation
 * merging a section it edited in the background): `flushAutosave` alone cannot
 * tell a failed write from a newer edit that arrived while it was writing.
 */
export async function saveProjectNow(): Promise<{ ok: boolean; error?: string }> {
  await flushAutosave();
  return isProjectDirty() ? lastFileSave : { ok: true };
}

/**
 * Autosave on every meaningful change, plus a final write on window close so the
 * last edit before a quit is never the one that gets lost. Silent - no toasts.
 */
export function installAutosave(): () => void {
  const unsubscribe = useProjectStore.subscribe((state, prev) => {
    if (!contentChanged(state, prev)) return;
    scheduleAutosave();
  });

  const onUnload = () => {
    window.clearTimeout(autosaveTimer);
    void persistAutosaveNow();
  };
  window.addEventListener('beforeunload', onUnload);

  return () => {
    window.clearTimeout(autosaveTimer);
    window.removeEventListener('beforeunload', onUnload);
    unsubscribe();
  };
}

const BACKUP_HISTORY_INTERVAL_MS = 5 * 60 * 1000;

/**
 * A restorable history distinct from `installAutosave`'s single-slot crash
 * backup: every 5 minutes, if the project actually changed since the last
 * one, write a new timestamped snapshot the user can browse and roll back to
 * from Settings. Skipping unchanged ticks keeps an idle-but-open project from
 * filling the history with identical copies of nothing new.
 */
export function installBackupHistory(): () => void {
  let lastSerialized: string | null = null;

  const tick = async () => {
    const json = JSON.stringify(snapshot());
    if (json === lastSerialized) return;
    const res = await window.cuetwin?.writeTimestampedBackup?.(json);
    if (res?.ok) lastSerialized = json;
  };

  const interval = window.setInterval(tick, BACKUP_HISTORY_INTERVAL_MS);
  return () => window.clearInterval(interval);
}
