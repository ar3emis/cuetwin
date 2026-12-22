import React, { useEffect, useRef, useState } from 'react';

export function LicenseButton() {
  const dialog = useRef<HTMLDialogElement>(null);
  const [status, setStatus] = useState<CueTwinLicenseStatus>();
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [error, setError] = useState('');
  const [runtime, setRuntime] = useState('');
  const refreshRuntime = () => {
    const api = window.cuetwin;
    if (!api?.voiceRuntimeStatus) return;
    api.voiceRuntimeStatus().then((result) => {
      if (result.ready && result.modelReady !== false) {
        setRuntime(`Voice runtime ready at ${result.root}`);
      } else if (result.ready) {
        setRuntime(`Runtime found at ${result.root}, but the Qwen model still needs to finish downloading.`);
      } else {
        setRuntime(
          `Local voice runtime needs setup${result.missing?.length ? ` (missing: ${result.missing.slice(0, 3).join(', ')})` : ''}. Install the engine and models to start cloning.`,
        );
      }
    }).catch(() => setRuntime('Could not check the voice runtime.'));
  };
  const run = async (action: () => Promise<CueTwinLicenseStatus>) => {
    setBusy(true); setError('');
    try {
      const next = await action();
      setStatus(next);
      window.dispatchEvent(new CustomEvent('cuetwin:license-changed', { detail: next }));
      if (next.state === 'active') setKey('');
    } catch {
      setError('Could not complete the license request. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => { window.cuetwin?.licenseStatus().then(setStatus).catch(() => {}); }, []);
  if (!window.cuetwin) return null;
  const api = window.cuetwin;
  return <>
    <button className="btn ghost" onClick={() => {
      dialog.current?.showModal();
      void run(() => api.licenseStatus());
      refreshRuntime();
    }}>{status?.state === 'beta' ? 'Free beta' : status?.tier === 'creator' ? 'Creator' : 'Free · Setup'}</button>
    <dialog ref={dialog} className="license-dialog" onCancel={event => { if (busy || installing) event.preventDefault(); }}>
      <form onSubmit={event => { event.preventDefault(); void run(() => api.activateLicense(key)); }}>
        <div className="license-heading"><h2>{status?.state === 'beta' ? 'CueTwin beta' : status?.tier === 'creator' ? 'CueTwin Creator' : 'CueTwin Free'}</h2><button type="button" className="btn ghost" disabled={busy || installing} onClick={() => dialog.current?.close()} aria-label="Close license settings">x</button></div>
        <p aria-live="polite">{status?.message || 'Checking setup...'}</p>
        {status?.tier === 'creator' ? <p>All export resolutions and professional voice cloning are unlocked.</p> : <p>Free includes exports through 1080p and instant voice cloning. Creator unlocks higher resolutions and professional voice cloning.</p>}
        {status?.purchasesAvailable && <>
          <label htmlFor="creator-license">License key from your purchase receipt</label>
          <input id="creator-license" type="password" autoComplete="off" value={key} onChange={event => setKey(event.target.value)} maxLength={200} disabled={busy || installing} />
          <div className="license-actions"><button className="btn primary" disabled={busy || installing || !key.trim()}>Activate</button><button type="button" className="btn" disabled={busy || installing} onClick={() => void run(() => api.licenseStatus(true))}>Refresh</button></div>
          {status?.keyHint && <p>{status.plan} - {status.keyHint}</p>}
          {status?.offlineUntil && <p>Offline access until {new Date(status.offlineUntil).toLocaleDateString()}.</p>}
          {status?.keyHint && <button type="button" className="btn" disabled={busy || installing} onClick={() => void run(() => api.deactivateLicense())}>Deactivate this device</button>}
        </>}
        {error && <p role="alert">{error}</p>}
        {!status?.purchasesAvailable && <p>{status?.state === 'beta' ? 'Everything is free during the beta - there is nothing to activate.' : status?.tier === 'creator' ? 'Creator is unlocked on this build. Paid activation will open when the store is ready.' : 'Paid activation will open when the store is ready.'}</p>}
        <div className="license-actions"><button type="button" className="btn" onClick={() => void api.openSales()}>CueTwin website</button>{status?.purchasesAvailable && <button type="button" className="btn" onClick={() => void api.openBilling()}>Manage subscription</button>}</div>
        <hr /><h3>Local voice runtime</h3>
        <p aria-live="polite">{runtime}</p>
        <div className="license-actions">
          <button type="button" className="btn primary" disabled={busy || installing || !api.installVoiceRuntime} onClick={async () => {
            if (!api.installVoiceRuntime) {
              setRuntime('This build cannot install the runtime yet. Update CueTwin and try again.');
              return;
            }
            setInstalling(true);
            setRuntime('Starting voice runtime install...');
            const stop = api.onVoiceRuntimeInstallProgress?.((ev) => {
              setRuntime(`${ev.step}: ${ev.message}`);
            });
            try {
              const result = await api.installVoiceRuntime({ mode: 'auto' });
              if (!result?.ok) setRuntime(result?.error || 'Install failed.');
              else setRuntime(`Installed at ${result.root || result.dest}. ${result.modelReady === false ? 'Model still downloading or missing.' : 'Ready for cloning.'} Restart CueTwin if the engine was already open.`);
              refreshRuntime();
            } catch (err) {
              setRuntime(err instanceof Error ? err.message : 'Install failed.');
            } finally {
              stop?.();
              setInstalling(false);
            }
          }}>{installing ? 'Installing...' : 'Install voice runtime'}</button>
          <button type="button" className="btn" disabled={busy || installing} onClick={async () => {
            try {
              const result = await api.chooseVoiceRuntime();
              if ((result as { error?: string }).error) setRuntime((result as { error?: string }).error || 'Could not select runtime.');
              else if ((result as { restartRequired?: boolean }).restartRequired) setRuntime('Runtime selected. It will be used the next time you open CueTwin.');
              else refreshRuntime();
            } catch { setRuntime('Could not select the voice runtime. Please try again.'); }
          }}>Locate existing runtime</button>
        </div>
        <p className="prop-note">Voice models run locally. Create a clone from recordings of your own voice or a speaker who has given permission. Model downloads require internet and disk space.</p>
      </form>
    </dialog>
  </>;
}
