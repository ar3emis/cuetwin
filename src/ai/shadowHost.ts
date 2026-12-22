import {
  mapParkedSequenceHistory,
  pushParkedSequenceHistory,
  useProjectStore,
  type ProjectSnapshot,
} from '../store/projectStore';
import { normalizeProjectPath } from '../store/projectScope';
import {
  applySectionContent,
  assetsToAdd,
  contentOf,
  followAssetUrls,
  patchAssets,
  rebaseHistoryEntry,
  rootSequenceOf,
  sequenceContentKey,
  type ProjectView,
  type SequenceContent,
} from './shadowMerge';
import type { MediaAsset, Sequence } from '../types';

/**
 * The editor window's side of headless section editing.
 *
 * An automation client that wants a timeline of the OPEN project other than
 * the one on screen gets a hidden editor for it (main: automationWorkers.cjs,
 * "shadow"). That editor never writes the project file - this window stays the
 * only writer. It is given a copy of the project from here, runs the client's
 * tools on its own copy of the section, and after every command that changed
 * something hands the section (and any media it made) back to be merged here:
 *
 *   sync    hidden editor asks for the project, or whether its copy is current
 *   begin   a changing command is about to run on the section
 *   merge   replace the section, resize its holders, save through this window
 *   end     that command is over
 *
 * What the user is looking at is never switched, selected, scrolled or locked
 * by any of it, and their undo history keeps its steps: the merge is recorded
 * on the section's own undo stack, and the other stacks are brought up to date
 * so an undo elsewhere cannot roll the section back.
 *
 * A merge is refused when the section here no longer holds what the hidden
 * editor started from (the user undid, deleted or re-timed it meanwhile): the
 * user's version stays, the client is told to read state again.
 */

type State = ReturnType<typeof useProjectStore.getState>;
type Store = Pick<typeof useProjectStore, 'getState' | 'setState' | 'subscribe'>;

export interface SectionHostDeps {
  /** Path of the project in the editor ('' while it has no file). */
  path: () => string;
  /** Write the project through the editor's own save. */
  save: () => Promise<{ ok: boolean; error?: string }>;
  notify: (message: string) => void;
  /** Ask main to let the hidden editor finish its command and close it. */
  release: (projectPath: string) => Promise<unknown>;
  /** Media the hidden editor made has joined the library (build its preview copies). */
  onAssetsAdded?: (assets: MediaAsset[]) => void;
  /** Resolves once no mouse gesture is in progress. Defaults to watching the pointer. */
  settle?: () => Promise<void>;
}

type ContentRefs = Pick<SequenceContent, 'tracks' | 'clips' | 'transitions' | 'dividers'>;

/** What the hidden editor was last given, by identity, to tell when its copy has gone stale. */
interface Mirror {
  assets: State['assets'];
  mediaFolders: State['mediaFolders'];
  settings: State['settings'];
  magnet: boolean;
  relink: boolean;
  /** Ids, names and nesting of every timeline. */
  meta: string;
  /** Contents of the sections nested inside the held one - all it needs of the others. */
  nested: Map<string, ContentRefs>;
}

interface Session {
  projectKey: string;
  projectPath: string;
  sequenceId: string;
  mirror: Mirror;
  busy: { id: string; name: string } | null;
  releasing: Promise<void> | null;
}

const GESTURE_WAIT_MS = 8000;
/** Matches no timeline: a history rebase that only carries media. */
const NO_SEQUENCE = '\u0000none';

function viewOf(state: State): ProjectView {
  return {
    sequences: state.sequences,
    activeSequenceId: state.activeSequenceId,
    tracks: state.tracks,
    clips: state.clips,
    transitions: state.transitions,
    dividers: state.dividers,
  };
}

function sequenceMeta(sequences: Sequence[]): string {
  return sequences.map((s) => [s.id, s.name, s.role || '', s.parentSequenceId || ''].join('\u0001')).join('\u0002');
}

/** Sections reachable from a timeline through its compound clips. */
function nestedIn(state: State, sequenceId: string): string[] {
  const view = viewOf(state);
  const found: string[] = [];
  const queue = [sequenceId];
  while (queue.length && found.length < 64) {
    const clips = contentOf(view, queue.shift()!)?.clips || [];
    for (const clip of clips) {
      if (clip.kind !== 'compound' || !clip.sequenceId) continue;
      if (clip.sequenceId === sequenceId || found.includes(clip.sequenceId)) continue;
      found.push(clip.sequenceId);
      queue.push(clip.sequenceId);
    }
  }
  return found;
}

function captureMirror(state: State, sequenceId: string): Mirror {
  const view = viewOf(state);
  const nested = new Map<string, ContentRefs>();
  for (const id of nestedIn(state, sequenceId)) {
    const content = contentOf(view, id);
    if (content) nested.set(id, content);
  }
  return {
    assets: state.assets,
    mediaFolders: state.mediaFolders,
    settings: state.settings,
    magnet: state.magnet,
    relink: state.relink,
    meta: sequenceMeta(state.sequences),
    nested,
  };
}

function mirrorStale(mirror: Mirror, state: State, sequenceId: string): boolean {
  if (mirror.assets !== state.assets || mirror.mediaFolders !== state.mediaFolders || mirror.settings !== state.settings) return true;
  if (mirror.magnet !== state.magnet || mirror.relink !== state.relink) return true;
  if (mirror.meta !== sequenceMeta(state.sequences)) return true;
  const view = viewOf(state);
  const nested = nestedIn(state, sequenceId);
  if (nested.length !== mirror.nested.size) return true;
  for (const id of nested) {
    const then = mirror.nested.get(id);
    const now = contentOf(view, id);
    if (!then || !now) return true;
    if (then.tracks !== now.tracks || then.clips !== now.clips || then.transitions !== now.transitions || then.dividers !== now.dividers) return true;
  }
  return false;
}

/**
 * The project as the hidden editor needs it: everything but the thumbnails and
 * the chat, which are most of a project's bytes and of no use without a UI.
 */
function leanSnapshot(state: State): ProjectSnapshot {
  const active = state.activeSequenceId;
  return {
    version: 1,
    savedAt: Date.now(),
    settings: state.settings,
    assets: state.assets.map((asset) => (asset.thumbnailUrl ? { ...asset, thumbnailUrl: undefined } : asset)),
    mediaFolders: state.mediaFolders,
    tracks: state.tracks,
    clips: state.clips,
    transitions: state.transitions,
    dividers: state.dividers,
    sequences: state.sequences.map((seq) => (seq.id === active
      ? { ...seq, tracks: state.tracks, clips: state.clips, transitions: state.transitions, dividers: state.dividers }
      : seq)),
    activeSequenceId: active,
    playhead: state.playhead,
    zoom: state.zoom,
    magnet: state.magnet,
    relink: state.relink,
    aiMessages: [],
    dismissedMediaPaths: state.dismissedMediaPaths,
    dismissedCaptureIds: state.dismissedCaptureIds,
  };
}

export function createSectionHost(deps: SectionHostDeps, store: Store = useProjectStore) {
  let session: Session | null = null;
  /** A click on the held section's tab that is waiting for the running command. */
  let pendingOpen: { id: string; fromClipId?: string; projectPath: string } | null = null;
  let keyCache: { refs: ContentRefs; fps: number; key: string } | null = null;

  const keyOf = (content: SequenceContent, fps: number): string => {
    const c = keyCache;
    if (c && c.fps === fps && c.refs.tracks === content.tracks && c.refs.clips === content.clips
      && c.refs.transitions === content.transitions && c.refs.dividers === content.dividers) return c.key;
    const key = sequenceContentKey(content, fps);
    keyCache = { refs: { tracks: content.tracks, clips: content.clips, transitions: content.transitions, dividers: content.dividers }, fps, key };
    return key;
  };

  const gone = (error: string, extra: Record<string, unknown> = {}) => ({ ok: false as const, gone: true as const, error, ...extra });
  const sameProject = (projectPath: unknown) => {
    const open = deps.path();
    return !!open && typeof projectPath === 'string' && normalizeProjectPath(open) === normalizeProjectPath(projectPath);
  };

  /** Why this window cannot (or can no longer) lend out a timeline; null when it can. */
  const refusal = (state: State, projectPath: unknown, sequenceId: unknown) => {
    if (!sameProject(projectPath)) return gone('That project is no longer the one open in the editor. Read state again.');
    if (typeof sequenceId !== 'string' || !state.sequences.some((s) => s.id === sequenceId)) return gone('Unknown sequence.', { missing: true });
    if (sequenceId === state.activeSequenceId) return gone('That sequence is open in the editor now. Read state again.', { visible: true });
    return null;
  };

  // ---- pointer gestures: never swap clips under a drag or a trim ----------
  let pointerDown = false;
  const onDown = () => { pointerDown = true; };
  const onUp = () => { pointerDown = false; };
  const hasWindow = typeof window !== 'undefined' && typeof window.addEventListener === 'function';
  if (hasWindow) {
    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('pointercancel', onUp, true);
    window.addEventListener('blur', onUp);
  }
  const settle = deps.settle || (() => new Promise<void>((resolve) => {
    if (!pointerDown) return resolve();
    const started = Date.now();
    const poll = () => {
      // One more turn after the button comes up, so the gesture's own handler has finished.
      if (!pointerDown) return void setTimeout(resolve, 0);
      if (Date.now() - started >= GESTURE_WAIT_MS) {
        // Held for longer than a command should wait: end the drag preview so
        // the swap cannot be undone by the gesture's stale starting point.
        try { store.getState().clearTimelineDragPreview(); } catch { /* nothing in flight */ }
        return resolve();
      }
      setTimeout(poll, 50);
    };
    poll();
  }));

  // ---- handing the section back --------------------------------------------
  const releaseSession = (): Promise<void> => {
    const s = session;
    if (!s) return Promise.resolve();
    if (!s.releasing) {
      s.releasing = Promise.resolve()
        .then(() => deps.release(s.projectPath))
        .catch(() => undefined)
        .then(() => { if (session === s) session = null; });
    }
    return s.releasing;
  };

  const unsubscribe = store.subscribe((state, prev) => {
    const s = session;
    if (!s || s.releasing) return;
    if (state.activeSequenceId === prev.activeSequenceId && state.sequences === prev.sequences) return;
    // The user opened the held timeline some other way (deleting the section
    // they were in lands on its parent), it was deleted, or the tab changed:
    // the hidden editor finishes what it is doing and goes away.
    if (state.activeSequenceId === s.sequenceId
      || !state.sequences.some((seq) => seq.id === s.sequenceId)
      || !sameProject(s.projectPath)) void releaseSession();
  });

  const methods = {
    /** The hidden editor asks for the project, or whether the copy it has is still current. */
    shadowSync(body: { projectPath?: string; sequenceId?: string; have?: string | null; stale?: boolean }) {
      const state = store.getState();
      const no = refusal(state, body.projectPath, body.sequenceId);
      if (no) return no;
      const sequenceId = body.sequenceId as string;
      const projectPath = deps.path();
      if (session?.releasing) return gone('The editor is taking that section back. Read state again.');
      const key = keyOf(contentOf(viewOf(state), sequenceId)!, state.settings.fps);
      const same = !!session && session.sequenceId === sequenceId && session.projectKey === normalizeProjectPath(projectPath);
      if (same && !body.stale && body.have === key && !mirrorStale(session!.mirror, state, sequenceId)) return { ok: true as const, fresh: true as const, baseKey: key };
      session = {
        projectKey: normalizeProjectPath(projectPath),
        projectPath,
        sequenceId,
        mirror: captureMirror(state, sequenceId),
        busy: same ? session!.busy : null,
        releasing: null,
      };
      return {
        ok: true as const,
        // Same section contents as the hidden editor already has: only the rest
        // of the project moved on, so it keeps its own work and undo steps.
        mode: body.have === key ? 'soft' as const : 'hard' as const,
        sequenceId,
        baseKey: key,
        snapshot: leanSnapshot(state),
      };
    },

    /** A command that may change the section is about to run in the hidden editor. */
    shadowBegin(body: { projectPath?: string; sequenceId?: string; id?: string; name?: string }) {
      const state = store.getState();
      const no = refusal(state, body.projectPath, body.sequenceId);
      if (no) return no;
      if (!session || session.releasing || session.sequenceId !== body.sequenceId) return gone('The editor is taking that section back. Read state again.');
      session.busy = { id: String(body.id || ''), name: String(body.name || 'edit') };
      return { ok: true as const };
    },

    shadowEnd(body: { id?: string }) {
      const s = session;
      if (s?.busy && (!body?.id || s.busy.id === body.id)) s.busy = null;
      // A take the editor placed in the section itself while the command ran
      // (cloud voice does that) changes its length without a merge: make sure
      // the holders on its parents still match before anyone looks.
      if (s && sameProject(s.projectPath)) {
        const state = store.getState();
        const content = contentOf(viewOf(state), s.sequenceId);
        if (content) {
          const next = applySectionContent(viewOf(state), s.sequenceId, content);
          if (next.sequences !== state.sequences || next.clips !== state.clips) {
            store.setState({ sequences: next.sequences, clips: next.clips, transitions: next.transitions });
          }
        }
      }
      return { ok: true as const };
    },

    /** Main closed the hidden editor (idle, crashed, or the client went back to the visible timeline). */
    shadowClosed(body: { projectPath?: string }) {
      if (session && (!body?.projectPath || normalizeProjectPath(body.projectPath) === session.projectKey)) session = null;
      return { ok: true as const };
    },

    /** Merge what a command did to the section, then save. */
    async shadowMerge(body: {
      projectPath?: string; sequenceId?: string; baseKey?: string; label?: string;
      content?: SequenceContent; assets?: MediaAsset[]; assetPatches?: Record<string, Partial<MediaAsset>>;
    }) {
      await settle();
      const state = store.getState();
      if (!sameProject(body.projectPath)) return gone('That project is no longer the one open in the editor, so the change was not applied. Read state again.');
      const sequenceId = String(body.sequenceId || '');
      const content = body.content;
      const current = contentOf(viewOf(state), sequenceId);
      if (!current || !state.sequences.some((s) => s.id === sequenceId)) return gone('That section was deleted in the editor, so the change was not applied. Read state again.', { missing: true });
      if (!content || !Array.isArray(content.clips) || !Array.isArray(content.tracks)) return { ok: false as const, error: 'The hidden editor sent no timeline to merge.' };
      const patches = body.assetPatches || {};
      const fresh = assetsToAdd(state.assets, body.assets || []);
      let assets = patchAssets(state.assets, patches);
      if (fresh.length) assets = [...assets, ...fresh];
      const visible = sequenceId === state.activeSequenceId;
      const label = body.label || 'External AI edit';
      // Clips play the file their asset points at now. The hidden editor may
      // still carry the address from before this window finished a preview
      // proxy; and where it re-pointed an asset itself, every timeline follows.
      const urlOf = new Map(assets.map((asset) => [asset.id, asset.url]));
      const before = new Map(state.assets.map((asset) => [asset.id, asset.url]));
      const repointed = new Set(Object.keys(patches).filter((id) => before.has(id) && urlOf.get(id) !== before.get(id)));
      let base = viewOf(state);
      if (repointed.size) {
        base = {
          ...base,
          clips: followAssetUrls(base.clips, urlOf, repointed),
          sequences: base.sequences.map((seq) => {
            const clips = followAssetUrls(seq.clips || [], urlOf, repointed);
            return clips === (seq.clips || []) ? seq : { ...seq, clips };
          }),
        };
      }

      if (keyOf(current, state.settings.fps) !== body.baseKey) {
        // The user's version of the section stays. Media the command made is
        // still theirs to keep: a generated take is not thrown away with it.
        if (assets !== state.assets) {
          // No timeline is touched; every undo stack just learns about the media.
          const keep = (entry: Parameters<typeof rebaseHistoryEntry>[0]) => rebaseHistoryEntry(entry, '', NO_SEQUENCE, current, fresh, patches);
          mapParkedSequenceHistory(keep);
          store.setState({
            assets,
            past: state.past.map(keep),
            future: state.future.map(keep),
            ...(base.clips !== state.clips ? { clips: base.clips } : {}),
            ...(base.sequences !== state.sequences ? { sequences: base.sequences } : {}),
          });
          if (fresh.length) deps.onAssetsAdded?.(fresh);
        }
        return {
          ok: false as const,
          conflict: true as const,
          error: `That section was changed in the editor while the command ran, so its timeline changes were not applied${fresh.length ? ' (the media it made is in the library)' : ''}. Read state and repeat the edit.`,
        };
      }

      const incoming: SequenceContent = {
        tracks: content.tracks,
        clips: followAssetUrls(content.clips, urlOf),
        transitions: content.transitions || [],
        dividers: content.dividers || [],
      };
      // A command that only added to the library (an import) leaves the
      // timeline as it was: nothing to replace, and no undo step for it.
      const unchanged = sequenceContentKey(incoming, state.settings.fps) === body.baseKey;
      const next = unchanged ? base : applySectionContent(base, sequenceId, incoming);
      const merged = contentOf(next, sequenceId)!;
      const stale = session ? mirrorStale(session.mirror, state, sequenceId) : true;
      const rebase = (ownerId: string) => (entry: Parameters<typeof rebaseHistoryEntry>[0]) =>
        rebaseHistoryEntry(entry, ownerId, unchanged ? NO_SEQUENCE : sequenceId, merged, fresh, patches);

      if (unchanged) {
        // Nothing to undo on the timeline; the stacks only learn about the media.
      } else if (visible) {
        // The user is on this timeline (they got here while the command ran):
        // an ordinary undo step on the stack they are looking at.
        state.commit(label);
      } else {
        const parked = state.sequences.find((s) => s.id === sequenceId)!;
        pushParkedSequenceHistory(sequenceId, {
          label,
          tracks: current.tracks,
          clips: current.clips,
          transitions: current.transitions,
          dividers: current.dividers,
          assets: state.assets,
          mediaFolders: state.mediaFolders,
          selectedClipId: null,
          playhead: parked.view?.playhead ?? 0,
        });
      }
      mapParkedSequenceHistory((entry, ownerId) => rebase(unchanged ? '' : ownerId)(entry));
      const live = store.getState();
      const patch: Partial<State> = {};
      if (!visible || unchanged) {
        patch.past = live.past.map(rebase(unchanged ? '' : state.activeSequenceId));
        patch.future = live.future.map(rebase(unchanged ? '' : state.activeSequenceId));
      }
      if (next.sequences !== state.sequences) patch.sequences = next.sequences;
      if (assets !== state.assets) patch.assets = assets;
      if (next.clips !== state.clips) patch.clips = next.clips;
      if (next.tracks !== state.tracks) patch.tracks = next.tracks;
      if (next.transitions !== state.transitions) patch.transitions = next.transitions;
      if (next.dividers !== state.dividers) patch.dividers = next.dividers;
      if (visible) {
        // Clips the command removed cannot stay selected.
        const ids = new Set(next.clips.map((c) => c.id));
        if (live.selectedClipId && !ids.has(live.selectedClipId)) patch.selectedClipId = null;
        if (live.selectedClipIds.some((id) => !ids.has(id))) patch.selectedClipIds = live.selectedClipIds.filter((id) => ids.has(id));
      }
      store.setState(patch);
      if (fresh.length) deps.onAssetsAdded?.(fresh);

      const after = store.getState();
      // Our own merge is not news to the hidden editor; anything the user
      // changed before it still is.
      if (session && session.sequenceId === sequenceId && !stale) session.mirror = captureMirror(after, sequenceId);
      const baseKey = keyOf(contentOf(viewOf(after), sequenceId)!, after.settings.fps);
      const saved = await deps.save().catch((error) => ({ ok: false, error: error instanceof Error ? error.message : String(error) }));
      return { ok: true as const, baseKey, saved: saved.ok, saveError: saved.ok ? undefined : (saved.error || 'Could not save the project.'), added: fresh.length };
    },

    /** create_section for the open project: add it without opening it. */
    async shadowCreateSection(body: { projectPath?: string; name?: string; anchorSequenceId?: string }) {
      if (!sameProject(body.projectPath)) return gone('That project is no longer the one open in the editor. Read state again.');
      const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : undefined;
      // Under the top timeline of where the CLIENT is working. A project can
      // hold several, and the user may be viewing another one.
      const state = store.getState();
      const anchor = typeof body.anchorSequenceId === 'string' && state.sequences.some((s) => s.id === body.anchorSequenceId)
        ? body.anchorSequenceId
        : state.activeSequenceId;
      const id = state.createEmptySection(name, { open: false, mainId: rootSequenceOf(viewOf(state), anchor) });
      if (!id) return { ok: false as const, error: 'Could not create a section: no Main timeline was found for the active sequence.' };
      const made = store.getState().sequences.find((s) => s.id === id);
      await deps.save().catch(() => undefined);
      return { ok: true as const, id, name: made?.name || name || '' };
    },

    /** rename_sequence for the open project: a name is the same in every editor. */
    shadowRenameSequence(body: { projectPath?: string; id?: string; name?: string }) {
      if (!sameProject(body.projectPath)) return gone('That project is no longer the one open in the editor. Read state again.');
      const state = store.getState();
      if (typeof body.id !== 'string' || !state.sequences.some((s) => s.id === body.id)) return { ok: false as const, error: 'Unknown sequence.' };
      const name = String(body.name ?? '').trim();
      if (!name) return { ok: false as const, error: 'name must not be blank.' };
      state.renameSequence(body.id, name);
      return { ok: true as const, id: body.id, name };
    },

    /** save_project from the hidden editor: only this window writes the file. */
    async shadowSave(body: { projectPath?: string }) {
      if (!sameProject(body.projectPath)) return gone('That project is no longer the one open in the editor. Read state again.');
      return deps.save();
    },
  };

  return {
    methods,
    /** The timeline a hidden editor currently holds, and whether a command is running on it. */
    held: () => (session && !session.releasing ? { sequenceId: session.sequenceId, busy: !!session.busy } : null),
    /**
     * The user asked to open a timeline. If a headless command is running on
     * it right now, wait for that command to finish and merge, then open - so
     * neither side's work is lost. Otherwise open at once.
     */
    open(id: string, fromClipId?: string) {
      const s = session;
      if (!s || s.sequenceId !== id || !s.busy || id === store.getState().activeSequenceId) {
        pendingOpen = null;
        store.getState().switchSequence(id, fromClipId);
        return;
      }
      if (pendingOpen?.id === id) return;
      pendingOpen = { id, fromClipId, projectPath: s.projectPath };
      const name = store.getState().sequences.find((seq) => seq.id === id)?.name || 'that section';
      deps.notify(`External AI is finishing an edit in **${name}**. It opens when that step is done.`);
      void releaseSession().then(() => {
        const want = pendingOpen;
        if (!want || want.id !== id) return;
        pendingOpen = null;
        // Still the same project in the editor: ids such as the root timeline's repeat across projects.
        const state = store.getState();
        if (sameProject(want.projectPath) && state.sequences.some((seq) => seq.id === id)) state.switchSequence(id, want.fromClipId);
      });
    },
    /**
     * The project is leaving the editor (another tab, closing it). Let the
     * hidden editor finish and close; resolves once its last merge is in this
     * window. Says why when a command in flight makes that take a moment.
     */
    release(): Promise<void> {
      const s = session;
      if (s?.busy && !s.releasing) {
        const name = store.getState().sequences.find((seq) => seq.id === s.sequenceId)?.name || 'a section';
        deps.notify(`Finishing an external AI edit in **${name}** first...`);
      }
      return releaseSession();
    },
    dispose() {
      unsubscribe();
      session = null;
      pendingOpen = null;
      if (hasWindow) {
        window.removeEventListener('pointerdown', onDown, true);
        window.removeEventListener('pointerup', onUp, true);
        window.removeEventListener('pointercancel', onUp, true);
        window.removeEventListener('blur', onUp);
      }
    },
  };
}

export type SectionHost = ReturnType<typeof createSectionHost>;

let installed: SectionHost | null = null;

/** The editor window's host; one per window. Returns it with a dispose that also uninstalls. */
export function installSectionHost(deps: SectionHostDeps): SectionHost {
  const host = createSectionHost(deps);
  installed = host;
  return { ...host, dispose: () => { host.dispose(); if (installed === host) installed = null; } };
}

/** Open a timeline because the user asked to (tab click, double-click on a section clip). */
export function openSequence(id: string, fromClipId?: string) {
  if (installed) installed.open(id, fromClipId);
  else useProjectStore.getState().switchSequence(id, fromClipId);
}

/**
 * Before the open project leaves the editor (another tab, another project):
 * let a hidden section editor finish its command and merge it here first.
 */
export function releaseSectionEditor(): Promise<void> {
  return installed ? installed.release() : Promise.resolve();
}
