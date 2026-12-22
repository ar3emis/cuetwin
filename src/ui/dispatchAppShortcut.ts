import { lastContentFrame } from '../media/clipFrameRange';
import { openVoiceRecorder, isVoiceRecorderOpen, toggleVoiceRecorderCapture } from '../media/recordVoice';
import { useProjectStore } from '../store/projectStore';
import { toast } from './toast';
import { isTextEntry } from './keyboard';
import { isShortcutCapture, matchShortcut, shortcutAction, type ShortcutId } from './shortcuts';

export type ShortcutDispatchContext = {
  typing: boolean;
  nativeCopy: boolean;
};

function freezeAtPlayhead() {
  const store = useProjectStore.getState();
  const { clips, selectedClipId, playhead } = store;
  const selected = clips.find((c) => c.id === selectedClipId);
  if (selected?.freeze) {
    store.unfreezeFrame(selected.id);
    return;
  }
  const covers = (c: (typeof clips)[number]) =>
    playhead >= c.startFrame && playhead < c.startFrame + c.durationFrames;
  const target =
    clips.find((c) => c.id === selectedClipId && covers(c)) ||
    clips.find((c) => covers(c) && (c.kind === 'video' || c.kind === 'image'));
  if (target) store.freezeFrameAt(target.id, playhead);
}

function runShortcut(id: ShortcutId, event: KeyboardEvent): boolean {
  const store = useProjectStore.getState();
  switch (id) {
    case 'undo':
      event.preventDefault();
      store.undo();
      return true;
    case 'redo':
      event.preventDefault();
      store.redo();
      return true;
    case 'split':
      event.preventDefault();
      store.splitClipAtPlayhead();
      return true;
    case 'copy': {
      const hasClips = store.selectedClipIds.length > 0 || !!store.selectedClipId;
      if (!hasClips) return false;
      event.preventDefault();
      store.copySelected();
      return true;
    }
    case 'cut': {
      const hasClips = store.selectedClipIds.length > 0 || !!store.selectedClipId;
      if (!hasClips) return false;
      event.preventDefault();
      store.cutSelected();
      return true;
    }
    case 'paste':
      event.preventDefault();
      store.pasteClipboard();
      return true;
    case 'copy-effects': {
      const id = store.selectedClipId || store.selectedClipIds[store.selectedClipIds.length - 1];
      if (!id) return false;
      event.preventDefault();
      const clip = store.clips.find((c) => c.id === id);
      if (store.copyEffects(id)) toast(`Copied the effects of ${clip?.name || 'the clip'}.`, 'info');
      return true;
    }
    case 'paste-effects': {
      const ids = store.selectedClipIds.length ? store.selectedClipIds : store.selectedClipId ? [store.selectedClipId] : [];
      if (!ids.length || !store.effectsClipboard) return false;
      event.preventDefault();
      const n = store.pasteEffects(ids);
      if (n) toast(`Pasted effects onto ${n === 1 ? '1 clip' : `${n} clips`}.`, 'success');
      return true;
    }
    case 'select-all':
      // Every clip on the open timeline or section - video, audio and text.
      // It used to select only the selected clip's row, which is Ctrl+Shift+A now.
      event.preventDefault();
      store.setSelectedClips(
        store.clips
          .slice()
          .sort((a, b) => a.startFrame - b.startFrame || a.id.localeCompare(b.id))
          .map((c) => c.id),
      );
      return true;
    case 'select-track':
      event.preventDefault();
      {
        const anchor = store.clips.find((c) => c.id === store.selectedClipId);
        if (anchor) store.selectTrack(anchor.trackId);
        else store.setSelectedClips(store.clips.map((c) => c.id));
      }
      return true;
    case 'freeze':
      event.preventDefault();
      freezeAtPlayhead();
      return true;
    case 'zoom-to-fit':
      event.preventDefault();
      window.dispatchEvent(new CustomEvent('cuetwin:zoom-to-fit'));
      return true;
    case 'record-voice':
      event.preventDefault();
      openVoiceRecorder();
      return true;
    case 'zoom-in':
      event.preventDefault();
      store.setZoom(store.zoom * 1.2);
      return true;
    case 'zoom-out':
      event.preventDefault();
      store.setZoom(store.zoom / 1.2);
      return true;
    case 'zoom-reset':
      event.preventDefault();
      store.setZoom(1);
      return true;
    case 'magnet':
      event.preventDefault();
      store.toggleMagnet();
      return true;
    case 'relink':
      event.preventDefault();
      store.toggleRelink();
      return true;
    case 'play-pause':
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return true;
      if (isVoiceRecorderOpen()) {
        if (isTextEntry(event.target)) return false;
        toggleVoiceRecorderCapture();
        return true;
      }
      // Keep media-bin selection: Play/Space drives the source preview,
      // not the timeline. Timeline clicks clear selection separately.
      store.setPlaying(!store.isPlaying);
      return true;
    case 'ripple-delete':
      event.preventDefault();
      store.deleteSelected(true);
      return true;
    case 'delete': {
      event.preventDefault();
      const ae = document.activeElement as HTMLElement | null;
      if (ae && ae.closest('input, textarea, [contenteditable="true"]')) return true;
      if (store.selectedAssetIds.length > 0 && store.selectedClipIds.length === 0) {
        window.dispatchEvent(
          new CustomEvent('cuetwin-request-remove-assets', {
            detail: { ids: store.selectedAssetIds },
          }),
        );
      } else if (store.selectedTransitionId || store.selectedClipIds.length > 0) {
        store.deleteSelected();
      } else if (store.selectedAssetId) {
        window.dispatchEvent(
          new CustomEvent('cuetwin-request-remove-assets', {
            detail: { ids: [store.selectedAssetId] },
          }),
        );
      }
      return true;
    }
    case 'playhead-start':
      event.preventDefault();
      store.setPlayhead(0);
      return true;
    case 'playhead-end':
      event.preventDefault();
      store.setPlayhead(lastContentFrame(store.clips));
      return true;
    case 'playhead-left':
      event.preventDefault();
      store.setPlayhead(store.playhead - 1);
      return true;
    case 'playhead-right':
      event.preventDefault();
      store.setPlayhead(store.playhead + 1);
      return true;
    case 'playhead-left-second':
      event.preventDefault();
      store.setPlayhead(store.playhead - store.settings.fps);
      return true;
    case 'playhead-right-second':
      event.preventDefault();
      store.setPlayhead(store.playhead + store.settings.fps);
      return true;
    case 'nudge-clip-left':
      event.preventDefault();
      {
        const step = event.shiftKey ? store.settings.fps : 1;
        if (store.selectedClipId) store.nudgeSelected(-step);
        else store.setPlayhead(store.playhead - step);
      }
      return true;
    case 'nudge-clip-right':
      event.preventDefault();
      {
        const step = event.shiftKey ? store.settings.fps : 1;
        if (store.selectedClipId) store.nudgeSelected(step);
        else store.setPlayhead(store.playhead + step);
      }
      return true;
    case 'playhead-up':
      event.preventDefault();
      store.setPlayhead(store.playhead - store.settings.fps);
      return true;
    case 'playhead-down':
      event.preventDefault();
      store.setPlayhead(store.playhead + store.settings.fps);
      return true;
    default:
      return false;
  }
}

/** Returns true when the event was handled as a CueTwin shortcut. */
export function dispatchAppShortcut(event: KeyboardEvent, ctx: ShortcutDispatchContext): boolean {
  if (event.defaultPrevented || event.isComposing || isShortcutCapture()) return false;
  const id = matchShortcut(event);
  if (!id) return false;
  const action = shortcutAction(id);
  if (!action) return false;
  if (ctx.typing && !action.allowWhileTyping) return false;
  if (ctx.nativeCopy && action.skipWhenNativeCopy) return false;
  return runShortcut(id, event);
}
