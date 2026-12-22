import React, { useMemo, useState, useSyncExternalStore } from 'react';
import { toast } from '../ui/toast';
import {
  getAudioMixSettings,
  setAudioMixSettings,
  subscribeAudioMixSettings,
} from '../media/audioMixSettings';
import {
  dbToLinear,
  formatVolumeDb,
  linearToDb,
  VOLUME_DB_MAX,
  VOLUME_DB_MIN,
} from '../media/volumeDb';
import { useProjectStore } from '../store/projectStore';
import { ScrubNumber } from './ScrubNumber';
import { DUCK_MAX, duckAmount } from '../edit/ducking';

/**
 * Audio-tab controls: clip gain (dB), loudness target, Normalize / Improve.
 * Lives in the Audio dock (and at the foot of Properties when a clip is selected).
 */
export const AudioMixControls: React.FC<{ clipIds: string[] }> = ({ clipIds }) => {
  const settings = useSyncExternalStore(
    subscribeAudioMixSettings,
    getAudioMixSettings,
    getAudioMixSettings,
  );
  const clips = useProjectStore((s) => s.clips);
  const updateClips = useProjectStore((s) => s.updateClips);
  const commit = useProjectStore((s) => s.commit);
  const processAudioClips = useProjectStore((s) => s.processAudioClips);
  const [busy, setBusy] = useState<'normalize' | 'improve' | null>(null);

  const volumeClips = useMemo(() => {
    const set = new Set(clipIds);
    return clips.filter((c) => set.has(c.id) && c.kind !== 'text');
  }, [clips, clipIds]);
  const volumeIds = useMemo(() => volumeClips.map((c) => c.id), [volumeClips]);
  const audioIds = useMemo(
    () => volumeClips.filter((c) => c.kind === 'audio').map((c) => c.id),
    [volumeClips],
  );

  const sharedVolume = useMemo(() => {
    if (!volumeClips.length) return null;
    const first = volumeClips[0].volume ?? 1;
    return volumeClips.every((c) => Math.abs((c.volume ?? 1) - first) < 1e-6) ? first : null;
  }, [volumeClips]);
  const mixedVolume = sharedVolume == null && volumeClips.length > 1;
  // Ducking is set on the clip that should be heard; the amount is shared when
  // every selected clip agrees.
  const sharedDuck = useMemo(() => {
    if (!volumeClips.length) return 0;
    const first = duckAmount(volumeClips[0]);
    return volumeClips.every((c) => Math.abs(duckAmount(c) - first) < 1e-6) ? first : 0;
  }, [volumeClips]);
  const duckOn = volumeClips.length > 0 && volumeClips.some((c) => duckAmount(c) > 0);
  const volumeDirty = mixedVolume || (sharedVolume != null && sharedVolume !== 1);
  const canVolume = volumeIds.length > 0;
  const canProcess = audioIds.length > 0 && !busy;

  const run = async (mode: 'normalize' | 'improve') => {
    if (!canProcess) return;
    setBusy(mode);
    try {
      const result = await processAudioClips(audioIds, { enhance: mode === 'improve' });
      const n = result.processed || audioIds.length;
      const clipWord = n === 1 ? 'take' : 'takes';
      const level = result.targetLufs != null ? ` (${result.targetLufs.toFixed(1)} LUFS)` : '';
      const to = result.matched ? `the project's voice level${level}` : `the voice level target${level}`;
      toast(
        result.ok
          ? mode === 'improve'
            ? `Improved ${n} ${clipWord} - noise down, delivery evened, matched to ${to}.`
            : `Normalized ${n} ${clipWord} to ${to}.`
          : `Could not process audio: ${result.error}`,
        result.ok ? 'info' : 'error',
      );
    } finally {
      setBusy(null);
    }
  };

  const levelLabel = useMemo(() => {
    const v = settings.targetLufs;
    if (v <= -22.5) return 'Soft';
    if (v <= -18.5) return 'Talking';
    return 'Present';
  }, [settings.targetLufs]);

  return (
    <section className="prop-group">
      <h5 className="prop-heading">Volume</h5>
      <p className="prop-note">
        {canVolume
          ? 'Gain in dB for the selected take. 0 is the original level — drag left to quiet.'
          : 'Select an audio clip on the timeline to set its gain.'}
      </p>
      <div className="prop-row">
        <span className="prop-label">Level</span>
        <span className="prop-value" style={{ flexWrap: 'wrap', gap: 6 }}>
          <input
            className="prop-slider"
            type="range"
            min={VOLUME_DB_MIN}
            max={VOLUME_DB_MAX}
            step={0.5}
            disabled={!canVolume}
            value={mixedVolume ? 0 : linearToDb(sharedVolume ?? 1)}
            onPointerDown={() => {
              if (canVolume) commit('Volume');
            }}
            onChange={(e) => {
              if (!canVolume) return;
              updateClips(volumeIds, { volume: dbToLinear(Number(e.target.value)) });
            }}
            aria-label="Clip volume in decibels"
          />
          <ScrubNumber
            aria-label="Clip volume in decibels"
            min={VOLUME_DB_MIN}
            max={VOLUME_DB_MAX}
            step={0.1}
            decimals={1}
            disabled={!canVolume}
            mixed={mixedVolume}
            value={linearToDb(sharedVolume ?? 1)}
            onGestureStart={() => commit('Volume')}
            onChange={(db) => updateClips(volumeIds, { volume: dbToLinear(db) })}
          />
          <span className="prop-dim">
            {!canVolume || mixedVolume ? '' : formatVolumeDb(sharedVolume ?? 1)}
          </span>
          <button
            type="button"
            className="prop-reset"
            title="Reset to 0 dB"
            aria-label="Reset to 0 dB"
            disabled={!canVolume || !volumeDirty}
            onClick={() => {
              commit('Reset volume');
              updateClips(volumeIds, { volume: 1 });
            }}
          >
            <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden>
              <path
                d="M2.2 6a3.8 3.8 0 1 0 1-2.5"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinecap="round"
              />
              <path
                d="M2 2.2v2.6h2.6"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
        </span>
      </div>

      <h5 className="prop-heading">Ducking</h5>
      <p className="prop-note">
        {canVolume
          ? 'While this clip plays, every other audio it overlaps is lowered by this much. Set it on the take that should be heard - a video clip ducks with its own built-in sound.'
          : 'Select a clip to let it lower the other audio while it plays.'}
      </p>
      <label className="prop-check">
        <input
          type="checkbox"
          disabled={!canVolume}
          checked={duckOn}
          onChange={(e) => {
            if (!canVolume) return;
            commit('Ducking');
            updateClips(volumeIds, { duck: e.target.checked ? (sharedDuck || 0.6) : 0 });
          }}
        />
        Lower other audio while this plays
      </label>
      <div className="prop-row">
        <span className="prop-label">Amount</span>
        <span className="prop-value">
          <input
            className="prop-slider"
            type="range"
            min={5}
            max={Math.round(DUCK_MAX * 100)}
            step={5}
            disabled={!canVolume || !duckOn}
            value={Math.round((sharedDuck || 0.6) * 100)}
            onPointerDown={() => {
              if (canVolume) commit('Ducking');
            }}
            onChange={(e) => {
              if (!canVolume) return;
              updateClips(volumeIds, { duck: Number(e.target.value) / 100 });
            }}
            aria-label="Ducking amount"
          />
          <span className="prop-dim">
            {duckOn ? `${Math.round((sharedDuck || 0.6) * 100)}% quieter` : 'off'}
          </span>
        </span>
      </div>

      <h5 className="prop-heading">Voice level</h5>
      <label className="prop-check">
        <input
          type="checkbox"
          checked={settings.matchProject}
          onChange={(e) => setAudioMixSettings({ matchProject: e.target.checked })}
        />
        Match the voice already in this project
      </label>
      <p className="prop-note">
        {settings.matchProject
          ? 'New, recorded and normalized takes land at the level of the voice around them. The target below is used only when a project has no voice yet.'
          : 'Target for new takes and Normalize (rewrites the file). Soft is quieter, Present is louder.'}
        {' '}For a quick quieten, use Volume above.
      </p>
      <div className="prop-row">
        <span className="prop-label">Target</span>
        <span className="prop-value">
          <input
            className="prop-slider"
            type="range"
            min={-24}
            max={-14}
            step={0.5}
            value={settings.targetLufs}
            onChange={(e) => setAudioMixSettings({ targetLufs: Number(e.target.value) })}
            aria-label="Voice level target"
          />
          <span className="prop-dim">{levelLabel} ({settings.targetLufs} LUFS)</span>
        </span>
      </div>

      <h5 className="prop-heading">Normalization</h5>
      <p className="prop-note">
        Evens a loud first word, then matches the target above. Does not boost
        quiet pauses into peaks.
      </p>
      <label className="prop-check">
        <input
          type="checkbox"
          checked={settings.evenDynamics}
          onChange={(e) => setAudioMixSettings({ evenDynamics: e.target.checked })}
        />
        Even out loud starts
      </label>
      <label className="prop-check">
        <input
          type="checkbox"
          checked={settings.applyOnRecord}
          onChange={(e) => setAudioMixSettings({ applyOnRecord: e.target.checked })}
        />
        Apply when recording
      </label>
      <label className="prop-check">
        <input
          type="checkbox"
          checked={settings.applyOnGenerate}
          onChange={(e) => setAudioMixSettings({ applyOnGenerate: e.target.checked })}
        />
        Apply when generating
      </label>

      <h5 className="prop-heading">Improve take</h5>
      <p className="prop-note">
        Local voice cleanup for hiss and uneven delivery, then the same level match.
      </p>
      <label className="prop-check">
        <input
          type="checkbox"
          checked={settings.enhanceWithAi}
          onChange={(e) => setAudioMixSettings({ enhanceWithAi: e.target.checked })}
        />
        Improve with AI on new takes
      </label>

      <div className="prop-actions">
        <button
          type="button"
          className="btn"
          disabled={!canProcess}
          onClick={() => void run('normalize')}
          title={canProcess
            ? settings.matchProject
              ? 'Bring selected takes to the level of the other voice in this project'
              : `Bring selected takes to ${levelLabel} level`
            : 'Select audio clips to normalize'}
        >
          {busy === 'normalize'
            ? 'Normalizing...'
            : canProcess
              ? `Normalize${audioIds.length > 1 ? ` (${audioIds.length})` : ''}`
              : 'Normalize'}
        </button>
        <button
          type="button"
          className="btn"
          disabled={!canProcess}
          onClick={() => void run('improve')}
          title={canProcess ? 'Improve voice on the selected takes' : 'Select audio clips to improve'}
        >
          {busy === 'improve'
            ? 'Improving...'
            : canProcess
              ? `Improve voice${audioIds.length > 1 ? ` (${audioIds.length})` : ''}`
              : 'Improve voice'}
        </button>
      </div>
    </section>
  );
};
