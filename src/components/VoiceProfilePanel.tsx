import React, { useCallback, useEffect, useState } from 'react';
import { VoiceLoopingControls, VoiceReadStyleControls } from './VoiceReadStyleControls';
import { labelForSteadiness, steadinessFromSampling } from '../media/voiceSampling';

export interface VoiceProfile {
  ok: boolean;
  path?: string;
  refPath?: string;
  refText?: string;
  params?: Record<string, number>;
  respell?: Record<string, string>;
  adaptation?: { enabled: boolean; minutes?: number; clips?: number } | null;
  references?: Array<{ path: string; label: string; text: string; note: string; seconds: number | null }>;
  error?: string;
}

interface Props {
  voiceId: string;
  disabled: boolean;
  onNotice: (message: string) => void;
}

/**
 * The settings that belong to the voice itself, rather than to one take.
 *
 * The reference clip decides most of a clone's quality and was previously
 * reachable only by hand-editing a JSON file. Pronunciation / hot-dict words
 * stay in the voice pack / training config - they are not edited here.
 */
export const VoiceProfilePanel: React.FC<Props> = ({ voiceId, disabled, onNotice }) => {
  const [profile, setProfile] = useState<VoiceProfile | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    if (!voiceId) return;
    const res = await window.cuetwin?.voiceProfile?.(voiceId);
    setProfile(res || null);
  }, [voiceId]);

  useEffect(() => {
    void load();
  }, [load]);

  const save = async (patch: Record<string, unknown>, message: string) => {
    setSaving(true);
    try {
      const res = await window.cuetwin?.setVoiceProfile?.({ voiceId, patch });
      if (res?.ok) {
        setProfile(res);
        onNotice(message);
      } else {
        onNotice(res?.error || 'Could not save that.');
      }
    } finally {
      setSaving(false);
    }
  };

  if (!profile) return null;
  if (!profile.ok) {
    return (
      <p className="voice-clone-hint">
        {profile.error || 'This voice has no editable profile.'}
      </p>
    );
  }

  const params = profile.params || {};
  const busy = disabled || saving;

  return (
    <div className="voice-profile">
      {profile.adaptation && (
        <div className="field">
          <label>Voice version</label>
          <select className="voice-picker" disabled={busy}
            value={profile.adaptation.enabled ? 'trained' : 'reference'}
            onChange={(e) => void save({ useFineTune: e.target.value === 'trained' },
              'Voice version saved. Generate a new sample to compare.')}>
            <option value="trained">Trained voice</option>
            <option value="reference">Original reference clone</option>
          </select>
          <p className="voice-clone-hint tight">
            Trained on {profile.adaptation.clips} recordings
            {profile.adaptation.minutes ? ` (${Math.round(profile.adaptation.minutes)} minutes)` : ''}.
          </p>
        </div>
      )}
      <div className="field">
        <label>Reference clip</label>
        <select
          className="voice-picker"
          value={profile.refPath || ''}
          disabled={busy || profile.adaptation?.enabled}
          onChange={(e) => {
            const chosen = (profile.references || []).find((r) => r.path === e.target.value);
            if (!chosen) return;
            void save(
              { reference: { path: chosen.path, text: chosen.text } },
              `The voice now speaks from ${chosen.label}. Generate a line to hear it.`,
            );
          }}
        >
          {(profile.references || []).map((r) => (
            <option key={r.path} value={r.path}>
              {r.label}{r.seconds ? ` - ${r.seconds}s` : ''}
            </option>
          ))}
        </select>
        <p className="voice-clone-hint tight">
          {profile.adaptation?.enabled
            ? 'The trained voice uses your recordings together. Choose the original reference clone to compare a single clip.'
            : "The reference and its complete transcript guide the voice's tone and pace."}
        </p>
      </div>

      {profile.refText && (
        <p className="voice-clone-hint tight quoted">"{profile.refText}"</p>
      )}

      <details className="voice-advanced">
        <summary>Read style</summary>
        <div className="form-grid">
          <VoiceReadStyleControls
            topK={Number.isFinite(Number(params.top_k)) ? Number(params.top_k) : 40}
            topP={Number.isFinite(Number(params.top_p)) ? Number(params.top_p) : 0.9}
            disabled={busy}
            onChange={(next) =>
              setProfile({
                ...profile,
                params: { ...params, top_k: next.topK, top_p: next.topP },
              })
            }
            onCommit={(next) =>
              void save(
                { params: { top_k: next.topK, top_p: next.topP } },
                `Read style saved - ${labelForSteadiness(steadinessFromSampling(next.topK, next.topP))}.`,
              )
            }
          />
          <VoiceLoopingControls
            repetitionPenalty={
              Number.isFinite(Number(params.repetition_penalty))
                ? Number(params.repetition_penalty)
                : 1.05
            }
            disabled={busy}
            onChange={(penalty) =>
              setProfile({
                ...profile,
                params: { ...params, repetition_penalty: penalty },
              })
            }
            onCommit={(penalty) =>
              void save(
                { params: { repetition_penalty: penalty } },
                'Avoid looping saved.',
              )
            }
          />
        </div>
        <p className="voice-clone-hint tight">
          These are the voice's own defaults. Take variety on a line still
          overrides how much that take can differ.
        </p>
      </details>
    </div>
  );
};
