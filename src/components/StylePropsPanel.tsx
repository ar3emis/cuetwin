/**
 * Rotation, opacity and crop for picture clips (video / image), each keyable
 * like scale and position, plus the curve for the key under the playhead.
 * The preview draws them through src/edit/framingCss.ts and the export through
 * electron/transformKeys.cjs styleFilters - same numbers, same order.
 */
import React from 'react';
import type { KeyEase, TimelineClip } from '../types';
import { useProjectStore } from '../store/projectStore';
import { ScrubNumber } from './ScrubNumber';
import {
  TRANSFORM_DEFAULTS,
  clipLocalFrame,
  hasKeyframeAt,
  keyEaseAt,
  keyframeMarksForProp,
  sampleTransformAt,
  type TransformProp,
} from '../edit/transformKeyframes';

type StyleProp = Exclude<TransformProp, 'scale' | 'posX' | 'posY'>;

const ROWS: { prop: StyleProp; label: string; unit: string; mul: number; min: number; max: number; step: number }[] = [
  { prop: 'rotation', label: 'Rotation', unit: '°', mul: 1, min: -3600, max: 3600, step: 0.5 },
  { prop: 'opacity', label: 'Opacity', unit: '%', mul: 100, min: 0, max: 100, step: 0.5 },
  { prop: 'cropL', label: 'Crop left', unit: '%', mul: 100, min: 0, max: 45, step: 0.25 },
  { prop: 'cropR', label: 'Crop right', unit: '%', mul: 100, min: 0, max: 45, step: 0.25 },
  { prop: 'cropT', label: 'Crop top', unit: '%', mul: 100, min: 0, max: 45, step: 0.25 },
  { prop: 'cropB', label: 'Crop bottom', unit: '%', mul: 100, min: 0, max: 45, step: 0.25 },
];

export const EASE_OPTIONS: { value: KeyEase; label: string }[] = [
  { value: 'linear', label: 'Linear' },
  { value: 'in', label: 'Ease in' },
  { value: 'out', label: 'Ease out' },
  { value: 'in-out', label: 'Ease in-out' },
];

const nearly = (a: number, b: number) => Math.abs(a - b) < 1e-6;

function shared(clips: TimelineClip[], read: (c: TimelineClip) => number): number | null {
  if (!clips.length) return null;
  const first = read(clips[0]!);
  return clips.every((c) => nearly(read(c), first)) ? first : null;
}

const under = (c: TimelineClip, playhead: number) =>
  playhead >= c.startFrame && playhead <= c.startFrame + c.durationFrames;

/**
 * Curve select for the key(s) at the playhead. Hidden unless a selected clip
 * has a key on this frame; the curve shapes the move from that key to the next.
 */
export const KeyCurveRow: React.FC<{ clips: TimelineClip[] }> = ({ clips }) => {
  const playhead = useProjectStore((s) => s.playhead);
  const setTransformKeyEase = useProjectStore((s) => s.setTransformKeyEase);
  const onKey = clips.filter((c) => under(c, playhead) && keyEaseAt(c, clipLocalFrame(c, playhead)) != null);
  if (!onKey.length) return null;
  const eases = onKey.map((c) => keyEaseAt(c, clipLocalFrame(c, playhead)) || 'linear');
  const same = eases.every((e) => e === eases[0]);
  return (
    <div className="prop-row">
      <span className="prop-label">Curve</span>
      <span className="prop-value">
        <select
          className="prop-select"
          aria-label="Keyframe curve"
          title="How the move from this keyframe to the next one speeds up or slows down"
          value={same ? eases[0] : ''}
          onChange={(e) => setTransformKeyEase(onKey.map((c) => c.id), e.target.value as KeyEase)}
        >
          {!same && <option value="">Mixed</option>}
          {EASE_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>{o.label}</option>
          ))}
        </select>
        <span className="prop-dim"> to next key</span>
      </span>
    </div>
  );
};

export const StylePropsPanel: React.FC<{ clips: TimelineClip[] }> = ({ clips }) => {
  const playhead = useProjectStore((s) => s.playhead);
  const commit = useProjectStore((s) => s.commit);
  const setClipsTransform = useProjectStore((s) => s.setClipsTransform);
  const toggleTransformKeyframe = useProjectStore((s) => s.toggleTransformKeyframe);
  const setPlayhead = useProjectStore((s) => s.setPlayhead);
  const resetTransformChannel = useProjectStore((s) => s.resetTransformChannel);
  const picture = clips.filter((c) => c.kind === 'video' || c.kind === 'image');
  if (!picture.length) return null;
  const ids = picture.map((c) => c.id);
  const onClip = picture.some((c) => under(c, playhead));
  const navClip = picture.find((c) => under(c, playhead)) || picture[0]!;

  return (
    <section className="prop-group">
      <h5 className="prop-heading">Rotate, opacity &amp; crop</h5>
      {ROWS.map((row) => {
        const value = shared(picture, (c) => sampleTransformAt(c, clipLocalFrame(c, playhead))[row.prop]);
        const mixed = value == null && picture.length > 1;
        const shown = value ?? sampleTransformAt(navClip, clipLocalFrame(navClip, playhead))[row.prop];
        const keyOn = onClip && picture.some((c) => under(c, playhead) && hasKeyframeAt(c, clipLocalFrame(c, playhead), row.prop));
        const marks = keyframeMarksForProp(navClip, row.prop);
        const dirty = mixed || !nearly(shown, TRANSFORM_DEFAULTS[row.prop]) || marks.length > 0;
        const local = clipLocalFrame(navClip, playhead);
        const prev = [...marks].reverse().find((m) => m < local - 0.51);
        const next = marks.find((m) => m > local + 0.51);
        return (
          <div className="prop-row" key={row.prop}>
            <span className="prop-label">{row.label}</span>
            <span className="prop-value">
              <button
                type="button"
                className={`prop-keyframe${keyOn ? ' is-on' : ''}`}
                title={onClip
                  ? keyOn ? `Remove ${row.label.toLowerCase()} keyframe at playhead` : `Add ${row.label.toLowerCase()} keyframe at playhead`
                  : 'Park the playhead on the clip to set a keyframe'}
                aria-label={`${row.label} keyframe`}
                aria-pressed={keyOn}
                disabled={!onClip}
                onClick={() => toggleTransformKeyframe(ids, row.prop)}
              />
              {marks.length > 0 && (
                <span className="prop-kfnav">
                  <button type="button" className="prop-kfnav-btn" aria-label={`Previous ${row.label} keyframe`}
                    disabled={prev == null} onClick={() => prev != null && setPlayhead(navClip.startFrame + prev)}>‹</button>
                  <span className="prop-kfnav-count">{marks.length}</span>
                  <button type="button" className="prop-kfnav-btn" aria-label={`Next ${row.label} keyframe`}
                    disabled={next == null} onClick={() => next != null && setPlayhead(navClip.startFrame + next)}>›</button>
                </span>
              )}
              <ScrubNumber
                aria-label={row.label}
                min={row.min}
                max={row.max}
                step={row.step}
                decimals={1}
                mixed={mixed}
                value={shown * row.mul}
                onGestureStart={() => commit(row.label)}
                onChange={(v) => setClipsTransform(ids, { [row.prop]: v / row.mul })}
              />
              <span className="prop-dim"> {row.unit}</span>
              <button
                type="button"
                className="prop-reset"
                title={`Reset ${row.label.toLowerCase()}`}
                aria-label={`Reset ${row.label.toLowerCase()}`}
                disabled={!dirty}
                onClick={() => resetTransformChannel(ids, row.prop)}
              >
                ↺
              </button>
            </span>
          </div>
        );
      })}
      <p className="prop-note">
        Crop cuts each edge as a share of the frame. Opacity, rotation and crop show the track underneath
        in the export too. Use the diamonds to animate them; pick a curve on any key.
      </p>
    </section>
  );
};
