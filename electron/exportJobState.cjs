/**
 * Pure helpers for the durable export queue. Kept free of Electron so tests
 * can cover tray visibility, crash recovery, and job ids without the app.
 */

const ACTIVE = new Set(['queued', 'preparing', 'rendering']);
const TERMINAL = new Set(['done', 'error', 'cancelled']);

function sanitizeJobId(id) {
  const raw = String(id || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 80);
  return raw || '';
}

function fileName(filePath) {
  if (!filePath) return '';
  const parts = String(filePath).split(/[/\\]/);
  return parts[parts.length - 1] || String(filePath);
}

function isActive(job) {
  return !!job && ACTIVE.has(job.status) && !job.cancelled;
}

function recoverInterrupted(jobs) {
  return (Array.isArray(jobs) ? jobs : []).map((job) => {
    if (!job || typeof job !== 'object') return job;
    if (job.cancelled) {
      return { ...job, status: 'cancelled', message: job.message || 'Cancelled.' };
    }
    if (job.status === 'preparing' || job.status === 'rendering') {
      return {
        ...job,
        status: 'queued',
        progress: 0,
        message: 'Waiting to resume...',
      };
    }
    return job;
  });
}

function publicJob(job) {
  if (!job) return null;
  return {
    id: job.id,
    status: job.status,
    progress: Number(job.progress) || 0,
    message: job.message || '',
    outputPath: job.outputPath || '',
    fileName: job.fileName || fileName(job.outputPath),
    createdAt: job.createdAt || 0,
    startedAt: job.startedAt || null,
    finishedAt: job.finishedAt || null,
    dismissed: !!job.dismissed,
    error: job.error || null,
    projectPath: job.projectPath || '',
  };
}

function visibleJobs(jobs) {
  return (Array.isArray(jobs) ? jobs : [])
    .filter((job) => job && !job.dismissed)
    .map(publicJob)
    .filter(Boolean)
    .sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));
}

function sameProjectPath(a, b) {
  const clean = (value) => String(value || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const left = clean(a);
  const right = clean(b);
  return !!left && left === right;
}

function currentSessionJobs(jobs, sessionStartedAt, projectPath = '') {
  return visibleJobs(jobs).filter((job) => {
    // A running export follows the user across project tabs: switching tabs
    // used to hide the progress it was still making. Finished notices stay
    // with the project they belong to.
    if (isActive(job)) return true;
    if (projectPath && !sameProjectPath(job.projectPath, projectPath)) return false;
    return Number(job.finishedAt || 0) >= sessionStartedAt;
  });
}

function pruneJobs(jobs, now = Date.now()) {
  const week = 7 * 24 * 60 * 60 * 1000;
  return (Array.isArray(jobs) ? jobs : []).filter((job) => {
    if (!job) return false;
    if (isActive(job)) return true;
    if (!job.dismissed) return true;
    const stamp = Number(job.finishedAt || job.createdAt || 0);
    return now - stamp < week;
  });
}

function traySummary(jobs) {
  const vis = visibleJobs(jobs);
  const running = vis.filter((job) => ACTIVE.has(job.status));
  const failed = vis.filter((job) => job.status === 'error');
  const done = vis.filter((job) => job.status === 'done');
  const count = vis.length;
  let title = '';
  let detail = '';
  if (!count) {
    title = '';
  } else if (running.length === 1 && count === 1) {
    const job = running[0];
    const pct = Math.max(0, Math.min(100, Number(job.progress) || 0));
    title = pct > 0 ? `Exporting ${pct.toFixed(pct >= 10 ? 0 : 1)}%` : 'Exporting';
    detail = job.message || job.fileName || '';
  } else if (running.length > 0) {
    title = running.length === 1 ? 'Exporting' : `${running.length} exporting`;
    if (count > running.length) title += ` - ${count}`;
    detail = running[0].fileName || running[0].message || '';
  } else if (failed.length && !done.length) {
    title = failed.length === 1 ? 'Export failed' : `${failed.length} exports failed`;
    detail = failed[0].message || failed[0].fileName || '';
  } else if (done.length && !failed.length) {
    title = done.length === 1 ? 'Export ready' : `${done.length} exports ready`;
    detail = done[0].fileName || '';
  } else {
    title = `${count} export notices`;
    detail = '';
  }
  return {
    count,
    running: running.length,
    failed: failed.length,
    done: done.length,
    title,
    detail,
    tone: failed.length && !running.length ? 'error' : done.length && !running.length ? 'done' : running.length ? 'running' : '',
  };
}

function sameOutputPath(a, b) {
  const left = String(a || '').replace(/\\/g, '/').toLowerCase();
  const right = String(b || '').replace(/\\/g, '/').toLowerCase();
  return !!left && left === right;
}

function findActiveOutput(jobs, outputPath) {
  return (Array.isArray(jobs) ? jobs : []).find(
    (job) => isActive(job) && sameOutputPath(job.outputPath, outputPath),
  );
}

module.exports = {
  ACTIVE,
  TERMINAL,
  sanitizeJobId,
  fileName,
  isActive,
  recoverInterrupted,
  publicJob,
  visibleJobs,
  sameProjectPath,
  currentSessionJobs,
  pruneJobs,
  traySummary,
  sameOutputPath,
  findActiveOutput,
};
