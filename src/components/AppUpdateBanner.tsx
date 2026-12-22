import React, { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { getChatTasks, subscribeChatTasks } from '../ai/chatRuntime';
import { BellIcon } from './Icons';
import type { AppUpdateInfo, AppUpdateStatus } from '../types';

interface Props {
  /** Bumped by Help -> Check for Updates: opens the panel. */
  openToken?: number;
}

/**
 * Notification bell for task progress and staged builds.
 *
 * A newly staged build opens this panel once. The dot stays until CueTwin is
 * closed and the queued update is applied; staging never interrupts editing.
 *
 * The panel is portaled to document.body so topbar overflow / flex scroll
 * never clips it into scrollbar arrows.
 */
export const AppUpdateBanner: React.FC<Props> = ({ openToken = 0 }) => {
  const taskCount = useSyncExternalStore(subscribeChatTasks, getChatTasks, getChatTasks).length;
  const [status, setStatus] = useState<AppUpdateStatus | null>(null);
  const [open, setOpen] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [installError, setInstallError] = useState('');
  const [panelBox, setPanelBox] = useState<{ top: number; right: number } | null>(null);
  /** Ids seen since launch, so "2 updates" can collapse to the newest one. */
  const seenIds = useRef(new Set<string>());
  const wrapRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let mounted = true;
    const apply = (next: AppUpdateStatus | null | undefined) => {
      if (!mounted) return;
      if (next?.ready && next.update?.id) {
        const id = String(next.update.id);
        if (!seenIds.current.has(id)) setOpen(true);
        seenIds.current.add(id);
      }
      setStatus(next || null);
    };
    void window.cuetwin?.getAppUpdateStatus?.().then(apply).catch(() => undefined);
    const off = window.cuetwin?.onAppUpdate?.(apply);
    return () => {
      mounted = false;
      off?.();
    };
  }, []);

  useEffect(() => {
    if (openToken) setOpen(true);
  }, [openToken]);

  /** The pending manifest is the newest staged build; older ones are gone. */
  const update: AppUpdateInfo | null = status?.ready ? status.update ?? null : null;

  const collapsedCount = seenIds.current.size;
  const dot = Boolean(update);

  const install = async () => {
    if (installing) return;
    setInstalling(true);
    setInstallError('');
    try {
      const result = await window.cuetwin?.installAppUpdate();
      if (!result?.ok) setInstallError(result?.error || 'Could not start the update.');
    } catch (error) {
      setInstallError(error instanceof Error ? error.message : 'Could not start the update.');
    } finally {
      setInstalling(false);
    }
  };

  useLayoutEffect(() => {
    if (!open) {
      setPanelBox(null);
      return;
    }
    const place = () => {
      const el = wrapRef.current;
      if (!el) return;
      const r = el.getBoundingClientRect();
      setPanelBox({
        top: Math.round(r.bottom + 8),
        right: Math.round(window.innerWidth - r.right),
      });
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (wrapRef.current?.contains(target) || panelRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const panel = (
    <div
      ref={panelRef}
      className="app-update-panel is-portal"
      role="dialog"
      aria-label="Notifications"
      aria-hidden={!open}
      style={open && panelBox
        ? { top: panelBox.top, right: panelBox.right, left: 'auto' }
        : { display: 'none' }}
    >
      {update ? (
        <>
          <div className="app-update-copy">
            <span>Update ready</span>
            <strong>{update.title}</strong>
            {update.notes && <p>{update.notes}</p>}
            {collapsedCount > 1 && (
              <p className="app-update-meta">
                Latest of {collapsedCount} staged updates - older ones are replaced.
              </p>
            )}
            <p>
              {update.kind === 'installer'
                ? 'Downloaded and verified. Install now to close CueTwin normally, update it and reopen it. Nothing installs until you click.'
                : 'Install now to update and restart. Or keep working: closing CueTwin normally installs the update without reopening it.'}
            </p>
            <button className="btn primary" disabled={installing || !status?.packaged} onClick={() => void install()}>
              {installing ? 'Preparing update...' : 'Install update & restart'}
            </button>
            {installError && <p role="alert">{installError}</p>}
          </div>
        </>
      ) : taskCount === 0 ? (
        <div className="app-update-copy">
          <span>Notifications</span>
          <strong>CueTwin is up to date</strong>
          <p>New builds appear here and install when CueTwin closes.</p>
        </div>
      ) : null}
      <div id="notification-task-slot" className="notification-task-slot" />
    </div>
  );

  return (
    <div className="app-update-notice" ref={wrapRef}>
      <button
        type="button"
        className={`btn ghost app-update-bell${open ? ' open' : ''}${dot ? ' has-update' : ''}`}
        onClick={() => setOpen((v) => !v)}
        title={taskCount ? `${taskCount} task${taskCount === 1 ? '' : 's'} in notifications` : update ? `Update ready: ${update.title}` : 'Notifications'}
        aria-label={taskCount ? `Notifications - ${taskCount} task${taskCount === 1 ? '' : 's'}` : update ? 'Notifications - an update is ready' : 'Notifications'}
        aria-expanded={open}
        aria-haspopup="dialog"
      >
        <BellIcon size={16} />
        {dot && <span className="app-update-dot" aria-hidden />}
        {taskCount > 0 && <span className="notification-task-count" aria-hidden>{taskCount}</span>}
      </button>
      {createPortal(panel, document.body)}
    </div>
  );
};
