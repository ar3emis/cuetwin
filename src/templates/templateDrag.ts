/** Drag payload for a template card from the Templates panel onto the timeline. */
export const TEMPLATE_MIME = 'application/cuetwin-template';

let liveTemplateId: string | null = null;

/** Chromium hides dataTransfer data during dragover, so the live id is kept here too. */
export function beginTemplateDrag(id: string) {
  liveTemplateId = id;
}

export function endTemplateDrag() {
  liveTemplateId = null;
}

export function peekTemplateDragId(): string | null {
  return liveTemplateId;
}
