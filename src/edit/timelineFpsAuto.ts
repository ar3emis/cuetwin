/**
 * New timelines adopt the frame rate of the first video clip placed on them.
 *
 * Fires only when the project had no video clip anywhere (open timeline or
 * parked ones) and now has one, and only while the user has not picked the
 * rate themselves (settings.fpsManual). Opening a saved project, switching
 * timelines, or a project that already holds video never changes its rate.
 */
import { useProjectStore } from '../store/projectStore';
import { snapTimelineFps } from './timelineFps';
import { nominalFpsOf, nominalFpsUnavailable, requestNominalFps, subscribeFrameRates } from '../media/mediaFrameRate';
import type { TimelineClip } from '../types';

type State = ReturnType<typeof useProjectStore.getState>;

function hasVideo(s: State): boolean {
  const isVideo = (c: TimelineClip) => c.kind === 'video' && !!c.assetId;
  if (s.clips.some(isVideo)) return true;
  return s.sequences.some((q) => q.id !== s.activeSequenceId && (q.clips || []).some(isVideo));
}

export function installTimelineFpsAutoAdopt(notify: (message: string) => void): () => void {
  let pendingClipId: string | null = null;
  let pendingSince = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const tryAdopt = () => {
    const s = useProjectStore.getState();
    if (!pendingClipId) return;
    if (s.settings.fpsManual || Date.now() - pendingSince > 30000) {
      pendingClipId = null;
      return;
    }
    const clip = s.clips.find((c) => c.id === pendingClipId);
    const asset = clip ? s.assets.find((a) => a.id === clip.assetId) : undefined;
    if (!clip || !asset) {
      pendingClipId = null;
      return;
    }
    let nominal = nominalFpsOf(asset);
    if (nominal == null) {
      if (!nominalFpsUnavailable(asset)) {
        requestNominalFps(asset);
        return; // wait for the probe
      }
      nominal = undefined;
    }
    pendingClipId = null;
    const target = snapTimelineFps(nominal, asset.fps);
    if (!target || target === s.settings.fps) return;
    s.setFps(target, { manual: false });
    notify(`Timeline set to ${target} fps to match ${asset.name}. Change it with the fps menu in the top bar.`);
  };

  // Deferred: the add that triggered this may still be mid-way through its
  // own set() calls, and other subscribers have not seen it yet.
  const schedule = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      tryAdopt();
    }, 0);
  };

  const unsubStore = useProjectStore.subscribe((s, p) => {
    if (s.viewRestoreToken !== p.viewRestoreToken) {
      // Project opened, timeline switched, or the rate itself changed.
      pendingClipId = null;
      return;
    }
    if (s.clips === p.clips) {
      if (pendingClipId && s.assets !== p.assets) schedule();
      return;
    }
    if (pendingClipId || s.settings.fpsManual) return;
    if (!hasVideo(p) && hasVideo(s)) {
      const first = s.clips
        .filter((c) => c.kind === 'video' && c.assetId)
        .sort((a, b) => a.startFrame - b.startFrame)[0];
      if (!first) return;
      pendingClipId = first.id;
      pendingSince = Date.now();
      schedule();
    }
  });
  const unsubRates = subscribeFrameRates(() => {
    if (pendingClipId) schedule();
  });
  return () => {
    unsubStore();
    unsubRates();
    if (timer) clearTimeout(timer);
  };
}
