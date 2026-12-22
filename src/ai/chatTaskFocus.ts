import type { ChatTask } from '../ai/chatRuntime';
import { useProjectStore } from '../store/projectStore';

export const REVEAL_CLIP_EVENT = 'cuetwin:reveal-clip';

/** Select the clip a running voice (or chat) task belongs to. */
export function focusChatTask(task: ChatTask) {
  const store = useProjectStore.getState();
  const clipId = task.clipId;
  if (clipId) {
    const clip = store.clips.find((item) => item.id === clipId);
    if (clip) {
      store.setSelectedClip(clip.id);
      store.setPlayhead(clip.startFrame);
      window.dispatchEvent(new CustomEvent(REVEAL_CLIP_EVENT, { detail: clip.id }));
      return;
    }
  }
  if (typeof task.startFrame === 'number' && Number.isFinite(task.startFrame)) {
    store.setPlayhead(Math.max(0, Math.round(task.startFrame)));
  }
}
