import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  VOICE_DEFAULTS,
  audioUrl,
  startGeneration,
  waitForJob,
} from '../media/voiceClone';
import {
  SELECTED_VOICE_KEY,
  announceVoiceLibraryChanged,
  cancelDesignVoice,
  chooseVoice,
  createInstantVoice,
  cloneSavedSamples,
  deleteVoice,
  designVoice,
  getDesignRuntime,
  getVoiceLibrary,
  installDesignRuntime,
  improveVoice,
  trainVoice,
  cancelTrainingVoice,
  warmDesignRuntime,
  voiceReferenceUrl,
  type DesignRuntimeState,
  type VoiceLibrary,
  type VoicePreset,
} from '../media/voiceLibrary';
import { VoicePreview } from './VoicePreview';
import { VoiceSampleRecorder, type VoiceSample } from './VoiceSampleRecorder';
import {
  PRO_CLONE_MIN_SECONDS,
  PRO_CLONE_SAMPLE_MIN_SECONDS,
  PRO_CLONE_SCRIPTS,
  PRO_CLONE_TARGET_MINUTES,
  captureProgress,
  formatMinutes,
  nextScriptIndex,
  totalSampleSeconds,
} from '../media/proCloneGuide';
import { StudioSelect } from './StudioSelect';
import { StudioAiStatus } from './StudioAiStatus';
import { NoticeTray } from './NoticeTray';
import { LicenseButton } from './LicenseButton';

type StudioMode = 'library' | 'instant' | 'train' | 'design';
type LocalFile = VoiceSample;

const VOICE_FILTERS = [{
  name: 'Voice recordings',
  extensions: ['wav', 'mp3', 'flac', 'm4a', 'aac', 'ogg', 'opus', 'wma', 'mp4', 'mov', 'mkv', 'webm'],
}];

const MULTILINGUAL_LANGUAGES = ['Auto', 'Arabic', 'Chinese', 'Danish', 'Dutch', 'English', 'Finnish', 'French', 'German', 'Greek', 'Hebrew', 'Hindi', 'Italian', 'Japanese', 'Korean', 'Malay', 'Norwegian', 'Polish', 'Portuguese', 'Russian', 'Spanish', 'Swahili', 'Swedish', 'Turkish'];
const STANDARD_LANGUAGES = ['Auto', 'English', 'Chinese', 'German', 'Italian', 'Portuguese', 'Spanish', 'Japanese', 'Korean', 'French', 'Russian'];

function languageOptions(engine?: string) {
  const list = engine === 'chatterbox' ? MULTILINGUAL_LANGUAGES : STANDARD_LANGUAGES;
  return list.map((language) => ({ value: language, label: language }));
}

const DEFAULT_DESIGN_SAMPLE =
  'Every great story begins with a voice people remember. This one was created entirely on your computer.';

function voiceKind(voice: VoicePreset): string {
  if (voice.preset) {
    const where = [voice.origin, voice.accent].filter(Boolean).join(' - ');
    return where ? `Preset - ${where}` : 'House preset';
  }
  if (voice.mode === 'professional') return 'Professional clone';
  if (voice.mode === 'designed') return 'Custom design (account)';
  if (voice.mode === 'instant') return 'Instant clone';
  return voice.engine === 'gptsovits' || voice.engine === 'qwen3' ? 'Professional clone' : 'Custom trained (account)';
}

function stageLabel(stage?: string): string {
  const labels: Record<string, string> = {
    extract: 'Reading files',
    denoise: 'Cleaning audio',
    slice: 'Finding clean phrases',
    asr: 'Transcribing',
    train: 'Training voice',
    prepare: 'Checking recordings',
    encode: 'Preparing speech targets',
    audition: 'Comparing voice candidates',
    qualify: 'Checking voice and delivery',
    test: 'Testing unseen phrases',
    export: 'Publishing preset',
    publish: 'Saving preset',
    design: 'Designing voice',
    paused: 'Paused for audio',
    done: 'Ready',
  };
  return labels[stage || ''] || stage || '';
}

function hasActiveJob(voice: VoicePreset): boolean {
  return voice.training?.status === 'queued' || voice.training?.status === 'running' || voice.training?.status === 'paused';
}

function jobLabel(voice: VoicePreset): string {
  return voice.training?.status === 'paused' ? 'Paused for audio' : stageLabel(voice.training?.stage);
}

interface Props {
  onBack: () => void;
  onOpenStyleStudio?: () => void;
}

export const VoiceDesignStudio: React.FC<Props> = ({ onBack, onOpenStyleStudio }) => {
  const [mode, setMode] = useState<StudioMode>('library');
  const [library, setLibrary] = useState<VoiceLibrary>({ voices: [], default: '' });
  const [libraryLoaded, setLibraryLoaded] = useState(false);
  const [selectedId, setSelectedId] = useState(() => localStorage.getItem(SELECTED_VOICE_KEY) || 'sameek');
  const [runtime, setRuntime] = useState<DesignRuntimeState | null>(null);
  const [files, setFiles] = useState<LocalFile[]>([]);
  const [dragging, setDragging] = useState(false);
  const [name, setName] = useState('');
  const [designPrompt, setDesignPrompt] = useState(
    'A confident cinematic narrator in their early thirties, warm low-mid tone, crisp articulation, natural Indian English, calm authority, subtle emotion, studio-clean recording.',
  );
  const [designSample, setDesignSample] = useState(DEFAULT_DESIGN_SAMPLE);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [recordingBusy, setRecordingBusy] = useState(false);
  const [cancelBusy, setCancelBusy] = useState(false);
  const [previewText, setPreviewText] = useState('Welcome back. Your local voice studio is ready.');
  const [previewFile, setPreviewFile] = useState<string | null>(null);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [previewLanguage, setPreviewLanguage] = useState('Auto');

  const selected = useMemo(
    () => library.voices.find((voice) => voice.id === selectedId) || library.voices[0],
    [library.voices, selectedId],
  );
  const improvingSameek = selected?.id === 'sameek' && selected.ready;

  const refresh = useCallback(async () => {
    const [nextLibrary, nextRuntime] = await Promise.all([
      getVoiceLibrary(),
      getDesignRuntime().catch(() => null),
    ]);
    setLibrary(nextLibrary);
    setLibraryLoaded(true);
    if (nextRuntime) setRuntime(nextRuntime);
    setSelectedId((current) => {
      const requested = current || localStorage.getItem(SELECTED_VOICE_KEY) || '';
      const next = nextLibrary.voices.some((voice) => voice.id === requested)
        ? requested
        : chooseVoice(nextLibrary, requested);
      if (next) localStorage.setItem(SELECTED_VOICE_KEY, next);
      return next;
    });
    const requested = localStorage.getItem(SELECTED_VOICE_KEY) || '';
    const finished = nextLibrary.voices.find((voice) => (
      voice.id === requested && voice.ready && voice.training?.status === 'done'
    ));
    if (finished) {
      setNotice((current) => /rendering|being cleaned|training is running|designing a new voice/i.test(current)
        ? `${finished.name} is saved and ready.`
        : current);
    }
  }, []);

  useEffect(() => {
    let mounted = true;
    let failures = 0;
    const load = async () => {
      try {
        await refresh();
        failures = 0;
        if (mounted) setError('');
      } catch (err) {
        failures += 1;
        if (mounted && failures >= 6) {
          setError(err instanceof Error ? err.message : 'Could not load voices.');
        }
      }
    };
    const boot = async () => {
      try {
        const current = await getDesignRuntime();
        if (mounted) setRuntime(current);
      } catch {
        // refresh() below will surface a persistent backend failure.
      }
      if (mounted) await load();
      void window.cuetwin?.ensureVoiceEngine(selectedId || 'sameek');
    };
    void boot();
    const timer = window.setInterval(() => {
      if (mounted) void load();
    }, 1800);
    return () => {
      mounted = false;
      window.clearInterval(timer);
    };
  }, [refresh]);

  const selectVoice = (id: string) => {
    setSelectedId(id);
    setPreviewFile(null);
    localStorage.setItem(SELECTED_VOICE_KEY, id);
    announceVoiceLibraryChanged();
  };

  const mergeFiles = (incoming: LocalFile[]) => {
    setFiles((current) => {
      const all = [...current];
      for (const file of incoming) {
        if (file.path && !all.some((item) => item.path.toLowerCase() === file.path.toLowerCase())) all.push(file);
      }
      return all;
    });
  };

  const pickFiles = async () => {
    const picked = await window.cuetwin?.openMedia(VOICE_FILTERS);
    mergeFiles((picked || []).map((file) => ({ name: file.name, path: file.path })));
  };

  const dropFiles = (event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragging(false);
    if (busy) return;
    const incoming = Array.from(event.dataTransfer.files).map((file) => ({
      name: file.name,
      path: window.cuetwin?.getPathForFile(file) || '',
    }));
    mergeFiles(incoming);
  };

  const submitFiles = async (kind: 'instant' | 'train') => {
    const improve = kind === 'train' && improvingSameek;
    if ((!improve && !name.trim()) || (!improve && !files.length) || busy || recordingBusy) return;
    setBusy(true);
    setError('');
    setNotice(kind === 'instant' ? 'Preparing the cleanest reference...' : 'Starting local training...');
    try {
      if (kind === 'train') {
        const access = await window.cuetwin?.licenseStatus();
        if (!access?.entitlements.professionalVoiceCloning) {
          throw new Error('Professional voice cloning requires a Creator license. Instant cloning is free. Open Free · Setup to check activation.');
        }
      }
      await window.cuetwin?.releaseVoiceModels();
      const created = kind === 'instant'
        ? await createInstantVoice(name.trim(), files.map((file) => file.path))
        : improve
          ? await improveVoice(selected.id, files.map((file) => file.path))
          : await trainVoice(name.trim(), files.map((file) => file.path));
      setSelectedId(created.id);
      localStorage.setItem(SELECTED_VOICE_KEY, created.id);
      setFiles([]);
      setName('');
      setNotice(kind === 'instant'
        ? 'Instant preset is being cleaned and transcribed.'
        : improve ? 'Improving the same voice with saved and new recordings. It stays usable during training.'
          : 'Training is running locally. You can leave this screen and come back.');
      setMode('library');
      await refresh();
      announceVoiceLibraryChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create the voice.');
    } finally {
      setBusy(false);
    }
  };

  const installDesigner = async () => {
    setError('');
    try {
      setRuntime(await installDesignRuntime());
      setNotice('Installing the free local voice-design model. Keep CueTwin open.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not start the model install.');
    }
  };

  const warmDesigner = async () => {
    setError('');
    try {
      setRuntime(await warmDesignRuntime());
      setNotice('Preloading the local voice-design model in the background.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not preload the local design model.');
    }
  };

  const submitDesign = async () => {
    if (!name.trim() || !designPrompt.trim() || !designSample.trim() || busy) return;
    setBusy(true);
    setError('');
    setNotice('Designing a new voice locally...');
    try {
      await window.cuetwin?.releaseVoiceModels();
      const created = await designVoice(name.trim(), designPrompt.trim(), designSample.trim());
      selectVoice(created.id);
      setName('');
      setNotice('The designed voice is rendering its reusable reference.');
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not design the voice.');
    } finally {
      setBusy(false);
    }
  };

  const cancelCurrentDesign = async () => {
    const current = library.voices.find((voice) => hasActiveJob(voice));
    if (!current || cancelBusy) return;
    setCancelBusy(true);
    setError('');
    try {
      if (current.mode === 'designed') await cancelDesignVoice(current.id);
      else await cancelTrainingVoice(current.id);
      setNotice(`${current.name} creation cancelled.`);
      await refresh();
      announceVoiceLibraryChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not cancel the voice design.');
    } finally {
      setCancelBusy(false);
    }
  };

  const removeSelected = async () => {
    if (!selected || selected.protected) return;
    if (!window.confirm(`Delete the saved voice "${selected.name}"?`)) return;
    setError('');
    try {
      await deleteVoice(selected.id);
      await refresh();
      announceVoiceLibraryChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not delete the voice.');
    }
  };

  const reuseSamples = async () => {
    if (!selected || busy || working) return;
    setBusy(true);
    setError('');
    try {
      const created = await cloneSavedSamples(selected.id);
      setSelectedId(created.id);
      localStorage.setItem(SELECTED_VOICE_KEY, created.id);
      setNotice('Cloning from your saved recordings. No new recording needed.');
      await refresh();
      announceVoiceLibraryChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not reuse samples.');
    } finally {
      setBusy(false);
    }
  };

  const testVoice = async () => {
    if (!selected?.ready || !previewText.trim() || previewBusy) return;
    setPreviewBusy(true);
    setPreviewFile(null);
    setError('');
    setNotice('Generating preview...');
    try {
      const engine = await window.cuetwin?.ensureVoiceEngine(selected.id);
      if (!engine?.ok) throw new Error(engine?.error || 'Could not start the selected voice.');
      const { job } = await startGeneration({
        text: previewText.trim(),
        ...VOICE_DEFAULTS,
        voice: selected.id,
        language: previewLanguage,
        // A design preview is judged by ear on the spot, so it takes the
        // cheapest path: one take, one re-roll per sentence.
        candidates: 1,
        chunkRetries: 1,
      });
      const result = await waitForJob(job, (state) => {
        if (state.chunks_total) setNotice(`Generating preview - ${state.chunks_done}/${state.chunks_total}`);
      });
      if (!result.file) throw new Error('Preview finished without audio.');
      setPreviewFile(result.file);
      setNotice('Preview ready.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Preview failed.');
    } finally {
      setPreviewBusy(false);
      try {
        // The studio is the one place the paused design job is the work in
        // hand, so it is the one caller that asks for the GPU back.
        const handoff = await window.cuetwin?.finishVoiceGeneration?.(true);
        if (handoff?.resumed) {
          await refresh();
        }
      } catch {
        // The preview is already complete; a later studio refresh can retry the design warmup.
      }
    }
  };

  const recordedSeconds = totalSampleSeconds(files);
  const scriptPrompt = PRO_CLONE_SCRIPTS[nextScriptIndex(files.length)] || PRO_CLONE_SCRIPTS[0];
  const enoughForTrain = recordedSeconds >= PRO_CLONE_MIN_SECONDS || files.length >= 20;
  const renderDropZone = (guided = false) => (
    <>
      <VoiceSampleRecorder
        disabled={busy}
        onSample={(sample) => mergeFiles([sample])}
        onBusyChange={setRecordingBusy}
        prompt={guided ? scriptPrompt : undefined}
        minSeconds={guided ? PRO_CLONE_SAMPLE_MIN_SECONDS : 0}
      />
      <div
        className={`voice-drop-zone${dragging ? ' dragging' : ''}`}
        onDragEnter={(event) => { event.preventDefault(); setDragging(true); }}
        onDragOver={(event) => event.preventDefault()}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node)) setDragging(false);
        }}
        onDrop={dropFiles}
      >
 <div className="voice-drop-icon" aria-hidden></div>
        <strong>Drop audio or video recordings here</strong>
        <span>WAV, MP3, M4A, FLAC, MP4 and more</span>
        <button className="btn" type="button" disabled={busy} onClick={pickFiles}>Choose files</button>
      </div>
      {!!files.length && (
        <div className="voice-file-list">
          <strong>{files.length} {files.length === 1 ? 'sample' : 'samples'} ready</strong>
          {files.map((file) => (
            <div className="voice-file-row" key={file.path}>
              <button type="button" className="voice-file-remove" disabled={busy} aria-label={`Remove ${file.name}`} onClick={() => setFiles((all) => all.filter((item) => item.path !== file.path))}>x</button>
 <span className="voice-file-icon"></span>
              <div className="voice-file-body">
                <div className="voice-file-name">
                  <span title={file.path}>{file.name}</span>
                  {file.seconds !== undefined && <small>{file.seconds.toFixed(1)}s</small>}
                </div>
                {file.url && <VoicePreview src={file.url} variant="studio" compact />}
              </div>
            </div>
          ))}
        </div>
      )}
    </>
  );

  const working = library.voices.find(hasActiveJob);
  const workingPaused = working?.training?.status === 'paused';
  const designRuntimeStatus = runtime?.status || 'warming';

  return (
    <div className="voice-studio-shell">
      <header className="voice-studio-topbar">
        <div className="voice-studio-brand">
          <div className="brand-mark" aria-hidden />
          <div><strong>CueTwin</strong><span>Voice Design Studio</span></div>
        </div>
        <nav className="studio-workspace-tabs" aria-label="Studios">
          <button type="button" className="active">Voice Studio</button>
          <button type="button" disabled={busy || recordingBusy} onClick={onOpenStyleStudio}>Style Studio</button>
        </nav>
        <NoticeTray />
        <div className="voice-studio-top-actions">
          <span className="local-badge"><i /> 100% local</span>
          {/* Voice setup installs the local voice runtime, so it belongs with
              the voices rather than on the editor's top bar. */}
          <LicenseButton />
          <button className="btn" type="button" disabled={busy || recordingBusy} onClick={onBack}>Back to editor</button>
        </div>
      </header>
      <StudioAiStatus onShowChat={onBack} />

      <div className="voice-studio-layout">
        <aside className="voice-library-sidebar">
          <div className="voice-library-title">
            <div><span>Voice library</span><strong>{libraryLoaded ? `${library.voices.filter((voice) => voice.ready).length} saved` : 'Loading...'}</strong></div>
 <button type="button" disabled={busy || recordingBusy} title="Create a voice" onClick={() => setMode('instant')}></button>
          </div>
          <div className="voice-library-list">
            {library.voices.map((voice) => (
              <button
                type="button"
                key={voice.id}
                disabled={busy || recordingBusy}
                className={`voice-library-card${voice.id === selected?.id ? ' active' : ''}`}
                onClick={() => { selectVoice(voice.id); setMode('library'); }}
              >
                <span className={`voice-avatar ${voice.mode || 'trained'}`}>
                  {voice.name.slice(0, 1).toUpperCase()}
                </span>
                <span className="voice-card-copy">
                  <strong>{voice.name}</strong>
                  <small>{hasActiveJob(voice) ? jobLabel(voice) : voiceKind(voice)}</small>
                  {hasActiveJob(voice) && (
                    <i className="voice-mini-progress"><b style={{ width: `${voice.training?.pct || 6}%` }} /></i>
                  )}
                </span>
                <span className={`voice-ready-dot ${voice.ready ? 'ready' : voice.training?.status || 'waiting'}`} />
              </button>
            ))}
          </div>
          <div className="voice-library-foot">
            <span>Private by design</span>
            <small>Recordings and models stay on this PC.</small>
          </div>
        </aside>

        <main className="voice-studio-main">
          <section className="voice-studio-hero">
            <div>
              <span className="studio-eyebrow">Create - train - reuse</span>
              <h1>Build voices that stay yours.</h1>
              <p>Instant voice cloning is free. Professional cloning requires a Creator license. Record only your own voice or a speaker who has given permission.</p>
            </div>
            <div className="studio-hero-orb" aria-hidden><span>VOICE</span><i /></div>
          </section>

          <nav className="studio-method-tabs" aria-label="Voice studio sections">
            {([
              ['library', 'My voice'],
              ['instant', 'Instant clone'],
              ['train', 'Professional clone · Creator'],
              ['design', 'Prompt design'],
            ] as Array<[StudioMode, string]>).map(([id, label]) => (
              <button key={id} type="button" disabled={busy || recordingBusy} className={mode === id ? 'active' : ''} onClick={() => {
                setMode(id);
                setError('');
                setNotice('');
                if (id === 'design') {
                  void window.cuetwin?.releaseVoiceModels?.();
                  void warmDesignRuntime().then(setRuntime).catch(() => undefined);
                } else {
                  void window.cuetwin?.ensureVoiceEngine(selectedId || 'sameek');
                }
              }}>
                {label}
              </button>
            ))}
          </nav>

          <div className="voice-studio-content">
            {working && (
              <div className="studio-progress-banner">
                <span className={`studio-spinner${workingPaused ? ' paused' : ''}`} />
                <div><strong>{working.name} - {jobLabel(working)}</strong><small>{workingPaused ? 'Audio generation has the GPU. Switch back to Prompt design to resume it.' : working.training?.detail || 'Running locally in the background'}</small></div>
                <div className="studio-progress-track"><i style={{ width: `${working.training?.pct || 5}%` }} /></div>
                <button className="btn danger" type="button" disabled={cancelBusy} onClick={cancelCurrentDesign}>{cancelBusy ? 'Cancelling...' : 'Cancel creation'}</button>
              </div>
            )}

            {mode === 'library' && selected && (
              <div className="studio-grid library-view">
                <section className="studio-card voice-profile-card">
                  <div className="voice-profile-head">
                    <span className={`voice-profile-avatar ${selected.mode || 'trained'}`}>{selected.name.slice(0, 1).toUpperCase()}</span>
                    <div><span>{voiceKind(selected)}</span><h2>{selected.name}</h2><p>{selected.description || 'Saved local voice preset'}</p></div>
                    <span className={`profile-status ${selected.ready ? 'ready' : ''}`}>{selected.ready ? 'Ready' : selected.training?.status === 'error' || selected.status === 'failed' ? 'Failed' : stageLabel(selected.training?.stage) || selected.status}</span>
                  </div>
                  <div className="voice-profile-meta">
                    <div><span>Engine</span><strong>{selected.engine === 'chatterbox' ? 'Chatterbox multilingual' : selected.engine === 'qwen3' ? 'Qwen3-TTS clone' : selected.engine === 'gptsovits' ? 'GPT-SoVITS' : 'F5 Local'}</strong></div>
                    <div><span>Storage</span><strong>On this PC</strong></div>
                    <div><span>Preset</span><strong>{voiceKind(selected)}</strong></div>
                  </div>
                  {selected.ready && (
                    <div className="voice-source-block">
                      <span>{selected.quality?.status === 'passed' ? 'Generated validation sample' : 'Source recording'}</span>
                      <VoicePreview src={voiceReferenceUrl(selected.id, selected.quality?.status === 'passed')} variant="studio" />
                    </div>
                  )}
                  {selected.quality?.summary && <p className="voice-quality-summary">{selected.quality.summary}</p>}
                  {selected.error && <p role="alert">{selected.error}</p>}
                  <div className="voice-profile-actions">
                    {!selected.preset && !selected.protected && <button className="btn" type="button" disabled={busy || !!working} onClick={reuseSamples}>Clone saved samples</button>}
                    {!selected.protected && <button className="btn ghost danger" type="button" onClick={removeSelected}>Delete voice</button>}
                  </div>
                </section>

                <section className="studio-card voice-test-card">
                  <div className="studio-card-heading"><div><span>Test bench</span><h2>Hear {selected.name}</h2></div><span className="local-chip">LOCAL</span></div>
                  <textarea spellCheck={true} value={previewText} onChange={(event) => { setPreviewText(event.target.value); setPreviewFile(null); }} rows={5} placeholder="Type a test line..." />
                  <StudioSelect
                    label="Output language"
                    value={previewLanguage}
                    onChange={setPreviewLanguage}
                    options={languageOptions(selected.engine)}
                  />
                  {previewFile && <VoicePreview src={audioUrl(previewFile)} variant="studio" />}
                  <button className="btn primary studio-wide-button" type="button" disabled={!selected.ready || previewBusy || !previewText.trim()} onClick={testVoice}>
                    {previewBusy ? 'Generating...' : 'Generate preview'}
                  </button>
                </section>
              </div>
            )}

            {mode === 'instant' && (
              <section className="studio-card create-voice-card">
                <div className="studio-card-heading"><div><span>Reference samples</span><h2>Instant voice clone</h2><p>Reuse saved recordings or record samples once. The studio detects the language and creates a reference clone from a clear 3-22 second passage. No long training recording required.</p></div><span className="method-time">Local - Multilingual</span></div>
                <p>Language is detected from your samples. Hindi, Arabic and other supported languages use the local multilingual model. Available output languages appear in the saved voice's language selector. Auto uses the sample language for multilingual voices.</p>
                <div className="studio-form-row"><label>Preset name<input value={name} onChange={(event) => setName(event.target.value)} placeholder="e.g. Documentary narrator" /></label></div>
                {renderDropZone()}
                <button className="btn primary studio-submit" type="button" disabled={busy || recordingBusy || !name.trim() || !files.length} onClick={() => submitFiles('instant')}>
                  {busy ? 'Preparing...' : 'Create instant preset'}
                </button>
              </section>
            )}

            {mode === 'train' && (
              <section className="studio-card create-voice-card">
                <div className="studio-card-heading"><div><span>Voice training</span><h2>{improvingSameek ? `Improve ${selected?.name || 'voice'}` : 'Professional voice clone'}</h2><p>{improvingSameek ? `The current voice uses ${selected.qwen_training?.clips || 'saved'} curated clips. ${selected.pending_recordings || 0} more original mic recordings are queued for screening. A passing candidate updates this same voice; the current version stays ready during training.` : 'Guided capture, multilingual local adapter training, and reference-conditioned candidate testing. Ready only after unseen-phrase identity, wording, pacing, and audio checks pass.'}</p></div><span className="method-time">Local - 10 languages</span></div>
                <div className="training-pipeline" aria-label="Training pipeline"><span>Guided capture</span><i /><span>Train adapter</span><i /><span>Compare</span><i /><span>Gate</span><i /><span>Ready</span></div>
                {!improvingSameek && <ol className="pro-clone-steps">
                  <li>Quiet room, same mic you will use for narration</li>
                  <li>Read each prompted line (aim for ~{PRO_CLONE_TARGET_MINUTES} minutes total)</li>
                  <li>Start training - only a passing gate publishes the voice</li>
                </ol>}
                {!improvingSameek && <div className="studio-form-row"><label>Voice name<input value={name} onChange={(event) => setName(event.target.value)} placeholder="e.g. My Studio Voice" /></label></div>}
                {!improvingSameek && <div className="pro-clone-meter" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(captureProgress(recordedSeconds))} aria-label="Recorded speech toward professional clone">
                  <div className="pro-clone-meter-bar"><i style={{ width: `${captureProgress(recordedSeconds)}%` }} /></div>
                  <span>{formatMinutes(recordedSeconds)} / {PRO_CLONE_TARGET_MINUTES}:00 recorded - {files.length} {files.length === 1 ? 'sample' : 'samples'}</span>
                </div>}
                {renderDropZone(!improvingSameek)}
                {!improvingSameek && <div className="studio-tip"><strong>Why this length</strong><span>After screening and holding out test phrases, the trainer needs about ten minutes of clear speech. Short Instant clone is for a quick reference; Professional clone trains an adapter for natural delivery.</span></div>}
                <button className="btn primary studio-submit" type="button" disabled={busy || recordingBusy || (!improvingSameek && (!name.trim() || !enoughForTrain || !files.length))} onClick={() => submitFiles('train')}>
                  {busy ? 'Starting...' : improvingSameek ? 'Train with all saved originals' : enoughForTrain ? 'Start professional clone' : `Need ~${formatMinutes(Math.max(0, PRO_CLONE_MIN_SECONDS - recordedSeconds))} more speech`}
                </button>
                {!improvingSameek && !enoughForTrain && files.length > 0 && (
                  <button className="btn ghost studio-submit" type="button" disabled={busy || recordingBusy || !name.trim()} onClick={() => {
                    if (window.confirm('Start with less than ten minutes? Screening may fail and the voice will stay unavailable until you add more clear speech.')) void submitFiles('train');
                  }}>
                    Start anyway (may fail the quality gate)
                  </button>
                )}
              </section>
            )}

            {mode === 'design' && (
              <section className="studio-card create-voice-card design-card">
                <div className="studio-card-heading"><div><span>Text to character</span><h2>Design a voice from a prompt</h2><p>Describe age, range, accent, texture, pace and emotion. Qwen3-TTS creates the voice locally, then saves it as a preset.</p></div><span className="qwen-chip">QWEN3-TTS</span></div>
                {designRuntimeStatus !== 'ready' ? (
                  <div className="design-runtime-card">
                    <div className="runtime-graphic" aria-hidden>Q3</div>
                    <div><h3>{designRuntimeStatus === 'installing' ? 'Installing local voice design' : designRuntimeStatus === 'warming' ? 'Preloading local voice design' : designRuntimeStatus === 'error' ? 'Local voice design needs attention' : 'One-time local model setup'}</h3><p>{designRuntimeStatus === 'installing' || designRuntimeStatus === 'warming' ? runtime?.detail || 'Preparing the local model in the background.' : designRuntimeStatus === 'error' ? runtime?.error || 'The local worker did not become ready.' : 'Downloads the free open-source 4.5 GB model once. After that, prompt voice design runs fully offline.'}</p></div>
                    {designRuntimeStatus === 'installing' || designRuntimeStatus === 'warming' ? (
                      <div className="runtime-progress"><i style={{ width: `${runtime?.pct || (designRuntimeStatus === 'warming' ? 15 : 5)}%` }} /><span>{runtime?.stage || (designRuntimeStatus === 'warming' ? 'Preloading' : 'Installing')}</span></div>
                    ) : designRuntimeStatus === 'error' && runtime?.installed && runtime?.model_ready ? (
                      <button className="btn primary" type="button" onClick={warmDesigner}>Retry local preload</button>
                    ) : (
                      <button className="btn primary" type="button" onClick={installDesigner}>Install free local model</button>
                    )}
                  </div>
                ) : (
                  <>
                    <div className="studio-form-row"><label>Voice name<input value={name} onChange={(event) => setName(event.target.value)} placeholder="e.g. Atlas Noir" /></label></div>
                    <label className="studio-field">Voice description<textarea spellCheck={true} value={designPrompt} onChange={(event) => setDesignPrompt(event.target.value)} rows={5} placeholder="Describe the voice in detail..." /></label>
                    <div className="prompt-hints"><span>Try:</span><button type="button" onClick={() => setDesignPrompt('A seasoned female sci-fi commander, late forties, rich contralto, precise British English, calm under pressure, restrained warmth, intimate studio recording.')}>Cinematic</button><button type="button" onClick={() => setDesignPrompt('An upbeat young male creator, clear Indian English, bright tenor, quick conversational rhythm, friendly smile in the voice, crisp close-mic sound.')}>Creator</button><button type="button" onClick={() => setDesignPrompt('A mysterious ageless storyteller, androgynous low register, slow deliberate cadence, smoky texture, subtle wonder, clean dark-fantasy narration.')}>Fantasy</button></div>
                    <label className="studio-field">Reference line<textarea spellCheck={true} value={designSample} onChange={(event) => setDesignSample(event.target.value)} rows={3} /></label>
                    <button className="btn primary studio-submit" type="button" disabled={busy || !name.trim() || designPrompt.trim().length < 12 || !designSample.trim()} onClick={submitDesign}>
                      {busy ? 'Designing...' : 'Design and save voice'}
                    </button>
                  </>
                )}
              </section>
            )}

            {(notice || error) && <div className={`studio-notice${error ? ' error' : ''}`}>{error || notice}</div>}
          </div>
        </main>
      </div>
    </div>
  );
};
