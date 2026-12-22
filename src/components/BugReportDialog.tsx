import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { BugReportDraft, BugReportPrepared, BugReportSendResult } from '../types';

/**
 * Help > Report a Bug. Reports are filed as PUBLIC GitHub issues, so the
 * dialog always shows the redacted payload (built and redacted in the main
 * process) before anything is sent, and only that previewed payload is sent.
 */
const DRAFT_KEY = 'cuetwin_bug_report_draft_v1';
const PRIVACY_URL_LABEL = 'cuetwin.netlify.app/privacy';

type Stage = 'edit' | 'preparing' | 'preview' | 'sending' | 'sent' | 'failed';
type Queued = { id: string; queuedAt: string; title: string; error?: string };

const emptyDraft: BugReportDraft = { title: '', description: '', steps: '', expected: '', contactEmail: '' };

function loadDraft(): BugReportDraft {
  try {
    const saved = JSON.parse(localStorage.getItem(DRAFT_KEY) || 'null');
    return saved && typeof saved === 'object' ? { ...emptyDraft, ...saved } : emptyDraft;
  } catch {
    return emptyDraft;
  }
}

export const BugIcon: React.FC<{ size?: number }> = ({ size = 15 }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5}
    strokeLinecap="round" strokeLinejoin="round" aria-hidden focusable={false}>
    <rect x="4.5" y="5" width="7" height="8.5" rx="3.5" />
    <path d="M6 5.2a2 2 0 0 1 4 0M8 7.5v6M4.5 8.5H2.5M11.5 8.5h2M4.8 11.5l-1.8 1.2M11.2 11.5l1.8 1.2M5 6.3 3.3 5M11 6.3 12.7 5" />
  </svg>
);

export function BugReportButton({ onClick }: { onClick: () => void }) {
  if (!window.cuetwin?.bugReportPrepare) return null;
  return (
    <button type="button" className="btn ghost bug-report-button" onClick={onClick} title="Report a bug" aria-label="Report a bug">
      <BugIcon />
    </button>
  );
}

export function BugReportDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [draft, setDraft] = useState<BugReportDraft>(loadDraft);
  const [includeScreenshot, setIncludeScreenshot] = useState(true);
  const [includeLogs, setIncludeLogs] = useState(true);
  const [stage, setStage] = useState<Stage>('edit');
  const [prepared, setPrepared] = useState<Extract<BugReportPrepared, { ok: true }> | null>(null);
  const [result, setResult] = useState<BugReportSendResult | null>(null);
  const [error, setError] = useState('');
  const [queue, setQueue] = useState<Queued[]>([]);
  const api = window.cuetwin;

  const refreshQueue = useCallback(() => {
    void api?.bugReportQueue?.().then(setQueue).catch(() => setQueue([]));
  }, [api]);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
      refreshQueue();
      setStage((s) => (s === 'sent' ? 'edit' : s));
    } else if (!open && dialog.open) dialog.close();
    // Only on open/close: `review` hides the dialog itself while it captures.
  }, [open, refreshQueue]);

  useEffect(() => {
    try { localStorage.setItem(DRAFT_KEY, JSON.stringify(draft)); } catch { /* private mode */ }
  }, [draft]);

  if (!api?.bugReportPrepare) return null;
  const busy = stage === 'preparing' || stage === 'sending';
  const set = (key: keyof BugReportDraft) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
    setDraft((d) => ({ ...d, [key]: e.target.value }));

  const review = async () => {
    setError('');
    setStage('preparing');
    // Hide the dialog for a moment so the screenshot shows CueTwin, not this form.
    const dialog = ref.current;
    if (includeScreenshot && dialog?.open) dialog.close();
    await new Promise((r) => setTimeout(r, includeScreenshot ? 250 : 0));
    let next: BugReportPrepared;
    try {
      next = await api.bugReportPrepare!(draft, { includeScreenshot, includeLogs });
    } catch (e) {
      next = { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
    if (ref.current && !ref.current.open) ref.current.showModal();
    if (!next.ok) {
      setError(next.error);
      setStage('edit');
      return;
    }
    setPrepared(next);
    setStage('preview');
  };

  const finish = (res: BugReportSendResult) => {
    setResult(res);
    if (res.ok) {
      setStage('sent');
      setDraft(emptyDraft);
      setPrepared(null);
    } else {
      setStage('failed');
    }
    refreshQueue();
  };

  const send = async () => {
    if (!prepared) return;
    setStage('sending');
    try { finish(await api.bugReportSend!(prepared.id)); }
    catch (e) { finish({ ok: false, error: e instanceof Error ? e.message : String(e), retryable: true }); }
  };

  const retry = async (id: string) => {
    setStage('sending');
    try { finish(await api.bugReportRetry!(id)); }
    catch (e) { finish({ ok: false, error: e instanceof Error ? e.message : String(e), retryable: true }); }
  };

  const openPrivacy = () => void api.openAppLink?.('privacy');

  return (
    <dialog ref={ref} className="license-dialog bug-report-dialog" onCancel={(e) => { e.preventDefault(); if (!busy) onClose(); }}>
      <div className="license-heading">
        <h2>Report a bug</h2>
        <button type="button" className="btn ghost" disabled={busy} onClick={onClose} aria-label="Close">x</button>
      </div>

      {(stage === 'edit' || stage === 'preparing') && (
        <form onSubmit={(e) => { e.preventDefault(); void review(); }}>
          <p className="bug-report-public">
            Reports are posted as <strong>public</strong> issues on GitHub (ar3emis/cuetwin). You will see exactly what
            goes public before it is sent. <button type="button" className="link-button" onClick={openPrivacy}>What a report contains ({PRIVACY_URL_LABEL})</button>
          </p>
          <label htmlFor="bug-title">Title</label>
          <input id="bug-title" value={draft.title} onChange={set('title')} maxLength={200} required disabled={busy} placeholder="Export stops at 97%" />
          <label htmlFor="bug-description">What happened?</label>
          <textarea id="bug-description" value={draft.description} onChange={set('description')} maxLength={20000} rows={4} required disabled={busy} />
          <label htmlFor="bug-steps">Steps to reproduce</label>
          <textarea id="bug-steps" value={draft.steps} onChange={set('steps')} maxLength={10000} rows={3} disabled={busy} placeholder={'1. ...\n2. ...'} />
          <label htmlFor="bug-expected">What did you expect?</label>
          <textarea id="bug-expected" value={draft.expected} onChange={set('expected')} maxLength={10000} rows={2} disabled={busy} />
          <label htmlFor="bug-email">Email (optional, <strong>private</strong> - never published, only used to follow up)</label>
          <input id="bug-email" type="email" value={draft.contactEmail} onChange={set('contactEmail')} maxLength={254} disabled={busy} autoComplete="email" />
          <label className="bug-report-check"><input type="checkbox" checked={includeScreenshot} onChange={(e) => setIncludeScreenshot(e.target.checked)} disabled={busy} /> Attach screenshot of CueTwin</label>
          <label className="bug-report-check"><input type="checkbox" checked={includeLogs} onChange={(e) => setIncludeLogs(e.target.checked)} disabled={busy} /> Include recent logs</label>
          {error && <p role="alert" className="bug-report-error">{error}</p>}
          <div className="license-actions">
            <button className="btn primary" disabled={busy || !draft.title.trim() || !draft.description.trim()}>
              {stage === 'preparing' ? 'Preparing preview...' : 'Review report'}
            </button>
          </div>
        </form>
      )}

      {(stage === 'preview' || stage === 'sending') && prepared && (
        <div className="bug-report-preview">
          <p><strong>This will be public</strong> on GitHub. Names in file paths, email addresses and anything that looks like a key or token have been removed.</p>
          <h3>{prepared.preview.title}</h3>
          <pre className="bug-report-body">{prepared.preview.body}</pre>
          {prepared.screenshotDataUrl && (
            <figure>
              <img src={prepared.screenshotDataUrl} alt="Screenshot that will be attached" className="bug-report-shot" />
              <figcaption>Screenshot ({Math.round(prepared.screenshotBytes / 1024)} KB) - public. Untick the box and review again if it shows anything private.</figcaption>
            </figure>
          )}
          <p className="bug-report-private">
            {prepared.contactEmail
              ? <>Private (not published): contact email <code>{prepared.contactEmail}</code></>
              : 'No contact email - the team can only reply on the GitHub issue.'}
          </p>
          <div className="license-actions">
            <button type="button" className="btn" disabled={stage === 'sending'} onClick={() => setStage('edit')}>Back to edit</button>
            <button type="button" className="btn primary" disabled={stage === 'sending'} onClick={() => void send()}>
              {stage === 'sending' ? 'Sending...' : 'Send public report'}
            </button>
          </div>
        </div>
      )}

      {stage === 'sent' && result?.ok && (
        <div>
          {result.dryRun
            ? <p>Test run: the site accepted the report but did not file it (dry-run mode).</p>
            : <p>Thanks - filed as issue <strong>#{result.issueNumber}</strong>.</p>}
          <div className="license-actions">
            {result.issueUrl && <button type="button" className="btn primary" onClick={() => void api.openBugReportIssue?.(result.issueUrl!)}>Open on GitHub</button>}
            <button type="button" className="btn" onClick={onClose}>Close</button>
          </div>
        </div>
      )}

      {stage === 'failed' && result && (
        <div>
          <p role="alert" className="bug-report-error">{result.error || 'The report could not be sent.'}</p>
          <p>{result.queued ? 'Your report is saved and can be retried. Your draft is kept too.' : 'Your draft is kept - edit it and try again.'}</p>
          <div className="license-actions">
            {result.queued && result.id && <button type="button" className="btn primary" onClick={() => void retry(result.id!)}>Retry</button>}
            <button type="button" className="btn" onClick={() => setStage(prepared ? 'preview' : 'edit')}>Back</button>
          </div>
        </div>
      )}

      {queue.length > 0 && stage !== 'sending' && (
        <div className="bug-report-queue">
          <hr />
          <h3>Waiting to send ({queue.length})</h3>
          {queue.map((q) => (
            <div key={q.id} className="bug-report-queued">
              <span title={q.error}>{q.title}</span>
              <button type="button" className="btn" onClick={() => void retry(q.id)}>Retry</button>
              <button type="button" className="btn ghost" onClick={() => void api.bugReportDiscard?.(q.id).then(refreshQueue)}>Discard</button>
            </div>
          ))}
        </div>
      )}
    </dialog>
  );
}
