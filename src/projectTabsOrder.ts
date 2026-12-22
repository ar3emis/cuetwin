export const PROJECT_TAB_MIME = 'application/cuetwin-project-tab';
export const SEQUENCE_TAB_MIME = 'application/cuetwin-sequence-tab';
export const SECTION_TAB_MIME = 'application/cuetwin-section-tab';

export type TabInsertSide = 'before' | 'after';

let liveId = '';

export function beginProjectTabDrag(id: string) {
  liveId = id;
}

export function endProjectTabDrag() {
  liveId = '';
}

export function peekProjectTabDragId() {
  return liveId;
}

export function insertSideFromClientX(
  clientX: number,
  rect: { left: number; width: number },
): TabInsertSide {
  return clientX < rect.left + rect.width / 2 ? 'before' : 'after';
}

export function reorderProjectTabs<T extends { id: string }>(
  tabs: T[],
  fromId: string,
  toId: string,
  side: TabInsertSide,
): T[] {
  if (!fromId || !toId || !tabs.length) return tabs;
  const from = tabs.findIndex((tab) => tab.id === fromId);
  const to = tabs.findIndex((tab) => tab.id === toId);
  if (from < 0 || to < 0) return tabs;
  const next = tabs.slice();
  const [item] = next.splice(from, 1);
  let insert = next.findIndex((tab) => tab.id === toId);
  if (insert < 0) return tabs;
  if (side === 'after') insert += 1;
  next.splice(insert, 0, item);
  const unchanged = next.length === tabs.length && next.every((tab, i) => tab.id === tabs[i].id);
  return unchanged ? tabs : next;
}
