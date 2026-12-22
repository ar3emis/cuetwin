/**
 * Chat/voice generation that outlives the chat panel.
 *
 * Opening Voice Studio, collapsing the dock, or switching AI tabs must not
 * abort a run or forget that one is in flight. Controllers live here, not in
 * React state, so unmounting AIAssistant cannot cancel work.
 */

export type ChatTaskKind = 'chat' | 'voice';

export type ChatTask = {
  id: string;
  kind: ChatTaskKind;
  title: string;
  progress: string;
  thinking: string;
  startedAt: number;
  elapsed: number;
  clipId?: string | null;
  startFrame?: number | null;
  /** Voice takes: expected wall-clock seconds on this machine, for the progress bar. */
  expectedSeconds?: number;
  /** Voice takes: real progress so far (chunks done), 0..1 - the bar never shows less. */
  progressFloor?: number;
  /**
   * Over - failed or cancelled - and kept in the list only so its message
   * stays readable. Not work in flight: nothing that asks "is CueTwin busy"
   * may count it, and its clock does not run.
   */
  settled?: boolean;
};

type Listener = () => void;

type StartChatTaskOpts = {
  id?: string;
  clipId?: string | null;
  startFrame?: number | null;
  settled?: boolean;
  onAbort?: () => void;
  expectedSeconds?: number;
  /** When the work really began (a job restored after a restart started earlier). */
  startedAt?: number;
};

const handles = new Map<string, AbortController>();
const aborts = new Map<string, () => void>();
const listeners = new Set<Listener>();
let tasks: ChatTask[] = [];
let snapshot: ChatTask[] = [];
let tick: ReturnType<typeof setInterval> | undefined;

function emit() {
  snapshot = tasks.slice();
  listeners.forEach((fn) => fn());
}

function ensureTick() {
  if (tick) return;
  tick = setInterval(() => {
    if (!tasks.length) {
      clearInterval(tick);
      tick = undefined;
      return;
    }
    const now = Date.now();
    tasks = tasks.map((task) =>
      task.settled
        ? task
        : {
            ...task,
            elapsed: Math.round((now - task.startedAt) / 1000),
          },
    );
    emit();
  }, 1000);
}

function newTaskId() {
  return typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID()
    : `task-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

export function subscribeChatTasks(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getChatTasks(): ChatTask[] {
  return snapshot;
}

export function startChatTask(
  kind: ChatTaskKind,
  title: string,
  opts?: StartChatTaskOpts,
): { id: string; signal: AbortSignal } {
  const id = opts?.id || newTaskId();
  const existing = handles.get(id);
  if (existing) {
    tasks = tasks.map((task) =>
      task.id === id
        ? {
            ...task,
            title,
            clipId: opts?.clipId ?? task.clipId,
            startFrame: opts?.startFrame ?? task.startFrame,
          }
        : task,
    );
    emit();
    if (opts?.onAbort) aborts.set(id, opts.onAbort);
    return { id, signal: existing.signal };
  }
  const ac = new AbortController();
  handles.set(id, ac);
  if (opts?.onAbort) aborts.set(id, opts.onAbort);
  ac.signal.addEventListener('abort', () => {
    const fn = aborts.get(id);
    aborts.delete(id);
    try {
      fn?.();
    } catch {
      /* cancel must not throw into the abort path */
    }
  });
  tasks = [
    ...tasks,
    {
      id,
      kind,
      title,
      progress: kind === 'voice' ? 'Generating speech...' : 'Planning the edit...',
      thinking: '',
      startedAt: opts?.startedAt ?? Date.now(),
      elapsed: opts?.startedAt ? Math.max(0, Math.round((Date.now() - opts.startedAt) / 1000)) : 0,
      clipId: opts?.clipId ?? null,
      startFrame: opts?.startFrame ?? null,
      ...(opts?.expectedSeconds ? { expectedSeconds: opts.expectedSeconds } : {}),
      ...(opts?.settled ? { settled: true } : {}),
    },
  ];
  emit();
  ensureTick();
  return { id, signal: ac.signal };
}

export function patchChatTask(
  taskId: string,
  fields: Partial<Pick<ChatTask, 'title' | 'clipId' | 'startFrame' | 'progress' | 'expectedSeconds' | 'progressFloor'>>,
) {
  let changed = false;
  tasks = tasks.map((task) => {
    if (task.id !== taskId) return task;
    const next = { ...task, ...fields, id: task.id, kind: task.kind };
    if (
      next.title === task.title &&
      next.clipId === task.clipId &&
      next.startFrame === task.startFrame &&
      next.progress === task.progress &&
      next.expectedSeconds === task.expectedSeconds &&
      next.progressFloor === task.progressFloor
    ) {
      return task;
    }
    changed = true;
    return next;
  });
  if (changed) emit();
}

export function setChatTaskProgress(taskId: string, progress: string, kind?: string) {
  const raw = String(progress || '');
  if (kind !== 'thinking' && !raw.trim()) return;
  if (kind === 'thinking' && !raw) return;
  let changed = false;
  tasks = tasks.map((task) => {
    if (task.id !== taskId) return task;
    if (kind === 'thinking') {
      const thinking = `${task.thinking}${raw}`.slice(-12000);
      const waiting =
        !task.progress ||
        task.progress === 'Working on your edit...' ||
        task.progress === 'Planning the edit...';
      changed = true;
      return {
        ...task,
        thinking,
        progress: waiting ? 'Thinking...' : task.progress,
      };
    }
    const line = raw.replace(/\s+/g, ' ').trim();
    if (!line || task.progress === line) return task;
    changed = true;
    return { ...task, progress: line };
  });
  if (changed) emit();
}

/**
 * Voice rows the user stopped. A stopped take closes at once instead of
 * lingering as "Stopping..." / "Cancelled."; the job bridge checks this so a
 * poll that still lists the job as running cannot bring the row back.
 */
const stoppedVoiceIds = new Set<string>();

export function wasVoiceTaskStopped(taskId: string) {
  return stoppedVoiceIds.has(taskId);
}

export function stopChatTask(taskId: string) {
  const task = tasks.find((item) => item.id === taskId);
  handles.get(taskId)?.abort();
  if (task?.kind === 'voice') {
    stoppedVoiceIds.add(taskId);
    dropChatTask(taskId);
    return;
  }
  tasks = tasks.map((task) => (task.id === taskId ? { ...task, progress: 'Stopping...' } : task));
  emit();
}

export function stopAllChatTasks(onStopAll?: () => void) {
  for (const ac of handles.values()) ac.abort();
  onStopAll?.();
  for (const task of tasks) {
    if (task.kind === 'voice') stoppedVoiceIds.add(task.id);
  }
  tasks = tasks
    .filter((task) => task.kind !== 'voice')
    .map((task) => ({ ...task, progress: 'Stopping...' }));
  for (const id of stoppedVoiceIds) {
    handles.delete(id);
    aborts.delete(id);
  }
  emit();
}

export function dropChatTask(taskId: string) {
  handles.delete(taskId);
  aborts.delete(taskId);
  tasks = tasks.filter((task) => task.id !== taskId);
  emit();
  if (!tasks.length && tick) {
    clearInterval(tick);
    tick = undefined;
  }
}

export function chatTaskSignal(taskId: string): AbortSignal | undefined {
  return handles.get(taskId)?.signal;
}
