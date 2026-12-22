import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { AIModelInfo, AIModelStoreStatus } from '../types';

/**
 * First-run / Help > AI Models. The assistant's weights are not in the
 * installer; they download here from their pinned upstream Hugging Face
 * revisions, resume after interruptions and are checksum-verified.
 * Editing, preview and export work without any model, so this can be skipped.
 */
// Decimal GB, matching the sizes on Hugging Face and in CueTwin's messages.
function gb(bytes: number) {
  return `${(bytes / 1e9).toFixed(bytes >= 10e9 ? 0 : 1)} GB`;
}

function statusText(m: AIModelInfo) {
  switch (m.status) {
    case 'installed': return 'Installed';
    case 'downloading': return `Downloading ${gb(m.received)} of ${gb(m.bytes)}`;
    case 'verifying': return 'Verifying checksum...';
    case 'paused': return m.received ? `Paused at ${gb(m.received)} of ${gb(m.bytes)}` : 'Paused';
    case 'error': return m.error || 'Download failed';
    default: return 'Not downloaded';
  }
}

export function ModelSetupDialog({ open, onClose, firstRun = false }: { open: boolean; onClose: () => void; firstRun?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [status, setStatus] = useState<AIModelStoreStatus | null>(null);
  const api = window.cuetwin;

  const refresh = useCallback(() => {
    void api?.modelsStatus?.().then(setStatus).catch(() => setStatus(null));
  }, [api]);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) { dialog.showModal(); refresh(); }
    else if (!open && dialog.open) dialog.close();
  }, [open, refresh]);

  useEffect(() => {
    if (!open || !api?.onModelsProgress) return;
    const off = api.onModelsProgress((ev) => {
      setStatus((prev) => {
        if (!prev) return prev;
        const models = prev.models.map((m) => (m.id !== ev.id ? m : {
          ...m,
          status: (ev.status as AIModelInfo['status']) || m.status,
          received: ev.received ?? m.received,
          error: ev.error ?? null,
          installed: ev.status === 'installed' ? true : m.installed,
        }));
        return { ...prev, models, requiredMissing: models.some((m) => m.required && !m.installed) };
      });
      if (ev.status === 'installed' || ev.status === 'error') refresh();
    });
    return off;
  }, [open, api, refresh]);

  if (!api?.modelsStatus) return null;
  const models = status?.models || [];
  const missingBytes = models.filter((m) => !m.installed).reduce((sum, m) => sum + m.bytes - (m.received || 0), 0);
  const anyActive = models.some((m) => m.status === 'downloading' || m.status === 'verifying');

  const close = (skip: boolean) => {
    if (skip) void api.modelsDismiss?.();
    onClose();
  };

  return (
    <dialog ref={ref} className="license-dialog model-setup-dialog" onCancel={(e) => { e.preventDefault(); close(firstRun); }}>
      <div className="license-heading">
        <h2>{firstRun ? 'Set up CueTwin AI' : 'AI Models'}</h2>
        <button type="button" className="btn ghost" onClick={() => close(firstRun)} aria-label="Close">x</button>
      </div>
      <p className="model-setup-intro">
        The AI assistant runs entirely on this PC and needs its model files. They are downloaded once from their
        official Hugging Face repositories and checked against pinned checksums. Editing, preview and export work
        without them. Downloads continue in the background and resume if interrupted.
      </p>
      <ul className="model-setup-list">
        {models.map((m) => {
          const pct = m.bytes ? Math.min(100, Math.round(((m.installed ? m.bytes : m.received) / m.bytes) * 100)) : 0;
          const active = m.status === 'downloading' || m.status === 'verifying';
          return (
            <li key={m.id} className={`model-setup-item ${m.status}`}>
              <div className="model-setup-row">
                <strong>{m.label}</strong>
                <span className={`model-setup-badge ${m.required ? 'required' : 'optional'}`}>{m.required ? 'Required for AI' : 'Optional'}</span>
                <span className="model-setup-size">{gb(m.bytes)}</span>
              </div>
              <div className="model-setup-meta">{m.feature} · {m.baseModel} · {m.license} · {m.source}</div>
              <div className="model-setup-progress" aria-label={`${m.label} progress`}>
                <div className="model-setup-bar" style={{ width: `${pct}%` }} />
              </div>
              <div className="model-setup-row">
                <span className="model-setup-status">{statusText(m)}</span>
                {!m.installed && !active && (
                  <button type="button" className="btn primary" onClick={() => { void api.modelsDownload?.(m.id).then(refresh); }}>
                    {m.status === 'paused' || m.received ? 'Resume' : m.status === 'error' ? 'Retry' : 'Download'}
                  </button>
                )}
                {m.status === 'downloading' && (
                  <button type="button" className="btn" onClick={() => { void api.modelsPause?.(m.id); }}>Pause</button>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      <div className="model-setup-footer">
        <span>{missingBytes > 0 ? `Remaining: ${gb(missingBytes)}` : 'All models installed.'}</span>
        <button type="button" className="link-button" onClick={() => { void api.modelsOpenFolder?.(); }}>Open models folder</button>
        <button type="button" className="btn" onClick={() => close(true)}>
          {status?.requiredMissing ? (anyActive ? 'Continue in background' : 'Skip for now') : 'Done'}
        </button>
      </div>
    </dialog>
  );
}
