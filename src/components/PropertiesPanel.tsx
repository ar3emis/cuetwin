import React, { useEffect, useMemo, useState } from 'react';
import type { CardPreset, TimelineClip } from '../types';
import { formatCardItems, parseCardItems } from '../templates/templateStore';
import { ZoomRegionsPanel } from './ZoomRegionsPanel';
import { KeyCurveRow, StylePropsPanel } from './StylePropsPanel';
import { AudioEnvelopeControls } from './AudioEnvelopeControls';
import { useProjectStore } from '../store/projectStore';
import { openAudioTab, visibleVoiceScript, voiceGenerationOf } from '../media/voiceGeneration';
import { ScrubNumber } from './ScrubNumber';
import {
  clipLocalFrame,
  hasKeyframeAt,
  keyframeMarksForProp,
  neighbourKeyframe,
  sampleTransformAt,
} from '../edit/transformKeyframes';
import type { TransformProp } from '../edit/transformKeyframes';
import { TrimSilenceControls } from './TrimSilenceControls';
import { TEXT_LOOKS, textLookSpec } from '../effects/textLooks';
import { clipEffects, takesEffects } from '../effects/catalog';
import { AudioMixControls } from './AudioMixControls';
import { TransitionProperties } from './TransitionProperties';

/** Speeds worth one click, matching the ladder every NLE offers. */
const SPEED_PRESETS = [0.25, 0.5, 1, 1.5, 2, 4, 8, 16];

function timecode(frame: number, fps: number) {
  const total = frame / fps;
  const m = Math.floor(total / 60);
  const s = Math.floor(total % 60);
  const f = Math.round(frame % fps);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}:${String(f).padStart(2, '0')}`;
}

const canRetime = (c: TimelineClip) => c.kind === 'video' || c.kind === 'audio';
const canFreezeKind = (c: TimelineClip) => c.kind === 'video' || c.kind === 'image';
const canTransformKind = (c: TimelineClip) =>
  c.kind === 'video' || c.kind === 'image' || c.kind === 'compound' || c.kind === 'text';
const canVolumeKind = (c: TimelineClip) => c.kind !== 'text';


const nearly = (a: number, b: number, eps = 1e-6) => Math.abs(a - b) < eps;

/** Shared value across clips, or null when they disagree. */
function sharedNumber(clips: TimelineClip[], read: (c: TimelineClip) => number): number | null {
  if (!clips.length) return null;
  const first = read(clips[0]);
  return clips.every((c) => nearly(read(c), first)) ? first : null;
}


const KeyframeDot: React.FC<{
  title: string;
  active: boolean;
  disabled?: boolean;
  onClick: () => void;
}> = ({ title, active, disabled, onClick }) => (
  <button
    type="button"
    className={`prop-keyframe${active ? ' is-on' : ''}`}
    title={title}
    aria-label={title}
    aria-pressed={active}
    disabled={disabled}
    onClick={onClick}
  />
);

/**
 * Step the playhead between the keys of one channel, without hunting for the
 * diamonds on the timeline. Hidden until that channel actually has keys.
 */
const KeyframeNav: React.FC<{
  clip: TimelineClip | null;
  prop: TransformProp;
  playhead: number;
  onGo: (frame: number) => void;
}> = ({ clip, prop, playhead, onGo }) => {
  if (!clip) return null;
  const marks = keyframeMarksForProp(clip, prop);
  if (!marks.length) return null;
  const local = clipLocalFrame(clip, playhead);
  const prev = neighbourKeyframe(clip, local, -1, prop);
  const next = neighbourKeyframe(clip, local, 1, prop);
  const label = prop === 'scale' ? 'scale' : prop === 'posX' ? 'position X' : 'position Y';
  return (
    <span className="prop-kfnav">
      <button
        type="button"
        className="prop-kfnav-btn"
        title={prev == null ? `No earlier ${label} keyframe` : `Previous ${label} keyframe (+${prev}f)`}
        aria-label={`Previous ${label} keyframe`}
        disabled={prev == null}
        onClick={() => prev != null && onGo(clip.startFrame + prev)}
      >
        ‹
      </button>
      <span className="prop-kfnav-count" title={`${marks.length} ${label} keyframe${marks.length === 1 ? '' : 's'} on this clip`}>
        {marks.length}
      </span>
      <button
        type="button"
        className="prop-kfnav-btn"
        title={next == null ? `No later ${label} keyframe` : `Next ${label} keyframe (+${next}f)`}
        aria-label={`Next ${label} keyframe`}
        disabled={next == null}
        onClick={() => next != null && onGo(clip.startFrame + next)}
      >
        ›
      </button>
    </span>
  );
};

const PropReset: React.FC<{
  title: string;
  disabled?: boolean;
  onClick: () => void;
}> = ({ title, disabled, onClick }) => (
  <button
    type="button"
    className="prop-reset"
    title={title}
    aria-label={title}
    disabled={disabled}
    onClick={onClick}
  >
    <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden>
      <path
        d="M2.2 6a3.8 3.8 0 1 0 1-2.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
      <path d="M2 2.2v2.6h2.6" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  </button>
);


const Row: React.FC<{ label: string; children: React.ReactNode }> = ({ label, children }) => (
  <div className="prop-row">
    <span className="prop-label">{label}</span>
    <span className="prop-value">{children}</span>
  </div>
);

export const PropertiesPanel: React.FC = () => {
  const clips = useProjectStore((s) => s.clips);
  const assets = useProjectStore((s) => s.assets);
  const tracks = useProjectStore((s) => s.tracks);
  const selectedClipId = useProjectStore((s) => s.selectedClipId);
  const selectedClipIds = useProjectStore((s) => s.selectedClipIds);
  const selectedTransitionId = useProjectStore((s) => s.selectedTransitionId);
  const settings = useProjectStore((s) => s.settings);
  const setClipsSpeed = useProjectStore((s) => s.setClipsSpeed);
  const freezeFrameAt = useProjectStore((s) => s.freezeFrameAt);
  const unfreezeFrame = useProjectStore((s) => s.unfreezeFrame);
  const updateClips = useProjectStore((s) => s.updateClips);
  const commit = useProjectStore((s) => s.commit);
  const playhead = useProjectStore((s) => s.playhead);
  const setClipsTransform = useProjectStore((s) => s.setClipsTransform);
  const resetClipsTransform = useProjectStore((s) => s.resetClipsTransform);
  const toggleTransformKeyframe = useProjectStore((s) => s.toggleTransformKeyframe);
  const setPlayhead = useProjectStore((s) => s.setPlayhead);
  const setEffectAmount = useProjectStore((s) => s.setEffectAmount);
  const removeEffect = useProjectStore((s) => s.removeEffect);

  const selected = useMemo(() => {
    const ids = selectedClipIds.length
      ? selectedClipIds
      : selectedClipId
        ? [selectedClipId]
        : [];
    const byId = new Map(clips.map((c) => [c.id, c]));
    return ids.map((id) => byId.get(id)).filter((c): c is TimelineClip => !!c);
  }, [clips, selectedClipId, selectedClipIds]);

  const clip = selected.find((c) => c.id === selectedClipId) || selected[0] || null;
  const fps = settings.fps;
  const voiceMeta = voiceGenerationOf(clip, assets);
  const voiceScript = visibleVoiceScript(clip, assets, fps);

  const speedIds = useMemo(() => selected.filter(canRetime).map((c) => c.id), [selected]);
  const transformIds = useMemo(() => selected.filter(canTransformKind).map((c) => c.id), [selected]);
  const volumeIds = useMemo(() => selected.filter(canVolumeKind).map((c) => c.id), [selected]);
  const textIds = useMemo(() => selected.filter((c) => c.kind === 'text').map((c) => c.id), [selected]);
  const effectIds = useMemo(() => selected.filter(takesEffects).map((c) => c.id), [selected]);
  const trimIds = useMemo(
    () => selected.filter((c) => c.kind === 'audio' || c.kind === 'video').map((c) => c.id),
    [selected],
  );
  const audioMixIds = useMemo(
    () => selected.filter((c) => c.kind === 'audio').map((c) => c.id),
    [selected],
  );
  const multi = selected.length > 1;

  /**
   * Sliders report on every pixel of the drag. Applying each one would push a
   * history entry per tick and retime the clip dozens of times, so the drag
   * moves a local draft and only the release commits.
   */
  const [draftRate, setDraftRate] = useState<number | null>(null);
  const [draftScale, setDraftScale] = useState<number | null>(null);
  useEffect(() => {
    setDraftRate(null);
    setDraftScale(null);
  }, [selectedClipId, selected.length]);

  // A transition is a selection of its own - the timeline clears the clip
  // selection when one is picked, so this branch is never ambiguous.
  if (selectedTransitionId && !clip) {
    return <TransitionProperties transitionId={selectedTransitionId} />;
  }

  if (!clip) {
    return (
      <div className="properties-tab">
        <p className="prop-empty">
          Select a clip on the timeline to see its details, change its speed, or freeze a frame.
        </p>
        <TrimSilenceControls clipIds={[]} />
        <AudioMixControls clipIds={[]} />
      </div>
    );
  }

  const track = tracks.find((t) => t.id === clip.trackId);
  const showSpeed = speedIds.length > 0;
  const showFreeze = canFreezeKind(clip) && !multi;
  const showTransform = transformIds.length > 0;
  const showText = textIds.length > 0;
  const transformClips = selected.filter((c) => transformIds.includes(c.id));
  const speedClips = selected.filter((c) => speedIds.includes(c.id));
    const sharedScale = sharedNumber(transformClips, (c) =>
    sampleTransformAt(c, clipLocalFrame(c, playhead)).scale,
  );
  const sharedPosX = sharedNumber(transformClips, (c) =>
    sampleTransformAt(c, clipLocalFrame(c, playhead)).posX,
  );
  const sharedPosY = sharedNumber(transformClips, (c) =>
    sampleTransformAt(c, clipLocalFrame(c, playhead)).posY,
  );
  const sharedRate = sharedNumber(speedClips, (c) => c.playbackRate || 1);
    const scale = sharedScale ?? clip.scale ?? 1;
  const posX = sharedPosX ?? clip.posX ?? 0;
  const posY = sharedPosY ?? clip.posY ?? 0;
  const rate = sharedRate ?? (clip.playbackRate || 1);
  const sourceFrames = Math.round(clip.durationFrames * (clip.playbackRate || 1));
  const mixedScale = sharedScale == null && transformClips.length > 1;
  const mixedPosX = sharedPosX == null && transformClips.length > 1;
  const mixedPosY = sharedPosY == null && transformClips.length > 1;
  const mixedRate = sharedRate == null && speedClips.length > 1;
    const transformed = transformClips.some(
    (c) =>
      (c.scale ?? 1) !== 1 ||
      (c.posX ?? 0) !== 0 ||
      (c.posY ?? 0) !== 0 ||
      (c.rotation ?? 0) !== 0 ||
      (c.opacity ?? 1) !== 1 ||
      !!(c.cropL || c.cropR || c.cropT || c.cropB) ||
      (c.keyframes && c.keyframes.length > 0),
  );
  const scaleDirty = mixedScale || (sharedScale != null && sharedScale !== 1);
  const posXDirty = mixedPosX || (sharedPosX != null && sharedPosX !== 0);
  const posYDirty = mixedPosY || (sharedPosY != null && sharedPosY !== 0);
  const rateDirty = mixedRate || (sharedRate != null && sharedRate !== 1);
    const playheadOnClip = selected.some(
    (c) =>
      transformIds.includes(c.id) &&
      playhead >= c.startFrame &&
      playhead <= c.startFrame + c.durationFrames,
  );
  /** Arrows step through one clip's keys: the one under the playhead if there is one. */
  const kfNavClip =
    transformClips.find(
      (c) => playhead >= c.startFrame && playhead <= c.startFrame + c.durationFrames,
    ) || transformClips[0] || null;
  const kfScaleOn =
    playheadOnClip &&
    transformClips.some((c) => hasKeyframeAt(c, clipLocalFrame(c, playhead), 'scale'));
  const kfPosXOn =
    playheadOnClip &&
    transformClips.some((c) => hasKeyframeAt(c, clipLocalFrame(c, playhead), 'posX'));
  const kfPosYOn =
    playheadOnClip &&
    transformClips.some((c) => hasKeyframeAt(c, clipLocalFrame(c, playhead), 'posY'));
  const freezeAt =
    playhead > clip.startFrame && playhead < clip.startFrame + clip.durationFrames
      ? playhead
      : clip.startFrame;

  return (
    <div className="properties-tab">
      {multi && (
        <p className="prop-note">
          {selected.length} clips selected - changes apply to all of them.
        </p>
      )}

      <h4 className="prop-title">{multi ? `${selected.length} clips` : clip.name}</h4>

      <section className="prop-group">
        <Row label="Type">{clip.freeze ? 'freeze frame' : clip.kind}</Row>
        <Row label="Track">{track?.name || clip.trackId}</Row>
        <Row label="Starts">{timecode(clip.startFrame, fps)}</Row>
        <Row label="Length">
          {timecode(clip.durationFrames, fps)}{' '}
          <span className="prop-dim">({clip.durationFrames} frames)</span>
        </Row>
        <Row label="Source in">{timecode(clip.trimBefore, fps)}</Row>
        {canRetime(clip) && (
          <Row label="Source used">
            <span className="prop-dim">{sourceFrames} frames</span>
          </Row>
        )}
      </section>

      {clip.kind === 'audio' && !multi && (
        <section className="prop-group">
          <h5 className="prop-heading">Voice take</h5>
          {voiceScript ? (
            <>
              <p className="prop-note quoted">{voiceScript}</p>
              <Row label="Voice">{voiceMeta?.voiceName || voiceMeta?.voiceId}</Row>
              <Row label="Script">{voiceMeta?.scriptSource}</Row>
            </>
          ) : (
            <p className="prop-note">
              No saved script matches this audio region. Open Audio to detect the words or type them, then regenerate.
            </p>
          )}
          <button type="button" className="btn" onClick={openAudioTab}>
            Regenerate in Audio
          </button>
        </section>
      )}

      {showSpeed && (
        <section className="prop-group">
          <h5 className="prop-heading">Speed</h5>
          <div className="prop-speed-row">
            {SPEED_PRESETS.map((p) => (
              <button
                key={p}
                type="button"
                className={`btn prop-speed ${!mixedRate && Math.abs(rate - p) < 1e-6 ? 'active' : ''}`}
                onClick={() => setClipsSpeed(speedIds, p)}
              >
                {p}x
              </button>
            ))}
          </div>
          <input
            className="prop-slider"
            type="range"
            min={0.01}
            step={0.05}
            value={draftRate ?? (mixedRate ? 1 : rate)}
            onChange={(e) => setDraftRate(Number(e.target.value))}
            onPointerUp={() => {
              if (draftRate !== null) setClipsSpeed(speedIds, draftRate);
              setDraftRate(null);
            }}
            onKeyUp={() => {
              if (draftRate !== null) setClipsSpeed(speedIds, draftRate);
              setDraftRate(null);
            }}
            aria-label="Playback speed"
          />
          <Row label="Rate">
            <ScrubNumber
              aria-label="Playback speed"
              min={0.01}
              step={0.05}
              decimals={2}
              mixed={mixedRate && draftRate == null}
              value={draftRate ?? rate}
              onGestureStart={() => commit('Speed')}
              onChange={(next) => setClipsSpeed(speedIds, next)}
            />
            <span className="prop-dim"> x</span>
            <PropReset
              title="Reset speed to 1x"
              disabled={!rateDirty && draftRate == null}
              onClick={() => setClipsSpeed(speedIds, 1)}
            />
          </Row>
          {!multi && clip.speedReason && <p className="prop-note">{clip.speedReason}</p>}
        </section>
      )}

      {showTransform && (
        <section className="prop-group">
          <h5 className="prop-heading">Transform</h5>
          <input
            className="prop-slider"
            type="range"
            min={0.05}
            max={4}
            step={0.01}
            value={draftScale ?? (mixedScale ? 1 : scale)}
            onChange={(e) => {
              setDraftScale(Number(e.target.value));
              setClipsTransform(transformIds, { scale: Number(e.target.value) });
            }}
            onPointerDown={() => commit('Scale')}
            onPointerUp={() => setDraftScale(null)}
            aria-label="Clip scale"
          />
          <Row label="Scale">
            <KeyframeDot
              title={
                playheadOnClip
                  ? kfScaleOn
                    ? 'Remove scale keyframe at playhead'
                    : 'Add scale keyframe at playhead'
                  : 'Park the playhead on the clip to set a keyframe'
              }
              active={kfScaleOn}
              disabled={!playheadOnClip}
              onClick={() => toggleTransformKeyframe(transformIds, 'scale')}
            />
            <KeyframeNav
              clip={kfNavClip}
              prop="scale"
              playhead={playhead}
              onGo={setPlayhead}
            />
            <ScrubNumber
              aria-label="Clip scale"
              min={0.05}
              max={10}
              step={0.005}
              decimals={3}
              mixed={mixedScale && draftScale == null}
              value={draftScale ?? scale}
              onGestureStart={() => commit('Scale')}
              onChange={(next) => setClipsTransform(transformIds, { scale: next })}
            />
            <span className="prop-dim">
              {' '}
              x{mixedScale && draftScale == null ? '' : ` (${Math.round((draftScale ?? scale) * 100)}%)`}
            </span>
            <PropReset
              title="Reset scale"
              disabled={!scaleDirty && draftScale == null}
              onClick={() => {
                commit('Reset scale');
                setClipsTransform(transformIds, { scale: 1 });
                setDraftScale(null);
              }}
            />
          </Row>
          <Row label="Position X">
            <KeyframeDot
              title={
                playheadOnClip
                  ? kfPosXOn
                    ? 'Remove position X keyframe at playhead'
                    : 'Add position X keyframe at playhead'
                  : 'Park the playhead on the clip to set a keyframe'
              }
              active={kfPosXOn}
              disabled={!playheadOnClip}
              onClick={() => toggleTransformKeyframe(transformIds, 'posX')}
            />
            <KeyframeNav
              clip={kfNavClip}
              prop="posX"
              playhead={playhead}
              onGo={setPlayhead}
            />
            <ScrubNumber
              aria-label="Position X"
              step={0.15}
              decimals={3}
              mixed={mixedPosX}
              value={posX * 100}
              onGestureStart={() => commit('Position')}
              onChange={(pct) => setClipsTransform(transformIds, { posX: pct / 100 })}
            />
            <span className="prop-dim"> %</span>
            <PropReset
              title="Reset position X"
              disabled={!posXDirty}
              onClick={() => {
                commit('Reset position X');
                setClipsTransform(transformIds, { posX: 0 });
              }}
            />
          </Row>
          <Row label="Position Y">
            <KeyframeDot
              title={
                playheadOnClip
                  ? kfPosYOn
                    ? 'Remove position Y keyframe at playhead'
                    : 'Add position Y keyframe at playhead'
                  : 'Park the playhead on the clip to set a keyframe'
              }
              active={kfPosYOn}
              disabled={!playheadOnClip}
              onClick={() => toggleTransformKeyframe(transformIds, 'posY')}
            />
            <KeyframeNav
              clip={kfNavClip}
              prop="posY"
              playhead={playhead}
              onGo={setPlayhead}
            />
            <ScrubNumber
              aria-label="Position Y"
              step={0.15}
              decimals={3}
              mixed={mixedPosY}
              value={posY * 100}
              onGestureStart={() => commit('Position')}
              onChange={(pct) => setClipsTransform(transformIds, { posY: pct / 100 })}
            />
            <span className="prop-dim"> %</span>
            <PropReset
              title="Reset position Y"
              disabled={!posYDirty}
              onClick={() => {
                commit('Reset position Y');
                setClipsTransform(transformIds, { posY: 0 });
              }}
            />
          </Row>
          <KeyCurveRow clips={transformClips} />
          <button
            type="button"
            className="btn"
            disabled={!transformed}
            onClick={() => resetClipsTransform(transformIds)}
          >
            Reset transform
          </button>
          <p className="prop-note">
            Drag the picture in the preview to move it, or its corner handles to scale.
            Click the diamond to drop a keyframe at the playhead (Filmora-style); it turns
            blue when a key is on that frame. In these numbers, click and drag left or
            right - hold Shift for finer steps.
          </p>
        </section>
      )}

      {showTransform && <StylePropsPanel clips={transformClips} />}

      {!multi && (clip.kind === 'video' || clip.kind === 'image' || clip.kind === 'compound') && (
        <ZoomRegionsPanel clip={clip} />
      )}


      {effectIds.length > 0 && clip && takesEffects(clip) && (
        <section className="prop-group">
          <h5 className="prop-heading">Filter &amp; effects</h5>
          {clipEffects(clip).length === 0 && !clip.mask && (
            <p className="prop-note">
              None yet. Drag a tile from the Filters or VFX tab onto this clip or onto the preview.
            </p>
          )}
          {clipEffects(clip).map(({ id, amount, spec }) => (
            <div key={id} className="fx-row">
              <span className="fx-row-name">
                {spec.label}
                <span className="fx-row-kind">{spec.kind === 'filter' ? 'Filter' : 'VFX'}</span>
                {!spec.toggle && <span className="prop-dim"> {Math.round(amount * 100)}%</span>}
              </span>
              <button
                type="button"
                className="btn icon"
                title={`Remove ${spec.label}`}
                aria-label={`Remove ${spec.label}`}
                onClick={() => removeEffect(effectIds, id)}
              >
                x
              </button>
              {!spec.toggle && (
                <input
                  className="prop-slider"
                  type="range"
                  min={0}
                  max={100}
                  step={1}
                  value={Math.round(amount * 100)}
                  aria-label={`${spec.label} strength`}
                  onPointerDown={() => commit(`${spec.label} strength`)}
                  onKeyDown={(e) => {
                    if (e.key.startsWith('Arrow') || e.key === 'Home' || e.key === 'End') commit(`${spec.label} strength`);
                  }}
                  onChange={(e) => setEffectAmount(effectIds, id, Number(e.target.value) / 100)}
                />
              )}
            </div>
          ))}
          {clip.mask && (
            <p className="prop-note">
              {clip.mask.shape === 'circle' ? 'Circle' : 'Rectangle'} mask - edit it in the Mask tab.
            </p>
          )}
        </section>
      )}

      {showFreeze && (
        <section className="prop-group">
          <h5 className="prop-heading">Freeze frame</h5>
          {clip.freeze ? (
            <>
              <button type="button" className="btn" onClick={() => unfreezeFrame(clip.id)}>
                Unfreeze
              </button>
              <p className="prop-note">
                Removes the held frame and joins the shot back together. Alt+F, or right-click the
                freeze, does the same.
              </p>
            </>
          ) : (
            <>
              <button type="button" className="btn" onClick={() => freezeFrameAt(clip.id, freezeAt)}>
                Freeze at {timecode(freezeAt, fps)}
              </button>
              <p className="prop-note">
                Holds that frame for 2s (or to the end of the clip, whichever is shorter) and pushes
                the rest of the track along. Alt+F, or right-click a clip, does the same.
              </p>
            </>
          )}
        </section>
      )}

      {showText && (
        <section className="prop-group">
          <h5 className="prop-heading">Text</h5>
          <Row label="Preset">
            <select
              className="prop-text"
              value={clip.preset || ''}
              onChange={(e) => {
                const preset = (e.target.value || undefined) as CardPreset | undefined;
                commit('Change card preset');
                updateClips(textIds, { preset });
              }}
            >
              <option value="">Title only</option>
              <option value="endcard">End card (links, thanks, subscribe)</option>
              <option value="linkcard">Creator link card</option>
              <option value="ctacard">Product call-out</option>
              <option value="lowerthird">Lower third</option>
            </select>
          </Row>
          {!clip.preset && (!clip.titleStyle || clip.titleStyle === 'plain') && (
            <Row label="Style">
              <select
                className="prop-text"
                value={clip.textLook || ''}
                onChange={(e) => {
                  commit('Change text style');
                  updateClips(textIds, { textLook: e.target.value || undefined });
                }}
              >
                <option value="">Classic</option>
                {TEXT_LOOKS.map((look) => (
                  <option key={look.id} value={look.id}>{look.label}</option>
                ))}
              </select>
            </Row>
          )}
          {!clip.preset && (!clip.titleStyle || clip.titleStyle === 'plain') && (
            <Row label="Colour">
              <input
                type="color"
                aria-label="Text colour"
                value={clip.color || textLookSpec(clip.textLook)?.color || '#f4f7fb'}
                onChange={(e) => updateClips(textIds, { color: e.target.value })}
              />
              {textLookSpec(clip.textLook) && (
                <input
                  type="color"
                  aria-label="Style accent colour"
                  title="Second colour: outline, glow, box or gradient end, depending on the style"
                  value={clip.accentColor || textLookSpec(clip.textLook)!.accent}
                  onChange={(e) => updateClips(textIds, { accentColor: e.target.value })}
                />
              )}
            </Row>
          )}
          {!clip.preset && (
            <Row label="Layout">
              <select className="prop-text" value={clip.titleStyle || 'plain'} onChange={(e) => updateClips(textIds, { titleStyle: e.target.value as 'plain' | 'feature' | 'hero' })}>
                <option value="plain">Plain title</option>
                <option value="feature">Feature card</option>
                <option value="hero">Hero title</option>
              </select>
            </Row>
          )}
          {clip.preset && (
            <input
              className="prop-text"
              aria-label="Card label"
              value={clip.eyebrow || ''}
              onChange={(e) => updateClips(textIds, { eyebrow: e.target.value })}
              placeholder={clip.preset === 'endcard' ? 'Small line above the title (THANKS FOR)' : 'Brand or small label'}
            />
          )}
          <input
            className="prop-text"
            value={clip.text || ''}
            onChange={(e) => updateClips(textIds, { text: e.target.value })}
            placeholder={clip.preset ? 'Title' : 'Title text'}
          />
          {clip.preset && <>
            <input className="prop-text" aria-label="Card description" value={clip.subtitle || ''} onChange={(e) => updateClips(textIds, { subtitle: e.target.value })} placeholder="Description line" />
            <textarea
              className="prop-text prop-card-items"
              aria-label="Card rows"
              rows={Math.min(8, Math.max(3, (clip.items?.length || 0) + 1))}
              value={formatCardItems(clip.items)}
              onChange={(e) => updateClips(textIds, { items: parseCardItems(e.target.value) })}
              placeholder={'One row per line: icon | label | value'}
              spellCheck={false}
            />
            <Row label="Position">
              <select className="prop-text" value={clip.cardPosition || (clip.preset === 'endcard' ? 'center' : 'left')} onChange={(e) => updateClips(textIds, { cardPosition: e.target.value as 'left' | 'center' | 'right' })}>
                <option value="left">Left</option><option value="center">Center</option><option value="right">Right</option>
              </select>
            </Row>
            <Row label="Accent"><input type="color" aria-label="Card accent color" value={clip.accentColor || '#8fb4ff'} onChange={(e) => updateClips(textIds, { accentColor: e.target.value })} /></Row>
          </>}
          {!clip.preset && clip.titleStyle && clip.titleStyle !== 'plain' && <>
            <input className="prop-text" aria-label="Title label" value={clip.eyebrow || ''} onChange={(e) => updateClips(textIds, { eyebrow: e.target.value })} placeholder="Small label" />
            <input className="prop-text" aria-label="Title description" value={clip.subtitle || ''} onChange={(e) => updateClips(textIds, { subtitle: e.target.value })} placeholder="Short description" />
            <Row label="Accent"><input type="color" aria-label="Title accent color" value={clip.accentColor || '#b9e881'} onChange={(e) => updateClips(textIds, { accentColor: e.target.value })} /></Row>
          </>}
          <Row label="Motion">
            <select className="prop-text" value={clip.textMotion || 'rise'} onChange={(e) => updateClips(textIds, { textMotion: e.target.value as NonNullable<TimelineClip['textMotion']> })}>
              <option value="rise">Rise + fade</option><option value="slide">Slide + fade</option><option value="scale">Scale + fade</option>
              {textLookSpec(clip.textLook) && <option value="typewriter">Typewriter</option>}
              <option value="none">None</option>
            </select>
          </Row>
          <Row label="Motion frames"><input className="prop-number" type="number" min={1} max={120} value={clip.animationFrames || 18} onChange={(e) => updateClips(textIds, { animationFrames: Math.max(1, Math.min(120, Number(e.target.value) || 18)) })} /></Row>
          <Row label="Size">
            <input
              className="prop-number"
              type="number"
              min={12}
              max={600}
              value={clip.fontSize || 72}
              onChange={(e) => updateClips(textIds, { fontSize: Number(e.target.value) })}
            />
          </Row>
        </section>
      )}

      <AudioMixControls clipIds={volumeIds.length ? volumeIds : audioMixIds} />
      <AudioEnvelopeControls clips={selected} />
      <TrimSilenceControls clipIds={trimIds} />
    </div>
  );
};
