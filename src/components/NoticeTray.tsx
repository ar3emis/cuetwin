import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useProjectStore } from '../store/projectStore';
import { toast } from '../ui/toast';
import { useProjectTransfer, type ProjectTransferNotice } from '../ui/projectTransfer';
import type { ExportJob } from '../types';

function fileName(path?: string) {
  if (!path) return '';
  const parts = path.split(/[/\\]/);
  return parts[parts.length - 1] || path;
}

function isRunning(job: ExportJob) {
  return job.status === 'queued' || job.status === 'preparing' || job.status === 'rendering';
}

function activeExport(jobs: TrayJob[]) {
  return jobs.find((job) => job.status === 'rendering')
    || jobs.find((job) => job.status === 'preparing')
    || jobs.find((job) => job.status === 'queued');
}

type TrayJob = ExportJob | ProjectTransferNotice;

function jobTitle(job: TrayJob) {
  if ('direction' in job) {
    const action = job.direction === 'export' ? 'export' : 'import';
    if (isRunning(job)) return job.direction === 'export' ? 'Exporting project' : 'Importing project';
    if (job.status === 'done') return job.direction === 'export' ? 'CuePack ready' : 'Project imported';
    return `Project ${action} ${job.status === 'cancelled' ? 'cancelled' : 'failed'}`;
  }
  if (isRunning(job)) return 'Exporting';
  if (job.status === 'done') return 'Export successful';
  if (job.status === 'cancelled') return 'Export cancelled';
  return 'Export failed';
}

function syncStore(jobs: ExportJob[]) {
  const running = activeExport(jobs);
  const latest = running || jobs[0];
  const setExportJob = useProjectStore.getState().setExportJob;
  if (!latest) {
    setExportJob({
      status: 'idle',
      progress: 0,
      message: '',
      outputPath: undefined,
      fileName: undefined,
      projectPath: undefined,
      hidden: false,
    });
    return;
  }
  setExportJob({
    id: latest.id,
    status: latest.status === 'queued' ? 'preparing' : latest.status,
    progress: latest.progress,
    message: latest.message,
    outputPath: latest.outputPath,
    fileName: latest.fileName,
    projectPath: latest.projectPath,
    hidden: false,
  });
}

export const NoticeTray: React.FC = () => {
  const [videoJobs, setJobs] = useState<ExportJob[]>([]);
  const transferJobs = useProjectTransfer((state) => state.jobs);
  const jobs: TrayJob[] = useMemo(() => [...transferJobs, ...videoJobs], [transferJobs, videoJobs]);
  const [open, setOpen] = useState(false);
  const [menuBox, setMenuBox] = useState<{ top: number; left: number; width: number } | null>(null);
  const trayRef = useRef<HTMLDivElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const bridge = window.cuetwin;
    if (!bridge?.listExportJobs) return;
    let offList: (() => void) | undefined;
    let disposed = false;
    let receivedUpdate = false;
    const apply = (next: ExportJob[]) => {
      if (disposed) return;
      const visible = (next || []).filter((job) => !job.dismissed && !job.hidden);
      setJobs(visible);
      syncStore(visible);
      // A video export never opens the tray on its own: the chip carries the
      // file name, percentage and done/failed tint, and the dropdown opens only
      // when it is clicked. (Project transfers below still open it.)
      if (!visible.length && !useProjectTransfer.getState().jobs.length) setOpen(false);
    };
    offList = bridge.onExportJobs?.((next) => {
      receivedUpdate = true;
      apply(next);
    });
    void bridge.listExportJobs().then((res) => {
      if (!receivedUpdate && res?.jobs) apply(res.jobs);
    });
    return () => {
      disposed = true;
      offList?.();
    };
  }, []);

  const transferStatus = transferJobs.map(job => `${job.id}:${job.status}`).join('|');
  useEffect(() => {
    if (transferStatus) setOpen(true);
  }, [transferStatus]);

  useEffect(() => {
    if (!open) {
      setMenuBox(null);
      return;
    }
    const place = () => {
      const el = trayRef.current;
      if (!el) return;
      const r = el.getBoundingClientRect();
      if (r.width < 8 || r.height < 8) {
        setMenuBox(null);
        return;
      }
      setMenuBox({
        top: Math.round(r.bottom + 6),
        left: Math.round(r.left),
        width: Math.max(Math.round(r.width), 240),
      });
    };
    place();
    const io = typeof IntersectionObserver === 'function'
      ? new IntersectionObserver(() => place(), { threshold: 0.01 })
      : null;
    if (io && trayRef.current) io.observe(trayRef.current);
    window.addEventListener('resize', place);
    return () => {
      io?.disconnect();
      window.removeEventListener('resize', place);
    };
  }, [open, jobs.length]);

  useEffect(() => {
    if (!open) return;
    const onDoc = (event: MouseEvent) => {
      const target = event.target as Node;
      if (trayRef.current?.contains(target) || dropdownRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const activeJob = activeExport(jobs);
  const summary = useMemo(() => {
    const running = jobs.filter(isRunning);
    const failed = jobs.filter((job) => job.status === 'error');
    const done = jobs.filter((job) => job.status === 'done');
    if (!jobs.length) return { title: '', tone: '', progress: 0 };
    if (running.length) {
      const job = activeJob!;
      const progress = Math.max(0, Math.min(100, Number(job.progress) || 0));
      return {
        title: `${running.length === 1 ? jobTitle(job) : `${running.length} transfers`} ${progress.toFixed(progress >= 10 ? 0 : 1)}%`,
        tone: 'running',
        progress,
      };
    }
    if (failed.length && !done.length) {
      return {
        title: failed.length === 1 ? 'Export failed' : `${failed.length} failed`,
        tone: 'error',
        progress: 0,
      };
    }
    if (done.length && !failed.length) {
      return {
        title: done.length === 1 ? 'Export ready' : `${done.length} ready`,
        tone: 'done',
        progress: 100,
      };
    }
    return { title: `${jobs.length} notices`, tone: '', progress: 0 };
  }, [jobs, activeJob]);

  /**
   * Closing a notice for an export that is still encoding stops it. Hiding it
   * and letting ffmpeg run on is what made the next export queue behind one
   * the user thought they had cancelled.
   */
  const close = (job: TrayJob) => {
    if ('direction' in job) {
      if (isRunning(job)) job.cancel();
      else useProjectTransfer.getState().removeJob(job.id);
      return;
    }
    const bridge = window.cuetwin;
    if (!job.id) return;
    if (!isRunning(job)) {
      void bridge?.dismissExportJob?.(job.id);
      return;
    }
    void (bridge?.cancelExportJob
      ? bridge.cancelExportJob(job.id).then((res) => {
        if (res?.ok) toast('Export cancelled.');
        else if (res?.error) toast(res.error, 'error');
      })
      : bridge?.dismissExportJob?.(job.id));
  };

  /**
   * Opening the folder is how a finished export is read; the notice has done
   * its job by then, so it clears itself instead of waiting to be dismissed.
   */
  const openFolder = (target?: string, id?: string) => {
    if (!target) return;
    void window.cuetwin?.revealInFolder?.(target);
    if (id && useProjectTransfer.getState().jobs.some(job => job.id === id)) useProjectTransfer.getState().removeJob(id);
    else if (id) void window.cuetwin?.dismissExportJob?.(id);
    setOpen(false);
  };

  const menu = open && menuBox && jobs.length > 0
    ? createPortal(
      <div
        ref={dropdownRef}
        className="notice-tray-dropdown"
        role="listbox"
        style={{ top: menuBox.top, left: menuBox.left, width: menuBox.width }}
      >
        {jobs.map((job) => {
          const progress = Math.max(0, Math.min(100, Number(job.progress) || 0));
          const running = isRunning(job);
          return (
            <article
              key={job.id || job.outputPath || job.message}
              className={`notice-tray-item notice-tray-item-${job.status}`}
              role="option"
              aria-selected={false}
            >
              <div className="notice-tray-item-head">
                <strong>{jobTitle(job)}</strong>
                <button
                  type="button"
                  className="notice-tray-close"
                  aria-label={running ? 'Cancel this export' : 'Dismiss'}
                  title={running ? 'Cancel this export' : 'Dismiss this notice'}
                  onClick={() => close(job)}
                >
                  x
                </button>
              </div>
              <p title={job.outputPath}>
                {job.fileName || fileName(job.outputPath) || 'Video export'}
                {job.projectPath ? ` - ${fileName(job.projectPath).replace(/\.cuetwin\.json$/i, '')}` : ''}
              </p>
              {running && (
                <>
                  <div className="notice-tray-meta">
                    <span>
                      {job.message || 'Starting...'}
                    </span>
                    <span>{progress.toFixed(progress >= 10 ? 0 : 1)}%</span>
                  </div>
                  <div
                    className="progress export-progress"
                    style={{ ['--export-progress' as string]: String(progress / 100) }}
                  >
                    <div />
                  </div>
                </>
              )}
              {job.status === 'done' && (
                <>
                  {'direction' in job && <p>{job.message}</p>}
                  <div className="notice-tray-actions">
                    <button type="button" className="btn primary" onClick={() => openFolder(job.outputPath, job.id)}>
                      Open folder
                    </button>
                  </div>
                </>
              )}
              {(job.status === 'error' || job.status === 'cancelled') && <p>{job.message || 'The export did not finish.'}</p>}
            </article>
          );
        })}
      </div>,
      document.body,
    )
    : null;

  return (
    <div className="notice-tray" ref={trayRef}>
      {jobs.length > 0 && (
        <button
          type="button"
          className={`notice-tray-chip notice-tray-${summary.tone || 'idle'}${open ? ' open' : ''}`}
          aria-expanded={open}
          aria-haspopup="listbox"
          title={activeJob ? `${summary.title} - ${activeJob.fileName || fileName(activeJob.outputPath)} - ${fileName(activeJob.projectPath).replace(/\.cuetwin\.json$/i, '')}` : summary.title}
          onClick={() => setOpen((v) => !v)}
        >
          <span className="notice-tray-chip-copy">
            {activeJob ? activeJob.fileName || fileName(activeJob.outputPath) || 'Exporting' : summary.title}
          </span>
          {activeJob && (
            <span className="notice-tray-chip-status">
              {summary.progress.toFixed(summary.progress >= 10 ? 0 : 1)}%
            </span>
          )}
          {jobs.length > 1 && <span className="notice-tray-count">{jobs.length}</span>}
 <span className="notice-tray-caret" aria-hidden>{open ? '' : ''}</span>
        </button>
      )}
      {menu}
    </div>
  );
};
