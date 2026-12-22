import { AGENT_TOOLS, executeTool, takePendingFrames, takePendingScriptProposal, bindScriptRun } from './tools';
import { timelineExportPayload } from '../media/timelineExport';
import { exportTransitionsForRender } from '../edit/exportTransitions';
import { useProjectStore, applyTrackFlags, flattenCompounds } from '../store/projectStore';
import { isProjectDirty } from '../store/persist';
import { pictureEditTool, replacePictureRange } from './pictureEdit';
import { validate } from './toolArgs';
import { getTemplates, instantiateTemplate, loadTemplates, saveTemplate, templateFromClips } from '../templates/templateStore';
import type { CardItem, CardPreset, TimelineClip, TransformKeyframe } from '../types';

const readTools = new Set(['get_project_status', 'list_media', 'inspect_timeline', 'view_timeline', 'list_voices', 'list_edit_styles', 'capture_preview', 'get_preview_status', 'list_templates', 'export_jobs']);
const CARD_ITEM_SCHEMA = { type: 'object', properties: { icon: { type: 'string' }, label: { type: 'string' }, value: { type: 'string' } }, additionalProperties: false };
const CLIP_PROPS_SCHEMA = { type: 'object', properties: {
  name: { type: 'string' }, text: { type: 'string' }, subtitle: { type: 'string' }, eyebrow: { type: 'string' },
  preset: { type: 'string', enum: ['endcard', 'linkcard', 'ctacard', 'lowerthird', 'none'] },
  items: { type: 'array', maxItems: 24, items: CARD_ITEM_SCHEMA },
  accent_color: { type: 'string' }, color: { type: 'string' }, card_position: { type: 'string', enum: ['left', 'center', 'right'] },
  title_style: { type: 'string', enum: ['plain', 'feature', 'hero'] }, text_motion: { type: 'string', enum: ['rise', 'slide', 'scale', 'none'] },
  font_size: { type: 'number', minimum: 8, maximum: 600 }, animation_frames: { type: 'integer', minimum: 1, maximum: 240 },
  start_seconds: { type: 'number', minimum: 0 }, duration_seconds: { type: 'number', minimum: 0.05 },
}, additionalProperties: false };
const extra = [
  { name: 'get_preview_status', description: 'Read current preview decoder times and errors without changing playback.', parameters: { type: 'object', properties: {} } },
  pictureEditTool,
  { name: 'export_timeline', description: 'Export video/audio, still images, text/image overlays and supported picture transitions to a new absolute .mp4 path. Existing renderer and license checks apply. Unsupported transition arrangements are rejected explicitly. Never overwrites files.', parameters: { type: 'object', properties: { path: { type: 'string' }, quality: { type: 'integer', minimum: 1, maximum: 100 } }, required: ['path'] } },
  { name: 'capture_preview', description: 'Capture only CueTwin\'s current rendered app window to a PNG file. Does not capture the desktop or move focus.', parameters: { type: 'object', properties: {} } },
  { name: 'save_project', description: 'Save the active project to its existing path.', parameters: { type: 'object', properties: {} } },
  { name: 'open_project', description: 'Access a saved project by absolute path in a background editor without switching the user\'s tab. Use the returned context and project on subsequent calls.', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
  { name: 'switch_sequence', description: 'Activate a sequence by ID.', parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
  { name: 'create_section', description: 'Create a new empty Section under Main and open it - the same action as the + button on the section bar. Returns the new sequence id and name. Pass a name to override the default "Section N".', parameters: { type: 'object', properties: { name: { type: 'string' } }, additionalProperties: false } },
  { name: 'merge_sections', description: 'Merge neighbouring Sections of the visible timeline into one new Section, in the order given. Each section is unwrapped into the parent timeline (as delete_section does) and everything it held is regrouped under one compound with the given name. Returns {id, name, mergedIds, clipCount}.', parameters: { type: 'object', properties: { ids: { type: 'array', items: { type: 'string' }, minItems: 2 }, name: { type: 'string' } }, required: ['ids', 'name'], additionalProperties: false } },
  { name: 'delete_timeline', description: 'Delete a separate root timeline (a tab that is not a Section) that no compound clip uses. Refuses the open timeline, the last timeline, and anything still referenced. Undo brings it back. Returns {ok, id, name}.', parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false } },
  { name: 'delete_section', description: 'Delete a Section by id. Unwraps every compound that referenced it into the parent timeline (same as right-click Delete on a section tab). Cannot delete Main. Returns {ok, id}.', parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false } },
  { name: 'rename_sequence', description: 'Rename a timeline or section by ID.', parameters: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' } }, required: ['id', 'name'], additionalProperties: false } },
  { name: 'place_clips', description: 'Move clips to exact timeline positions, optionally onto another track of the same kind. Exact placement, no magnet snapping, other clips are not moved. Use this to lay narration takes at planned times on one audio track.', parameters: { type: 'object', properties: { clips: { type: 'array', minItems: 1, maxItems: 200, items: { type: 'object', properties: { clip_id: { type: 'string' }, start_seconds: { type: 'number', minimum: 0 }, track_id: { type: 'string' } }, required: ['clip_id', 'start_seconds'], additionalProperties: false } } }, required: ['clips'], additionalProperties: false } },
  { name: 'frame_clip', description: 'Punch in on part of a video/image clip. Give crop as fractions of the source picture (x, y, width, height in 0-1) and that rectangle fills the frame; or set scale / pos_x / pos_y directly (pos as a fraction of the canvas, same as the Properties panel). Add crop_end to move from crop to crop_end over the clip (push-in/pan keyframes); framing without crop_end clears earlier motion keys. reset:true clears the framing. The result stays editable in Properties.', parameters: { type: 'object', properties: { clip_id: { type: 'string' }, crop: { type: 'object', properties: { x: { type: 'number', minimum: 0, maximum: 1 }, y: { type: 'number', minimum: 0, maximum: 1 }, width: { type: 'number', minimum: 0.02, maximum: 1 }, height: { type: 'number', minimum: 0.02, maximum: 1 } }, required: ['x', 'y', 'width', 'height'], additionalProperties: false }, scale: { type: 'number', minimum: 0.05, maximum: 12 }, pos_x: { type: 'number', minimum: -4, maximum: 4 }, pos_y: { type: 'number', minimum: -4, maximum: 4 }, reset: { type: 'boolean' }, crop_end: { type: 'object', description: 'Optional second rectangle (same form as crop): the framing eases from crop at the first frame to crop_end at the last - a slow push-in or pan.', properties: { x: { type: 'number', minimum: 0, maximum: 1 }, y: { type: 'number', minimum: 0, maximum: 1 }, width: { type: 'number', minimum: 0.02, maximum: 1 }, height: { type: 'number', minimum: 0.02, maximum: 1 } }, required: ['x', 'y', 'width', 'height'], additionalProperties: false }, ease: { type: 'string', enum: ['linear', 'in', 'out', 'in-out'], description: 'Easing for crop_end motion. Default in-out.' } }, required: ['clip_id'], additionalProperties: false } },
  { name: 'arrange_clips', description: 'Lay the given clips end to end, in the order given, starting at start_seconds, each keeping its own track and duration. This is how you order sections on Main (e.g. put a Trailer before Section 1): pass every compound clip in the order you want. Exact placement, no magnet snapping.', parameters: { type: 'object', properties: { clip_ids: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 200 }, start_seconds: { type: 'number', minimum: 0 } }, required: ['clip_ids'], additionalProperties: false } },
  { name: 'import_media', description: 'Import existing local media paths into the active project library and analyse them.', parameters: { type: 'object', properties: { paths: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 100 } }, required: ['paths'] } },
  { name: 'list_templates', description: 'List the reusable title/card templates (built-ins plus the user\'s own) with ids, names and lengths. Templates are shared by every project.', parameters: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'add_template', description: 'Drop a template (see list_templates) onto the text track of the open sequence at start_seconds (default: the playhead). Creates T1 when the sequence has no text track. Returns the placed clip ids; edit them with set_clip_props.', parameters: { type: 'object', properties: { template_id: { type: 'string' }, start_seconds: { type: 'number', minimum: 0 }, track_id: { type: 'string' } }, required: ['template_id'], additionalProperties: false } },
  { name: 'save_template', description: 'Save the given title/card clips of the open sequence as a reusable template under a name. Returns the template id.', parameters: { type: 'object', properties: { name: { type: 'string' }, clip_ids: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 50 } }, required: ['name', 'clip_ids'], additionalProperties: false } },
  { name: 'set_clip_props', description: 'Edit a title/card clip in place: text, subtitle, eyebrow, preset (endcard/linkcard/ctacard/lowerthird/none), items (rows of icon/label/value), accent_color, card_position, title_style, text_motion, font_size, animation_frames, start_seconds, duration_seconds, name. Only name/start/duration apply to other clip kinds.', parameters: { type: 'object', properties: { clip_id: { type: 'string' }, props: CLIP_PROPS_SCHEMA }, required: ['clip_id', 'props'], additionalProperties: false } },
  { name: 'relink_clip', description: 'Point an audio/video clip at another library asset (e.g. a re-rendered take) without moving it on the timeline. Optionally re-trim with trim_before_seconds and duration_seconds (timeline seconds).', parameters: { type: 'object', properties: { clip_id: { type: 'string' }, asset_id: { type: 'string' }, trim_before_seconds: { type: 'number', minimum: 0 }, duration_seconds: { type: 'number', minimum: 0.02 }, name: { type: 'string' } }, required: ['clip_id', 'asset_id'], additionalProperties: false } },
  { name: 'ensure_text_track', description: 'Return the id of the open sequence\'s text track, creating T1 when there is none.', parameters: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'export_project', description: 'Queue an export of the OPEN sequence (switch to Main first for the whole video) through the app\'s export queue - the same path as the Export button: titles/cards are rendered, the job survives this call, and progress is read with export_jobs. Absolute .mp4/.mov/.webm path; never overwrites an active export.', parameters: { type: 'object', properties: { path: { type: 'string' }, quality: { type: 'integer', minimum: 1, maximum: 100 } }, required: ['path'], additionalProperties: false } },
  { name: 'export_jobs', description: 'List the export queue: id, status (queued/preparing/rendering/done/error), progress, message, output path.', parameters: { type: 'object', properties: {}, additionalProperties: false } },
];

/** Marks the editor lock and its notice so a leaked one can always be found again. */
const LOCK_ATTR = 'data-automation-lock';
/**
 * How long one command may hold the user's input before the editor is handed
 * back. The command keeps running; only the lock is surrendered. Without this,
 * a stalled dependency (a busy TTS worker, a slow export) froze the window for
 * as long as it took - up to the caller's full timeout.
 */
const LOCK_MAX_MS = 20000;
const NO_LOCK = () => {};

/**
 * Clear a lock that outlived the command that took it.
 *
 * Older builds restored the *previous* inert value, so once a lock leaked -
 * a throw between taking it and the try/finally that gives it back - every
 * later command captured inert:true and dutifully put it back. The window
 * stayed dead until the app was restarted. Nothing may restore inert now, and
 * this runs on load so an already-stuck window heals itself.
 */
function clearLeakedEditorLock(): void {
  const root = document.getElementById('root');
  if (root && (root.inert || root.hasAttribute(LOCK_ATTR))) {
    root.inert = false;
    root.removeAttribute(LOCK_ATTR);
  }
  document.querySelectorAll(`[${LOCK_ATTR}]`).forEach(el => { if (el.id !== 'root') el.remove(); });
}

/** Tools that need the visible preview player; a background editor has none. */
const PREVIEW_ONLY_TOOLS = new Set(['capture_preview', 'get_preview_status', 'playback']);
/** How a client leaves a hidden section editor for the editor window's own lane. */
const SECTION_WAY_BACK = 'To use it, call switch_sequence with the sequence the user is viewing (headless.visibleSequenceId in state), then retry.';
/** How often a running command tells main it is still alive (main fails it after 90 s of silence). */
const HEARTBEAT_MS = 10000;

/**
 * Commands that reach past one timeline. A hidden section editor (see
 * `section` below) only hands its own timeline back, so running these there
 * would change a copy nobody keeps.
 */
const SECTION_REFUSED: Record<string, string> = {
  delete_section: 'delete_section rewrites the timeline that holds the section',
  merge_sections: 'merge_sections rewrites the timeline that holds the sections',
  delete_timeline: 'delete_timeline changes the project\'s list of timelines',
  set_canvas: 'set_canvas changes the whole project',
  propose_script: 'propose_script puts a draft in the user\'s chat for the timeline they are viewing',
  // Main answers these itself for a hidden section editor; they never get here.
  switch_sequence: 'switch_sequence is handled by the editor window',
  create_section: 'create_section is handled by the editor window',
  rename_sequence: 'rename_sequence is handled by the editor window',
};

export type ExternalControlOptions = {
  /**
   * A hidden background editor holding one project for automation: the user is
   * not looking at it, so nothing is locked, preview-only tools are refused,
   * and every change is saved to disk straight away.
   */
  background?: boolean;
  /** Runs after any command that changed the project (background: save it). */
  afterMutation?: () => Promise<unknown>;
  /**
   * Extra requests main may send this window besides context/tools/state/call:
   * the editor window's side of headless section editing (shadowHost.ts), and
   * the hidden editor's reload.
   */
  methods?: Record<string, (body: any) => unknown>;
  /**
   * This hidden editor holds ONE timeline of the project that is open in the
   * editor window, which the user is not viewing. It never writes the file:
   * `afterMutation` hands the timeline back to the editor window to merge.
   */
  section?: {
    /**
     * Bring this copy up to date with the editor window before answering.
     * Resolves true when what a client reads from state changed, so the
     * context it holds is stale; throws when the editor took the section back.
     */
    refresh: () => Promise<boolean>;
    /** A command that may change the timeline is about to run. Throws when the editor took the section back. */
    begin: (id: string, name: string) => Promise<void>;
  };
};

export function installExternalControl(callbacks: {
  path: () => string; ready: () => boolean; busy: () => boolean;
  save: () => Promise<unknown>; open: (path: string) => Promise<void>;
  importMedia: (paths: string[]) => Promise<unknown>;
  activity: (message: string) => void;
  pushAIMessage?: ReturnType<typeof useProjectStore.getState>['pushAIMessage'];
}, options: ExternalControlOptions = {}) {
  const bridge = (window as any).cuetwin;
  if (!bridge?.onAutomationRequest) return () => {};
  let revision = 0;
  let running = false;
  const controllers = new Map<string, AbortController>();
  const unsubscribe = useProjectStore.subscribe((s, p) => {
    if (['clips', 'assets', 'tracks', 'transitions', 'settings', 'sequences', 'activeSequenceId'].some(k => (s as any)[k] !== (p as any)[k])) revision++;
  });
  const context = () => ({ projectPath: callbacks.path(), sequenceId: useProjectStore.getState().activeSequenceId, revision });
  /**
   * Hidden section editor: catch up with the editor window, one request at a
   * time and never under a running command (it would swap the project out
   * from under the tool). Catching up with parts of the project a client
   * cannot see through state leaves its context valid.
   */
  let sectionSync: Promise<unknown> = Promise.resolve();
  const refreshSection = (): Promise<void> => {
    const section = options.section;
    if (!section) return Promise.resolve();
    const turn = sectionSync.then(async () => {
      if (running) return;
      const before = revision;
      if (!(await section.refresh())) revision = before;
    });
    sectionSync = turn.catch(() => undefined);
    return turn;
  };
  // A previous session may have died holding the lock; never inherit that.
  clearLeakedEditorLock();
  // Heal mid-session too: a stuck inert root reads as a frozen app even when
  // the watchdog already released, or when a command never reached lockEditor.
  // Only while no command is running: clearing an ACTIVE lock removes the
  // notice and its stop button but not the keydown blocker, which leaves the
  // user with a working mouse and a dead keyboard until the command ends.
  const lockHeal = window.setInterval(() => { if (!running) clearLeakedEditorLock(); }, 4000);

  /**
   * Take the editor away from the user for one mutating command.
   *
   * Returns an idempotent release. Every failure path releases: if building the
   * notice throws, the lock is dropped before returning rather than stranding
   * an inert window.
   */
  function lockEditor(name: string, onStop: () => void): () => void {
    const label = name.replaceAll('_', ' ');
    const root = document.getElementById('root');
    const notice = document.createElement('div');
    const blockKeys = (event: KeyboardEvent) => {
      if (!notice.contains(event.target as Node)) { event.preventDefault(); event.stopImmediatePropagation(); }
    };
    let released = false;
    let watchdog = 0;
    const release = () => {
      if (released) return;
      released = true;
      window.clearTimeout(watchdog);
      if (root) { root.inert = false; root.removeAttribute(LOCK_ATTR); }
      notice.remove();
      window.removeEventListener('keydown', blockKeys, true);
    };
    try {
      if (root) { root.inert = true; root.setAttribute(LOCK_ATTR, name); }
      notice.setAttribute(LOCK_ATTR, name);
      notice.style.cssText = 'position:fixed;bottom:16px;right:16px;z-index:99999;background:#152334;color:white;padding:16px;border:1px solid #55bbee;border-radius:8px;font:14px system-ui';
      notice.textContent = `External AI: ${label}. `;
      const stop = document.createElement('button'); stop.textContent = 'Request stop';
      stop.onclick = () => { onStop(); stop.textContent = 'Stopping when this step finishes...'; stop.disabled = true; };
      notice.append(stop); document.body.append(notice);
      window.addEventListener('keydown', blockKeys, true);
      watchdog = window.setTimeout(() => {
        release();
        callbacks.activity(`External AI: ${label} is still running - the editor is yours again.`);
      }, LOCK_MAX_MS);
      callbacks.activity(`External AI: ${label}`);
    } catch {
      release();
    }
    return release;
  }
  const catalog = [...AGENT_TOOLS.map(t => t.function), ...extra];
  const off = bridge.onAutomationRequest(async ({ id, method, body }: any) => {
    try {
      if (!callbacks.ready()) throw new Error('Project session is loading. Retry shortly.');
      let result: unknown;
      if (method === 'context') result = context();
      else if (method === 'tools') result = { tools: catalog, instructions: 'Read state, then pass its session and context with each command. Commands return job IDs; poll until completion. Retry with the same requestId to avoid duplicate edits.' };
      else if (method === 'state') {
        await refreshSection();
        const s = useProjectStore.getState();
        // Strip thumbnailUrl / media url blobs — dumping ~0.5–1MB base64 on every
        // poll (Claude/MCP hammers /v1/state) froze the renderer for minutes.
        const assets = s.assets.map(({ id, name, kind, path, durationFrames, width, height, fps, hasAudio, probed, folderId, thumbColor }) => ({
          id, name, kind, path, durationFrames, width, height, fps, hasAudio, probed, folderId, thumbColor,
        }));
        result = { context: context(), dirty: isProjectDirty(), busy: running || callbacks.busy(), playing: s.isPlaying, playhead: s.playhead, settings: s.settings, assets, tracks: s.tracks, clips: s.clips, transitions: s.transitions, sequences: s.sequences.map(seq => ({ id: seq.id, name: seq.name })) };
      } else if (method === 'call') {
        if (running || callbacks.busy()) throw new Error('CueTwin is busy with another edit or recording.');
        await refreshSection();
        if (running) throw new Error('CueTwin is busy with another edit or recording.');
        const tool = catalog.find(t => t.name === body.name);
        if (!tool) throw new Error('Unknown command. Read the tool catalog.');
        if (options.background && PREVIEW_ONLY_TOOLS.has(body.name)) {
          throw new Error(options.section
            ? `${body.name} needs the preview player, and this section is being edited in a hidden editor. ${SECTION_WAY_BACK}`
            : `${body.name} needs the preview player, and this project is being edited in the background. Open it in CueTwin first.`);
        }
        if (options.section && SECTION_REFUSED[body.name]) {
          throw new Error(`${SECTION_REFUSED[body.name]}, so it does not run in a hidden section editor. ${SECTION_WAY_BACK}`);
        }
        const args = body.arguments ?? {};
        validate(tool.parameters, args);
        // Sections of the open project are edited in a hidden editor, which
        // main sets up before a command gets here. This is the backstop for a
        // request that could not be routed that way: never navigate the user.
        if (!options.background && (body.name === 'create_section' ||
          (body.name === 'switch_sequence' && args.id !== useProjectStore.getState().activeSequenceId))) {
          throw new Error('Cannot switch the user\'s visible timeline through the API. Name the project in the request (project, or context.projectPath from state) so that sequence is edited in a hidden editor, or let the user open it.');
        }
        const readOnly = readTools.has(body.name);
        if (!readOnly) {
          const actual = context();
          if (!body.context || Object.keys(actual).some(k => body.context[k] !== (actual as any)[k])) throw new Error('Project, sequence, or revision changed. Read state before editing.');
        }
        running = true;
        const revisionBefore = revision;
        let savedAfter = false;
        const heartbeat = window.setInterval(() => bridge.automationReply({ id, heartbeat: true }), HEARTBEAT_MS);
        const controller = new AbortController(); controllers.set(id, controller);
        // Acquired INSIDE the try: everything that takes the editor away from the
        // user has to be covered by the finally that gives it back.
        let release = NO_LOCK;
        try {
          // A read-only tool changes nothing, so it must not lock the user out.
          // Several agent sessions poll state continuously; locking for those
          // left the window inert most of the time, which reads as a frozen app.
          if (!readOnly && !options.background) release = lockEditor(body.name, () => controller.abort());
          if (!readOnly && options.section) await options.section.begin(id, body.name);
          if (body.name === 'get_preview_status') {
            const w = window as Window & {
              __cuetwinPlayerError?: string;
              __cuetwinPlayerErrorStack?: string;
              __cuetwinTimelineAudio?: unknown;
            };
            result = {
              playerError: w.__cuetwinPlayerError || null,
              playerErrorStack: w.__cuetwinPlayerErrorStack || null,
              timelineAudio: w.__cuetwinTimelineAudio || null,
              overlay: (document.querySelector('.player-frame') as HTMLElement | null)?.innerText?.slice(0, 800) || '',
              media: Array.from(document.querySelectorAll<HTMLMediaElement>('video,audio')).map(el => ({
                clip: el.dataset.timelineClip,
                src: el.currentSrc || el.src,
                time: el.currentTime,
                ready: el.readyState,
                network: el.networkState,
                seeking: el.seeking,
                paused: el.paused,
                muted: el.muted,
                error: el.error ? `code ${el.error.code}` : null,
                start: el.dataset.sourceStart,
                end: el.dataset.sourceEnd,
              })),
            };
          }
          else if (body.name === 'replace_picture_range') result = replacePictureRange(args);
          else if (body.name === 'capture_preview') {
            await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
            result = await bridge.automationCapturePreview();
          }
          else if (body.name === 'export_timeline') {
            const s = useProjectStore.getState();
            const clips = applyTrackFlags(flattenCompounds(s.clips, s.sequences, 0, s.tracks), s.tracks);
            if (!clips.length) throw new Error('Timeline is empty.');
            const transitions = exportTransitionsForRender(s.clips, s.transitions, s.sequences, clips);
            const payload = timelineExportPayload(clips, s.assets, s.tracks, s.settings.fps, transitions, s.sequences);
            const offProgress = bridge.onMediaProgress?.((p: any) => { if (p.jobId === id) bridge.automationReply({ id, progress: p.message }); });
            try { result = await bridge.automationExport({ jobId: id, outputPath: args.path, ...payload, canvasWidth: s.settings.width, width: s.settings.width, height: s.settings.height, fps: s.settings.fps, quality: args.quality ?? 70 }); }
            finally { offProgress?.(); }
          }
          else if (body.name === 'save_project') result = await callbacks.save();
          else if (body.name === 'open_project') {
            if (isProjectDirty()) throw new Error('Save the active project before opening another project.');
            await callbacks.open(args.path); result = { ok: true };
          } else if (body.name === 'import_media') result = await callbacks.importMedia(args.paths);
          else if (body.name === 'switch_sequence') {
            const s = useProjectStore.getState();
            if (!s.sequences.some(seq => seq.id === args.id)) throw new Error('Unknown sequence.');
            s.switchSequence(args.id); result = { ok: true };
          }
          else if (body.name === 'create_section') {
            const id = useProjectStore.getState().createEmptySection(args.name);
            if (!id) throw new Error('Could not create a section: no Main timeline was found for the active sequence.');
            const made = useProjectStore.getState().sequences.find(seq => seq.id === id);
            result = { id, name: made?.name, active: useProjectStore.getState().activeSequenceId };
          }
          else if (body.name === 'merge_sections') {
            const ids: string[] = args.ids.map(String);
            const name = String(args.name || '').trim();
            if (!name) throw new Error('name must not be blank.');
            if (new Set(ids).size !== ids.length) throw new Error('ids must be distinct.');
            const first = useProjectStore.getState();
            for (const id of ids) {
              if (!first.clips.some(c => c.kind === 'compound' && c.sequenceId === id)) {
                throw new Error(`Section ${id} has no compound on the visible timeline.`);
              }
            }
            const before = new Set(first.clips.map(c => c.id));
            for (const id of ids) {
              const out = useProjectStore.getState().deleteSection(id);
              if (!out?.ok) throw new Error(`Could not unwrap ${id}: ${out?.error || 'unknown error'}. Earlier sections in the list were already unwrapped; undo to restore them.`);
            }
            const fresh = useProjectStore.getState().clips.filter(c => !before.has(c.id)).map(c => c.id);
            const id = useProjectStore.getState().createSectionFromSelection(fresh, name);
            if (!id) throw new Error('Unwrapped the sections but could not regroup them; undo to restore them.');
            result = { id, name, mergedIds: ids, clipCount: fresh.length };
          }
          else if (body.name === 'delete_timeline') {
            const s = useProjectStore.getState();
            const id = String(args.id || '');
            const target = s.sequences.find(seq => seq.id === id);
            if (!target) throw new Error('Unknown timeline.');
            if (id === s.activeSequenceId) throw new Error('Cannot delete the open timeline.');
            const out = s.removeSequence(id);
            if (!out?.ok) throw new Error(out?.error || 'Could not delete timeline.');
            result = { ok: true, id, name: target.name };
          }
          else if (body.name === 'delete_section') {
            const id = String(args.id || '');
            if (!id) throw new Error('id is required.');
            const out = useProjectStore.getState().deleteSection(id);
            if (!out?.ok) throw new Error(out?.error || 'Could not delete section.');
            result = { ok: true, id };
          }
          else if (body.name === 'rename_sequence') {
            const s = useProjectStore.getState();
            if (!s.sequences.some(seq => seq.id === args.id)) throw new Error('Unknown sequence.');
            if (!String(args.name).trim()) throw new Error('name must not be blank.');
            s.renameSequence(args.id, args.name); result = { ok: true, id: args.id, name: args.name };
          }
          else if (body.name === 'place_clips') {
            const s = useProjectStore.getState();
            const entries: { clip_id: string; start_seconds: number; track_id?: string }[] = args.clips;
            const seen = new Set<string>();
            for (const e of entries) {
              if (seen.has(e.clip_id)) throw new Error(`clips: ${e.clip_id} is listed twice.`);
              seen.add(e.clip_id);
              const clip = s.clips.find(c => c.id === e.clip_id);
              if (!clip) throw new Error(`Unknown clip on the open timeline: ${e.clip_id}`);
              const from = s.tracks.find(t => t.id === clip.trackId);
              if (from?.locked) throw new Error(`Locked track: ${clip.name}`);
              if (e.track_id && e.track_id !== clip.trackId) {
                const to = s.tracks.find(t => t.id === e.track_id);
                if (!to) throw new Error(`Unknown track: ${e.track_id}`);
                if (to.locked) throw new Error(`Locked track: ${to.name}`);
                const want = clip.kind === 'audio' ? 'audio' : clip.kind === 'text' ? 'text' : 'video';
                if (to.kind !== want) throw new Error(`${clip.name} is ${clip.kind}; ${to.name} is a ${to.kind} track.`);
              }
            }
            s.commit('Place clips');
            const placed: { id: string; name: string; startSeconds: number; trackId: string }[] = [];
            for (const e of entries) {
              const cur = useProjectStore.getState().clips.find(c => c.id === e.clip_id);
              if (!cur) throw new Error(`Clip vanished while placing: ${e.clip_id}`);
              const startFrame = Math.max(0, Math.round(e.start_seconds * s.settings.fps));
              const trackId = e.track_id || cur.trackId;
              useProjectStore.getState().updateClip(e.clip_id, { startFrame, trackId });
              placed.push({ id: e.clip_id, name: cur.name, startSeconds: startFrame / s.settings.fps, trackId });
            }
            result = { ok: true, clips: placed };
          }
          else if (body.name === 'frame_clip') {
            const s = useProjectStore.getState();
            const clip = s.clips.find(c => c.id === args.clip_id);
            if (!clip) throw new Error(`Unknown clip on the open timeline: ${args.clip_id}`);
            if (clip.kind !== 'video' && clip.kind !== 'image' && clip.kind !== 'compound') throw new Error(`${clip.name} is ${clip.kind}; only picture clips can be framed.`);
            if (s.tracks.find(t => t.id === clip.trackId)?.locked) throw new Error(`Locked track: ${clip.name}`);
            let scale = Number.isFinite(clip.scale) ? clip.scale! : 1;
            let posX = Number.isFinite(clip.posX) ? clip.posX! : 0;
            let posY = Number.isFinite(clip.posY) ? clip.posY! : 0;
            if (args.reset) { scale = 1; posX = 0; posY = 0; }
            const W = s.settings.width, H = s.settings.height;
            const asset = s.assets.find(a => a.id === clip.assetId);
            const aw = asset?.width || W, ah = asset?.height || H;
            // The renderer fits the source inside the canvas first, then scales
            // about the centre and shifts by pos * canvas. Solve for the values
            // that put the requested source rectangle over the whole canvas.
            const solve = (crop: { x: number; y: number; width: number; height: number }) => {
              if (crop.x + crop.width > 1.0001 || crop.y + crop.height > 1.0001) throw new Error('crop must stay inside the picture.');
              const fit = Math.min(W / aw, H / ah);
              const fw = aw * fit, fh = ah * fit;
              const cx = crop.x * fw, cy = crop.y * fh;
              const cw = crop.width * fw, ch = crop.height * fh;
              const k = Math.max(W / cw, H / ch);
              return { scale: k, posX: k * (fw / 2 - cx - cw / 2) / W, posY: k * (fh / 2 - cy - ch / 2) / H };
            };
            if (args.crop) ({ scale, posX, posY } = solve(args.crop));
            if (typeof args.scale === 'number') scale = args.scale;
            if (typeof args.pos_x === 'number') posX = args.pos_x;
            if (typeof args.pos_y === 'number') posY = args.pos_y;
            const round = (n: number) => Math.round(n * 1e6) / 1e6;
            let keyframes: TransformKeyframe[] | undefined;
            if (args.crop_end) {
              if (!args.crop) throw new Error('crop_end needs crop (the starting rectangle).');
              const end = solve(args.crop_end);
              const ease = args.ease || 'in-out';
              const last = Math.max(1, clip.durationFrames - 1);
              keyframes = [
                { at: 0, scale: round(scale), posX: round(posX), posY: round(posY), ease },
                { at: last, scale: round(end.scale), posX: round(end.posX), posY: round(end.posY), ease },
              ];
            }
            // Motion keys from an earlier framing would override the new one.
            const keep = (clip.keyframes || []).filter(k => k.scale === undefined && k.posX === undefined && k.posY === undefined);
            if (!keyframes && keep.length) keyframes = keep;
            s.commit('Frame clip');
            s.updateClip(clip.id, { scale: round(scale), posX: round(posX), posY: round(posY), keyframes });
            result = { ok: true, id: clip.id, name: clip.name, scale: round(scale), posX: round(posX), posY: round(posY), ...(keyframes ? { keyframes } : {}) };
          }
          else if (body.name === 'list_templates') {
            const templates = await loadTemplates();
            result = { templates: templates.map(t => ({ id: t.id, name: t.name, builtin: !!t.builtin, description: t.description || '', durationSeconds: t.durationFrames / (t.fps || 30), clips: t.clips.map(c => ({ name: c.name, preset: c.preset || null, text: c.text || '', durationSeconds: c.durationFrames / (t.fps || 30) })) })) };
          }
          else if (body.name === 'add_template') {
            const templates = await loadTemplates();
            const template = templates.find(t => t.id === args.template_id);
            if (!template) throw new Error('Unknown template. Read list_templates.');
            const s = useProjectStore.getState();
            const startFrame = typeof args.start_seconds === 'number' ? Math.round(args.start_seconds * s.settings.fps) : undefined;
            const placed = s.addTemplateClips(instantiateTemplate(template, s.settings.fps), startFrame, args.track_id, `Add ${template.name}`);
            if (!placed.length) throw new Error('The template has no title or card clips.');
            result = { ok: true, template: template.id, trackId: placed[0].trackId, clips: placed.map(c => ({ id: c.id, name: c.name, preset: c.preset || null, startSeconds: c.startFrame / s.settings.fps, durationSeconds: c.durationFrames / s.settings.fps })) };
          }
          else if (body.name === 'save_template') {
            const s = useProjectStore.getState();
            const ids = new Set<string>(args.clip_ids);
            const chosen = s.clips.filter(c => ids.has(c.id));
            if (chosen.length !== ids.size) throw new Error('Some clip ids are not on the open timeline.');
            const saved = await saveTemplate(templateFromClips(String(args.name), chosen, s.settings.fps));
            result = { ok: true, id: saved.id, name: saved.name, durationSeconds: saved.durationFrames / saved.fps, clips: saved.clips.length };
          }
          else if (body.name === 'ensure_text_track') {
            const s = useProjectStore.getState();
            s.commit('Add text track');
            result = { ok: true, trackId: s.ensureTextTrack() };
          }
          else if (body.name === 'set_clip_props') {
            const s = useProjectStore.getState();
            const clip = s.clips.find(c => c.id === args.clip_id);
            if (!clip) throw new Error(`Unknown clip on the open timeline: ${args.clip_id}`);
            if (s.tracks.find(t => t.id === clip.trackId)?.locked) throw new Error(`Locked track: ${clip.name}`);
            const p = args.props || {};
            const patch: Partial<TimelineClip> = {};
            if (typeof p.name === 'string' && p.name.trim()) patch.name = p.name.trim();
            if (typeof p.start_seconds === 'number') patch.startFrame = Math.max(0, Math.round(p.start_seconds * s.settings.fps));
            if (typeof p.duration_seconds === 'number') {
              if (clip.kind !== 'text' && clip.kind !== 'image') throw new Error('duration_seconds only applies to title/card and image clips; use set_clip_range for media.');
              patch.durationFrames = Math.max(1, Math.round(p.duration_seconds * s.settings.fps));
            }
            const textKeys = ['text', 'subtitle', 'eyebrow', 'preset', 'items', 'accent_color', 'color', 'card_position', 'title_style', 'text_motion', 'font_size', 'animation_frames'];
            if (clip.kind !== 'text' && textKeys.some(k => p[k] !== undefined)) throw new Error(`${clip.name} is ${clip.kind}; text properties only apply to title/card clips.`);
            if (typeof p.text === 'string') patch.text = p.text;
            if (typeof p.subtitle === 'string') patch.subtitle = p.subtitle;
            if (typeof p.eyebrow === 'string') patch.eyebrow = p.eyebrow;
            if (typeof p.preset === 'string') patch.preset = p.preset === 'none' ? undefined : (p.preset as CardPreset);
            if (Array.isArray(p.items)) patch.items = (p.items as CardItem[]).map(i => ({ icon: i.icon, label: i.label, value: i.value }));
            if (typeof p.accent_color === 'string') patch.accentColor = p.accent_color;
            if (typeof p.color === 'string') patch.color = p.color;
            if (typeof p.card_position === 'string') patch.cardPosition = p.card_position;
            if (typeof p.title_style === 'string') patch.titleStyle = p.title_style;
            if (typeof p.text_motion === 'string') patch.textMotion = p.text_motion;
            if (typeof p.font_size === 'number') patch.fontSize = p.font_size;
            if (typeof p.animation_frames === 'number') patch.animationFrames = p.animation_frames;
            s.commit(`Edit ${clip.name}`);
            s.updateClip(clip.id, patch);
            const next = useProjectStore.getState().clips.find(c => c.id === clip.id)!;
            result = { ok: true, id: next.id, name: next.name, preset: next.preset || null, startSeconds: next.startFrame / s.settings.fps, durationSeconds: next.durationFrames / s.settings.fps };
          }
          else if (body.name === 'relink_clip') {
            const s = useProjectStore.getState();
            const clip = s.clips.find(c => c.id === args.clip_id);
            if (!clip) throw new Error(`Unknown clip on the open timeline: ${args.clip_id}`);
            const asset = s.assets.find(a => a.id === args.asset_id);
            if (!asset) throw new Error('Unknown asset. Read list_media.');
            if (s.tracks.find(t => t.id === clip.trackId)?.locked) throw new Error(`Locked track: ${clip.name}`);
            const patch: Partial<TimelineClip> = {};
            if (typeof args.name === 'string' && args.name.trim()) patch.name = args.name.trim();
            if (typeof args.trim_before_seconds === 'number') patch.trimBefore = Math.max(0, Math.round(args.trim_before_seconds * s.settings.fps));
            if (typeof args.duration_seconds === 'number') patch.durationFrames = Math.max(1, Math.round(args.duration_seconds * s.settings.fps));
            const rate = clip.playbackRate && clip.playbackRate > 0 ? clip.playbackRate : 1;
            const tb = patch.trimBefore ?? clip.trimBefore;
            const du = patch.durationFrames ?? clip.durationFrames;
            // A freeze holds one source frame however long it lasts on the timeline.
            const used = clip.freeze ? 1 : du * rate;
            if (asset.probed !== false && asset.durationFrames > 0 && tb + used > asset.durationFrames + 1) throw new Error(`Trim exceeds the new asset: ${asset.name} is ${(asset.durationFrames / s.settings.fps).toFixed(2)}s long.`);
            const next = s.relinkClip(clip.id, asset.id, patch);
            if (!next) throw new Error(`${clip.name} is ${clip.kind}; ${asset.name} is ${asset.kind}.`);
            result = { ok: true, id: next.id, name: next.name, assetId: next.assetId, startSeconds: next.startFrame / s.settings.fps, trimBeforeSeconds: next.trimBefore / s.settings.fps, durationSeconds: next.durationFrames / s.settings.fps };
          }
          else if (body.name === 'export_jobs') {
            const res = await bridge.listExportJobs?.();
            result = { jobs: (res?.jobs || []).map((j: any) => ({ id: j.id, status: j.status, progress: j.progress, message: j.message, outputPath: j.outputPath, error: j.error || null, createdAt: j.createdAt, finishedAt: j.finishedAt })) };
          }
          else if (body.name === 'export_project') {
            const s = useProjectStore.getState();
            const target = String(args.path || '');
            if (!/^[a-zA-Z]:\\/.test(target) || !/\.(mp4|mov|webm)$/i.test(target)) throw new Error('Use an absolute .mp4/.mov/.webm output path.');
            const clips = applyTrackFlags(flattenCompounds(s.clips, s.sequences, 0, s.tracks), s.tracks);
            if (!clips.length) throw new Error('Timeline is empty.');
            const transitions = exportTransitionsForRender(s.clips, s.transitions, s.sequences, clips);
            const payload = timelineExportPayload(clips, s.assets, s.tracks, s.settings.fps, transitions, s.sequences);
            const format = (target.toLowerCase().endsWith('.webm') ? 'webm' : target.toLowerCase().endsWith('.mov') ? 'mov' : 'mp4') as 'mp4' | 'webm' | 'mov';
            const queued = await bridge.enqueueExportJob?.({ outputPath: target, ...payload, canvasWidth: s.settings.width, width: s.settings.width, height: s.settings.height, fps: s.settings.fps, quality: args.quality ?? 70, format, projectPath: callbacks.path() });
            if (!queued?.ok) throw new Error(queued?.error || 'Could not queue the export.');
            result = { ok: true, job: { id: queued.job?.id, status: queued.job?.status, outputPath: target }, clips: payload.clips.length, overlays: payload.overlays.length, imageOverlays: payload.imageOverlays.length, durationSeconds: Math.max(...clips.map(c => (c.startFrame + c.durationFrames) / s.settings.fps)) };
          }
          else if (body.name === 'arrange_clips') {
            const s = useProjectStore.getState();
            const ids: string[] = args.clip_ids;
            const seen = new Set<string>();
            for (const cid of ids) {
              if (seen.has(cid)) throw new Error(`clip_ids: ${cid} is listed twice.`);
              seen.add(cid);
              if (!s.clips.some(c => c.id === cid)) throw new Error(`Unknown clip on the open timeline: ${cid}`);
            }
            const lockedTracks = new Set(s.tracks.filter(t => t.locked).map(t => t.id));
            const onLocked = s.clips.filter(c => seen.has(c.id) && lockedTracks.has(c.trackId));
            if (onLocked.length) throw new Error(`Locked track: ${onLocked.map(c => c.name).join(', ')}`);
            s.commit('Arrange clips');
            let at = Math.max(0, Math.round((args.start_seconds ?? 0) * s.settings.fps));
            const placed: { id: string; name: string; startSeconds: number; durationSeconds: number }[] = [];
            for (const cid of ids) {
              const cur = useProjectStore.getState().clips.find(c => c.id === cid);
              if (!cur) throw new Error(`Clip vanished while arranging: ${cid}`);
              useProjectStore.getState().updateClip(cid, { startFrame: at });
              placed.push({ id: cid, name: cur.name, startSeconds: at / s.settings.fps, durationSeconds: cur.durationFrames / s.settings.fps });
              at += cur.durationFrames;
            }
            result = { ok: true, clips: placed, endSeconds: at / s.settings.fps };
          } else {
            bindScriptRun(controller.signal, id);
            const raw = await executeTool(body.name, JSON.stringify(args), (message) => bridge.automationReply({ id, progress: message }), controller.signal);
            try { result = JSON.parse(raw); } catch { result = { text: raw }; }
            if (body.name === 'view_timeline') result = { ...(result as object), frames: takePendingFrames() };
            if (body.name === 'propose_script') {
              const proposal = takePendingScriptProposal(id);
              const messageId = proposal ? (callbacks.pushAIMessage || useProjectStore.getState().pushAIMessage)('assistant',
                proposal.note ? `${proposal.note}\n\n${proposal.script}` : proposal.script, {
                  kind: 'script_draft',
                  meta: {
                    status: 'pending', script: proposal.script, intro: proposal.note || undefined,
                    voiceId: proposal.voiceId, voiceName: proposal.voiceName,
                    startSeconds: proposal.startSeconds, addToTimeline: proposal.addToTimeline,
                  },
                }) : undefined;
              result = { ...(result as object), proposal, messageId };
            }
          }
          if (options.afterMutation && revision !== revisionBefore && body.name !== 'save_project' && body.name !== 'export_timeline') {
            savedAfter = true;
            const saved = await options.afterMutation() as { ok?: boolean; error?: string } | undefined;
            if (saved && saved.ok === false) result = { ...(result as object), saveError: saved.error || 'Could not save the project.' };
          }
          result = { ...(result as object), context: context() };
        } finally {
          // A command that failed half-way may still have changed the project;
          // in the background nobody else will ever save it.
          if (options.afterMutation && !savedAfter && revision !== revisionBefore && body.name !== 'export_timeline') {
            await Promise.resolve(options.afterMutation()).catch(() => undefined);
          }
          window.clearInterval(heartbeat);
          running = false; controllers.delete(id);
          release();
        }
      } else if (options.methods && Object.prototype.hasOwnProperty.call(options.methods, method)) {
        // A hidden section editor's own requests reload its project; that must
        // never happen under a command (one main gave up on may still be running).
        if (options.section && running) throw new Error('CueTwin is busy with another edit or recording.');
        result = await options.methods[method](body ?? {});
      } else throw new Error('Unknown automation method.');
      bridge.automationReply({ id, result });
    } catch (error) { bridge.automationReply({ id, error: error instanceof Error ? error.message : String(error) }); }
  });
  const offCancel = bridge.onAutomationCancel(({ id }: any) => controllers.get(id)?.abort());
  bridge.automationReady();
  return () => { window.clearInterval(lockHeal); off(); offCancel(); unsubscribe(); controllers.forEach(c => c.abort()); clearLeakedEditorLock(); };
}
