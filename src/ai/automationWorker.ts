import { installExternalControl } from './externalControl';
import { assetPatch, followAssetUrls } from './shadowMerge';
import { useProjectStore } from '../store/projectStore';
import {
  cloneProjectSnapshot,
  getProjectSnapshot,
  isolateSnapshotForProject,
  isProjectSnapshot,
  lockAutosaveToPath,
  normalizeProjectPath,
  saveSnapshotTo,
  setAutosavePathGetter,
} from '../store/persist';
import { OPENED_PROJECT_KEY } from '../media/voiceLibrary';
import type { MediaAsset } from '../types';

/**
 * Boot a hidden background editor (#automation-worker).
 *
 * Main opens one of these per project that an automation client edits while
 * the user has something else in front. It holds exactly that project: loaded
 * from disk, edited through the same tools as the editor, and written back
 * after every command. No UI is mounted, no autosave to the shared crash slot
 * runs, and nothing here ever touches the editor window's state - this window
 * has its own storage partition, seeded by main with the editor's preferences.
 *
 * It also comes in a second shape, for a timeline of the project that IS in
 * front but that the user is not viewing (`init.shadow`). The editor window
 * owns that project's file, so this one never reads or writes it: it is given
 * the project by the editor window, and hands the timeline back to be merged
 * and saved there after every command (see shadowHost.ts).
 */
export async function bootAutomationWorker(): Promise<void> {
  const bridge = (window as any).cuetwin;
  if (!bridge?.automationWorkerInit) return;
  try {
    const init = await bridge.automationWorkerInit();
    if (!init?.ok || typeof init.projectPath !== 'string') throw new Error(init?.error || 'No project was assigned to this background editor.');
    const projectPath: string = init.projectPath;
    try {
      for (const [key, value] of Object.entries(init.storage || {})) {
        if (typeof value === 'string') localStorage.setItem(key, value);
      }
      // Voice takes and anything else that files work "under the open project"
      // read this key; here it must name the background project, never the
      // editor's active tab.
      localStorage.setItem(OPENED_PROJECT_KEY, projectPath);
    } catch {
      // Preferences are a convenience; the project still loads without them.
    }
    setAutosavePathGetter(() => projectPath);

    /** Library import without the editor's toasts or preview proxies (the editor builds those when it opens the project). */
    const importMedia = async (paths: string[]) => {
      const files = await bridge.automationMediaFiles(paths);
      const store = useProjectStore.getState();
      const created = store.importAssets(files, { folderId: null });
      const fps = store.settings.fps;
      for (const asset of created) {
        try {
          const probe = await bridge.probeMedia?.(asset.path);
          if (probe?.ok) {
            const isStill = asset.kind === 'image';
            const dur = !isStill && probe.durationSeconds && probe.durationSeconds > 0.05
              ? Math.max(1, Math.round(probe.durationSeconds * fps))
              : undefined;
            useProjectStore.getState().updateAsset(asset.id, {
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
            const prepared = await bridge.prepareMedia?.(asset.path, { jobId: asset.id });
            if (prepared?.ok && prepared.playableUrl && (prepared.remuxed || prepared.proxied)) {
              useProjectStore.getState().updateAsset(asset.id, { url: prepared.playableUrl });
            }
          }
        } catch {
          // Left unprobed; the editor probes it again when the project opens.
        }
      }
      return { ok: true, assetIds: created.map((asset) => asset.id) };
    };

    const openOnlyOwn = async (target: string, reload: () => Promise<unknown>) => {
      if (normalizeProjectPath(target) !== normalizeProjectPath(projectPath)) {
        throw new Error('This background editor only holds its own project. Name the other project in the request instead.');
      }
      await reload();
    };

    if (init.shadow) {
      await bootSectionEditor(bridge, projectPath, importMedia, openOnlyOwn);
      return;
    }

    const load = async () => {
      const res = await bridge.openRecentProject(projectPath);
      if (!res?.ok) throw new Error(res?.error || 'Could not read the project file.');
      if (!isProjectSnapshot(res.project)) throw new Error('Not a CueTwin project file.');
      useProjectStore.getState().hydrate(isolateSnapshotForProject(cloneProjectSnapshot(res.project), projectPath));
      lockAutosaveToPath(projectPath);
    };
    await load();

    const save = async () => {
      const res = await saveSnapshotTo(projectPath, getProjectSnapshot());
      if (res.ok) bridge.automationWorkerSaved?.(projectPath);
      return res;
    };

    installExternalControl({
      path: () => projectPath,
      ready: () => true,
      busy: () => false,
      activity: () => undefined,
      save,
      open: (target: string) => openOnlyOwn(target, load),
      importMedia,
    }, { background: true, afterMutation: save });
  } catch (error) {
    bridge.automationWorkerFailed?.(error instanceof Error ? error.message : String(error));
  }
}

/** What a client can read about the library through state; a change here makes its context stale. */
function assetListKey(assets: MediaAsset[]): string {
  return assets.map((a) => [a.id, a.name, a.kind, a.path, a.durationFrames, a.width, a.height, a.fps, a.hasAudio, a.probed, a.folderId].join('\u0001')).join('\u0002');
}

/**
 * The hidden editor for one timeline of the project that is open in the
 * editor window. `have` is the fingerprint of that timeline as the editor
 * window last had it: the editor replaces its copy with ours only while its
 * own still matches, so nothing the user does to it meanwhile is overwritten.
 */
async function bootSectionEditor(
  bridge: any,
  projectPath: string,
  importMedia: (paths: string[]) => Promise<unknown>,
  openOnlyOwn: (target: string, reload: () => Promise<unknown>) => Promise<void>,
): Promise<void> {
  let have: string | null = null;
  let sequenceId = '';
  /** The library as the editor window last gave it, to tell what this editor added or changed. */
  let known = new Map<string, MediaAsset>();
  const rememberAssets = () => { known = new Map(useProjectStore.getState().assets.map((asset) => [asset.id, asset])); };
  /**
   * Undo and redo here put back this editor's older copy of the library and of
   * the other timelines along with the section. The section is what was asked
   * for; the rest is taken from the editor window again before the next request.
   */
  let restale = false;

  /** True when what a client reads from state changed. */
  const sync = async (force = false): Promise<boolean> => {
    const res = await bridge.automationSectionSync({ have: force ? null : have, stale: restale });
    if (!res?.ok) throw new Error(res?.error || 'The editor window did not hand over that section.');
    restale = false;
    if (res.fresh) return false;
    if (!isProjectSnapshot(res.snapshot)) throw new Error('The editor window sent no project.');
    const snapshot = isolateSnapshotForProject(cloneProjectSnapshot(res.snapshot), projectPath);
    const store = useProjectStore.getState();
    let observable = true;
    if (res.mode === 'soft' && sequenceId === res.sequenceId && store.activeSequenceId === sequenceId) {
      // The timeline itself is unchanged over there: keep ours, with its undo
      // steps, and take the rest of the project (library, settings, the other
      // timelines) as it is now.
      const settings = { plan: 'free' as const, ...snapshot.settings };
      const assets = Array.isArray(snapshot.assets) ? snapshot.assets : [];
      // Every timeline's entry comes from the editor window, ours included: its
      // name may have changed, and its contents here are the live arrays anyway.
      const sequences = snapshot.sequences || [];
      const listed = (list: { id: string; name: string }[]) => list.map((seq) => `${seq.id}\u0001${seq.name}`).join('\u0002');
      observable = assetListKey(assets) !== assetListKey(store.assets)
        || JSON.stringify(settings) !== JSON.stringify(store.settings)
        || listed(sequences) !== listed(store.sequences);
      // Clips play the file their asset points at; the editor window may have
      // finished a preview proxy for one since.
      const clips = followAssetUrls(store.clips, new Map(assets.map((asset) => [asset.id, asset.url])));
      useProjectStore.setState({
        settings,
        assets,
        mediaFolders: Array.isArray(snapshot.mediaFolders) ? snapshot.mediaFolders : [],
        sequences,
        magnet: snapshot.magnet ?? true,
        relink: snapshot.relink ?? true,
        ...(clips !== store.clips ? { clips } : {}),
      });
    } else {
      useProjectStore.getState().hydrate(snapshot);
      useProjectStore.getState().switchSequence(res.sequenceId);
      if (useProjectStore.getState().activeSequenceId !== res.sequenceId) throw new Error('Unknown sequence.');
      sequenceId = res.sequenceId;
    }
    have = res.baseKey;
    rememberAssets();
    return observable;
  };
  await sync(true);

  /** Hand the timeline, and the media this editor made or re-measured, to the editor window. */
  const merge = async (label: string) => {
    const s = useProjectStore.getState();
    if (s.activeSequenceId !== sequenceId) throw new Error('This hidden editor left its section; read state again.');
    const assets: MediaAsset[] = [];
    const assetPatches: Record<string, Partial<MediaAsset>> = {};
    // An undo brings back this editor's older copies of library entries; those
    // are not changes it made, and must not travel back as if they were.
    const stepping = running === 'undo' || running === 'redo';
    for (const asset of s.assets) {
      const before = known.get(asset.id);
      if (!before) assets.push(asset);
      else if (before !== asset && !stepping) {
        const patch = assetPatch(before, asset);
        if (patch) assetPatches[asset.id] = patch;
      }
    }
    const res = await bridge.automationSectionMerge({
      baseKey: have,
      label,
      content: { tracks: s.tracks, clips: s.clips, transitions: s.transitions, dividers: s.dividers },
      assets,
      assetPatches,
    });
    if (res?.ok) {
      have = res.baseKey;
      rememberAssets();
      if (running === 'undo' || running === 'redo') restale = true;
      return res.saved === false ? { ok: false, error: res.saveError || 'Could not save the project.' } : { ok: true };
    }
    // Refused: the editor window's copy of the section is the one that counts.
    // Take it, so the next state read shows what is really there.
    const reason = res?.error || 'The editor window did not accept the change.';
    if (!res?.gone) await sync(true).catch(() => undefined);
    throw new Error(reason);
  };

  let running = '';
  installExternalControl({
    path: () => projectPath,
    ready: () => true,
    busy: () => false,
    activity: () => undefined,
    // Only the editor window writes the file.
    save: async () => bridge.automationSectionSave(),
    open: (target: string) => openOnlyOwn(target, () => sync(true)),
    importMedia,
  }, {
    background: true,
    afterMutation: () => merge(`External AI: ${running.replaceAll('_', ' ') || 'edit'}`),
    section: {
      refresh: () => sync(false),
      begin: async (id, name) => {
        running = name;
        const res = await bridge.automationSectionBegin({ id, name });
        if (!res?.ok) throw new Error(res?.error || 'The editor window took that section back. Read state again.');
      },
    },
    methods: {
      /** Main retargets this editor at another timeline of the same project. */
      shadowReload: async () => { await sync(true); return { ok: true, sequenceId }; },
    },
  });
}
