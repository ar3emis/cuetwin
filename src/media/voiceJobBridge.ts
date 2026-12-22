/**
 * Voice generate/regenerate jobs are owned by the main process.
 * This module keeps the live timeline and the AI chat task list in sync
 * even when the Audio tab is not open.
 */
import {
  dropChatTask,
  getChatTasks,
  patchChatTask,
  setChatTaskProgress,
  startChatTask,
  wasVoiceTaskStopped,
} from '../ai/chatRuntime';
import { expectedVoiceSeconds, learnVoiceSpeed, spokenWordCount } from './voiceProgress';
import { displayedVoiceProgress } from './voiceClone';
import { stopVoicePreviews } from './previewAudio';
import { holdScrubWarming, releaseScrubWarming } from './scrubCache';
import { openProjectPath } from './voiceLibrary';
import { scheduleAutoDetectScript } from './autoDetectVoiceScript';
import { placeAudioClips, useProjectStore } from '../store/projectStore';
import { normalizeProjectPath } from '../store/projectScope';
import { toast } from '../ui/toast';
import type { MediaAsset, TimelineClip } from '../types';

export type PublicVoiceJob = {
  id: string;
  status: string;
  statusMessage: string;
  chunksDone: number;
  chunksTotal: number;
  chunksRendered?: number;
  eta: number | null;
  error: string | null;
  createdAt: number;
  startedAt: number;
  projectPath: string;
  sequenceId?: string | null;
  replaceClipId: string | null;
  wavPath: string | null;
  placedClipId: string | null;
  resultFile: string | null;
  /** 'elevenlabs' renders in the cloud; anything else runs on this machine. */
  provider?: string;
  scriptPreview?: string;
  /** Spoken words in the whole script (main counts them; the preview is cut short). */
  wordCount?: number;
  startFrame?: number;
  placed?: {
    asset: MediaAsset;
    clip: TimelineClip;
    replaceClipId: string | null;
    durationSeconds: number;
  } | null;
};

const TERMINAL = new Set(['done', 'error', 'cancelled']);
const appliedPlaced = new Set<string>();
const appliedClipIds = new Set<string>();
const committedJobs = new Set<string>();
const replacementAnchors = new Map<string, { delta: number; trackId: string; volume: number }>();
const terminalJobs = new Set<string>();
/**
 * Jobs this session saw running. The main process never prunes its job list,
 * so every take that ever failed or was cancelled comes back through the 4 s
 * poll on each launch and project open; only a job that was seen alive here
 * ended on this session's watch, and only that gets a held row.
 */
const watchedJobs = new Set<string>();

function sameOpenProject(jobPath?: string | null) {
  const open = openProjectPath();
  if (!jobPath || !open) return true;
  return normalizeProjectPath(jobPath) === normalizeProjectPath(open);
}

function previewOf(job: PublicVoiceJob): string {
  const raw = String(job.scriptPreview || '').replace(/\s+/g, ' ').trim();
  if (!raw) return job.replaceClipId ? 'voice take' : 'new take';
  return raw.length > 48 ? `${raw.slice(0, 45)}...` : raw;
}

function titleOf(job: PublicVoiceJob): string {
  return job.replaceClipId ? `Regenerate: ${previewOf(job)}` : `Generate: ${previewOf(job)}`;
}

function progressOf(job: PublicVoiceJob): string {
  if (job.status === 'queued' || job.status === 'starting') return job.statusMessage || 'Starting...';
  if (job.status === 'generating') {
    const msg = String(job.statusMessage || '');
    if (!/checking/i.test(msg) && /timeline|audio track|Line \d+ of|queued|starting|stopping|still |generating segment/i.test(msg)) return msg;
    return displayedVoiceProgress({ chunks_total: job.chunksTotal, chunks_done: job.chunksDone }).label;
  }
  if (job.status === 'placing') return job.statusMessage || 'Adding the take to the timeline...';
  if (job.status === 'cancelled') return 'Cancelled.';
  if (job.status === 'error') return job.error || 'Generation failed.';
  if (job.status === 'done') return job.statusMessage || 'Take ready.';
  return job.statusMessage || 'Working...';
}

function clipIdOf(job: PublicVoiceJob): string | null {
  return job.placed?.clip.id || job.placedClipId || job.replaceClipId || null;
}

/**
 * A take that failed or was cancelled keeps its row for a while. Dropping it
 * the instant the job ends is how "Generate did nothing" reports happen: the
 * error text lived in a task row for one frame. The row now shows the
 * message until the user hits its Stop control or the timer clears it.
 */
const SETTLED_TASK_TTL_MS = 90_000;
const settledTimers = new Map<string, number>();

function dismissSettledTask(jobId: string) {
  const timer = settledTimers.get(jobId);
  if (timer !== undefined) window.clearTimeout(timer);
  settledTimers.delete(jobId);
  dropChatTask(jobId);
}

function isSettledTask(jobId: string) {
  return settledTimers.has(jobId);
}

function holdSettledTask(job: PublicVoiceJob) {
  // The live task's abort controller has already fired if the user cancelled
  // from this very button, so the row is rebuilt with a fresh one whose abort
  // dismisses instead of cancelling. Cancel on a dead job is meaningless anyway.
  dropChatTask(job.id);
  startChatTask('voice', titleOf(job), {
    id: job.id,
    clipId: clipIdOf(job),
    startFrame: job.startFrame ?? job.placed?.clip.startFrame ?? null,
    // Kept for its message, not counted as work: a settled row must not make
    // the app report itself busy or disable New chat for the next 30 s.
    settled: true,
    onAbort: () => dismissSettledTask(job.id),
  });
  setChatTaskProgress(job.id, progressOf(job));
  const timer = window.setTimeout(() => dismissSettledTask(job.id), SETTLED_TASK_TTL_MS);
  settledTimers.set(job.id, timer);
}

function syncVoiceChatTask(job: PublicVoiceJob, firstTerminal: boolean, fromList: boolean) {
  const active = !TERMINAL.has(job.status);
  if (!active && isSettledTask(job.id)) return;
  // Stopped from its row: already closed. Main may still report it running
  // for a moment while the cancel lands - do not rebuild the row.
  if (wasVoiceTaskStopped(job.id)) {
    dropChatTask(job.id);
    return;
  }
  if (active) {
    const words = job.wordCount || spokenWordCount(job.scriptPreview || '');
    startChatTask('voice', titleOf(job), {
      id: job.id,
      clipId: clipIdOf(job),
      startFrame: job.startFrame ?? job.placed?.clip.startFrame ?? null,
      startedAt: job.startedAt || undefined,
      expectedSeconds: expectedVoiceSeconds(words),
      onAbort: () => {
        void window.cuetwin?.cancelVoiceJob?.(job.id);
      },
    });
    patchChatTask(job.id, {
      clipId: clipIdOf(job),
      startFrame: job.startFrame ?? null,
      title: titleOf(job),
      // Chunks really finished; the bar never shows less than this.
      progressFloor: job.chunksTotal > 1 ? (0.9 * Math.max(0, job.chunksDone || 0)) / job.chunksTotal : 0,
    });
    setChatTaskProgress(job.id, progressOf(job));
    return;
  }
  // Later terminal echoes (the 4 s reconcile replays the list) must not
  // resurrect a row the user already dismissed.
  if (!firstTerminal) return;
  // A push is main reporting a job ending now. A list entry is history unless
  // this session saw that job alive first.
  const watched = !fromList || watchedJobs.has(job.id);
  if (watched && job.status === 'done' && job.startedAt) {
    // Teach the progress bar how fast takes really are on this machine.
    learnVoiceSpeed(job.wordCount || spokenWordCount(job.scriptPreview || ''), (Date.now() - job.startedAt) / 1000);
  }
  // Cancelled closes. Done and error keep a settled row so Find (or the error
  // message) stays available until the user dismisses or the TTL clears it.
  if (watched && (job.status === 'done' || job.status === 'error')) {
    holdSettledTask(job);
    return;
  }
  dropChatTask(job.id);
}

function applyPlacedTake(job: PublicVoiceJob) {
  const placed = job.placed;
  if (!placed) return;
  if (openProjectPath() && openProjectPath() !== job.projectPath) return;
  const live = useProjectStore.getState();
  if (live.clips.some((clip) => clip.id === placed.clip.id)) return;
  // Pin to the playhead captured when Generate was pressed - never the live
  // timer, or a take started mid-edit lands wherever the handle is now.
  // Prefer the clip's own start (streamed chunks advance). Fall back to the
  // Generate-time playhead saved on the job.
  const dropFrame = Math.max(
    0,
    Math.round(
      Number.isFinite(placed.clip.startFrame)
        ? placed.clip.startFrame
        : Number.isFinite(job.startFrame as number)
          ? Number(job.startFrame)
          : 0,
    ),
  );
  if (appliedClipIds.has(placed.clip.id)) return;
  const replaceClipId = job.replaceClipId;
  const keepId = live.selectedClipId;
  const keepIds = live.selectedClipIds;
  const targetSeqId = job.sequenceId || null;
  if (targetSeqId && targetSeqId !== live.activeSequenceId
      && !live.sequences.some((seq) => seq.id === targetSeqId)) return;
  appliedClipIds.add(placed.clip.id);
  const onOtherSequence =
    !!targetSeqId && targetSeqId !== live.activeSequenceId && live.sequences.some((seq) => seq.id === targetSeqId);
  const targetClips = onOtherSequence
    ? live.sequences.find(seq => seq.id === targetSeqId)?.clips || []
    : live.clips;
  const target = replaceClipId ? targetClips.find(clip => clip.id === replaceClipId) : undefined;
  if (target && !replacementAnchors.has(job.id)) {
    replacementAnchors.set(job.id, { delta: target.startFrame - dropFrame, trackId: target.trackId, volume: target.volume });
  }
  const anchor = replacementAnchors.get(job.id);
  // A trim/move during generation must not send the replacement back to the
  // old request position. Subsequent streamed lines keep the same offset.
  const clipToPlace = { ...placed.clip, startFrame: Math.max(0, dropFrame + (anchor?.delta || 0)),
    ...(anchor ? { trackId: anchor.trackId, volume: anchor.volume } : {}) };

  stopVoicePreviews();
  if (!committedJobs.has(job.id)) {
    live.commit(replaceClipId ? 'Regenerate voice take' : 'Add generated voice line');
    committedJobs.add(job.id);
  }

  if (onOtherSequence && targetSeqId) {
    useProjectStore.setState((s) => {
      const assets = s.assets.some((asset) => asset.id === placed.asset.id)
        ? s.assets
        : [...s.assets, placed.asset];
      const sequences = s.sequences.map((seq) => {
        if (seq.id !== targetSeqId) return seq;
        const withoutTarget = replaceClipId
          ? (seq.clips || []).filter((item) => item.id !== replaceClipId)
          : seq.clips || [];
        const tracks = seq.tracks?.length ? seq.tracks : s.tracks;
        const placement = placeAudioClips(tracks, withoutTarget, [clipToPlace]);
        return { ...seq, tracks: placement.tracks, clips: placement.clips };
      });
      return { assets, sequences };
    });
  } else {
    useProjectStore.setState((s) => {
      const withoutTarget = replaceClipId
        ? s.clips.filter((item) => item.id !== replaceClipId)
        : s.clips;
      const assets = s.assets.some((asset) => asset.id === placed.asset.id)
        ? s.assets
        : [...s.assets, placed.asset];
      return { assets, clips: withoutTarget };
    });
    const [placedClip] = useProjectStore.getState().appendClips([clipToPlace]);
    if (replaceClipId && keepId && keepId !== replaceClipId) {
      useProjectStore.setState({ selectedClipId: keepId, selectedClipIds: keepIds });
    } else if (placedClip) {
      useProjectStore.getState().setSelectedClip(placedClip.id);
    }
  }

  const fps = Math.max(1, useProjectStore.getState().settings.fps || 30);
  const atSec = clipToPlace.startFrame / fps;
  const atLabel = `${Math.floor(atSec / 60)}:${String(Math.floor(atSec % 60)).padStart(2, '0')}`;
  toast(
    replaceClipId
      ? `Replaced the take with a ${placed.durationSeconds.toFixed(1)}s ${placed.asset.name}.`
      : onOtherSequence
        ? `Added a ${placed.durationSeconds.toFixed(1)}s line at ${atLabel} on the original timeline.`
        : `Added a ${placed.durationSeconds.toFixed(1)}s line at ${atLabel}.`,
    'info',
  );
  // TTS usually ships with a script already; detect only when regenerate/create left a gap.
  const placedId = placed.clip?.id;
  if (placedId) scheduleAutoDetectScript(placedId, { delayMs: 150 });
}

/**
 * Voice jobs currently running, so the preview cache can get out of their way.
 *
 * The two features want the same card. Warming a still window runs ffmpeg at
 * concurrency 4 and up to three windows go at once, and the proxy builder adds
 * an NVENC encode on top; against that the TTS model's own decode loop slows
 * down by several times. Speech is the thing the user is waiting on, so it
 * wins - the cache is background work by definition and picks up afterwards.
 */
const activeVoiceJobs = new Set<string>();
const VOICE_WARM_HOLD = 'voice-job';

function trackVoiceJobLoad(job: PublicVoiceJob) {
  // A cloud take (ElevenLabs) takes nothing from this machine, so it has no
  // reason to hold the preview cache off. Pausing proxy builds and stills for
  // every queued line of a script is how a freshly recorded clip stayed red
  // for as long as the narration was being generated.
  if (job.provider === 'elevenlabs') return;
  const before = activeVoiceJobs.size;
  if (TERMINAL.has(job.status)) activeVoiceJobs.delete(job.id);
  else activeVoiceJobs.add(job.id);
  if (!before && activeVoiceJobs.size) holdScrubWarming(VOICE_WARM_HOLD);
  else if (before && !activeVoiceJobs.size) releaseScrubWarming(VOICE_WARM_HOLD);
}

/** True while any take that runs on this machine is queued, generating or being placed. */
export function isVoiceJobRunning() {
  return activeVoiceJobs.size > 0;
}

function ingest(job: PublicVoiceJob, fromList = false) {
  if (job.projectPath && openProjectPath() && !sameOpenProject(job.projectPath)) return;
  if (terminalJobs.has(job.id) && !TERMINAL.has(job.status)) return;
  const firstTerminal = TERMINAL.has(job.status) && !terminalJobs.has(job.id);
  if (TERMINAL.has(job.status)) terminalJobs.add(job.id);
  else watchedJobs.add(job.id);
  trackVoiceJobLoad(job);
  syncVoiceChatTask(job, firstTerminal, fromList);
  if (fromList) return;
  // Progressive: place each chunk as it lands while status is still generating.
  if (job.placed?.clip?.id && !appliedClipIds.has(job.placed.clip.id)) {
    applyPlacedTake(job);
  }
  if (job.status === 'done') appliedPlaced.add(job.id);
  if (TERMINAL.has(job.status)) replacementAnchors.delete(job.id);
}

export function installVoiceJobBridge(): () => void {
  const off = window.cuetwin?.onVoiceJob?.((payload) => ingest(payload as PublicVoiceJob));
  const reconcile = () => {
    void window.cuetwin?.listVoiceJobs?.(openProjectPath() || undefined).then((list) => {
      const live = new Set(
        (list || [])
          .filter((job) => !TERMINAL.has(String((job as PublicVoiceJob).status || '')))
          .map((job) => (job as PublicVoiceJob).id),
      );
      for (const task of getChatTasks()) {
        if (task.kind !== 'voice') continue;
        // Only rows this bridge made for main-process jobs. Chat's Approve
        // speech is a voice task too but runs in the renderer, so it is never
        // in main's list - dropping it here hid its row within 4 s.
        if (!watchedJobs.has(task.id)) continue;
        // Settled rows are held on purpose; only their own timer or the user
        // clears them.
        if (isSettledTask(task.id)) continue;
        if (!live.has(task.id)) dropChatTask(task.id);
      }
      // The live list is the authority on what is still running. A job that
      // died without a terminal update would otherwise stay in the active set
      // and keep the preview cache held off for the rest of the session.
      const had = activeVoiceJobs.size;
      for (const id of [...activeVoiceJobs]) {
        if (!live.has(id)) activeVoiceJobs.delete(id);
      }
      if (had && !activeVoiceJobs.size) releaseScrubWarming(VOICE_WARM_HOLD);
      for (const job of list || []) ingest(job as PublicVoiceJob, true);
    });
  };
  reconcile();
  const timer = window.setInterval(reconcile, 4000);
  return () => {
    off?.();
    window.clearInterval(timer);
    for (const id of [...settledTimers.keys()]) dismissSettledTask(id);
    activeVoiceJobs.clear();
    releaseScrubWarming(VOICE_WARM_HOLD);
  };
}
