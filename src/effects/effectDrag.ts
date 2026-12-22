/**
 * Drag payloads for the Filters, VFX and Text tabs.
 *
 * Chromium hides dataTransfer contents during dragover (only the types are
 * visible), and a drop target needs to know what is coming to highlight the
 * right thing, so the live id is kept here as well - the same trick the
 * Templates tab uses.
 */
export const EFFECT_MIME = 'application/cuetwin-effect';
export const TEXT_LOOK_MIME = 'application/cuetwin-text-look';

let liveEffect: string | null = null;
let liveTextLook: string | null = null;

export function beginEffectDrag(e: React.DragEvent, id: string) {
  liveEffect = id;
  e.dataTransfer.setData(EFFECT_MIME, id);
  e.dataTransfer.setData('text/plain', `effect:${id}`);
  e.dataTransfer.effectAllowed = 'copy';
}

export function beginTextLookDrag(e: React.DragEvent, id: string) {
  liveTextLook = id;
  e.dataTransfer.setData(TEXT_LOOK_MIME, id);
  e.dataTransfer.setData('text/plain', `text:${id}`);
  e.dataTransfer.effectAllowed = 'copy';
}

export function endLookDrag() {
  liveEffect = null;
  liveTextLook = null;
}

/** The effect being dragged, if this drag carries one. */
export function draggedEffect(e: React.DragEvent): string | null {
  if (!Array.from(e.dataTransfer.types).includes(EFFECT_MIME)) return null;
  return e.dataTransfer.getData(EFFECT_MIME) || liveEffect;
}

/** The text style being dragged, if this drag carries one. */
export function draggedTextLook(e: React.DragEvent): string | null {
  if (!Array.from(e.dataTransfer.types).includes(TEXT_LOOK_MIME)) return null;
  return e.dataTransfer.getData(TEXT_LOOK_MIME) || liveTextLook;
}
