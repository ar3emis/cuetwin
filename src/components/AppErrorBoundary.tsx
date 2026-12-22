import React from 'react';

/**
 * Last-resort boundary around the editor. A render error anywhere used to
 * blank the whole window with no way back except killing the app. Now the
 * error is logged (it reaches main.log through the renderer console) and the
 * user gets a Reload button; the project reopens from its autosave.
 */
export class AppErrorBoundary extends React.Component<{ children: React.ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error('[editor] render crash:', error?.stack || error, info?.componentStack || '');
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div
        role="alert"
        style={{
          position: 'fixed', inset: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
          gap: 14, background: '#0f1115', color: '#e8eaf0', fontFamily: 'system-ui, sans-serif', padding: 32, textAlign: 'center',
        }}
      >
        <div style={{ fontSize: 18, fontWeight: 600 }}>The editor hit an unexpected error.</div>
        <div style={{ maxWidth: 560, opacity: 0.75, fontSize: 13, lineHeight: 1.5 }}>
          Your project is autosaved. Reload the editor to continue; if this keeps happening, use the Report a bug button
          after reloading - the error has been written to the app log.
        </div>
        <code style={{ maxWidth: 640, fontSize: 12, opacity: 0.6, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
          {String(error.message || error).slice(0, 300)}
        </code>
        <button
          type="button"
          onClick={() => window.location.reload()}
          style={{ padding: '8px 18px', borderRadius: 6, border: '1px solid #3a3f4b', background: '#2b6cff', color: '#fff', cursor: 'pointer' }}
        >
          Reload editor
        </button>
      </div>
    );
  }
}
