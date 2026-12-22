import { useSyncExternalStore } from 'react';

/**
 * "Cache this section so it plays smoothly", on demand.
 *
 * The background loop already builds playback proxies, but only while the
 * timeline is idle and one file at a time - which is right for work nobody
 * asked for, and wrong when the user has just pressed a button and is waiting.
 * This is the same work, started now, reported, and cancellable.
 *
 * App owns the runner because it holds the bridge and the project store; the
 * preview panel only needs to start it and read progress, so the two talk
 * through this module rather than through props threaded across the app.
 */
export type PreviewCacheJob = {
  running: boolean;
  done: number;
  total: number;
  /** File currently being built, for the status line. */
  current: string;
  error: string | null;
  /** Set when a run finishes, so the UI can say what happened. */
  finishedAt: number | null;
  built: number;
};

const IDLE: PreviewCacheJob = {
  running: false, done: 0, total: 0, current: '', error: null, finishedAt: null, built: 0,
};

let job: PreviewCacheJob = IDLE;
const listeners = new Set<() => void>();

function emit() {
  listeners.forEach((fn) => fn());
}

function set(next: Partial<PreviewCacheJob>) {
  job = { ...job, ...next };
  emit();
}

export type PreviewCacheRunner = (
  report: (progress: { done: number; total: number; current: string }) => void,
  signal: AbortSignal,
) => Promise<{ built: number }>;

let runner: PreviewCacheRunner | null = null;
let controller: AbortController | null = null;

export function setPreviewCacheRunner(next: PreviewCacheRunner | null) {
  runner = next;
}

export function isPreviewCacheRunning() {
  return job.running;
}

export function subscribePreviewCacheJob(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function previewCacheJob() {
  return job;
}

export function usePreviewCacheJob(): PreviewCacheJob {
  return useSyncExternalStore(subscribePreviewCacheJob, previewCacheJob, () => IDLE);
}

export function cancelPreviewCache() {
  controller?.abort();
}

/** Start caching. A second call while one is running is a no-op, not a queue. */
export async function requestPreviewCache(): Promise<void> {
  if (job.running || !runner) return;
  controller = new AbortController();
  set({ running: true, done: 0, total: 0, current: '', error: null, finishedAt: null, built: 0 });
  try {
    const result = await runner(
      ({ done, total, current }) => set({ done, total, current }),
      controller.signal,
    );
    set({ running: false, finishedAt: Date.now(), built: result.built, current: '' });
  } catch (err) {
    const aborted = controller.signal.aborted;
    set({
      running: false,
      current: '',
      finishedAt: Date.now(),
      error: aborted ? null : String((err as Error)?.message || err),
    });
  } finally {
    controller = null;
  }
}
