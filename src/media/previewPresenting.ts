import { useSyncExternalStore } from 'react';

/**
 * Whether the live Remotion video tag is showing a decoded frame for the
 * clip currently under the playhead. PreviewPanel uses this to keep a JPEG
 * (or the last one) over the player until that frame exists - never a blank.
 */

let activeClipId: string | undefined;
const readyByClip = new Map<string, boolean>();
let ready = true;
/**
 * Has any clip on this sequence ever had a frame accepted?
 *
 * Distinct from `ready`, which is also true when there is simply nothing to
 * wait for (no video clip under the playhead). PreviewPanel needs the stricter
 * question - "has the player put a picture on the monitor yet" - to decide
 * whether a cold open still needs a cached still over it.
 */
let painted = false;
const listeners = new Set<() => void>();

function pictureReadyNow() {
  if (!activeClipId) return true;
  return readyByClip.get(activeClipId) === true;
}

function emitIfChanged() {
  const next = pictureReadyNow();
  if (next === ready) return;
  ready = next;
  listeners.forEach((fn) => fn());
}

export function setPreviewActiveClip(id: string | undefined) {
  if (activeClipId === id) return;
  activeClipId = id;
  // Incoming shot starts not-ready so PreviewPanel keeps the cover/black up
  // until GuardedPreviewVideo accepts a decoded frame for this clip.
  if (id && readyByClip.get(id) !== true) {
    readyByClip.set(id, false);
  }
  emitIfChanged();
}

export function setPreviewClipReady(id: string | undefined, isReady: boolean) {
  if (!id) return;
  if (isReady && !painted) {
    painted = true;
    // `ready` may not change here (it is already true when this clip is not the
    // active one), so notify directly rather than through emitIfChanged.
    listeners.forEach((fn) => fn());
  }
  if (readyByClip.get(id) === isReady) return;
  readyByClip.set(id, isReady);
  emitIfChanged();
}

/** Whether the player has put any picture on the monitor for this sequence. */
export function hasPreviewPainted() {
  return painted;
}

export function usePreviewHasPainted() {
  return useSyncExternalStore(subscribePreviewPicture, hasPreviewPainted, () => false);
}

export function subscribePreviewPicture(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function isPreviewPictureReady() {
  return ready;
}

export function usePreviewPictureReady() {
  return useSyncExternalStore(subscribePreviewPicture, isPreviewPictureReady, () => true);
}

export function resetPreviewPictureReady() {
  activeClipId = undefined;
  readyByClip.clear();
  ready = true;
  painted = false;
}

/**
 * Drop the last decoded hold-frame on an empty timeline or a different
 * section. Keep it across a cut on the same sequence so the monitor does not
 * flash black.
 */
export function shouldClearHoldFrame(opts: {
  prevClipIds: readonly string[];
  nextClipIds: readonly string[];
}): boolean {
  if (!opts.nextClipIds.length) return true;
  if (!opts.prevClipIds.length) return false;
  const prev = new Set(opts.prevClipIds);
  return !opts.nextClipIds.some((id) => prev.has(id));
}
