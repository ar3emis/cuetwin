import React from 'react';
import {
  VOICE_READ_STYLES,
  VOICE_READ_STYLE_IDS,
  avoidLoopingFromPenalty,
  hintForSteadiness,
  matchingReadStyle,
  labelForAvoidLooping,
  labelForSteadiness,
  penaltyFromAvoidLooping,
  samplingFromSteadiness,
  steadinessFromSampling,
  type VoiceReadStyle,
} from '../media/voiceSampling';

type Sampling = { topK: number; topP: number };

function commitFromEvent(
  event: React.SyntheticEvent<HTMLInputElement>,
  apply: (value: number, commit: boolean) => void,
) {
  apply(Number(event.currentTarget.value), true);
}

/** Named read styles plus a steadiness slider. Writes engine top-k / top-p. */
export const VoiceReadStyleControls: React.FC<{
  topK: number;
  topP: number;
  disabled?: boolean;
  onChange: (next: Sampling) => void;
  onCommit?: (next: Sampling) => void;
}> = ({ topK, topP, disabled, onChange, onCommit }) => {
  const steadiness = steadinessFromSampling(topK, topP);
  const style = matchingReadStyle(steadiness);

  const apply = (nextSteadiness: number, commit: boolean) => {
    const next = samplingFromSteadiness(nextSteadiness);
    onChange(next);
    if (commit) onCommit?.(next);
  };

  return (
    <div className="field span-2 voice-read-style">
      <label>Read style - {labelForSteadiness(steadiness)}</label>
      <div className="voice-read-style-presets" role="group" aria-label="Read style">
        {VOICE_READ_STYLE_IDS.map((id: VoiceReadStyle) => (
          <button
            key={id}
            type="button"
            className={`btn${style === id ? ' active' : ''}`}
            disabled={disabled}
            onClick={() => apply(VOICE_READ_STYLES[id].steadiness, true)}
          >
            {VOICE_READ_STYLES[id].label}
          </button>
        ))}
      </div>
      <input
        type="range"
        min={0}
        max={100}
        step={1}
        value={steadiness}
        disabled={disabled}
        aria-label="Read style steadiness"
        onChange={(e) => apply(Number(e.target.value), false)}
        onMouseUp={(e) => commitFromEvent(e, apply)}
        onTouchEnd={(e) => commitFromEvent(e, apply)}
      />
      <div className="voice-read-style-ends" aria-hidden="true">
        <span>Lively</span>
        <span>Steady</span>
      </div>
      <p className="voice-clone-hint tight">{hintForSteadiness(steadiness)}</p>
    </div>
  );
};

/** How hard the voice is pushed off chewing the same syllable. */
export const VoiceLoopingControls: React.FC<{
  repetitionPenalty: number;
  disabled?: boolean;
  onChange: (penalty: number) => void;
  onCommit?: (penalty: number) => void;
}> = ({ repetitionPenalty, disabled, onChange, onCommit }) => {
  const avoid = avoidLoopingFromPenalty(repetitionPenalty);

  const apply = (nextAvoid: number, commit: boolean) => {
    const penalty = penaltyFromAvoidLooping(nextAvoid);
    onChange(penalty);
    if (commit) onCommit?.(penalty);
  };

  return (
    <div className="field span-2 voice-read-style">
      <label>Avoid looping - {labelForAvoidLooping(avoid)}</label>
      <input
        type="range"
        min={0}
        max={100}
        step={1}
        value={avoid}
        disabled={disabled}
        aria-label="Avoid looping"
        onChange={(e) => apply(Number(e.target.value), false)}
        onMouseUp={(e) => commitFromEvent(e, apply)}
        onTouchEnd={(e) => commitFromEvent(e, apply)}
      />
      <div className="voice-read-style-ends" aria-hidden="true">
        <span>Allow repeats</span>
        <span>Strong</span>
      </div>
      <p className="voice-clone-hint tight">
        Stops the voice chewing the same syllable. Turn it up if a take gets
        stuck; turn it down if it swallows a word you meant to say twice.
      </p>
    </div>
  );
};
