/**
 * Auto captions (Text tab): transcribe the narration on-device, place the
 * cues as editable caption clips, restyle them together, save .srt / .vtt.
 * Captions are ordinary text clips, so they burn into the export exactly as
 * the preview shows them.
 */
import React, { useState } from 'react';
import { useProjectStore } from '../store/projectStore';
import { CAPTION_LOOK_IDS, textLookSpec } from '../effects/textLooks';
import { generateCaptions, saveCaptionFile } from '../media/autoCaptions';

export const CaptionsPanel: React.FC = () => {
  const count = useProjectStore((s) => s.clips.filter((c) => c.caption).length);
  const currentLook = useProjectStore((s) => s.clips.find((c) => c.caption)?.textLook);
  const setCaptionStyle = useProjectStore((s) => s.setCaptionStyle);
  const removeCaptions = useProjectStore((s) => s.removeCaptions);
  const [look, setLook] = useState<string>(currentLook && (CAPTION_LOOK_IDS as readonly string[]).includes(currentLook) ? currentLook : 'caption');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');

  const run = async () => {
    if (busy) return;
    setBusy(true);
    setStatus('Starting...');
    try {
      const res = await generateCaptions(look, (message) => setStatus(message));
      setStatus(res.ok ? `Made ${res.count} caption${res.count === 1 ? '' : 's'} on the Captions row. Double-click one on the preview to fix a word.` : res.error);
    } catch (err) {
      setStatus((err as Error).message || 'Auto captions failed.');
    } finally {
      setBusy(false);
    }
  };

  const save = async (format: 'srt' | 'vtt') => {
    const res = await saveCaptionFile(format);
    if (res.ok) setStatus(`Saved ${res.path}`);
    else if (!res.cancelled) setStatus(res.error || 'Could not save the captions.');
  };

  return (
    <section className="captions-panel">
      <h5 className="prop-heading">Auto captions</h5>
      <p className="panel-hint">
        Listens to the voiceover on this computer (nothing is uploaded) and adds timed captions you can edit.
        Select clips first to caption only those.
      </p>
      <div className="captions-row">
        <label>
          Style{' '}
          <select
            className="prop-select"
            value={look}
            onChange={(e) => {
              setLook(e.target.value);
              if (count) setCaptionStyle(e.target.value);
            }}
          >
            {CAPTION_LOOK_IDS.map((id) => (
              <option key={id} value={id}>{textLookSpec(id)?.label || id}</option>
            ))}
          </select>
        </label>
        <button type="button" className="btn primary" disabled={busy} onClick={run}>
          {busy ? 'Captioning...' : count ? 'Regenerate captions' : 'Generate captions'}
        </button>
      </div>
      {count > 0 && (
        <div className="captions-row">
          <span className="prop-dim">{count} caption{count === 1 ? '' : 's'}</span>
          <button type="button" className="btn" onClick={() => save('srt')}>Save .srt</button>
          <button type="button" className="btn" onClick={() => save('vtt')}>Save .vtt</button>
          <button type="button" className="btn" disabled={busy} onClick={() => { removeCaptions(); setStatus('Captions removed.'); }}>Remove</button>
        </div>
      )}
      {status && <p className="prop-note" role="status">{status}</p>}
    </section>
  );
};
