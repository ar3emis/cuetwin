/** Lightweight app-wide notices - never dumped into the AI chat panel. */

export type ToastKind = 'info' | 'success' | 'error';

export interface ToastAction {
  id: string;
  label: string;
  kind?: 'primary' | 'ghost';
}

export interface ToastItem {
  id: number;
  key?: string;
  title?: string;
  message: string;
  kind: ToastKind;
  persist?: boolean;
  actions?: ToastAction[];
}

export interface NoticeOptions {
  kind?: ToastKind;
  title?: string;
  ttl?: number;
  persist?: boolean;
  key?: string;
  actions?: Array<ToastAction & { onClick?: () => void }>;
}

type Listener = (items: ToastItem[]) => void;

let seq = 1;
let items: ToastItem[] = [];
const listeners = new Set<Listener>();
const timers = new Map<number, number>();
const actionFns = new Map<string, () => void>();

function emit() {
  const snapshot = items.slice();
  listeners.forEach((fn) => fn(snapshot));
}

function clearToast(id: number) {
  const timer = timers.get(id);
  if (timer) window.clearTimeout(timer);
  timers.delete(id);
  for (const key of [...actionFns.keys()]) {
    if (key.startsWith(`${id}:`)) actionFns.delete(key);
  }
}

export function dismissNotice(id: number) {
  if (!items.some((item) => item.id === id)) return;
  clearToast(id);
  items = items.filter((item) => item.id !== id);
  emit();
}

export function dismissNoticeKey(key: string) {
  for (const item of items) {
    if (item.key === key) dismissNotice(item.id);
  }
}

/**
 * Every kind is shown. Errors linger long enough to be read and copied;
 * info/success clear themselves quickly so they never pile up over the
 * timeline. Callers that want silence should not call toast at all - a
 * message that is dropped here is a message the user never learns about.
 */
const TOAST_TTL: Record<ToastKind, number> = { info: 3000, success: 3000, error: 7000 };

/** Most recent notices win; older ones fall off so the corner never stacks up. */
const MAX_VISIBLE = 3;

export function toast(message: string, kind: ToastKind = 'info') {
  const text = String(message || '').trim();
  if (!text) return;
  showNotice(text, { kind, ttl: TOAST_TTL[kind] ?? TOAST_TTL.info });
}

/** Bottom-right notice. Use this for Help  ->  Check for Updates and similar. */
export function showNotice(message: string, options: NoticeOptions = {}) {
  const text = String(message || '').trim();
  const title = String(options.title || '').trim();
  if (!text && !title) return 0;
  // Keep keyed progress notices mounted: replacing the ID on each update
  // repeatedly restarted their fade-in animation and made them flicker.
  const existing = options.key ? items.find(item => item.key === options.key) : undefined;
  const id = existing?.id ?? seq++;
  if (existing) clearToast(id);
  const actions = (options.actions || []).map(({ id: actionId, label, kind }) => ({
    id: actionId,
    label,
    kind,
  }));
  for (const action of options.actions || []) {
    if (action.onClick) actionFns.set(`${id}:${action.id}`, action.onClick);
  }
  const item: ToastItem = {
    id,
    key: options.key,
    title: title || undefined,
    message: text,
    kind: options.kind || 'info',
    persist: !!options.persist,
    actions: actions.length ? actions : undefined,
  };
  const next = [...items.filter(previous => previous.id !== id), item];
  // Evicted notices release their timers and action handlers, otherwise a
  // timer fires later for an id that is already gone and the handler map
  // grows for the life of the window.
  for (const dropped of next.slice(0, Math.max(0, next.length - MAX_VISIBLE))) clearToast(dropped.id);
  items = next.slice(-MAX_VISIBLE);
  emit();
  if (!item.persist) {
    const timer = window.setTimeout(() => dismissNotice(id), options.ttl ?? 4500);
    timers.set(id, timer);
  }
  return id;
}

export function runToastAction(toastId: number, actionId: string) {
  actionFns.get(`${toastId}:${actionId}`)?.();
}

export function subscribeToasts(listener: Listener): () => void {
  listeners.add(listener);
  listener(items.slice());
  return () => {
    listeners.delete(listener);
  };
}
