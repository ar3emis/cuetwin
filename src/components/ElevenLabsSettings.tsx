import React, { useEffect, useState } from 'react';
import { ELEVENLABS_KEY_CHANGED, elevenLabsAccountWarning, type ElevenLabsUsage } from '../media/elevenLabs';

export const ElevenLabsSettings: React.FC = () => {
  const [key, setKey] = useState('');
  const [connected, setConnected] = useState(false);
  const [secure, setSecure] = useState(true);
  const [usage, setUsage] = useState<ElevenLabsUsage | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [refreshVersion, setRefreshVersion] = useState(0);
  const accountWarning = elevenLabsAccountWarning(usage);

  useEffect(() => {
    let alive = true;
    setBusy(true);
    setError('');
    setUsage(null);
    void (async () => {
      try {
        const state = await window.cuetwin?.elevenLabsConnection?.();
        if (!alive || !state) return;
        setConnected(state.connected);
        setSecure(state.secureStorageAvailable);
        if (state.connected) {
          const result = await window.cuetwin?.elevenLabsUsage?.();
          if (!alive) return;
          if (!result?.ok) throw new Error(result?.error || 'Could not check the ElevenLabs account.');
          setUsage(result.usage || null);
        }
      } catch (err) {
        if (alive) setError(err instanceof Error ? err.message : 'Could not check the ElevenLabs account.');
      } finally { if (alive) setBusy(false); }
    })();
    return () => { alive = false; };
  }, [refreshVersion]);

  const save = async () => {
    if (!key.trim() || busy) return;
    setBusy(true);
    setError('');
    try {
      const result = await window.cuetwin?.elevenLabsSaveKey?.(key.trim());
      if (!result?.ok) throw new Error(result?.error || 'Could not connect.');
      setConnected(true);
      setKey('');
      setUsage(null);
      window.dispatchEvent(new Event(ELEVENLABS_KEY_CHANGED));
      const account = await window.cuetwin?.elevenLabsUsage?.();
      if (!account?.ok) throw new Error(account?.error || 'Key saved, but the account check failed.');
      if (account?.ok) setUsage(account.usage || null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not connect.');
    } finally { setBusy(false); }
  };

  const remove = async () => {
    setBusy(true);
    setError('');
    try {
      await window.cuetwin?.elevenLabsClearKey?.();
      setConnected(false);
      setUsage(null);
      setKey('');
      window.dispatchEvent(new Event(ELEVENLABS_KEY_CHANGED));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not remove the key.');
    } finally { setBusy(false); }
  };

  return (
    <section className="eleven-settings" aria-label="ElevenLabs settings">
      <div className="eleven-settings-heading">
        <div><span>VOICE PROVIDER</span><h3>ElevenLabs</h3></div>
        <span className={`eleven-connection ${connected && !error && !accountWarning ? 'connected' : ''}`}>{connected ? error || accountWarning ? 'Needs attention' : 'Key saved' : 'Not connected'}</span>
      </div>
      <p>Use your own ElevenLabs account for cloud speech. The API key is encrypted on this PC and never saved in a project.</p>
      <div className="field">
        <label htmlFor="eleven-api-key">ElevenLabs API key</label>
        <input id="eleven-api-key" type="password" autoComplete="off" spellCheck={false} value={key}
          onChange={(event) => setKey(event.target.value)} placeholder={connected ? 'Enter a new key to replace the saved one' : 'Paste your API key'} />
      </div>
      <div className="eleven-settings-actions">
        <button className="btn primary" type="button" disabled={!key.trim() || !secure || busy} onClick={() => void save()}>
          {busy ? 'Checking...' : connected ? 'Replace key' : 'Connect'}
        </button>
        {connected && <button className="btn" type="button" disabled={busy} onClick={() => void remove()}>Disconnect</button>}
        {connected && <button className="btn" type="button" disabled={busy} onClick={() => setRefreshVersion((version) => version + 1)}>Check account</button>}
      </div>
      {!secure && <p className="recorder-error">Windows secure storage is unavailable on this device.</p>}
      {error && <p className="recorder-error">{error}</p>}
      {accountWarning && <p className="recorder-error" role="alert">{accountWarning}</p>}
      {usage && <p className="eleven-settings-usage">{usage.tier || 'Account'} · {usage.remaining?.toLocaleString() ?? '—'} credits remaining</p>}
    </section>
  );
};
