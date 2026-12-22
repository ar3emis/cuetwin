import React from 'react';
import { useProjectStore, maxTransitionFrames } from '../store/projectStore';
import { AUDIO_TRANSITIONS, VIDEO_TRANSITIONS, transitionSpec } from '../edit/transitions';
import { ScrubNumber } from './ScrubNumber';
import type { TransitionKind } from '../types';

/**
 * The panel for a transition picked on the timeline.
 *
 * A placed transition could only be re-typed by dropping another tile on the
 * same cut, and only be re-timed by dragging a grip a few pixels wide. Both
 * are ordinary properties, so they belong here - with the numbers visible.
 */
export const TransitionProperties: React.FC<{ transitionId: string }> = ({ transitionId }) => {
  const transitions = useProjectStore((s) => s.transitions);
  const clips = useProjectStore((s) => s.clips);
  const assets = useProjectStore((s) => s.assets);
  const sequences = useProjectStore((s) => s.sequences);
  const fps = useProjectStore((s) => s.settings.fps);
  const addTransition = useProjectStore((s) => s.addTransition);
  const setTransitionDuration = useProjectStore((s) => s.setTransitionDuration);
  const removeTransition = useProjectStore((s) => s.removeTransition);
  const commit = useProjectStore((s) => s.commit);

  const transition = transitions.find((t) => t.id === transitionId);
  if (!transition) {
    return (
      <div className="properties-tab">
        <p className="prop-empty">That transition is no longer on the timeline.</p>
      </div>
    );
  }

  const from = clips.find((c) => c.id === transition.fromClipId);
  const to = clips.find((c) => c.id === transition.toClipId);
  // Audio cuts take the audio set; everything else takes the picture set.
  const audio = from?.kind === 'audio' || to?.kind === 'audio';
  const spec = transitionSpec(transition.kind, audio ? 'audio' : 'video');
  const choices = audio ? AUDIO_TRANSITIONS : VIDEO_TRANSITIONS;
  // The cap is what the two clips' unused handles can actually cover.
  const cap = Math.max(4, maxTransitionFrames(from, to, assets, sequences));
  const seconds = transition.durationFrames / Math.max(1, fps);

  const retype = (kind: TransitionKind) => {
    if (kind === transition.kind || !from || !to) return;
    // addTransition re-types the one already on this pair and keeps its length.
    addTransition(transition.fromClipId, transition.toClipId, kind);
  };

  const setFrames = (frames: number) => setTransitionDuration(transition.id, frames);

  return (
    <div className="properties-tab">
      <h4 className="prop-title">{spec?.label || transition.kind} transition</h4>
      <p className="prop-note">
        {from?.name || 'the clip before'} - {to?.name || 'the clip after'}
      </p>

      <section className="prop-group">
        <h5 className="prop-heading">Type</h5>
        <div className="prop-transition-grid">
          {choices.map((choice) => (
            <button
              key={choice.kind}
              type="button"
              className={`btn prop-transition${choice.kind === transition.kind ? ' active' : ''}`}
              style={{ borderColor: choice.kind === transition.kind ? choice.color : undefined }}
              title={choice.describe}
              onClick={() => retype(choice.kind)}
            >
              {choice.label}
            </button>
          ))}
        </div>
        {spec?.describe && <p className="prop-note">{spec.describe}</p>}
      </section>

      <section className="prop-group">
        <h5 className="prop-heading">Duration</h5>
        <input
          className="prop-slider"
          type="range"
          min={4}
          max={cap}
          step={2}
          value={Math.min(cap, transition.durationFrames)}
          onPointerDown={() => commit('Transition duration')}
          onChange={(e) => setFrames(Number(e.target.value))}
          aria-label="Transition duration in frames"
        />
        <div className="prop-row">
          <span className="prop-label">Seconds</span>
          <span className="prop-value">
            <ScrubNumber
              aria-label="Transition duration in seconds"
              min={4 / Math.max(1, fps)}
              max={cap / Math.max(1, fps)}
              step={1 / Math.max(1, fps)}
              decimals={2}
              value={seconds}
              onGestureStart={() => commit('Transition duration')}
              onChange={(next) => setFrames(Math.round(next * fps))}
            />
            <span className="prop-dim"> s</span>
          </span>
        </div>
        <div className="prop-row">
          <span className="prop-label">Frames</span>
          <span className="prop-value">
            {transition.durationFrames} <span className="prop-dim">of {cap} available</span>
          </span>
        </div>
        <p className="prop-note">
          Each clip lends half of this, so the longest transition is however much unused footage
          the two clips still have.
        </p>
      </section>

      <section className="prop-group">
        <button type="button" className="btn" onClick={() => removeTransition(transition.id)}>
          Remove transition
        </button>
      </section>
    </div>
  );
};
