import React, { useCallback, useEffect, useState } from 'react';
import { setAudioOutput, testAudioOutput, useAudioOutput } from '../media/audioOutput';

export function AudioOutputSettings() {
  const output = useAudioOutput();
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [message, setMessage] = useState('');
  const [testing, setTesting] = useState(false);
  const refresh = useCallback(async () => {
    try {
      setDevices((await navigator.mediaDevices.enumerateDevices()).filter((device) =>
        device.kind === 'audiooutput' && !['default', 'communications'].includes(device.deviceId)));
    } catch {
      setMessage('Unable to list speakers. Windows default is still available.');
    }
  }, []);
  useEffect(() => {
    void refresh();
    navigator.mediaDevices.addEventListener('devicechange', refresh);
    return () => navigator.mediaDevices.removeEventListener('devicechange', refresh);
  }, [refresh]);
  return (
    <div className="field" style={{ marginBottom: 20 }}>
      <label htmlFor="audio-output">Audio output</label>
      <select id="audio-output" value={output} onChange={(e) => {
        setAudioOutput(e.target.value);
        setMessage('');
      }}>
        <option value="default">Windows default speaker</option>
        {devices.map((device, i) => <option key={device.deviceId} value={device.deviceId}>
          {device.label || `Speaker ${i + 1}`}
        </option>)}
        {output !== 'default' && !devices.some((device) => device.deviceId === output)
          && <option value={output}>Saved speaker (unavailable)</option>}
      </select>
      <p className="prop-note">Applies immediately to video and voice previews. Your choice is remembered. Speakers never switch automatically.</p>
      <button className="btn" disabled={testing} onClick={() => {
        setTesting(true);
        setMessage('');
        void testAudioOutput().then(() => setMessage('Test tone played.'))
          .catch((error) => setMessage(error instanceof Error ? error.message : String(error)))
          .finally(() => setTesting(false));
      }}>{testing ? 'Testing...' : 'Test speaker'}</button>
      {message && <p role="status" className="prop-note">{message}</p>}
    </div>
  );
}
