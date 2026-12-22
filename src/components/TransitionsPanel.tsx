import React from 'react';
import {
  VIDEO_TRANSITIONS,
  AUDIO_TRANSITIONS,
  TRANSITION_DND_TYPE,
  TRANSITION_DOMAIN_DND_TYPE,
  setPendingTransitionDrag,
  transitionSpec,
  type TransitionDomain,
} from '../edit/transitions';
import { useProjectStore } from '../store/projectStore';
import type { TransitionKind } from '../types';

/**
 * The transition library, sitting beside Media in the left panel.
 *
 * Video and audio are separate catalogues: picture transitions do not belong
 * on a voice cut, and volume shapes are what audio cuts need.
 */
export const TransitionsPanel: React.FC = () => {
  const transitions = useProjectStore((s) => s.transitions);
  const clips = useProjectStore((s) => s.clips);
  const fps = useProjectStore((s) => s.settings.fps);
  const removeTransition = useProjectStore((s) => s.removeTransition);
  const setPlayhead = useProjectStore((s) => s.setPlayhead);

  const startDrag = (kind: TransitionKind, domain: TransitionDomain) => (e: React.DragEvent) => {
    setPendingTransitionDrag(kind, domain);
    e.dataTransfer.setData(TRANSITION_DND_TYPE, kind);
    e.dataTransfer.setData(TRANSITION_DOMAIN_DND_TYPE, domain);
    e.dataTransfer.setData('text/plain', `${domain}:${kind}`);
    e.dataTransfer.effectAllowed = 'copy';
  };

  const renderGrid = (
    items: typeof VIDEO_TRANSITIONS,
    domain: TransitionDomain,
  ) => (
    <div className="transition-grid">
      {items.map((t) => (
        <div
          key={`${domain}-${t.kind}`}
          className="transition-tile"
          draggable
          title={t.describe}
          onDragStart={startDrag(t.kind, domain)}
          onDragEnd={() => setPendingTransitionDrag(null)}
        >
          <span className="transition-glyph" style={{ color: t.color }}>
            {t.glyph}
          </span>
          <span className="transition-label">{t.label}</span>
        </div>
      ))}
    </div>
  );

  return (
    <div className="transitions-panel">
      <p className="panel-hint">Drag onto the join between two clips.</p>

      <h4 className="panel-subhead">Video</h4>
      {renderGrid(VIDEO_TRANSITIONS, 'video')}

      <h4 className="panel-subhead">Audio</h4>
      <p className="panel-hint panel-hint-tight">Crossfade or fade through silence on audio cuts.</p>
      {renderGrid(AUDIO_TRANSITIONS, 'audio')}

      {transitions.length > 0 && (
        <>
          <h4 className="panel-subhead">On the timeline</h4>
          <ul className="transition-list">
            {transitions.map((t) => {
              const from = clips.find((c) => c.id === t.fromClipId);
              const domain: TransitionDomain = from?.kind === 'audio' ? 'audio' : 'video';
              const spec = transitionSpec(t.kind, domain);
              const at = from ? from.startFrame + from.durationFrames : 0;
              return (
                <li key={t.id}>
                  <button
                    type="button"
                    className="transition-list-jump"
                    onClick={() => setPlayhead(Math.max(0, at))}
                    title="Move the playhead to this transition"
                  >
                    <span style={{ color: spec.color }}>{spec.glyph}</span>
                    {spec.label}
                    <span className="transition-list-dur">
                      {(t.durationFrames / fps).toFixed(2)}s
                    </span>
                  </button>
                  <button
                    type="button"
                    className="transition-list-remove"
                    onClick={() => removeTransition(t.id)}
                    title="Remove this transition"
                    aria-label={`Remove ${spec.label}`}
                  >
                    x
                  </button>
                </li>
              );
            })}
          </ul>
        </>
      )}
    </div>
  );
};
