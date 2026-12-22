/**
 * Audio fades and volume keyframes for the selected audio / video clips.
 * The timeline shows the same fades as ramps with drag handles; preview and
 * export follow src/edit/clipGain.ts / electron/clipGain.cjs.
 */
import React from 'react';
import type { TimelineClip } from '../types';
import { useProjectStore } from '../store/projectStore';
import { ScrubNumber } from './ScrubNumber';
import { KeyCurveRow } from './StylePropsPanel';
import { clipLocalFrame, hasKeyframeAt, keyframeMarksForProp } from '../edit/transformKeyframes';
import { fadeFrames, gainKeys, sampleGain, GAIN_MAX } from '../edit/clipGain';
import { dbToLinear, linearToDb } from '../media/volumeDb';

const under = (c: TimelineClip, playhead: number) =>
  playhead >= c.startFrame && playhead <= c.startFrame + c.durationFrames;

function shared(values: number[]): number | null {
  if (!values.length) return null;
  return values.every((v) => Math.abs(v - values[0]!) < 1e-6) ? values[0]! : null;
}

export const AudioEnvelopeControls: React.FC<{ clips: TimelineClip[] }> = ({ clips }) => {
  const fps = useProjectStore((s) => s.settings.fps) || 30;
  const playhead = useProjectStore((s) => s.playhead);
  const commit = useProjectStore((s) => s.commit);
  const setClipsFades = useProjectStore((s) => s.setClipsFades);
  const toggleGainKeyframe = useProjectStore((s) => s.toggleGainKeyframe);
  const setClipsGainAtPlayhead = useProjectStore((s) => s.setClipsGainAtPlayhead);
  const clearGainKeyframes = useProjectStore((s) => s.clearGainKeyframes);
  const setPlayhead = useProjectStore((s) => s.setPlayhead);
  const sound = clips.filter((c) => c.kind === 'audio' || c.kind === 'video');
  if (!sound.length) return null;
  const ids = sound.map((c) => c.id);
  const fi = shared(sound.map((c) => fadeFrames(c).fadeIn));
  const fo = shared(sound.map((c) => fadeFrames(c).fadeOut));
  const onClip = sound.filter((c) => under(c, playhead));
  const nav = onClip[0] || sound[0]!;
  const local = clipLocalFrame(nav, playhead);
  const level = shared(onClip.map((c) => sampleGain(c, clipLocalFrame(c, playhead)))) ?? sampleGain(nav, local);
  const keyOn = onClip.some((c) => hasKeyframeAt(c, clipLocalFrame(c, playhead), 'gain'));
  const marks = keyframeMarksForProp(nav, 'gain');
  const prev = [...marks].reverse().find((m) => m < local - 0.51);
  const next = marks.find((m) => m > local + 0.51);
  const anyKeys = sound.some((c) => gainKeys(c).length > 0);

  return (
    <section className="prop-group">
      <h5 className="prop-heading">Fades &amp; volume keys</h5>
      <div className="prop-row">
        <span className="prop-label">Fade in</span>
        <span className="prop-value">
          <ScrubNumber
            aria-label="Fade in seconds"
            min={0}
            max={60}
            step={0.05}
            decimals={2}
            mixed={fi == null}
            value={(fi ?? 0) / fps}
            onGestureStart={() => commit('Audio fade')}
            onChange={(s) => setClipsFades(ids, { fadeIn: s * fps }, { commit: false })}
          />
          <span className="prop-dim"> s</span>
        </span>
      </div>
      <div className="prop-row">
        <span className="prop-label">Fade out</span>
        <span className="prop-value">
          <ScrubNumber
            aria-label="Fade out seconds"
            min={0}
            max={60}
            step={0.05}
            decimals={2}
            mixed={fo == null}
            value={(fo ?? 0) / fps}
            onGestureStart={() => commit('Audio fade')}
            onChange={(s) => setClipsFades(ids, { fadeOut: s * fps }, { commit: false })}
          />
          <span className="prop-dim"> s</span>
        </span>
      </div>
      <div className="prop-row">
        <span className="prop-label">Key level</span>
        <span className="prop-value">
          <button
            type="button"
            className={`prop-keyframe${keyOn ? ' is-on' : ''}`}
            title={onClip.length ? (keyOn ? 'Remove volume keyframe at playhead' : 'Add volume keyframe at playhead') : 'Park the playhead on the clip to set a keyframe'}
            aria-label="Volume keyframe"
            aria-pressed={keyOn}
            disabled={!onClip.length}
            onClick={() => toggleGainKeyframe(ids)}
          />
          {marks.length > 0 && (
            <span className="prop-kfnav">
              <button type="button" className="prop-kfnav-btn" aria-label="Previous volume keyframe"
                disabled={prev == null} onClick={() => prev != null && setPlayhead(nav.startFrame + prev)}>‹</button>
              <span className="prop-kfnav-count">{marks.length}</span>
              <button type="button" className="prop-kfnav-btn" aria-label="Next volume keyframe"
                disabled={next == null} onClick={() => next != null && setPlayhead(nav.startFrame + next)}>›</button>
            </span>
          )}
          <ScrubNumber
            aria-label="Volume key level in decibels"
            min={-60}
            max={linearToDb(GAIN_MAX)}
            step={0.1}
            decimals={1}
            disabled={!onClip.length}
            value={linearToDb(Math.max(1e-6, level))}
            onGestureStart={() => commit('Volume keyframe')}
            onChange={(db) => setClipsGainAtPlayhead(ids, db <= -60 ? 0 : dbToLinear(db))}
          />
          <span className="prop-dim"> dB</span>
          <button type="button" className="btn ghost" disabled={!anyKeys} onClick={() => clearGainKeyframes(ids)}>
            Clear keys
          </button>
        </span>
      </div>
      <KeyCurveRow clips={sound.filter((c) => c.kind === 'audio' || gainKeys(c).length > 0)} />
      <p className="prop-note">
        Fades ramp the clip in and out (drag the small handles at the top corners of the clip too). Volume keys ride on
        top of the clip&apos;s level: add one, move the playhead, change the level - the change between keys follows the
        curve.
      </p>
    </section>
  );
};
