import React, { useEffect, useRef, useState } from 'react';
import { v4 as uuid } from 'uuid';
import { useProjectStore } from '../store/projectStore';
import { toast } from '../ui/toast';
import {
  VOICE_DEFAULTS,
  qualityTable,
  audioUrl,
  voiceQualityOf,
  displayedVoiceProgress,
  type VoiceParams,
  type VoiceQuality,
} from '../media/voiceClone';
import { getAudioMixSettings } from '../media/audioMixSettings';
import {
  SELECTED_VOICE_KEY,
  VOICE_LIBRARY_CHANGED,
  chooseVoice,
  getVoiceLibrary,
  openProjectPath,
  type VoicePreset,
} from '../media/voiceLibrary';
import {
  buildVoiceGeneration,
  clipScriptNeedsDetect,
  clipSourceWindow,
  scriptForClipEditor,
  voiceGenerationOf,
} from '../media/voiceGeneration';
import {
  AUTO_DETECT_SCRIPT_EVENT,
  type AutoDetectScriptDetail,
  runAutoDetectScript,
} from '../media/autoDetectVoiceScript';
import type { MediaAsset, TimelineClip, VoiceEngineState, VoiceScriptSource } from '../types';
import { VoicePreview } from './VoicePreview';
import { VoiceProfilePanel } from './VoiceProfilePanel';
import { VoiceLoopingControls, VoiceReadStyleControls } from './VoiceReadStyleControls';
import { AudioMixControls } from './AudioMixControls';
import { ScriptEditor } from './ScriptEditor';
import { ElevenLabsVoiceControls } from './ElevenLabsVoiceControls';
import { ELEVENLABS_KEY_CHANGED, elevenLabsVoiceWarning, loadElevenLabsPrefs, saveElevenLabsPrefs,
  type ElevenLabsCatalog, type ElevenLabsPrefs, type ElevenLabsUsage } from '../media/elevenLabs';

const NEW_JOB_KEY = '__new__';

/** Timeline playback speeds (not TTS delivery speed). */
const SPEED_PRESETS = [0.25, 0.5, 1, 1.5, 2, 4];

type AudioSubTab = 'clone' | 'clip';
type VoiceProvider = 'local' | 'elevenlabs';

type JobPhase = 'queued' | 'starting' | 'generating' | 'adding' | 'detecting' | 'ready';

type VoiceJobState = {
  id?: string;
  phase: JobPhase;
  status: string;
  progress: { done: number; total: number; eta: number | null } | null;
  error: string | null;
  startedAt: number;
  resultFile: string | null;
  creditCost?: number | null;
  requestId?: string | null;
};

type PublicVoiceJob = {
  id: string;
  status: string;
  statusMessage: string;
  chunksDone: number;
  chunksTotal: number;
  chunksRendered?: number;
  eta: number | null;
  error: string | null;
  createdAt: number;
  startedAt: number;
  projectPath: string;
  replaceClipId: string | null;
  wavPath: string | null;
  placedClipId: string | null;
  resultFile: string | null;
  provider?: VoiceProvider;
  voiceId?: string;
  creditCost?: number | null;
  requestId?: string | null;
  placed?: {
    asset: MediaAsset;
    clip: TimelineClip;
    replaceClipId: string | null;
    durationSeconds: number;
  } | null;
};

const ACTIVE_PHASES: JobPhase[] = ['queued', 'starting', 'generating', 'adding', 'detecting'];

function jobKeyOf(job: { id: string; replaceClipId?: string | null }): string {
  return job.replaceClipId || job.id;
}

function phaseFromStatus(status: string): JobPhase {
  if (status === 'queued' || status === 'starting') return 'starting';
  if (status === 'generating') return 'generating';
  if (status === 'placing') return 'adding';
  return 'ready';
}

function fromPublicJob(job: PublicVoiceJob): VoiceJobState {
  return {
    id: job.id,
    phase: phaseFromStatus(job.status),
    // A cancelled take leaves nothing behind - no "Cancelled." line.
    status: job.status === 'cancelled' ? '' : job.status === 'generating' && /checking/i.test(job.statusMessage || '')
      ? displayedVoiceProgress({ chunks_total: job.chunksTotal, chunks_done: job.chunksDone }).label
      : (job.statusMessage || ''),
    progress: job.chunksTotal
      ? {
          done: Math.min(job.chunksTotal, Math.max(job.chunksDone || 0, 0)),
          total: job.chunksTotal,
          eta: job.eta,
        }
      : null,
    error: job.error || null,
    startedAt: job.startedAt || Date.now(),
    resultFile: job.resultFile || job.wavPath || null,
    creditCost: job.creditCost ?? null,
    requestId: job.requestId || null,
  };
}

function jobIsActive(job?: VoiceJobState | null): boolean {
  return !!job && ACTIVE_PHASES.includes(job.phase);
}

function formatElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/**
 * Lives as a tab inside the AI panel, alongside Chat - not a popup. The
 * generated take stays on screen (with its player) until a new generation
 * completes, so editing the script (or switching to Chat and back) does not
 * clear the last result. A muted "previous sample" label marks it stale.
 */
export const VoiceCloneTab: React.FC = () => {
  const settings = useProjectStore((s) => s.settings);
  const playhead = useProjectStore((s) => s.playhead);
  const tracks = useProjectStore((s) => s.tracks);
  const clips = useProjectStore((s) => s.clips);
  const assets = useProjectStore((s) => s.assets);
  const selectedClipId = useProjectStore((s) => s.selectedClipId);
  const selectedClipIds = useProjectStore((s) => s.selectedClipIds);
  const setClipsSpeed = useProjectStore((s) => s.setClipsSpeed);
  const [audioSubTab, setAudioSubTab] = useState<AudioSubTab>('clone');
  const [provider, setProvider] = useState<VoiceProvider>(() => (localStorage.getItem('cuetwin_voice_provider') || window.cuetwin?.personalPreferences?.().provider) === 'elevenlabs' ? 'elevenlabs' : 'local');
  const [elevenPrefs, setElevenPrefs] = useState<ElevenLabsPrefs>(() => loadElevenLabsPrefs());
  const elevenPrefsRef = useRef(elevenPrefs);
  elevenPrefsRef.current = elevenPrefs;
  const [elevenCatalog, setElevenCatalog] = useState<ElevenLabsCatalog | null>(null);
  const generationChoiceRef = useRef({ provider, elevenCatalog });
  generationChoiceRef.current = { provider, elevenCatalog };
  const [elevenUsage, setElevenUsage] = useState<ElevenLabsUsage | null>(null);
  const [elevenLoading, setElevenLoading] = useState(false);
  const [elevenError, setElevenError] = useState('');
  const elevenLoadSequence = useRef(0);
  const [draftRate, setDraftRate] = useState<number | null>(null);

  const selectedClip =
    clips.find((clip) => clip.id === selectedClipId && clip.kind === 'audio') || null;
  const selectedMeta = voiceGenerationOf(selectedClip, assets);
  const selectedNeedsDetect = clipScriptNeedsDetect(selectedClip, assets, settings.fps);

  useEffect(() => {
    setDraftRate(null);
  }, [selectedClipId, selectedClipIds.join('|')]);

  // Keep the take selected while the Script field is focused (timeline empty-clicks
  // otherwise clear selection and the Audio panel loses the bound clip mid-edit).
  useEffect(() => {
    const pinned = scriptFocusClipIdRef.current;
    if (!pinned) return;
    if (selectedClipId === pinned) return;
    if (selectedClipId && selectedClipId !== pinned) {
      scriptFocusClipIdRef.current = selectedClipId;
      return;
    }
    if (!selectedClipId) {
      useProjectStore.getState().setSelectedClip(pinned);
    }
  }, [selectedClipId]);

  const [text, setText] = useState('');
  const [params, setParams] = useState<Omit<VoiceParams, 'text'>>(VOICE_DEFAULTS);
  const [useSeed, setUseSeed] = useState(false);
  const [jobs, setJobs] = useState<Record<string, VoiceJobState>>({});
  const [now, setNow] = useState(() => Date.now());
  const [resultFile, setResultFile] = useState<string | null>(null);
  const [resultMeta, setResultMeta] = useState<{ text: string; voice: string } | null>(null);
  const [exporting, setExporting] = useState(false);
  const [voices, setVoices] = useState<VoicePreset[]>([]);
  const selectedVoice = voices.find((voice) => voice.id === params.voice);
  const elevenModel = elevenCatalog?.models.find((model) => model.id === elevenPrefs.modelId);
  const isQwenVoice = selectedVoice?.engine === 'qwen3';
  const isTrainedVoice =
    isQwenVoice || selectedVoice?.engine === 'gptsovits' || selectedVoice?.mode === 'professional' || params.voice === 'sameek';
  const maxVariation = isQwenVoice ? 1.0 : isTrainedVoice ? 0.55 : 1.5;

  const boundClipRef = useRef<string | null>(null);
  const boundWindowRef = useRef<string | null>(null);
  const scriptFocusClipIdRef = useRef<string | null>(null);
  const jobsRef = useRef<Record<string, VoiceJobState>>({});
  const [newJobId, setNewJobId] = useState<string | null>(null);
  jobsRef.current = jobs;

  const updateElevenPrefs = (next: ElevenLabsPrefs) => {
    elevenPrefsRef.current = next;
    setElevenPrefs(next);
    saveElevenLabsPrefs(next);
  };

  const refreshElevenLabs = async () => {
    const sequence = ++elevenLoadSequence.current;
    setElevenLoading(true);
    setElevenError('');
    try {
      const result = await window.cuetwin?.elevenLabsCatalog?.();
      if (sequence !== elevenLoadSequence.current) return;
      if (!result?.ok) throw new Error(result?.error || 'Could not load ElevenLabs.');
      setElevenCatalog(result);
      setElevenUsage(result.usage);
      const current = elevenPrefsRef.current;
      // An account change must never silently replace the chosen voice with Bella.
      const voiceId = current.voiceId || (result.voices.find((voice) => voice.group === 'preset') || result.voices[0])?.id || '';
      const modelId = result.models.some((model) => model.id === current.modelId)
        ? current.modelId : (result.models.find((model) => model.id === 'eleven_multilingual_v2') || result.models[0])?.id || '';
      if (voiceId !== current.voiceId || modelId !== current.modelId) {
        updateElevenPrefs({ ...current, voiceId, modelId });
      }
    } catch (error) {
      if (sequence !== elevenLoadSequence.current) return;
      setElevenUsage(null);
      setElevenError(error instanceof Error ? error.message : 'Could not load ElevenLabs.');
    } finally { if (sequence === elevenLoadSequence.current) setElevenLoading(false); }
  };

  useEffect(() => {
    if (provider !== 'elevenlabs') return;
    void refreshElevenLabs();
    const onKeyChange = () => void refreshElevenLabs();
    window.addEventListener(ELEVENLABS_KEY_CHANGED, onKeyChange);
    return () => window.removeEventListener(ELEVENLABS_KEY_CHANGED, onKeyChange);
  }, [provider]);

  // Keep the Detect button / job row in sync when record/generate/trim auto-runs Detect.
  useEffect(() => {
    const onAuto = (event: Event) => {
      const detail = (event as CustomEvent<AutoDetectScriptDetail>).detail;
      if (!detail?.clipId) return;
      const currentJob = jobsRef.current[detail.clipId];
      if (currentJob && jobIsActive(currentJob) && currentJob.phase !== 'detecting') return;
      if (detail.phase === 'skipped') {
        if (currentJob?.phase === 'detecting') patchJob(detail.clipId, { phase: 'ready', status: '', error: null });
        return;
      }
      if (detail.phase === 'start') {
        patchJob(detail.clipId, {
          phase: 'detecting',
          status: detail.status || 'Reading this take...',
          error: null,
          progress: null,
          startedAt: Date.now(),
          resultFile: jobsRef.current[detail.clipId]?.resultFile || null,
        });
        return;
      }
      if (detail.phase === 'done') {
        patchJob(detail.clipId, {
          phase: 'ready',
          status: detail.status || 'Saved the detected script.',
          error: null,
        });
        if (boundClipRef.current === detail.clipId && detail.text
            && scriptFocusClipIdRef.current !== detail.clipId) setText(detail.text);
        return;
      }
      if (detail.phase === 'error') {
        patchJob(detail.clipId, {
          phase: 'ready',
          status: '',
          error: detail.error || 'Could not read this take.',
        });
      }
    };
    window.addEventListener(AUTO_DETECT_SCRIPT_EVENT, onAuto as EventListener);
    return () => window.removeEventListener(AUTO_DETECT_SCRIPT_EVENT, onAuto as EventListener);
  }, []);

  // Surface Electron/Whisper progress in the matching Audio Script row.
  useEffect(() => {
    const unsubscribe = window.cuetwin?.onMediaProgress?.(({ jobId, message }) => {
      if (!jobId?.startsWith('audio-script:')) return;
      const clipId = jobId.slice('audio-script:'.length);
      if (jobsRef.current[clipId]?.phase !== 'detecting') return;
      patchJob(clipId, { status: message || 'Transcribing audio...' });
    });
    return () => unsubscribe?.();
  }, []);


  const selectedJobKey = selectedClip ? selectedClip.id : newJobId || NEW_JOB_KEY;
  const selectedJob = jobs[selectedJobKey];
  const selectedBusy = jobIsActive(selectedJob);
  const otherActiveCount = Object.entries(jobs).filter(
    ([key, job]) => key !== selectedJobKey && jobIsActive(job),
  ).length;

  const patchJob = (key: string, patch: Partial<VoiceJobState>) => {
      const prev = jobsRef.current;
      const current: VoiceJobState = prev[key] || {
        phase: 'queued',
        status: '',
        progress: null,
        error: null,
        startedAt: Date.now(),
        resultFile: null,
      };
      const next = { ...prev, [key]: { ...current, ...patch } };
      jobsRef.current = next;
      setJobs(next);
  };

  const persistClipScript = (clipId: string, script: string) => {
    const state = useProjectStore.getState();
    const clip = state.clips.find((item) => item.id === clipId);
    if (!clip || clip.kind !== 'audio') return;
    const meta = voiceGenerationOf(clip, state.assets);
    const sourceWindow = clipSourceWindow(clip, state.assets, state.settings.fps);
    const generation = buildVoiceGeneration({
      script,
      fullScript: script,
      scriptWindow: sourceWindow,
      voiceId: meta?.voiceId || (provider === 'elevenlabs' ? elevenPrefs.voiceId : params.voice),
      provider: meta?.provider || provider,
      modelId: meta?.modelId || (provider === 'elevenlabs' ? elevenPrefs.modelId : undefined),
      requestId: meta?.requestId,
      creditCost: meta?.creditCost,
      voiceName:
        meta?.voiceName ||
        (provider === 'elevenlabs'
          ? elevenCatalog?.voices.find((voice) => voice.id === (meta?.voiceId || elevenPrefs.voiceId))?.name
          : voices.find((voice) => voice.id === (meta?.voiceId || params.voice))?.name),
      scriptSource: !clipScriptNeedsDetect(clip, state.assets, state.settings.fps) && (meta?.script || '').trim() === script.trim() ? meta?.scriptSource || 'typed' : 'typed',
      chunkIndex: meta?.chunkIndex,
      chunkCount: meta?.chunkCount,
      generationGroupId: meta?.generationGroupId,
      params: {
        temperature: meta?.temperature ?? params.temperature,
        speed: meta?.speed ?? params.speed,
        pauseMs: meta?.pauseMs ?? params.pauseMs,
        candidates: meta?.candidates ?? params.candidates,
        chunkRetries: meta?.chunkRetries ?? params.chunkRetries,
        cfgStrength: meta?.cfgStrength ?? params.cfgStrength,
        nfeStep: meta?.nfeStep ?? params.nfeStep,
        seed: meta?.seed ?? (useSeed ? params.seed : null),
      },
    });
    if (clip.assetId && !sourceWindow) state.updateAsset(clip.assetId, { voiceGeneration: generation });
    state.updateClip(clipId, { voiceGeneration: generation });
  };

  useEffect(() => {
    if (!selectedClip) {
      boundClipRef.current = null;
      boundWindowRef.current = null;
      return;
    }
    const key = JSON.stringify([selectedClip.id, selectedClip.assetId, selectedClip.src,
      selectedClip.trimBefore, selectedClip.durationFrames, selectedClip.playbackRate, settings.fps]);
    if (boundWindowRef.current === key) return;
    const sameFocusedClip = boundClipRef.current === selectedClip.id
      && scriptFocusClipIdRef.current === selectedClip.id;
    boundWindowRef.current = key;
    boundClipRef.current = selectedClip.id;
    if (!sameFocusedClip) {
      setText(scriptForClipEditor(selectedClip, useProjectStore.getState().assets, settings.fps));
    }
  }, [selectedClip?.id, selectedClip?.assetId, selectedClip?.src, selectedClip?.trimBefore,
    selectedClip?.durationFrames, selectedClip?.playbackRate, settings.fps]);

  useEffect(() => {
    const active = Object.values(jobs).some(jobIsActive);
    if (!active) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [jobs]);

  useEffect(() => {
    const ingest = (job: PublicVoiceJob) => {
      if (job.projectPath && openProjectPath() && job.projectPath !== openProjectPath()) return;
      ingestPublicJob(job);
    };
    const off = window.cuetwin?.onVoiceJob?.((payload) => ingest(payload));
    void window.cuetwin?.listVoiceJobs?.(openProjectPath() || undefined).then((list) => {
      for (const job of list || []) ingest(job);
    });
    return () => off?.();
  }, [selectedClip?.id]);

  useEffect(() => {
    let mounted = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      try {
        const library = await getVoiceLibrary();
        if (!mounted) return;
        setVoices(library.voices);
        const selected = chooseVoice(
          library,
          localStorage.getItem(SELECTED_VOICE_KEY) || '',
        );
        if (selected) {
          const qwen = library.voices.find((voice) => voice.id === selected)?.engine === 'qwen3';
          setParams((current) => ({
            ...current,
            voice: selected,
            temperature: qwen && (current.temperature === 0.5 || current.temperature === 0.55 || current.temperature === 0.78)
              ? VOICE_DEFAULTS.temperature
              : current.temperature,
            ...(qualityTable(qwen ? 'qwen3' : undefined).accurate),
          }));
          localStorage.setItem(SELECTED_VOICE_KEY, selected);
        }
      } catch {
        if (!mounted) return;
        timer = setTimeout(load, 2000);
      }
    };
    void load();
    window.addEventListener(VOICE_LIBRARY_CHANGED, load);
    return () => {
      mounted = false;
      if (timer) clearTimeout(timer);
      window.removeEventListener(VOICE_LIBRARY_CHANGED, load);
    };
  }, []);

  const [engine, setEngine] = useState<VoiceEngineState | null>(null);
  useEffect(() => {
    let alive = true;
    void window.cuetwin?.voiceEngineState?.().then((s) => {
      if (alive) setEngine(s);
    });
    const off = window.cuetwin?.onVoiceEngineState?.((s) => setEngine(s));
    return () => {
      alive = false;
      off?.();
    };
  }, []);

  const sampleStale = Boolean(
    resultFile &&
      resultMeta &&
      (resultMeta.text !== text || resultMeta.voice !== `${provider}:${provider === 'elevenlabs' ? elevenPrefs.voiceId : params.voice}`),
  );

  const set = <K extends keyof Omit<VoiceParams, 'text'>>(key: K, value: Omit<VoiceParams, 'text'>[K]) =>
    setParams((p) => ({ ...p, [key]: value }));

  const ingestPublicJob = (job: PublicVoiceJob) => {
    const key = jobKeyOf(job);
    const current = jobsRef.current[key];
    if (current?.id && current.id !== job.id) {
      const incomingDone = job.status === 'cancelled' || job.status === 'done' || job.status === 'error';
      if (incomingDone && jobIsActive(current)) return;
      if (current.startedAt && job.startedAt && job.startedAt < current.startedAt) return;
    }
    if (!job.replaceClipId) setNewJobId(job.id);
    patchJob(key, fromPublicJob(job));
    if (job.resultFile || job.wavPath) {
      setResultFile(job.resultFile || job.wavPath);
      setResultMeta({ text, voice: `${job.provider || 'local'}:${job.voiceId || params.voice}` });
    }
    if (job.provider === 'elevenlabs' && job.status === 'done' && current && jobIsActive(current)) {
      void window.cuetwin?.elevenLabsUsage?.().then((result) => {
        if (result?.ok && result.usage) setElevenUsage(result.usage);
      });
    }
  };

  const enqueueTake = (replaceClipId: string | null, script: string) => {
    // Script detection can await while the user changes the chosen voice.
    const elevenPrefs = elevenPrefsRef.current;
    const { provider, elevenCatalog } = generationChoiceRef.current;
    const elevenModel = elevenCatalog?.models.find((model) => model.id === elevenPrefs.modelId);
    const trimmed = script.trim();
    if (!trimmed) return false;
    const projectPath = openProjectPath();
    const keyHint = replaceClipId || uuid();
    if (!projectPath) {
      patchJob(keyHint, { phase: 'ready', error: 'Save the project before generating audio.', status: '' });
      return false;
    }
    if (provider === 'elevenlabs' && !elevenPrefs.voiceId) {
      patchJob(keyHint, { phase: 'ready', error: 'Choose an ElevenLabs voice first.', status: '' });
      return false;
    }
    if (provider === 'elevenlabs') {
      const warning = elevenLabsVoiceWarning(elevenCatalog?.voices.find((voice) => voice.id === elevenPrefs.voiceId), elevenPrefs);
      if (warning) {
        patchJob(keyHint, { phase: 'ready', error: warning, status: '' });
        return false;
      }
    }
    if (provider === 'elevenlabs' && elevenModel?.maxTextLength && trimmed.length > elevenModel.maxTextLength) {
      patchJob(keyHint, { phase: 'ready', error: `This model accepts at most ${elevenModel.maxTextLength} characters.`, status: '' });
      return false;
    }
    if (replaceClipId) persistClipScript(replaceClipId, trimmed);
    const live = useProjectStore.getState();
    const clip = replaceClipId
      ? live.clips.find((item) => item.id === replaceClipId && item.kind === 'audio')
      : null;
    const id = uuid();
    if (!replaceClipId) setNewJobId(id);
    patchJob(replaceClipId || id, {
      id,
      phase: 'starting',
      status: 'Starting...',
      progress: null,
      error: null,
      startedAt: Date.now(),
      resultFile: jobsRef.current[replaceClipId || id]?.resultFile || null,
    });
    const placeAt = replaceClipId
      ? (clip?.startFrame ?? live.playhead)
      : live.playhead;
    void window.cuetwin?.enqueueVoiceJob?.({
      id,
      projectPath,
      sequenceId: live.activeSequenceId,
      replaceClipId,
      startFrame: placeAt,
      trackId: clip?.trackId || tracks.find((track) => track.kind === 'audio')?.id || '',
      volume: clip?.volume ?? 1,
      fps: settings.fps,
      text: trimmed,
      provider,
      voiceId: provider === 'elevenlabs' ? elevenPrefs.voiceId : params.voice,
      voiceName: provider === 'elevenlabs'
        ? elevenCatalog?.voices.find((voice) => voice.id === elevenPrefs.voiceId)?.name
        : voices.find((voice) => voice.id === params.voice)?.name,
      elevenLabsOptions: provider === 'elevenlabs' ? {
        ...elevenPrefs,
        canUseStyle: elevenCatalog?.models.find((model) => model.id === elevenPrefs.modelId)?.canUseStyle,
        canUseSpeakerBoost: elevenCatalog?.models.find((model) => model.id === elevenPrefs.modelId)?.canUseSpeakerBoost,
      } : undefined,
      voiceParams: provider === 'local' ? {
        ...params,
        speed: isTrainedVoice ? 1.0 : params.speed,
        temperature: Math.min(params.temperature, maxVariation),
        seed: useSeed ? params.seed : null,
      } : undefined,
      audioMix: getAudioMixSettings(),
    }).then((res) => {
      if (!res?.ok) {
        patchJob(replaceClipId || id, {
          phase: 'ready',
          error: res?.error || 'Could not start generation.',
          status: '',
        });
        return;
      }
      if (res.job) ingestPublicJob(res.job);
    }).catch((err) => {
      patchJob(replaceClipId || id, {
        phase: 'ready',
        error: err instanceof Error ? err.message : 'Could not start generation.',
        status: '',
      });
    });
    return true;
  };

  const requestGenerate = (replaceClipId: string | null) => {
    enqueueTake(replaceClipId, text);
  };

  const requestRegenerateSelected = async () => {
    const ids = selectedClipIds.length
      ? selectedClipIds
      : selectedClip
        ? [selectedClip.id]
        : [];
    const audio = ids
      .map((id) => clips.find((clip) => clip.id === id && clip.kind === 'audio'))
      .filter((clip): clip is TimelineClip => !!clip);
    let queued = 0;
    let failedDetect = 0;
    for (const clip of audio) {
      // Submit the visible correction directly. Other selected takes retain
      // their own scripts; missing cut transcripts are detected before enqueue.
      if (boundClipRef.current === clip.id && text.trim()) persistClipScript(clip.id, text);
      let live = useProjectStore.getState();
      let current = live.clips.find(item => item.id === clip.id);
      if (clipScriptNeedsDetect(current, live.assets, live.settings.fps)) {
        await runAutoDetectScript(clip.id);
        live = useProjectStore.getState();
        current = live.clips.find(item => item.id === clip.id);
        if (clipScriptNeedsDetect(current, live.assets, live.settings.fps)) {
          failedDetect += 1;
          continue;
        }
      }
      const script = scriptForClipEditor(current, live.assets, live.settings.fps);
      if (!script) continue;
      if (enqueueTake(clip.id, script)) queued += 1;
    }
    if (queued > 1) {
      toast(`Started ${queued} regenerations together.`, 'info');
    } else if (!queued && failedDetect) {
      toast('Could not read the selected scripts. Type their words in Audio and regenerate.', 'error');
    } else if (!queued) {
      toast('Select audio clips that have a script, or type one first.', 'info');
    }
  };

  const detectOneScript = async (clipId: string) => {
    // Manual Detect shares the auto-detect pipeline (inflight + store writes).
    // Job row status is driven by AUTO_DETECT_SCRIPT_EVENT above.
    if (jobsRef.current[clipId]?.phase === 'detecting') return;
    await runAutoDetectScript(clipId, { force: true });
  };

  const detectSelectedScript = async () => {
    const ids = selectedClipIds.length
      ? selectedClipIds
      : selectedClip
        ? [selectedClip.id]
        : [];
    const audio = ids
      .map((id) => clips.find((clip) => clip.id === id && clip.kind === 'audio'))
      .filter((clip): clip is TimelineClip => !!clip);
    if (!audio.length) {
      toast('Select one or more audio takes first.', 'info');
      return;
    }
    // The button counts the takes that need reading, so read those - not every
    // selected take, which would overwrite scripts that are already right.
    // Nothing needs it (a deliberate re-read): then do the whole selection.
    const needing = audio.filter((clip) => clipScriptNeedsDetect(clip, assets, settings.fps));
    const targets = needing.length ? needing : audio;
    let started = 0;
    let skipped = 0;
    for (const clip of targets) {
      const job = jobsRef.current[clip.id];
      // Skip takes already detecting or mid-generate.
      if (jobIsActive(job)) {
        skipped += 1;
        continue;
      }
      started += 1;
      void detectOneScript(clip.id);
    }
    if (started > 1) {
      toast(`Detecting scripts on ${started} takes...`, 'info');
    } else if (!started && skipped) {
      toast('Those takes are already busy — wait, then detect again.', 'info');
    }
  };

  const exportAudio = async () => {
    const file = selectedJob?.resultFile || resultFile;
    if (!file || selectedBusy || exporting) return;
    setExporting(true);
    try {
      const slug = text
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .split('-')
        .slice(0, 6)
        .join('-');
      const stamp = new Date().toISOString().slice(0, 10);
      const res = await window.cuetwin?.exportVoiceMp3({
        sourceUrl: audioUrl(file),
        defaultName: `${slug || 'voiceover'}-${stamp}.mp3`,
      });
      if (res && !res.ok && !res.cancelled) {
        patchJob(selectedJobKey, { error: res.error || 'Could not export the audio.' });
      } else if (res?.ok && res.path) {
        patchJob(selectedJobKey, { status: `Exported to ${res.path}`, error: null });
      }
    } catch (err) {
      patchJob(selectedJobKey, {
        error: err instanceof Error ? err.message : 'Could not export the audio.',
      });
    } finally {
      setExporting(false);
    }
  };

  const eta = selectedJob?.progress?.eta;
  const previewFile = selectedJob?.resultFile || (!selectedClip ? resultFile : null);
  const selectedAudioIds = (selectedClipIds.length
    ? selectedClipIds
    : selectedClip
      ? [selectedClip.id]
      : []
  ).filter((id) => clips.some((clip) => clip.id === id && clip.kind === 'audio'));
  const regenerateLabel = selectedAudioIds.length > 1
    ? `Regenerate (${selectedAudioIds.length})`
    : 'Regenerate';

  return (
    <div className="voice-clone-tab">
      <div className="panel-tabs voice-audio-subtabs" role="tablist" aria-label="Audio panel">
        <button
          type="button"
          role="tab"
          className={`panel-tab${audioSubTab === 'clone' ? ' active' : ''}`}
          aria-selected={audioSubTab === 'clone'}
          onClick={() => setAudioSubTab('clone')}
        >
          Voice clone
        </button>
        <button
          type="button"
          role="tab"
          className={`panel-tab${audioSubTab === 'clip' ? ' active' : ''}`}
          aria-selected={audioSubTab === 'clip'}
          onClick={() => setAudioSubTab('clip')}
        >
          Clip
        </button>
      </div>
      <div className="voice-clone-body">
        {audioSubTab === 'clone' && (
        <>
        <div className="voice-provider-switch" role="group" aria-label="Voice provider">
          <button type="button" className={provider === 'local' ? 'active' : ''} aria-pressed={provider === 'local'}
            onClick={() => { setProvider('local'); localStorage.setItem('cuetwin_voice_provider', 'local'); }}>Local</button>
          <button type="button" className={provider === 'elevenlabs' ? 'active' : ''} aria-pressed={provider === 'elevenlabs'}
            onClick={() => { setProvider('elevenlabs'); localStorage.setItem('cuetwin_voice_provider', 'elevenlabs'); }}>ElevenLabs</button>
        </div>
        {selectedClip && (
          <div className="voice-take-banner">
            <strong>
              {selectedBusy && selectedJob?.phase !== 'detecting'
                ? 'Selected take - regenerating'
                : selectedNeedsDetect
                  ? 'Selected take - detect script for this cut'
                  : selectedMeta?.script
                  ? 'Selected take - script saved'
                  : 'Selected take - no saved script'}
            </strong>
            <small>
              {selectedBusy && selectedJob?.status
                ? selectedJob.status
                : selectedNeedsDetect
                  ? 'The saved script does not match this audio region. Detect this cut or type its words before regenerating.'
                  : selectedMeta?.script
                  ? `Current audio: ${selectedMeta.voiceName || selectedMeta.voiceId || 'Voice'}. Next take: ${provider === 'elevenlabs' ? elevenCatalog?.voices.find((voice) => voice.id === elevenPrefs.voiceId)?.name || elevenPrefs.voiceId || 'choose a voice' : selectedVoice?.name || params.voice}.`
                  : 'Detect the words from this audio, or type them, then regenerate with your preferred voice.'}
              {selectedMeta?.fullScript &&
              selectedMeta.fullScript !== selectedMeta.script &&
              (selectedMeta.chunkCount || 1) > 1
                ? ' This clip is one sentence of a longer voiceover.'
                : ''}
              {otherActiveCount > 0
                ? ` ${otherActiveCount} other take${otherActiveCount === 1 ? ' is' : 's are'} generating - you can still add more.`
                : ''}
            </small>
            {selectedJob?.error && <p className="recorder-error" role="alert">Regeneration failed. Your current audio is kept. {selectedJob.error}</p>}
            {(() => {
              const multiIds = (selectedClipIds.length
                ? selectedClipIds
                : selectedClip
                  ? [selectedClip.id]
                  : []
              ).filter((id) => clips.some((clip) => clip.id === id && clip.kind === 'audio'));
              const needDetect = multiIds.filter((id) => {
                const clip = clips.find((c) => c.id === id);
                return !!clip && clipScriptNeedsDetect(clip, assets, settings.fps);
              });
              const anyDetecting = multiIds.some((id) => jobs[id]?.phase === 'detecting');
              if (!needDetect.length && !anyDetecting) return null;
              const label = anyDetecting
                ? (needDetect.length > 1 || multiIds.length > 1 ? 'Reading takes...' : 'Reading...')
                : needDetect.length > 1
                  ? `Detect scripts (${needDetect.length})`
                  : 'Detect script';
              return (
              <div className="voice-take-banner-actions">
                <button
                  type="button"
                  className="btn"
                  disabled={anyDetecting}
                  onClick={() => void detectSelectedScript()}
                >
                  {label}
                </button>
              </div>
              );
            })()}
          </div>
        )}
        <div className="field">
          <label>Script</label>
          <ScriptEditor
            className="voice-clone-script"
            value={text}
            ariaLabel="Script"
            onFocus={() => {
              const id = selectedClipId || selectedClip?.id || null;
              if (id) scriptFocusClipIdRef.current = id;
            }}
            onBlur={() => {
              scriptFocusClipIdRef.current = null;
            }}
            onChange={(next) => {
              setText(next);
              const targetId = scriptFocusClipIdRef.current || selectedClip?.id;
              if (targetId) persistClipScript(targetId, next);
            }}
            placeholder="Type what you want the selected voice to say... Right-click to add a pause."
            rows={8}
          />
        </div>

        {provider === 'local' ? <section className="voice-clone-group" aria-label="Voice clone">
          <h5>Voice</h5>
          <div className="field voice-picker-field">
            <label>Voice</label>
            <select
              className="voice-picker"
              value={params.voice}
              disabled={!voices.some((voice) => voice.ready)}
              onChange={(e) => {
                const next = e.target.value;
                const preset = voices.find((voice) => voice.id === next);
                const qwen = preset?.engine === 'qwen3';
                const trained =
                  qwen || preset?.engine === 'gptsovits' || preset?.mode === 'professional' || next === 'sameek';
                setParams((p) => ({
                  ...p,
                  voice: next,
                  ...qualityTable(preset?.engine).accurate,
                  speed: trained ? 1.0 : p.speed,
                  temperature: qwen ? VOICE_DEFAULTS.temperature : trained ? Math.min(p.temperature, VOICE_DEFAULTS.temperature) : p.temperature,
                  topK: qwen ? VOICE_DEFAULTS.topK : p.topK,
                  topP: qwen ? VOICE_DEFAULTS.topP : p.topP,
                  repetitionPenalty: qwen ? VOICE_DEFAULTS.repetitionPenalty : p.repetitionPenalty,
                }));
                localStorage.setItem(SELECTED_VOICE_KEY, next);
              }}
            >
              {voices.filter((voice) => voice.ready).map((voice) => (
                <option key={voice.id} value={voice.id}>
                  {voice.name}{voice.preset ? ' - Preset' : ''}{voice.engine === 'qwen3' ? ' - Trained clone' : voice.mode === 'professional' || voice.engine === 'gptsovits' ? ' - Trained clone (legacy engine)' : voice.mode === 'instant' ? ' - Instant clone' : ''}
                </option>
              ))}
            </select>
          </div>

          {isQwenVoice ? (
            <p className="voice-clone-hint">
              Your saved voice profile guides tone and delivery. Open Delivery to pick
              Steady, Natural, or Lively, and how much each take can differ. Accurate is
              the default: it checks spoken words and retries problem sentences.
            </p>
          ) : isTrainedVoice ? (
            <p className="voice-clone-hint">
              Pitch, pace, and consonants come from the reference clip - Speed,
              Expressiveness, and Pace smear this voice if you use them.
            </p>
          ) : null}

          <div className="field">
            <label>Quality</label>
            <select
              className="voice-clone-takes"
              value={voiceQualityOf(params, selectedVoice?.engine)}
              onChange={(e) => {
                const q = qualityTable(selectedVoice?.engine)[e.target.value as VoiceQuality];
                setParams((p) => ({ ...p, candidates: q.candidates, chunkRetries: q.chunkRetries }));
              }}
              title="Accurate is the default. Fast and Balanced stay available if you want a quicker draft."
            >
              {(Object.keys(qualityTable(selectedVoice?.engine)) as VoiceQuality[]).map((key) => (
                <option key={key} value={key}>{qualityTable(selectedVoice?.engine)[key].label}</option>
              ))}
            </select>
          </div>

          {selectedVoice?.quality?.status === 'passed' && (
            <p className="voice-clone-hint">Delivery is learned from this speaker's recordings. Use Read style below for a steady or lively take.</p>
          )}
          <details className="voice-section" open>
            <summary>Delivery</summary>
            <div className="form-grid">
              {isQwenVoice && (
                <label className="field span-2">
                  <span>Delivery mode</span>
                  <select className="voice-picker" value={params.expressive ? 'expressive' : 'natural'}
                    onChange={(event) => set('expressive', event.target.value === 'expressive')}>
                    <option value="natural">Natural narration</option>
                    <option value="expressive">Expressive — follow my recorded delivery</option>
                  </select>
                </label>
              )}
              {!isTrainedVoice && (
                <>
                  <div className="field">
                    <label>Speed - {params.speed.toFixed(2)}x</label>
                    <input
                      type="range"
                      min={0.5}
                      max={1.8}
                      step={0.05}
                      value={params.speed}
                      onChange={(e) => set('speed', Number(e.target.value))}
                    />
                  </div>
                  <div className="field">
                    <label>Expressiveness - {params.cfgStrength.toFixed(1)}</label>
                    <input
                      type="range"
                      min={0.5}
                      max={4}
                      step={0.1}
                      value={params.cfgStrength}
                      onChange={(e) => set('cfgStrength', Number(e.target.value))}
                    />
                  </div>
                  <div className="field">
                    <label>Pace / fidelity - {params.nfeStep}</label>
                    <input
                      type="range"
                      min={8}
                      max={64}
                      step={1}
                      value={params.nfeStep}
                      onChange={(e) => set('nfeStep', Number(e.target.value))}
                    />
                  </div>
                </>
              )}
              <div className="field span-2">
                <label>Take variety - {params.temperature.toFixed(2)}</label>
                <input
                  type="range"
                  min={0.1}
                  max={maxVariation}
                  step={0.05}
                  value={params.temperature}
                  onChange={(e) => set('temperature', Number(e.target.value))}
                  aria-label="Take variety"
                />
                <div className="voice-read-style-ends" aria-hidden="true">
                  <span>Same each time</span>
                  <span>Fresh each take</span>
                </div>
                <p className="voice-clone-hint tight">
                  How much this take can differ from the last. Lower is more repeatable.
                </p>
              </div>
              <VoiceReadStyleControls
                topK={params.topK}
                topP={params.topP}
                onChange={(next) =>
                  setParams((p) => ({ ...p, topK: next.topK, topP: next.topP }))
                }
              />
              <VoiceLoopingControls
                repetitionPenalty={params.repetitionPenalty}
                onChange={(penalty) => set('repetitionPenalty', penalty)}
              />
              <div className="field span-2">
                <label>Sentence pause - {params.pauseMs}ms</label>
                <input
                  type="range"
                  min={100}
                  max={900}
                  step={10}
                  value={params.pauseMs}
                  onChange={(e) => set('pauseMs', Number(e.target.value))}
                  title="How long it rests between sentences. The engine varies around this rather than using it exactly, the way real narration does."
                />
              </div>
            </div>
          </details>

          <details className="voice-section">
            <summary>This voice</summary>
            <VoiceProfilePanel
              voiceId={params.voice}
              disabled={false}
              onNotice={(message) => patchJob(selectedJobKey, { status: message })}
            />
          </details>

          <details className="voice-section">
            <summary>Repeatability</summary>
            <div className="field">
              <label>
                <input
                  type="checkbox"
                  checked={useSeed}
                  onChange={(e) => setUseSeed(e.target.checked)}
                  style={{ marginRight: 6 }}
                />
                Reproduce the same take
              </label>
              <input
                type="number"
                className="voice-clone-seed"
                value={params.seed ?? ''}
                disabled={!useSeed}
                placeholder="random"
                onChange={(e) => set('seed', e.target.value === '' ? null : Number(e.target.value))}
              />
              <p className="voice-clone-hint tight">
                The same seed and script give the same take every time. Leave it
                off and each regenerate is a fresh read, which is what you want when
                a line comes out wrong.
              </p>
            </div>
          </details>
        </section> : <ElevenLabsVoiceControls catalog={elevenCatalog} usage={elevenUsage} prefs={elevenPrefs}
          onChange={updateElevenPrefs} loading={elevenLoading} error={elevenError} onRefresh={() => void refreshElevenLabs()}
          textLength={text.trim().length} lastCost={selectedJob?.creditCost ?? null} lastRequestId={selectedJob?.requestId || null} />}


        </>
        )}

        {audioSubTab === 'clip' && (
          <section className="voice-clone-group" aria-label="Clip properties">
            <h5>Clip</h5>
            {!selectedAudioIds.length ? (
              <p className="voice-clone-hint">
                Select an audio clip on the timeline to set playback speed, mix, and trim-related options.
              </p>
            ) : (
              <>
                <p className="voice-clone-hint tight">
                  {selectedAudioIds.length === 1
                    ? 'Settings apply to the selected audio clip.'
                    : `Settings apply to ${selectedAudioIds.length} selected audio clips.`}
                </p>
                <div className="field">
                  <label>Playback speed</label>
                  <div className="prop-speed-row">
                    {SPEED_PRESETS.map((preset) => {
                      const rate = selectedClip?.playbackRate || 1;
                      const active =
                        selectedAudioIds.length === 1 && Math.abs(rate - preset) < 1e-6;
                      return (
                        <button
                          key={preset}
                          type="button"
                          className={`btn prop-speed${active ? ' active' : ''}`}
                          onClick={() => setClipsSpeed(selectedAudioIds, preset)}
                        >
                          {preset}x
                        </button>
                      );
                    })}
                  </div>
                  <input
                    className="prop-slider"
                    type="range"
                    min={0.01}
                    step={0.05}
                    value={draftRate ?? (selectedClip?.playbackRate || 1)}
                    disabled={!selectedAudioIds.length}
                    onChange={(e) => setDraftRate(Number(e.target.value))}
                    onPointerUp={() => {
                      if (draftRate !== null) setClipsSpeed(selectedAudioIds, draftRate);
                      setDraftRate(null);
                    }}
                    onKeyUp={() => {
                      if (draftRate !== null) setClipsSpeed(selectedAudioIds, draftRate);
                      setDraftRate(null);
                    }}
                    aria-label="Playback speed"
                  />
                  <div className="prop-row" style={{ marginTop: 6 }}>
                    <span className="prop-label">Rate</span>
                    <span className="prop-value">
                      <input
                        className="prop-number"
                        type="number"
                        min={0.01}
                        step={0.05}
                        value={Number((draftRate ?? (selectedClip?.playbackRate || 1)).toFixed(2))}
                        disabled={!selectedAudioIds.length}
                        onChange={(e) => setClipsSpeed(selectedAudioIds, Number(e.target.value))}
                      />
                      <span className="prop-dim"> x</span>
                    </span>
                  </div>
                  {selectedClip?.speedReason ? (
                    <p className="voice-clone-hint tight">{selectedClip.speedReason}</p>
                  ) : (
                    <p className="voice-clone-hint tight">
                      This is timeline playback speed (how fast the clip plays), not the voice-generation delivery speed.
                    </p>
                  )}
                </div>
                <AudioMixControls clipIds={selectedAudioIds} />
              </>
            )}
          </section>
        )}

        {audioSubTab === 'clone' && (
        <>

        {selectedJob?.status && (
          <p className="voice-clone-status">
            {selectedJob.status}
            {selectedJob.progress && selectedJob.progress.total > 0 && (
              <> - {selectedJob.progress.done}/{selectedJob.progress.total} segments ready{eta != null ? `, ~${eta.toFixed(0)}s left` : ''}</>
            )}
            {selectedBusy && selectedJob.phase !== 'queued' && (
              <> - {formatElapsed(now - selectedJob.startedAt)}</>
            )}
          </p>
        )}
        {!selectedClip && selectedJob?.error && <p className="recorder-error" role="alert">{selectedJob.error}</p>}

        {previewFile && (
          <div className={`voice-clone-sample${sampleStale ? ' stale' : ''}`}>
            {sampleStale && (
              <p className="voice-clone-hint tight muted">Previous sample</p>
            )}
            <VoicePreview src={/^[a-zA-Z]:[\\/]/.test(previewFile) || previewFile.startsWith('file:')
              ? (previewFile.startsWith('file:') ? previewFile : `file:///${previewFile.replace(/\\/g, '/')}`)
              : audioUrl(previewFile)} />
          </div>
        )}
        </>
        )}
      </div>

      {audioSubTab === 'clone' ? (
      <footer className="ai-footer voice-clone-footer">
        <span className={`voice-engine-dot ${provider === 'elevenlabs' ? (elevenCatalog ? 'ready' : 'idle') : engine?.status || 'idle'}`} title={provider === 'elevenlabs'
          ? (elevenCatalog ? 'ElevenLabs connected' : 'Connect ElevenLabs in Settings')
          :
          engine?.status === 'ready'
            ? 'Voice model loaded'
            : engine?.status === 'error'
              ? engine.error || 'Voice engine failed to start'
              : engine?.message || 'Starting voice engine...'
        } />
        <button
          className="btn primary"
          onClick={() => requestGenerate(null)}
          disabled={!text.trim() || (provider === 'elevenlabs' && (!elevenCatalog || !elevenPrefs.voiceId || !!(elevenModel?.maxTextLength && text.trim().length > elevenModel.maxTextLength)))}
          title="Adds a new take at the playhead. You can start more while another take is generating."
        >
          Generate
        </button>
        {selectedAudioIds.length > 0 ? (
          <button
            className="btn"
            onClick={() => void requestRegenerateSelected()}
            title={
              selectedAudioIds.length > 1
                ? `Start a regeneration for each of the ${selectedAudioIds.length} selected audio clips that have a script`
                : 'Replaces this selected take in place'
            }
          >
            {regenerateLabel}
          </button>
        ) : null}
        <button
          className="btn"
          onClick={() => void exportAudio()}
          disabled={!previewFile || selectedBusy || exporting}
          title="Save this take as an MP3 file"
        >
          {exporting ? 'Exporting...' : 'Export MP3'}
        </button>
      </footer>
      ) : null}
    </div>
  );
};
