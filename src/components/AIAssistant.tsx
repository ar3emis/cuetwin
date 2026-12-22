import { StableSelect } from './StableSelect';
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { useShallow } from 'zustand/react/shallow';
import { AgentCancelledError, AgentError, runCuetwinAgent, shouldHideProgress } from '../ai/agent';
import {
  dropChatTask,
  getChatTasks,
  patchChatTask,
  setChatTaskProgress,
  startChatTask,
  stopAllChatTasks,
  stopChatTask,
  subscribeChatTasks,
} from '../ai/chatRuntime';
import { expectedVoiceSeconds, learnVoiceSpeed, remainingLabel, spokenWordCount, voiceFraction } from '../media/voiceProgress';
import { focusChatTask } from '../ai/chatTaskFocus';
import { setActiveQueuePreview, stopAllAuditionExcept, subscribeQueuePreviewStop } from '../media/previewAudio';
import { fileUrlFromPath } from '../media/timelineAudioClock';
import { getAudioMixSettings } from '../media/audioMixSettings';
import { bindScriptRun, takePendingScriptProposal, synthesizeVoiceFromScript } from '../ai/tools';
import { polishMissNotice, salvageSpokenScript } from '../ai/scriptDraft';
import { copyLastTurnLog } from '../ai/agentLog';
import { recordApprovedRewrite } from '../ai/trainingData';
import { loadAISettings } from '../ai/config';
import { useProjectStore } from '../store/projectStore';
import { messageBelongsToProject, useChatStore } from '../store/chatStore';
import { projectNameFromPath } from '../store/projectScope';
import {
  SELECTED_VOICE_KEY,
  VOICE_LIBRARY_CHANGED,
  chooseVoice,
  getSelectedVoiceId,
  getVoiceLibrary,
  openProjectPath,
  listChatVoices,
  setSelectedVoiceId,
  type VoicePreset,
} from '../media/voiceLibrary';
import { cancelActiveGeneration } from '../media/voiceClone';
import { runAutoDetectScript } from '../media/autoDetectVoiceScript';
import { pickAudioMimeType } from '../media/audioCapture';
import { VOICE_MIC_AUDIO } from '../media/micCapture';
import { ModelPicker } from './ModelPicker';
import { VoiceCloneTab } from './VoiceCloneTab';
import { SmartMusicTab } from './SmartMusicTab';
import { PropertiesPanel } from './PropertiesPanel';
import { MaskPanel } from './MaskPanel';
import { ScriptEditor } from './ScriptEditor';
import { OPEN_AI_TAB_EVENT, scriptForVoiceRegenerate, voiceGenerationOf } from '../media/voiceGeneration';
import {
  EDIT_STYLES_CHANGED,
  getActiveStyleId,
  listStyles,
  setActiveStyleId,
} from '../edit/editStyle';
import type { AIMessage, ProgressKind, VoiceEngineState, VoiceScriptSource } from '../types';
import { toast } from '../ui/toast';

/**
 * Polish sends the draft itself as the payload; Regenerate wraps it in an
 * instruction after a "Current draft:" marker. Either way the source a
 * rewrite should be learned from is the draft, never the instruction.
 */
function sourceDraftFrom(text: string): string {
  const parts = String(text || '').split(/Current draft:\s*\n/i);
  return (parts.length > 1 ? parts[parts.length - 1] : String(text || '')).trim();
}

/** Which engine produced a draft, recorded with an approval. */
function engineOrigin(): { provider: string; model: string } {
  try {
    const settings = loadAISettings();
    return { provider: settings.provider, model: settings.model };
  } catch {
    return { provider: '', model: '' };
  }
}

/** Hidden agent instruction when the user presses Polish script in the composer. */
const POLISH_SCRIPT_HINT = [
  'The user pressed the Polish script button. They are sending a draft, not asking you what to do.',
  'You MUST call propose_script with the full polished spoken voiceover in the script argument: keep every step and fact, but rewrite it as confident, professional narration that matches the tone of the narration already on the timeline - not the draft with only the filler removed.',
  'Do NOT call generate_voice. Do NOT reply with only Done. A one-line note is enough; every speakable word belongs in propose_script.script.',
].join(' ');

type ChatTaskKind = 'chat' | 'voice';

function formatTaskClock(seconds: number) {
  if (seconds >= 60) {
    return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`;
  }
  return `${seconds}s`;
}

function previewTitle(text: string, files: number) {
  const t = text.replace(/\s+/g, ' ').trim();
  if (t) return t.length > 72 ? `${t.slice(0, 69)}...` : t;
  return files ? `${files} attached file${files === 1 ? '' : 's'}` : 'Working...';
}

/** Bars in the composer's live spectrum. */
const SPECTRUM_BARS = 24;

/** Remembers the chosen input across restarts; '' means "follow Windows". */
const MIC_DEVICE_KEY = 'cuetwin_mic_device';

const MicIcon: React.FC = () => (
  <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden focusable="false">
    <path d="M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3z" fill="currentColor" />
    <path
      d="M5 11a1 1 0 0 1 2 0 5 5 0 0 0 10 0 1 1 0 1 1 2 0 7 7 0 0 1-6 6.93V20h2a1 1 0 1 1 0 2H9a1 1 0 1 1 0-2h2v-2.07A7 7 0 0 1 5 11z"
      fill="currentColor"
    />
  </svg>
);

const StopIcon: React.FC = () => (
  <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden focusable="false">
    <rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor" />
  </svg>
);

const FindIcon: React.FC = () => (
  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <circle cx="11" cy="11" r="7" />
    <line x1="16.5" y1="16.5" x2="21" y2="21" />
  </svg>
);

const PlayIcon: React.FC = () => (
  <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
    <path d="M8 5v14l11-7z" />
  </svg>
);

const PaperclipIcon: React.FC = () => (
  <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden focusable="false">
    <path
      d="M18.5 12.5 11 20a4.5 4.5 0 0 1-6.4-6.4l9-9a3 3 0 0 1 4.2 4.2l-9.1 9.1a1.5 1.5 0 0 1-2.1-2.1l8.2-8.2"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

const SendIcon: React.FC = () => (
  <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden focusable="false">
    <path d="M4 12h14M13 5l7 7-7 7" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

const ScriptIcon: React.FC = () => (
  <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden focusable="false">
    <path
      d="M7 4.5h7.2L18.5 9v10.5H7z"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinejoin="round"
    />
    <path d="M14 4.5V9h4.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" />
    <path d="M9.5 12.5h6M9.5 16h4.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
  </svg>
);

const SpeechIcon: React.FC = () => (
  <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden focusable="false">
    <path d="M4 9.5v5h3.2L12 18.5v-13L7.2 9.5H4z" fill="currentColor" />
    <path
      d="M15.2 9.2a3.4 3.4 0 0 1 0 5.6M17.6 7a6.2 6.2 0 0 1 0 10"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
    />
  </svg>
);

const ChevronIcon: React.FC = () => (
  <svg viewBox="0 0 24 24" width="12" height="12" aria-hidden focusable="false">
    <path d="M7 10l5 5 5-5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

const ApproveIcon: React.FC = () => (
  <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden focusable="false">
    <path d="M5 12.5 10 17.5 19 7.5" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

const EditIcon: React.FC = () => (
  <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden focusable="false">
    <path
      d="M4 20h4l10.5-10.5a2.1 2.1 0 0 0-3-3L5 17v3zM13.5 7.5l3 3"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

const RegenIcon: React.FC = () => (
  <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden focusable="false">
    <path
      d="M4.5 12a7.5 7.5 0 0 1 12.7-5.4M19.5 12a7.5 7.5 0 0 1-12.7 5.4"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
    />
    <path d="M17 3.5v4h4M7 20.5v-4H3" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

const CancelIcon: React.FC = () => (
  <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden focusable="false">
    <path d="M7 7l10 10M17 7 7 17" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
  </svg>
);

export const AIAssistant: React.FC = () => {
  const messages = useChatStore((s) => s.aiMessages);
  const truncateAIMessagesFrom = useChatStore((s) => s.truncateAIMessagesFrom);
  const editAIMessage = useChatStore((s) => s.editAIMessage);
  const updateAIMessage = useChatStore((s) => s.updateAIMessage);
  const pushAIMessage = useChatStore((s) => s.pushAIMessage);
  const clearAIChat = useChatStore((s) => s.clearAIChat);
  const aiListening = useProjectStore((s) => s.aiListening);
  const setAIListening = useProjectStore((s) => s.setAIListening);
  const selected = useProjectStore(useShallow((s) => {
    const clip = s.clips.find((c) => c.id === s.selectedClipId);
    return clip ? { id: clip.id, name: clip.name, kind: clip.kind, text: clip.text, volume: clip.volume } : null;
  }));
  const updateClip = useProjectStore((s) => s.updateClip);

  const [input, setInput] = useState('');
  /** Settled voice-queue preview: which task row is auditioning its take. */
  const [playingVoiceTaskId, setPlayingVoiceTaskId] = useState<string | null>(null);
  const queuePreviewRef = useRef<HTMLAudioElement | null>(null);

  const stopQueuePreview = useCallback(() => {
    const el = queuePreviewRef.current;
    if (el) {
      el.pause();
      el.removeAttribute('src');
      el.load();
      queuePreviewRef.current = null;
    }
    setActiveQueuePreview(null);
    setPlayingVoiceTaskId(null);
  }, []);

  const playVoiceTaskTake = useCallback((task: { id: string; clipId?: string | null }) => {
    if (playingVoiceTaskId === task.id) {
      stopQueuePreview();
      return;
    }
    const store = useProjectStore.getState();
    let clip = task.clipId ? store.clips.find((c) => c.id === task.clipId) : undefined;
    if (!clip && task.clipId) {
      for (const seq of store.sequences) {
        clip = (seq.clips || []).find((c) => c.id === task.clipId);
        if (clip) break;
      }
    }
    const asset = clip?.assetId ? store.assets.find((a) => a.id === clip!.assetId) : undefined;
    const srcUrl =
      (asset?.url && String(asset.url)) ||
      (asset?.path ? fileUrlFromPath(asset.path) : '') ||
      '';
    if (!srcUrl) {
      stopQueuePreview();
      return;
    }
    // Exclusive: pause Remotion/media transport, stop other voice widgets, then audition.
    useProjectStore.getState().setPlaying(false);
    stopAllAuditionExcept('queue');
    stopQueuePreview();
    const el = new Audio();
    el.className = 'ai-queue-preview';
    el.preload = 'auto';
    el.src = srcUrl;
    queuePreviewRef.current = el;
    setActiveQueuePreview(el);
    setPlayingVoiceTaskId(task.id);
    el.onended = () => {
      if (queuePreviewRef.current === el) {
        queuePreviewRef.current = null;
        setActiveQueuePreview(null);
        setPlayingVoiceTaskId(null);
      }
    };
    el.onerror = () => {
      if (queuePreviewRef.current === el) {
        queuePreviewRef.current = null;
        setActiveQueuePreview(null);
        setPlayingVoiceTaskId(null);
      }
    };
    void el.play().catch(() => {
      if (queuePreviewRef.current === el) {
        queuePreviewRef.current = null;
        setActiveQueuePreview(null);
        setPlayingVoiceTaskId(null);
      }
    });
  }, [playingVoiceTaskId, stopQueuePreview]);
  const regenerateVoiceTaskTake = useCallback(async (task: { id: string; clipId?: string | null }) => {
    const store = useProjectStore.getState();
    let clip = task.clipId ? store.clips.find((c) => c.id === task.clipId) : undefined;
    if (!clip && task.clipId) {
      for (const seq of store.sequences) {
        clip = (seq.clips || []).find((c) => c.id === task.clipId);
        if (clip) break;
      }
    }
    if (!clip || clip.kind !== 'audio') {
      toast('Could not find that speech clip to regenerate.');
      return;
    }
    const clipId = clip.id;
    let liveClip = store.clips.find((c) => c.id === clipId) || clip;
    let meta = voiceGenerationOf(liveClip, store.assets);
    let script = scriptForVoiceRegenerate(meta) || String(meta?.script || '').trim();
    if (!script) {
      toast('Reading the take to find its script...');
      await runAutoDetectScript(liveClip.id, { force: true });
      const refreshed = useProjectStore.getState();
      liveClip = refreshed.clips.find((c) => c.id === liveClip.id) || liveClip;
      meta = voiceGenerationOf(liveClip, refreshed.assets);
      script = scriptForVoiceRegenerate(meta) || String(meta?.script || '').trim();
      if (!script) {
        toast('Could not detect speech on this take. Open Audio to type the script and regenerate.');
        return;
      }
    }
    const projectPath = openProjectPath();
    if (!projectPath) {
      toast('Save the project before regenerating audio.');
      return;
    }
    const voiceId = String(meta?.voiceId || getSelectedVoiceId() || '').trim();
    if (!voiceId) {
      toast('Pick a voice before regenerating.');
      return;
    }
    stopQueuePreview();
    const id = crypto.randomUUID();
    void window.cuetwin?.enqueueVoiceJob?.({
      id,
      projectPath,
      sequenceId: useProjectStore.getState().activeSequenceId,
      replaceClipId: liveClip.id,
      startFrame: liveClip.startFrame,
      trackId: liveClip.trackId,
      volume: liveClip.volume ?? 1,
      fps: useProjectStore.getState().settings.fps,
      text: script,
      voiceId,
      voiceName: meta?.voiceName,
      voiceParams: {
        voice: voiceId,
        temperature: meta?.temperature,
        speed: meta?.speed,
        pauseMs: meta?.pauseMs,
        candidates: meta?.candidates,
        chunkRetries: meta?.chunkRetries,
        cfgStrength: meta?.cfgStrength,
        nfeStep: meta?.nfeStep,
        topK: meta?.topK,
        topP: meta?.topP,
        repetitionPenalty: meta?.repetitionPenalty,
        seed: meta?.seed ?? null,
      },
      audioMix: getAudioMixSettings(),
    }).then((res) => {
      if (!res?.ok) toast(res?.error || 'Could not start regenerate.');
    }).catch((err) => {
      toast(err instanceof Error ? err.message : 'Could not start regenerate.');
    });
  }, [stopQueuePreview]);

  useEffect(() => () => { stopQueuePreview(); }, [stopQueuePreview]);
  // Viewport/media Play calls stopVoicePreviews → emit → flip queue icon back to Play.
  useEffect(() => subscribeQueuePreviewStop(stopQueuePreview), [stopQueuePreview]);
  /** Message being edited in place, and the draft text for it. */
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState('');
  const [generatingDraftId, setGeneratingDraftId] = useState<string | null>(null);
  const tasks = useSyncExternalStore(subscribeChatTasks, getChatTasks, getChatTasks);
  const [notificationSlot, setNotificationSlot] = useState<HTMLElement | null>(null);
  useEffect(() => {
    setNotificationSlot(document.getElementById('notification-task-slot'));
  }, []);
  // A failed or cancelled take stays listed for its message; only the rest is
  // work in flight, and only that blocks New chat or streams a bubble.
  const running = tasks.filter((task) => !task.settled);
  const busy = running.length > 0;
  const [showModelPicker, setShowModelPicker] = useState(false);
  const [activeTab, setActiveTab] = useState<'chat' | 'voice' | 'mask' | 'music' | 'properties'>('chat');
  const [editStyles, setEditStyles] = useState(() => listStyles());
  const [activeStyleId, setActiveStyleIdState] = useState(() => getActiveStyleId());
  const [chatVoices, setChatVoices] = useState<VoicePreset[]>([]);
  const [chatVoiceId, setChatVoiceId] = useState(() => getSelectedVoiceId());
  const [chatVoicesStatus, setChatVoicesStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [voiceEngine, setVoiceEngine] = useState<VoiceEngineState | null>(null);

  useEffect(() => {
    const refresh = () => {
      setEditStyles(listStyles());
      setActiveStyleIdState(getActiveStyleId());
    };
    window.addEventListener(EDIT_STYLES_CHANGED, refresh);
    return () => window.removeEventListener(EDIT_STYLES_CHANGED, refresh);
  }, []);

  useEffect(() => {
    const onTab = (event: Event) => {
      const tab = (event as CustomEvent<string>).detail;
      if (tab === 'chat' || tab === 'voice' || tab === 'music' || tab === 'properties') setActiveTab(tab);
    };
    window.addEventListener(OPEN_AI_TAB_EVENT, onTab);
    return () => window.removeEventListener(OPEN_AI_TAB_EVENT, onTab);
  }, []);

  useEffect(() => {
    let alive = true;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    void window.cuetwin?.ensureVoiceEngine?.(getSelectedVoiceId() || undefined);
    void window.cuetwin?.voiceEngineState?.().then((s) => {
      if (alive && s) setVoiceEngine(s);
    });

    const loadVoices = async () => {
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = undefined;
      }
      try {
        const library = await getVoiceLibrary();
        if (!alive) return;
        const selectable = listChatVoices(library.voices);
        setChatVoices(selectable);
        setChatVoicesStatus(selectable.length ? 'ready' : library.voices.length ? 'ready' : 'error');
        const selected = chooseVoice(library, getSelectedVoiceId() || library.default || '');
        // If the saved pick is legacy / not chat-eligible, snap to a best ready voice.
        const chatPick =
          selectable.find((v) => v.id === selected)?.id ||
          selectable.find((v) => v.id === getSelectedVoiceId())?.id ||
          selectable[0]?.id ||
          '';
        if (chatPick) {
          setChatVoiceId(chatPick);
          try {
            if (chatPick !== getSelectedVoiceId()) {
              localStorage.setItem(SELECTED_VOICE_KEY, chatPick);
            }
          } catch {
            /* ignore */
          }
        }
        // Keep polling briefly while the engine is still registering voices.
        if (!selectable.some((v) => v.ready)) {
          retryTimer = setTimeout(loadVoices, 2000);
        }
      } catch {
        if (!alive) return;
        setChatVoicesStatus('error');
        // Voice engine often isn't listening yet at chat mount - retry like Audio tab.
        retryTimer = setTimeout(loadVoices, 2000);
      }
    };

    void loadVoices();
    const onLib = () => {
      setChatVoiceId(getSelectedVoiceId());
      void loadVoices();
    };
    window.addEventListener(VOICE_LIBRARY_CHANGED, onLib);
    const offEngine = window.cuetwin?.onVoiceEngineState?.((s) => {
      setVoiceEngine(s);
      if (s?.status === 'ready' || s?.status === 'starting') void loadVoices();
    });
    return () => {
      alive = false;
      if (retryTimer) clearTimeout(retryTimer);
      window.removeEventListener(VOICE_LIBRARY_CHANGED, onLib);
      offEngine?.();
    };
  }, []);

  /**
   * Dictation runs mic  ->  file  ->  whisper, so it has a transcribing phase that
   * lasts past the point where the mic is released.
   */
  const [micPhase, setMicPhase] = useState<'idle' | 'recording' | 'transcribing'>('idle');
  /** What the transcription worker is doing right now ("Transcribing 40%..."), shown in the composer. */
  const [dictationStatus, setDictationStatus] = useState('');
  /** Live frequency bars, so it is obvious the mic is actually hearing you. */
  const [spectrum, setSpectrum] = useState<number[]>(() => new Array(SPECTRUM_BARS).fill(0));
  const [micDevices, setMicDevices] = useState<MediaDeviceInfo[]>([]);
  const [micDeviceId, setMicDeviceId] = useState<string>(
    () => localStorage.getItem(MIC_DEVICE_KEY) || '',
  );
  /** Files the user attached for the next AI turn (paths the agent can open). */
  const [pendingAttachments, setPendingAttachments] = useState<Array<{ name: string; path: string }>>([]);
  const [micMenuOpen, setMicMenuOpen] = useState(false);
  const micMenuRef = useRef<HTMLDivElement>(null);
  const attachInputRef = useRef<HTMLInputElement>(null);


  const listRef = useRef<HTMLDivElement>(null);
  /** Follow live output only while the user is already at the bottom. */
  const pinToBottomRef = useRef(true);
  const lastMsgRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<BlobPart[]>([]);
  const streamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const rafRef = useRef<number | undefined>(undefined);
  const cancelledRef = useRef(false);

  const resizeComposer = useCallback(() => {
    const input = inputRef.current;
    if (!input) return;
    input.style.height = 'auto';
    const height = Math.min(200, Math.max(72, input.scrollHeight));
    input.style.height = `${height}px`;
    input.style.overflowY = input.scrollHeight > height ? 'auto' : 'hidden';
  }, []);

  useLayoutEffect(() => {
    resizeComposer();
  }, [input, resizeComposer]);

  // Remember whether the user is reading older history. Generation must not
  // yank the list down while they have scrolled up.
  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const measurePin = () => {
      const gap = list.scrollHeight - list.scrollTop - list.clientHeight;
      pinToBottomRef.current = gap < 96;
    };
    const onScroll = () => measurePin();
    const onWheel = (event: WheelEvent) => {
      if (event.deltaY < 0) pinToBottomRef.current = false;
      else measurePin();
    };
    const onPointer = () => {
      // Dragging the scrollbar or clicking in the list is an explicit read.
      requestAnimationFrame(measurePin);
    };
    list.addEventListener('scroll', onScroll, { passive: true });
    list.addEventListener('wheel', onWheel, { passive: true });
    list.addEventListener('pointerdown', onPointer, { passive: true });
    measurePin();
    return () => {
      list.removeEventListener('scroll', onScroll);
      list.removeEventListener('wheel', onWheel);
      list.removeEventListener('pointerdown', onPointer);
    };
  }, []);

  const streamFollowKey = tasks.map((task) => `${task.id}:${task.progress}:${task.thinking.length}`).join('|');

  // Follow the live streaming bubble as it grows - only if still pinned.
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list || !busy || !pinToBottomRef.current) return;
    const scrollToTail = () => {
      if (!pinToBottomRef.current) return;
      list.scrollTop = Math.max(0, list.scrollHeight - list.clientHeight);
    };
    scrollToTail();
    const frame = requestAnimationFrame(() => {
      scrollToTail();
      requestAnimationFrame(scrollToTail);
    });
    return () => cancelAnimationFrame(frame);
  }, [streamFollowKey, busy]);


  // A finished message is read from the start, so land on its first line.
  // Measured via getBoundingClientRect deltas: scrollIntoView would walk every
  // scrollable ancestor, and `.offsetTop` is relative to the nearest positioned
  // ancestor - which this container is not. Also a layout effect, for the same
  // pre-paint reason as above.
  useLayoutEffect(() => {
    const list = listRef.current;
    const el = lastMsgRef.current;
    if (!list || !el || busy || !pinToBottomRef.current) return;
    const delta = el.getBoundingClientRect().top - list.getBoundingClientRect().top;
    list.scrollTop = Math.max(0, list.scrollTop + delta - 10);
  }, [messages.length, busy]);

  /**
   * Device labels stay blank until the user has granted mic access once, so
   * this is re-run after a successful capture as well as on mount.
   */
  const refreshMicDevices = useCallback(async () => {
    try {
      const all = await navigator.mediaDevices.enumerateDevices();
      // Before mic access is granted the browser returns placeholder entries
      // with a blank deviceId; those would collide with the "Default" option,
      // which is also keyed on ''. Drop them until they carry a real id.
      setMicDevices(all.filter((d) => d.kind === 'audioinput' && d.deviceId));
    } catch {
      setMicDevices([]);
    }
  }, []);

  useEffect(() => {
    void refreshMicDevices();
    const md = navigator.mediaDevices;
    md?.addEventListener?.('devicechange', refreshMicDevices);
    return () => md?.removeEventListener?.('devicechange', refreshMicDevices);
  }, [refreshMicDevices]);

  const pickMicDevice = (id: string) => {
    setMicDeviceId(id);
    if (id) localStorage.setItem(MIC_DEVICE_KEY, id);
    else localStorage.removeItem(MIC_DEVICE_KEY);
    setMicMenuOpen(false);
  };

  useEffect(() => {
    if (!micMenuOpen) return;
    const onDoc = (ev: MouseEvent) => {
      const root = micMenuRef.current;
      if (root && !root.contains(ev.target as Node)) setMicMenuOpen(false);
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [micMenuOpen]);

  const AI_ATTACH_FILTERS = [
    {
      name: 'AI attachments',
      extensions: [
        'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp',
        'mp4', 'webm', 'mov', 'mkv',
        'mp3', 'wav', 'aac', 'm4a', 'ogg',
        'pdf', 'txt', 'md', 'doc', 'docx', 'json', 'csv',
      ],
    },
    { name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'] },
    { name: 'Video', extensions: ['mp4', 'webm', 'mov', 'mkv'] },
    { name: 'Documents', extensions: ['pdf', 'txt', 'md', 'doc', 'docx', 'json', 'csv'] },
    { name: 'All files', extensions: ['*'] },
  ];

  const mergeAttachments = (incoming: Array<{ name: string; path: string }>) => {
    setPendingAttachments((prev) => {
      const next = [...prev];
      for (const file of incoming) {
        if (!file.path) continue;
        if (next.some((x) => x.path.toLowerCase() === file.path.toLowerCase())) continue;
        next.push({ name: file.name || file.path.split(/[/\\]/).pop() || file.path, path: file.path });
      }
      return next;
    });
  };

  const attachFiles = async () => {
    try {
      if (window.cuetwin?.openMedia) {
        const picked = await window.cuetwin.openMedia(AI_ATTACH_FILTERS);
        if (picked?.length) {
          mergeAttachments(picked.map((f) => ({ name: f.name, path: f.path })));
        }
        return;
      }
      attachInputRef.current?.click();
    } catch (err) {
      pushAIMessage(
        'assistant',
        `Could not attach files: ${err instanceof Error ? err.message : 'unknown error'}`,
      );
    }
  };

  const onAttachInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (!files.length) return;
    mergeAttachments(
      files.map((f) => ({
        name: f.name,
        path: window.cuetwin?.getPathForFile?.(f) || f.name,
      })),
    );
  };


  const activeMicLabel =
    micDevices.find((d) => d.deviceId === micDeviceId)?.label || 'Default microphone';


  /**
   * Live progress: tool/status replaces the status line; thinking appends so
   * the user can read the model as it reasons.
   */
  const appendLive = useCallback((taskId: string, msg: string, kind?: ProgressKind) => {
    const k = kind || 'status';
    const raw = String(msg || '');
    if (k === 'thinking') {
      if (!raw) return;
      if (shouldHideProgress(raw, k)) return;
      setChatTaskProgress(taskId, raw, k);
      return;
    }
    if (!raw.trim()) return;
    if (shouldHideProgress(raw, k)) return;
    setChatTaskProgress(taskId, raw.replace(/\s+/g, ' ').trim(), k);
  }, []);

  const dropTask = useCallback((taskId: string) => {
    dropChatTask(taskId);
  }, []);

  const stopTask = useCallback((taskId: string) => {
    stopChatTask(taskId);
  }, []);

  const stopAllTasks = useCallback(() => {
    stopAllChatTasks(() => cancelActiveGeneration());
  }, []);

  const startTask = (kind: ChatTaskKind, title: string) => startChatTask(kind, title);

  /**
   * Send a turn to the agent. `mode: 'script'` is set only by the Polish and
   * Regenerate buttons - typed text never routes itself into script mode, so
   * "write a voiceover" in the composer still runs the editor with every tool.
   */
  const runCommand = async (
    text: string,
    attachments?: Array<{ name: string; path: string }>,
    opts?: { agentHint?: string; composerAction?: 'chat' | 'polish' | 'speech'; mode?: 'script' },
  ) => {
    const originProjectPath = openProjectPath();
    await useChatStore.getState().initialize(useProjectStore.getState().aiMessages, originProjectPath);
    const pushRunMessage: typeof pushAIMessage = (role, content, extra) =>
      pushAIMessage(role, content, { ...extra, projectPath: originProjectPath });
    const trimmed = text.trim();
    const files = attachments && attachments.length ? attachments : pendingAttachments;
    if (!trimmed && !files.length) return;

    inputRef.current?.blur();
    setMicMenuOpen(false);
    pinToBottomRef.current = true;
    let payload = trimmed;
    if (files.length) {
      const list = files.map((f) => `- ${f.name}: ${f.path}`).join('\n');
      payload = `${trimmed}\n\n[Attached files for the agent to reference]\n${list}`.trim();
    }
    const action =
      opts?.composerAction ||
      (opts?.agentHint && opts.agentHint.includes('Polish script') ? 'polish' : 'chat');
    pushRunMessage('user', payload, { composerAction: action });
    setPendingAttachments([]);
    setInput('');
    // Polish sends a draft, not a request, so it rides under the same marker
    // Regenerate uses: the length target is then read from the draft itself,
    // and a number inside the copy ("in just 5 seconds...") is never taken
    // for the length the user wants.
    const agentPayload = opts?.agentHint ? `${opts.agentHint}\n\nCurrent draft:\n${payload}` : payload;

    const { id, signal } = startTask('chat', previewTitle(trimmed, files.length));
    bindScriptRun(signal, id);
    const scriptMode = opts?.mode === 'script';
    try {
      const reply = await runCuetwinAgent(
        agentPayload,
        (msg, kind) => appendLive(id, msg, kind),
        signal,
        scriptMode ? { mode: 'script' } : undefined,
      );
      const isPolish = opts?.composerAction === 'polish';
      let draft = takePendingScriptProposal(id);
      // Script mode only: the model was told to call propose_script, so a
      // prose take is still a take. An ordinary reply is shown as it came -
      // wrapping it in an Approve card invented a voiceover nobody asked for.
      if (!draft && scriptMode) {
        const salvaged = salvageSpokenScript(reply, { mode: 'script', source: sourceDraftFrom(payload) });
        if (salvaged) {
          draft = {
            status: 'pending',
            script: salvaged,
            note: isPolish ? 'Polished script' : 'Draft',
            addToTimeline: true,
            voiceId: getSelectedVoiceId() || undefined,
          };
        }
      }
      if (draft) {
        const intro =
          [draft.note, reply.trim() && reply.trim() !== draft.script ? reply.trim() : '']
            .filter(Boolean)[0] || '';
        const content = intro && intro !== draft.script ? `${intro}\n\n${draft.script}` : draft.script;
        pushRunMessage('assistant', content, {
          kind: 'script_draft',
          meta: {
            status: 'pending',
            script: draft.script,
            intro: intro && intro !== draft.script ? intro : undefined,
            voiceId: draft.voiceId,
            voiceName: draft.voiceName,
            startSeconds: draft.startSeconds,
            addToTimeline: draft.addToTimeline,
            source: scriptMode ? sourceDraftFrom(payload) : undefined,
            origin: engineOrigin(),
          },
        });
      } else if (scriptMode) {
        // Polish / Regenerate promised a card to Approve. Without one the
        // reply used to land as a plain bubble and the button looked dead.
        pushRunMessage('assistant', polishMissNotice(reply, isPolish));
      } else if (reply.trim()) {
        pushRunMessage('assistant', reply);
      } else {
        // The tools ran but the model closed the turn without a word; an
        // empty bubble would look like the app dropped the reply.
        pushRunMessage('assistant', 'Error: the model ran its tools but sent no reply.');
      }
    } catch (err) {
      takePendingScriptProposal(id);
      if (err instanceof AgentCancelledError || (err instanceof Error && err.name === 'AbortError')) {
        pushRunMessage('assistant', 'Stopped.');
      } else {
        // Transport failures arrive as AgentError; every failure is shown as
        // one, never reworded into something the model supposedly said.
        const detail =
          err instanceof AgentError || err instanceof Error ? err.message : 'Something went wrong';
        pushRunMessage('assistant', `Error: ${detail}`);
      }
    } finally {
      dropTask(id);
    }
  };

  /**
   * Run a turn again from one of the user's messages.
   *
   * Everything from that message onward is removed first. A reply that followed
   * the old wording is no longer something the model said in this conversation,
   * so leaving it on screen would misrepresent the exchange - and the agent is
   * given the history as context, so a stale tail would also steer the new run.
   */
  const rerunFrom = async (messageId: string, text: string) => {
    const prior = useChatStore.getState().aiMessages.find((m) => m.id === messageId);
    if (prior && !canUseMessageProject(prior)) return;
    const action = prior?.composerAction || 'chat';
    const removed = truncateAIMessagesFrom(messageId);
    if (!removed.length) return;
    setEditingId(null);
    const body = text.trim();
    if (!body) return;
    // Replay the original composer action - not always chat.
    if (action === 'speech') {
      pushAIMessage('user', body, { composerAction: 'speech' });
      await speakScript(body, {
        voiceId: chatVoiceId || getSelectedVoiceId() || undefined,
        scriptSource: 'typed',
      });
      return;
    }
    if (action === 'polish') {
      await runCommand(body, undefined, {
        agentHint: POLISH_SCRIPT_HINT,
        composerAction: 'polish',
        mode: 'script',
      });
      return;
    }
    await runCommand(body, undefined, { composerAction: 'chat' });
  };

  const startEditing = (id: string, content: string) => {
    const msg = useChatStore.getState().aiMessages.find((m) => m.id === id);
    setEditingId(id);
    setEditDraft(msg?.kind === 'script_draft' && msg.meta?.script ? msg.meta.script : content);
  };

  const saveEdit = async (id: string) => {
    const next = editDraft.trim();
    if (!next) return;
    const msg = useChatStore.getState().aiMessages.find((m) => m.id === id);
    // Script drafts stay pending after a local edit - Approve speaks them.
    if (msg?.kind === 'script_draft') {
      editAIMessage(id, next);
      setEditingId(null);
      return;
    }
    // Keep the edited wording in the record even though the message is about to
    // be re-sent: truncateAIMessagesFrom drops it, and runCommand pushes the new
    // text back, so the chat reads as though it was always asked this way.
    editAIMessage(id, next);
    await rerunFrom(id, next);
  };

  const speakScript = async (
    script: string,
    opts?: {
      voiceId?: string;
      startSeconds?: number;
      addToTimeline?: boolean;
      draftMessage?: AIMessage;
      scriptSource?: VoiceScriptSource;
      replaceClipIds?: string[];
    },
  ) => {
    if (opts?.draftMessage && !canUseMessageProject(opts.draftMessage)) return;
    const originProjectPath = openProjectPath();
    const requestState = useProjectStore.getState();
    const startSeconds = opts?.startSeconds ?? Math.max(0, requestState.playhead) / requestState.settings.fps;
    const pushSpeechMessage: typeof pushAIMessage = (role, content, extra) =>
      pushAIMessage(role, content, { ...extra, projectPath: originProjectPath });
    const text = script.trim();
    if (!text) return;

    const { id, signal } = startTask('voice', previewTitle(text, 0));
    const words = spokenWordCount(text);
    const speechStarted = Date.now();
    patchChatTask(id, { expectedSeconds: expectedVoiceSeconds(words) });
    if (opts?.draftMessage?.id) setGeneratingDraftId(opts.draftMessage.id);
    try {
      if (opts?.draftMessage?.kind === 'script_draft') {
        const live = useChatStore.getState().aiMessages.find((item) => item.id === opts.draftMessage!.id);
        const meta = live?.kind === 'script_draft' ? live.meta : opts.draftMessage.meta;
        if (meta && meta.status === 'pending') {
          updateAIMessage(opts.draftMessage.id, {
            meta: { ...meta, status: 'approved', script: text, startSeconds },
          });
        }
      }
      const result = await synthesizeVoiceFromScript(
        {
          text,
          voice: opts?.voiceId,
          add_to_timeline: opts?.addToTimeline !== false,
          start_seconds: startSeconds,
          scriptSource: opts?.scriptSource || 'approved',
          replaceClipIds: opts?.replaceClipIds,
        },
        (msg, kind) => {
          if (signal.aborted) return;
          appendLive(id, msg, kind);
        },
        signal,
      );
      if (signal.aborted || result.cancelled) {
        pushSpeechMessage('assistant', 'Stopped.');
        return;
      }
      if (!result.ok) {
        // The toast fades; the transcript keeps the reason next to the
        // request it belongs to.
        const reason = String(result.error || 'Could not generate speech.');
        pushSpeechMessage('assistant', `Error: ${reason}`);
        toast(reason, 'error');
        return;
      }
      const clipIds = Array.isArray(result.clip_ids)
        ? result.clip_ids.map(String)
        : result.clip_id
          ? [String(result.clip_id)]
          : undefined;
      const assetIds = Array.isArray(result.asset_ids)
        ? result.asset_ids.map(String)
        : result.asset_id
          ? [String(result.asset_id)]
          : undefined;
      if (opts?.draftMessage?.kind === 'script_draft' && opts.draftMessage.meta) {
        const live = useChatStore.getState().aiMessages.find((item) => item.id === opts.draftMessage!.id);
        const meta = live?.kind === 'script_draft' ? live.meta : opts.draftMessage.meta;
        if (meta) {
          updateAIMessage(opts.draftMessage.id, {
            meta: {
              ...meta,
              status: 'approved',
              clipIds,
              assetIds,
            },
          });
        }
      }
      learnVoiceSpeed(words, (Date.now() - speechStarted) / 1000);
      const secs = typeof result.seconds === 'number' ? result.seconds : undefined;
      const verb = opts?.draftMessage ? 'Approved - generated' : 'Generated';
      pushSpeechMessage(
        'assistant',
        `${verb} ${String(result.voice || 'voice')} speech${
          secs != null ? ` (${secs}s)` : ''
        }${result.added_to_timeline ? ' and placed it on the timeline' : ''}.`,
      );
      if (result.needs_review && result.warning) {
        toast(String(result.warning), 'info');
      }
    } catch (err) {
      if (
        (err instanceof DOMException && err.name === 'AbortError') ||
        (err instanceof Error && err.name === 'AbortError')
      ) {
        pushSpeechMessage('assistant', 'Stopped.');
      } else {
        const reason = err instanceof Error ? err.message : 'Could not generate speech.';
        pushSpeechMessage('assistant', `Error: ${reason}`);
        toast(reason, 'error');
      }
    } finally {
      if (opts?.draftMessage?.id) {
        setGeneratingDraftId((current) => (current === opts.draftMessage!.id ? null : current));
      }
      dropTask(id);
    }
  };

  const canUseMessageProject = (message: AIMessage) => {
    if (messageBelongsToProject(message, openProjectPath())) return true;
    toast(`Open ${projectNameFromPath(message.projectPath || '')} to use this draft.`, 'info');
    return false;
  };

  const approveScriptDraft = async (message: AIMessage) => {
    if (!canUseMessageProject(message)) return;
    if (message.kind !== 'script_draft' || message.meta?.status !== 'pending') return;
    const live = useChatStore.getState().aiMessages.find((item) => item.id === message.id);
    const meta = live?.kind === 'script_draft' ? live.meta : message.meta;
    const script = (meta?.script || '').trim();
    if (!script || !meta) return;
    // The approved wording - including any edit made in the box - is the only
    // rewrite worth teaching a model. Capture is off unless asked for.
    recordApprovedRewrite({
      source: meta.source || '',
      rewrite: script,
      provider: meta.origin?.provider || '',
      model: meta.origin?.model || '',
    });
    await speakScript(script, {
      voiceId: meta.voiceId,
      // Approval chooses the insertion point; a draft's old timestamp is stale.
      addToTimeline: meta.addToTimeline,
      draftMessage: { ...message, meta },
      scriptSource: 'approved',
    });
  };

  const cancelScriptDraft = (message: AIMessage) => {
    if (message.kind !== 'script_draft' || !message.meta || message.meta.status !== 'pending') return;
    updateAIMessage(message.id, {
      meta: { ...message.meta, status: 'cancelled' },
    });
  };

  const regenerateApprovedSpeech = async (message: AIMessage) => {
    if (message.kind !== 'script_draft' || message.meta?.status !== 'approved') return;
    const script = message.meta.script.trim();
    if (!script) return;
    const clipsStillOnTimeline = (message.meta.clipIds || []).filter((id) =>
      useProjectStore.getState().clips.some((clip) => clip.id === id),
    );
    const first = clipsStillOnTimeline.length
      ? useProjectStore.getState().clips.find((clip) => clip.id === clipsStillOnTimeline[0])
      : undefined;
    await speakScript(script, {
      voiceId: message.meta.voiceId,
      startSeconds:
        typeof message.meta.startSeconds === 'number'
          ? message.meta.startSeconds
          : first
            ? first.startFrame / useProjectStore.getState().settings.fps
            : undefined,
      addToTimeline: message.meta.addToTimeline !== false,
      draftMessage: message,
      scriptSource: 'approved',
      replaceClipIds: clipsStillOnTimeline,
    });
  };

  const regenerateScriptDraft = (message: AIMessage) => {
    if (!canUseMessageProject(message)) return;
    if (message.kind !== 'script_draft' || message.meta?.status !== 'pending') return;
    updateAIMessage(message.id, {
      meta: { ...message.meta, status: 'superseded' },
    });
    const voice = message.meta.voiceName || message.meta.voiceId || 'the selected voice';
    // Recorded as a polish turn so a later Regenerate-this-message replays it
    // in script mode rather than as an ordinary chat request.
    void runCommand(
      `Regenerate the voiceover script draft for voice "${voice}". Call propose_script with a fresh version of this script (improve clarity and delivery). Do not call generate_voice.\n\nCurrent draft:\n${message.meta.script}`,
      undefined,
      { composerAction: 'polish', mode: 'script' },
    );
  };

  const latestPendingScript = () =>
    [...useChatStore.getState().aiMessages]
      .reverse()
      .find((m) => m.kind === 'script_draft' && m.meta?.status === 'pending' && messageBelongsToProject(m, openProjectPath()));

  const polishComposerScript = () => {
    const v = input;
    const files = pendingAttachments;
    if (!v.trim() && !files.length) {
      toast('Type a script to polish first.', 'info');
      return;
    }
    setInput('');
    void runCommand(v, files, { agentHint: POLISH_SCRIPT_HINT, composerAction: 'polish', mode: 'script' });
  };

  const generateComposerSpeech = () => {
    const draft = latestPendingScript();
    if (draft?.kind === 'script_draft' && draft.meta?.script.trim()) {
      void approveScriptDraft(draft);
      return;
    }
    const v = input.trim();
    if (!v) {
      toast('Polish a script first, or type the words to speak.', 'info');
      return;
    }
    setInput('');
    setPendingAttachments([]);
    pinToBottomRef.current = true;
    pushAIMessage('user', v, { composerAction: 'speech' });
    void speakScript(v, {
      voiceId: chatVoiceId || getSelectedVoiceId() || undefined,
      scriptSource: 'typed',
    });
  };

  /** Release the mic and stop the spectrum loop. Safe to call twice. */
  const teardownMic = useCallback(() => {
    if (rafRef.current !== undefined) cancelAnimationFrame(rafRef.current);
    rafRef.current = undefined;
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    audioCtxRef.current?.close().catch(() => {});
    audioCtxRef.current = null;
    setSpectrum(new Array(SPECTRUM_BARS).fill(0));
    setAIListening(false);
  }, [setAIListening]);

  // A half-finished recording must not outlive the panel.
  useEffect(() => teardownMic, [teardownMic]);

  /** Send the finished take through whisper and drop the text in the composer. */
  const transcribeTake = async (blob: Blob, extension: string) => {
    setMicPhase('transcribing');
    setDictationStatus('');
    const jobId = `dictation-${Date.now()}`;
    let offProgress: (() => void) | undefined;
    try {
      const bridge = window.cuetwin;
      if (!bridge?.saveRecording || !bridge?.transcribeMedia) {
        toast('Dictation needs the desktop app.', 'error');
        return;
      }

      // Raw bytes and no ffprobe pass: the duration is never used here, and
      // every extra process start is seconds on a busy machine.
      const saved = await bridge.saveRecording({
        data: new Uint8Array(await blob.arrayBuffer()),
        extension,
        skipProbe: true,
      });
      if (!saved?.ok || !saved.path) {
        toast(`Could not save the recording: ${saved?.error || 'unknown error'}`, 'error');
        return;
      }

      offProgress = bridge.onMediaProgress?.((p) => {
        if (p.jobId === jobId && p.message) setDictationStatus(p.message);
      });
      const result = await bridge.transcribeMedia(saved.path, { purpose: 'dictation', jobId });
      const text = result?.ok ? (result.text || '').trim() : '';
      if (!result?.ok) {
        toast(
          `Could not transcribe that: ${result?.error || 'unknown error'}. ` +
            'Local speech-to-text runs in the CueTwin voice runtime (Voice Studio setup); check that it is installed.',
          'error',
        );
        return;
      }
      if (!text) {
        toast("I didn't catch any speech in that recording - try again.", 'error');
        return;
      }

      // Land it in the composer rather than sending straight off, so a
      // misheard word can be fixed before the agent acts on it.
      setInput((prev) => (prev.trim() ? `${prev.trim()} ${text}` : text));
      inputRef.current?.focus();
    } catch (err) {
      toast(`Dictation failed: ${err instanceof Error ? err.message : 'unknown error'}`, 'error');
    } finally {
      offProgress?.();
      setDictationStatus('');
      setMicPhase('idle');
    }
  };

  const startListening = async () => {
    cancelledRef.current = false;
    chunksRef.current = [];
    // Load the model (and its first GPU decode) while the user talks, so the
    // take is transcribed by a warm model the moment it ends.
    void window.cuetwin?.warmTranscriber?.({ purpose: 'dictation' }).catch(() => {});
    try {
      // An unplugged device would fail `exact`, so a stale saved id falls back
      // to whatever Windows currently has set as the default input.
      const stillPresent = micDevices.some((d) => d.deviceId === micDeviceId);
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          ...(micDeviceId && stillPresent ? { deviceId: { exact: micDeviceId } } : {}),
          ...VOICE_MIC_AUDIO,
        },
      });
      streamRef.current = stream;
      // Labels are only populated once access has been granted at least once.
      void refreshMicDevices();

      const ctx = new AudioContext();
      audioCtxRef.current = ctx;
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 128;
      analyser.smoothingTimeConstant = 0.75;
      ctx.createMediaStreamSource(stream).connect(analyser);

      const bins = new Uint8Array(analyser.frequencyBinCount);
      const perBar = Math.max(1, Math.floor(bins.length / SPECTRUM_BARS));
      const tick = () => {
        analyser.getByteFrequencyData(bins);
        const next = new Array(SPECTRUM_BARS);
        for (let b = 0; b < SPECTRUM_BARS; b++) {
          let sum = 0;
          for (let i = 0; i < perBar; i++) sum += bins[b * perBar + i] || 0;
          next[b] = Math.min(1, sum / perBar / 190);
        }
        setSpectrum(next);
        rafRef.current = requestAnimationFrame(tick);
      };
      tick();

      const { mimeType, extension } = pickAudioMimeType();
      const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      recorderRef.current = recorder;
      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) chunksRef.current.push(e.data);
      };
      recorder.onstop = () => {
        const blob = new Blob(chunksRef.current, { type: mimeType || 'audio/webm' });
        chunksRef.current = [];
        teardownMic();
        setMicPhase('idle');
        if (cancelledRef.current || blob.size === 0) return;
        void transcribeTake(blob, extension);
      };

      recorder.start();
      setMicPhase('recording');
      setAIListening(true);
    } catch (err) {
      teardownMic();
      setMicPhase('idle');
      toast(
        `Could not open the microphone: ${err instanceof Error ? err.message : 'unknown error'}. ` +
          'Check Windows privacy settings for microphone access.',
        'error',
      );
    }
  };

  const toggleListen = () => {
    if (micPhase === 'transcribing') return;
    if (micPhase === 'recording') {
      recorderRef.current?.stop();
      return;
    }
    void startListening();
  };

  return (
    <aside className="ai-panel">
      <header className="ai-header">
        <span>CueTwin</span>
        <div className="ai-header-right">
          {aiListening && <div className="listening-dot" title="Listening" />}
          {busy && (
            <span className="ai-task-count" title={`${running.length} running in parallel`}>
              {running.length} running
            </span>
          )}
          <button
            className="ai-new-chat-btn"
            onClick={() => {
              if (busy) return;
              clearAIChat();
              setInput('');
            }}
            title={busy ? 'Stop running tasks before starting a new chat' : 'Start a new chat'}
            type="button"
            disabled={busy}
          >
            New chat
          </button>
          <button
            className="ai-new-chat-btn"
            onClick={() => void copyLastTurnLog()}
            title="Copy the last agent turn (model, prompt size, tool calls, timeline diff) to the clipboard"
            aria-label="Copy last turn log"
            type="button"
          >
            Copy log
          </button>
          <button
            className="ai-settings-btn"
            onClick={() => setShowModelPicker(!showModelPicker)}
            title="AI settings"
            type="button"
          >
 
          </button>
        </div>
      </header>

      <div className="ai-tabs" role="tablist">
        <button
          className={`ai-tab ${activeTab === 'chat' ? 'active' : ''}`}
          role="tab"
          aria-selected={activeTab === 'chat'}
          onClick={() => setActiveTab('chat')}
          type="button"
        >
          Chat
        </button>
        <button
          className={`ai-tab ${activeTab === 'voice' ? 'active' : ''}`}
          role="tab"
          aria-selected={activeTab === 'voice'}
          onClick={() => setActiveTab('voice')}
          type="button"
        >
          Audio
        </button>
        <button
          className={`ai-tab ${activeTab === 'mask' ? 'active' : ''}`}
          role="tab"
          aria-selected={activeTab === 'mask'}
          onClick={() => setActiveTab('mask')}
          type="button"
          title="Mask the selected clip with a rectangle or circle"
        >
          Mask
        </button>
        <button className={`ai-tab ${activeTab === 'music' ? 'active' : ''}`} role="tab" aria-selected={activeTab === 'music'} onClick={() => setActiveTab('music')} type="button">Music</button>
        <button
          className={`ai-tab ${activeTab === 'properties' ? 'active' : ''}`}
          role="tab"
          aria-selected={activeTab === 'properties'}
          onClick={() => setActiveTab('properties')}
          type="button"
        >
          Properties
        </button>
      </div>

      {tasks.length > 0 && notificationSlot && createPortal(
        <div className="ai-queue" aria-label="Running tasks">
          <div className="ai-queue-head">
            <span>
              {running.length ? `Running - ${running.length}` : 'Finished'}
            </span>
            {running.length > 1 && (
              <button
                type="button"
                className="ai-queue-clear"
                onClick={() => stopAllTasks()}
                title="Stop every running task"
              >
                Stop all
              </button>
            )}
          </div>
          <ul className="ai-queue-list">
            {tasks.map((task) => (
              <li
                key={task.id}
                className={`ai-queue-item${task.settled ? ' settled' : ''}`}
                title={task.clipId ? 'Select this clip on the timeline' : task.title}
              >
                <button
                  type="button"
                  className="ai-queue-focus"
                  onClick={() => focusChatTask(task)}
                >
                  <span className="ai-queue-kind">{task.kind === 'voice' ? 'Voice' : 'Chat'}</span>
                  <div className="ai-queue-main">
                    <span className="ai-queue-title">{task.title}</span>
                    <span className="ai-queue-progress">
                      {task.progress}
                      {!task.settled && task.kind === 'voice' && task.expectedSeconds
                        ? ` - ${remainingLabel(task.elapsed, task.expectedSeconds)}`
                        : ''}
                    </span>
                    {!task.settled && task.kind === 'voice' && task.expectedSeconds ? (
                      <div
                        className="ai-queue-bar"
                        role="progressbar"
                        aria-label={`${task.title} progress`}
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-valuenow={Math.round(voiceFraction(task.elapsed, task.expectedSeconds, task.progressFloor || 0) * 100)}
                      >
                        <span
                          style={{
                            width: `${Math.round(voiceFraction(task.elapsed, task.expectedSeconds, task.progressFloor || 0) * 100)}%`,
                          }}
                        />
                      </div>
                    ) : null}
                  </div>
                  {!task.settled && <span className="ai-queue-clock">{formatTaskClock(task.elapsed)}</span>}
                </button>
                {task.kind === 'voice' ? (
                  <button
                    type="button"
                    className="ai-queue-stop ai-queue-find"
                    aria-label={`Find ${task.title}`}
                    title={
                      task.settled
                        ? 'Find the generated speech on the timeline'
                        : 'Find this speech on the timeline'
                    }
                    onClick={(e) => {
                      e.stopPropagation();
                      focusChatTask(task);
                    }}
                  >
                    <FindIcon />
                  </button>
                ) : null}
                {task.settled && task.kind === 'voice' && task.clipId ? (
                  <button
                    type="button"
                    className={`ai-queue-stop ai-queue-play${playingVoiceTaskId === task.id ? ' is-playing' : ''}`}
                    aria-label={playingVoiceTaskId === task.id ? `Stop preview ${task.title}` : `Play ${task.title}`}
                    title={playingVoiceTaskId === task.id ? 'Stop preview' : 'Play the generated speech'}
                    onClick={(e) => {
                      e.stopPropagation();
                      playVoiceTaskTake(task);
                    }}
                  >
                    {playingVoiceTaskId === task.id ? <StopIcon /> : <PlayIcon />}
                  </button>
                ) : null}
                {task.settled && task.kind === 'voice' && task.clipId ? (
                  <button
                    type="button"
                    className="ai-queue-stop ai-queue-regen"
                    aria-label={`Regenerate ${task.title}`}
                    title="Regenerate this speech take"
                    onClick={(e) => {
                      e.stopPropagation();
                      regenerateVoiceTaskTake(task);
                    }}
                  >
                    <RegenIcon />
                  </button>
                ) : null}
                {task.settled && task.kind === 'voice' ? null : (
                  <button
                    type="button"
                    className="ai-queue-stop"
                    aria-label={task.settled ? `Dismiss ${task.title}` : `Stop ${task.title}`}
                    title={task.settled ? 'Dismiss' : 'Stop this task'}
                    onClick={(e) => {
                      e.stopPropagation();
                      stopTask(task.id);
                    }}
                  >
                    <StopIcon />
                  </button>
                )}
              </li>
            ))}
          </ul>
        </div>,
        notificationSlot,
      )}

      {activeTab === 'properties' ? (
        <PropertiesPanel />
      ) : activeTab === 'voice' ? (
        <VoiceCloneTab />
      ) : activeTab === 'mask' ? (
        <MaskPanel />
      ) : activeTab === 'music' ? (
        <SmartMusicTab />
      ) : (
        <>
          <div className="ai-model-controls">
            <ModelPicker onNotice={(msg) => toast(msg)} />
            <label className="edit-style-inline">
              Style
              <StableSelect
                className="voice-picker"
                value={activeStyleId}
                onChange={(value) => setActiveStyleId(value)}
                title="Editorial style for chat edits. Train new ones in Style Studio. None uses the AI's own judgement."
              >
                <option value="">None - AI default</option>
                {editStyles.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </StableSelect>
            </label>
            <label className="edit-style-inline">
              Voice
              <StableSelect
                className="voice-picker"
                value={
                  chatVoices.some((v) => v.id === chatVoiceId)
                    ? chatVoiceId
                    : chatVoiceId || ''
                }
                onChange={(value) => {
                  const next = value;
                  setChatVoiceId(next);
                  setSelectedVoiceId(next);
                }}
                title="Preferred voice for scripts and TTS from chat. The AI uses this unless you name another voice."
              >
                {chatVoices.length === 0 && (
                  <option value={chatVoiceId || ''} disabled={chatVoicesStatus !== 'error'}>
                    {chatVoicesStatus === 'error'
                      ? (voiceEngine?.error || 'Voice engine unavailable')
                      : (voiceEngine?.message
                        || (chatVoiceId ? `${chatVoiceId} - starting...` : 'Starting voice engine...'))}
                  </option>
                )}
                {chatVoiceId &&
                  chatVoices.length > 0 &&
                  !chatVoices.some((v) => v.id === chatVoiceId) && (
                    <option value={chatVoiceId}>{chatVoiceId} (unavailable)</option>
                  )}
                {chatVoices.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.name}
                    {v.engine === 'qwen3' ? ' - Pro' : ''}
                  </option>
                ))}
              </StableSelect>
            </label>
          </div>

          {showModelPicker && (
            <div className="model-picker-modal">
              <ModelPicker onNotice={(msg) => toast(msg)} />
              <button className="modal-close" onClick={() => setShowModelPicker(false)} type="button">
                Close
              </button>
            </div>
          )}

          <div className="ai-chat" ref={listRef}>
            {messages.map((m, i) => {
              const isDraft = m.kind === 'script_draft' && !!m.meta;
              const draftPending = isDraft && m.meta?.status === 'pending';
              const draftApproved = isDraft && m.meta?.status === 'approved';
              const voiceBusy = running.some((t) => t.kind === 'voice');
              const isLast = running.length === 0 && i === messages.length - 1;
              return (
              <div
                key={m.id}
                ref={isLast ? lastMsgRef : undefined}
                className={`ai-turn ${m.role === 'user' ? 'user' : 'assistant'}${isDraft ? ' script-draft-turn' : ''}`}
              >
              <div
                className={`msg ${m.role === 'user' ? 'user' : 'assistant'}${
                  editingId === m.id && !isDraft ? ' editing' : ''
                }${isDraft ? ` script-draft status-${m.meta?.status || 'pending'}` : ''}`}
              >
                {editingId === m.id && !isDraft ? (
                  <div className="msg-edit">
                    <textarea spellCheck={true}
                      className="msg-edit-input"
                      autoFocus
                      rows={Math.min(10, Math.max(2, editDraft.split('\n').length))}
                      value={editDraft}
                      onChange={(e) => setEditDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !e.shiftKey) {
                          e.preventDefault();
                          void saveEdit(m.id);
                        } else if (e.key === 'Escape') {
                          e.preventDefault();
                          setEditingId(null);
                        }
                      }}
                    />
                    <div className="msg-edit-actions">
                      <button type="button" className="btn ghost" onClick={() => setEditingId(null)}>
                        Cancel
                      </button>
                      <button
                        type="button"
                        className="btn primary"
                        disabled={!editDraft.trim()}
                        onClick={() => void saveEdit(m.id)}
                      >
                        Save and resend
                      </button>
                    </div>
                  </div>
                ) : isDraft ? (
                  <div className="script-draft-body">
                    {(m.meta?.voiceName || m.meta?.voiceId) && (
                      <div className="script-draft-voice" title="Voice for Approve">
                        {m.meta.voiceName || m.meta.voiceId}
                      </div>
                    )}
                    {(m.meta?.intro || '').trim() ? (
                      <div className="script-draft-note">{m.meta?.intro}</div>
                    ) : null}
                    {draftPending || draftApproved ? (
                      <ScriptEditor
                        dataAttrs={{ 'draft-id': m.id }}
                        className="script-draft-text script-draft-editor"
                        value={m.meta?.script || ''}
                        rows={Math.min(
                          12,
                          Math.max(4, (m.meta?.script || '').split('\n').length + 1),
                        )}
                        ariaLabel="Editable voiceover script"
                        onChange={(script) => {
                          // Read the live message: the editor keeps one onChange across renders.
                          const live = useChatStore.getState().aiMessages.find((item) => item.id === m.id);
                          const meta = live?.meta || m.meta;
                          const intro = meta?.intro || '';
                          updateAIMessage(m.id, {
                            content: intro ? `${intro}\n\n${script}` : script,
                            meta: { ...meta!, script },
                          });
                        }}
                      />
                    ) : (
                      <ScriptEditor
                        className="script-draft-text"
                        value={m.meta?.script || m.content}
                        rows={1}
                        readOnly
                      />
                    )}
                    {draftApproved && (
                      <div className="script-draft-status-row">
                        <div className="script-draft-status">
                          {generatingDraftId === m.id
                            ? 'Generating speech...'
                            : 'Approved - speech generated'}
                        </div>
                        <button
                          type="button"
                          className="btn ghost"
                          disabled={voiceBusy || !(m.meta?.script || '').trim()}
                          title="Generate this script again and replace the take on the timeline"
                          onClick={() => void regenerateApprovedSpeech(m)}
                        >
                          {generatingDraftId === m.id || voiceBusy ? 'Generating...' : 'Regenerate'}
                        </button>
                      </div>
                    )}
                    {m.meta?.status === 'cancelled' && (
                      <div className="script-draft-status">Cancelled</div>
                    )}
                    {m.meta?.status === 'superseded' && (
                      <div className="script-draft-status">Superseded by a newer draft</div>
                    )}
                  </div>
                ) : (
                  <>
                    {m.content}
                    {m.role !== 'user' && m.content.includes('Help > AI Models') && (
                      <div>
                        <button
                          type="button"
                          className="btn primary model-download-cta"
                          onClick={() => window.dispatchEvent(new CustomEvent('cuetwin:open-model-setup'))}
                        >
                          Download model
                        </button>
                      </div>
                    )}
                  </>
                )}
              </div>
              {m.role === 'user' && editingId !== m.id && (
                <div className="ai-turn-actions" role="group" aria-label="Message actions">
                  <button
                    type="button"
                    className="ai-turn-action"
                    title="Regenerate this turn the same way it was sent (chat, polish, or speech)"
                    aria-label="Regenerate this message"
                    onClick={() => void rerunFrom(m.id, m.content)}
                  >
                    <RegenIcon />
                  </button>
                  <button
                    type="button"
                    className="ai-turn-action"
                    title="Edit this message and send it again"
                    aria-label="Edit this message"
                    onClick={() => startEditing(m.id, m.content)}
                  >
                    <EditIcon />
                  </button>
                </div>
              )}
              {draftPending && (
                <div className="ai-turn-actions" role="group" aria-label="Script draft actions">
                  <button
                    type="button"
                    className="ai-turn-action ai-turn-action-approve"
                    title="Approve and generate speech"
                    aria-label="Approve and generate speech"
                    onClick={() => void approveScriptDraft(m)}
                  >
                    <ApproveIcon />
                  </button>
                  <button
                    type="button"
                    className="ai-turn-action"
                    title="Regenerate script"
                    aria-label="Regenerate script"
                    onClick={() => regenerateScriptDraft(m)}
                  >
                    <RegenIcon />
                  </button>
                  <button
                    type="button"
                    className="ai-turn-action ai-turn-action-cancel"
                    title="Cancel this draft"
                    aria-label="Cancel this draft"
                    onClick={() => cancelScriptDraft(m)}
                  >
                    <CancelIcon />
                  </button>
                </div>
              )}
              </div>
              );
            })}
            {running.map((task, i) => (
              <div
                key={task.id}
                className="msg assistant streaming"
                ref={i === running.length - 1 ? lastMsgRef : undefined}
              >
                <div className="streaming-task-head">
                  <span className="streaming-task-kind">{task.kind === 'voice' ? 'Voice' : 'Chat'}</span>
                  <span className="streaming-task-title" title={task.title}>
                    {task.title}
                  </span>
                </div>
                <div className="streaming-body">
                  {task.thinking ? (
                    <div className="streaming-thought">
                      <div className="streaming-thought-label">Thinking</div>
                      <div
                        className="streaming-thought-text"
                        ref={(el) => {
                          if (el) el.scrollTop = el.scrollHeight;
                        }}
                      >
                        {task.thinking}
                      </div>
                    </div>
                  ) : null}
                  <div className="streaming-status">
                    {task.progress ||
                      (task.kind === 'voice' ? 'Generating speech...' : 'Planning the edit...')}
                    <span className="streaming-caret" aria-hidden />
                  </div>
                </div>
                {task.elapsed > 0 && (
                  <div className="streaming-meta">
                    <span>{formatTaskClock(task.elapsed)}</span>
                  </div>
                )}
              </div>
            ))}
          </div>

          <footer className="ai-footer">
            {selected && (
          <div className="ai-selection">
            <span className="ai-selection-name" title={selected.name}>
              {selected.name}
            </span>
            {selected.kind === 'text' ? (
              <input
                className="ai-selection-text"
                value={selected.text || ''}
                onChange={(e) =>
                  updateClip(selected.id, { text: e.target.value, name: e.target.value.slice(0, 24) })
                }
                placeholder="Edit title text"
              />
            ) : (
              <label className="ai-selection-vol">
                <span>Vol</span>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={selected.volume ?? 1}
                  onChange={(e) => updateClip(selected.id, { volume: Number(e.target.value) })}
                />
              </label>
            )}
          </div>
        )}

        <div className="ai-composer">
          <input
            ref={attachInputRef}
            type="file"
            multiple
            accept="image/*,video/*,audio/*,.pdf,.txt,.md,.doc,.docx,.json,.csv"
            className="ai-composer-file-input"
            onChange={onAttachInputChange}
            tabIndex={-1}
            aria-hidden
          />
          <div className="ai-composer-main">
            {micPhase === 'recording' ? (
              <div className="ai-spectrum" role="img" aria-label="Recording - microphone level">
                {spectrum.map((v, i) => (
                  <span key={i} className="ai-spectrum-bar" style={{ transform: `scaleY(${0.08 + v * 0.92})` }} />
                ))}
              </div>
            ) : (
              <textarea spellCheck={true}
                ref={inputRef}
                rows={3}
                value={input}
                placeholder={
                  micPhase === 'transcribing'
                    ? dictationStatus || 'Transcribing...'
                    : busy
                      ? 'Send another message - it runs in parallel...'
                      : 'Message CueTwin...'
                }
                disabled={micPhase === 'transcribing'}
                onChange={(e) => {
                  setInput(e.target.value);
                  resizeComposer();
                }}
                onKeyDown={(e) => {
                  if (e.key !== 'Enter' || e.shiftKey) return;
                  if (micPhase === 'transcribing') return;
                  e.preventDefault();
                  const v = input;
                  const files = pendingAttachments;
                  setInput('');
                  void runCommand(v, files, { composerAction: 'chat' });
                }}
              />
            )}
            {pendingAttachments.length > 0 && micPhase !== 'recording' && (
              <ul className="ai-composer-attachments" aria-label="Attached files">
                {pendingAttachments.map((file) => (
                  <li key={file.path} className="ai-composer-attachment" title={file.path}>
                    <span className="ai-composer-attachment-name">{file.name}</span>
                    <button
                      type="button"
                      className="ai-composer-attachment-remove"
                      aria-label={`Remove ${file.name}`}
                      onClick={() =>
                        setPendingAttachments((prev) => prev.filter((x) => x.path !== file.path))
                      }
                    >
                      x
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div className="ai-composer-toolbar">
            <button
              className="btn ai-composer-icon-btn"
              type="button"
              title="Attach files for AI"
              aria-label="Attach files"
              disabled={micPhase === 'transcribing'}
              onClick={() => void attachFiles()}
            >
              <PaperclipIcon />
            </button>
            <div className="ai-mic-control" ref={micMenuRef}>
              <div className="ai-mic-split">
                <button
                  className={`btn mic ${micPhase === 'recording' ? 'active' : ''}`}
                  onClick={toggleListen}
                  title={
                    micPhase === 'recording'
                      ? 'Stop and transcribe'
                      : micPhase === 'transcribing'
                        ? 'Transcribing...'
                        : `Dictate - ${activeMicLabel}`
                  }
                  aria-label={micPhase === 'recording' ? 'Stop recording' : 'Dictate with your microphone'}
                  disabled={micPhase === 'transcribing'}
                  type="button"
                >
                  {micPhase === 'recording' ? (
                    <StopIcon />
                  ) : micPhase === 'transcribing' ? (
                    <span className="btn-spinner" />
                  ) : (
                    <MicIcon />
                  )}
                </button>
                <button
                  className="btn ai-mic-caret"
                  type="button"
                  title="Choose microphone"
                  aria-label="Choose microphone"
                  aria-haspopup="listbox"
                  aria-expanded={micMenuOpen}
                  disabled={micPhase !== 'idle'}
                  onClick={() => setMicMenuOpen((open) => !open)}
                >
                  <ChevronIcon />
                </button>
              </div>
              {micMenuOpen && (
                <ul className="ai-mic-menu" role="listbox" aria-label="Microphone devices">
                  <li>
                    <button
                      type="button"
                      role="option"
                      aria-selected={!micDeviceId}
                      className={!micDeviceId ? 'active' : undefined}
                      onClick={() => pickMicDevice('')}
                    >
                      Default microphone
                    </button>
                  </li>
                  {micDevices.map((d, i) => (
                    <li key={d.deviceId || i}>
                      <button
                        type="button"
                        role="option"
                        aria-selected={micDeviceId === d.deviceId}
                        className={micDeviceId === d.deviceId ? 'active' : undefined}
                        onClick={() => pickMicDevice(d.deviceId)}
                      >
                        {d.label || `Microphone ${i + 1}`}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <div className="ai-composer-toolbar-spacer" />
            <div className="ai-composer-send-group">
              <span className="ai-composer-tip" data-tip="Polish script">
                <button
                  className="btn ai-composer-icon-btn"
                  disabled={micPhase !== 'idle' || (!input.trim() && !pendingAttachments.length)}
                  title="Polish script"
                  aria-label="Polish script"
                  type="button"
                  onClick={polishComposerScript}
                >
                  <ScriptIcon />
                </button>
              </span>
              <span className="ai-composer-tip" data-tip="Generate speech">
                <button
                  className="btn ai-composer-icon-btn"
                  disabled={
                    micPhase !== 'idle' ||
                    running.some((t) => t.kind === 'voice') ||
                    (!input.trim() && !messages.some((m) => m.kind === 'script_draft' && m.meta?.status === 'pending'))
                  }
                  title="Generate speech"
                  aria-label="Generate speech"
                  type="button"
                  onClick={generateComposerSpeech}
                >
                  <SpeechIcon />
                </button>
              </span>
              <span className="ai-composer-tip" data-tip={busy ? 'Send in parallel' : 'Send'}>
                <button
                  className="btn primary ai-composer-icon-btn ai-composer-send"
                  disabled={micPhase !== 'idle' || (!input.trim() && !pendingAttachments.length)}
                  title={busy ? 'Send in parallel' : 'Send'}
                  aria-label={busy ? 'Send in parallel' : 'Send message'}
                  type="button"
                  onClick={() => {
                    const v = input;
                    const files = pendingAttachments;
                    setInput('');
                    void runCommand(v, files, { composerAction: 'chat' });
                  }}
                >
                  <SendIcon />
                </button>
              </span>
            </div>
          </div>
        </div>
          </footer>
        </>
      )}
    </aside>
  );
};
