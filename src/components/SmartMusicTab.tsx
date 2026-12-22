import React, { useEffect, useRef, useState } from 'react';
import { v4 as uuid } from 'uuid';
import { useShallow } from 'zustand/react/shallow';
import { useProjectStore } from '../store/projectStore';
import { openProjectPath } from '../media/voiceLibrary';
import { musicTimeline, musicTimelineKey, insertSmartMusic } from '../media/smartMusic';
import type { MusicPlan, MusicTimelineInput, SmartMusicResult, SmartMusicStatus } from '../types';
import { toast } from '../ui/toast';

const MUSIC_DIRECTIONS = {
  melodic: 'Choose a melodic instrumental style suited to the video. A memorable lead theme, moving harmony, natural phrasing and developing arrangement. Clear, balanced instruments.',
  cinematic: 'Melodic cinematic score: expressive piano or strings carry a memorable theme, with graceful chord changes, an answering phrase and a gentle emotional build.',
  acoustic: 'Melodic acoustic score: fingerpicked guitar and piano, warm bass, light percussion, an expressive lead melody, changing chords and a fresh answering phrase.',
  ambient: 'Ambient instrumental score: spacious evolving harmony, soft textures and restrained melodic fragments, with subtle changes in instrumentation.',
};

export function SmartMusicTab() {
  const state = useProjectStore(useShallow((s) => ({
    clips: s.clips, selectedClipIds: s.selectedClipIds,
    settings: s.settings, activeSequenceId: s.activeSequenceId,
  })));
  const [status, setStatus] = useState<SmartMusicStatus | null>(null);
  const [scope, setScope] = useState('timeline');
  const [start, setStart] = useState('0');
  const [end, setEnd] = useState('30');
  const [direction, setDirection] = useState('');
  const [style, setStyle] = useState<keyof typeof MUSIC_DIRECTIONS>('melodic');
  const creativeDirection = `${MUSIC_DIRECTIONS[style]} ${direction}`;
  const [duck, setDuck] = useState(true);
  const [useVideo, setUseVideo] = useState(true);
  const [phase, setPhase] = useState<'idle' | 'starting' | 'analyzing' | 'generating'>('idle');
  const [progress, setProgress] = useState('');
  const [error, setError] = useState('');
  const [plan, setPlan] = useState<MusicPlan | null>(null);
  const [result, setResult] = useState<SmartMusicResult | null>(null);
  const [added, setAdded] = useState(false);
  const job = useRef('');
  const target = useRef<{ projectPath: string; sequenceId: string; timeline: MusicTimelineInput; key: string; direction: string } | null>(null);
  const mounted = useRef(true);
  const busy = phase !== 'idle';
  const provider = status?.config.provider || 'local';
  const musicReady = provider === 'elevenlabs' ? !!status?.elevenLabsReady : !!status?.musicReady;
  const refresh = async (): Promise<SmartMusicStatus | null> => {
    try {
      if (!window.cuetwin?.musicStatus) throw new Error('Install the Smart BGM app update to enable the local music bridge.');
      const next = await window.cuetwin.musicStatus();
      if (mounted.current) { setStatus(next); if (!next.ok) setError(next.error || 'Could not read the music engine status.'); }
      return next;
    } catch (e) { if (mounted.current) setError(e instanceof Error ? e.message : String(e)); return null; }
  };
  useEffect(() => {
    mounted.current = true; void refresh();
    const unsubscribe = window.cuetwin?.onMusicProgress?.(event => {
      if (event.jobId === job.current || (!event.jobId && !job.current)) setProgress(event.message);
    });
    return () => { mounted.current = false; unsubscribe?.(); if (job.current) void window.cuetwin?.cancelMusic?.(job.current); };
  }, []);
  const selected = state.clips.filter(c => state.selectedClipIds.includes(c.id));
  const pictureEnd = state.clips.filter(c => ['video', 'image', 'compound'].includes(c.kind)).reduce((m, c) => Math.max(m, c.startFrame + c.durationFrames), 0);
  const range = scope === 'selection' && selected.length
    ? [Math.min(...selected.map(c => c.startFrame)), Math.max(...selected.map(c => c.startFrame + c.durationFrames))]
    : scope === 'custom' ? [Math.round(Number(start) * state.settings.fps), Math.round(Number(end) * state.settings.fps)] : [0, pictureEnd];
  const clock = (frame: number) => `${(frame / state.settings.fps).toFixed(1)}s`;
  const clear = () => { setPlan(null); setResult(null); setAdded(false); target.current = null; };
  const checkTarget = () => {
    const owned = target.current;
    const live = useProjectStore.getState();
    if (!owned || owned.projectPath !== openProjectPath() || owned.sequenceId !== live.activeSequenceId || owned.direction !== creativeDirection || owned.key !== musicTimelineKey(musicTimeline(owned.timeline.startFrame / owned.timeline.fps, owned.timeline.endFrame / owned.timeline.fps)) || range[0] !== owned.timeline.startFrame || range[1] !== owned.timeline.endFrame) {
      throw new Error('Timeline, range, or direction changed. Analyse it again.');
    }
    return owned;
  };
  /** Is the plan we hold still the one this timeline and range would produce? */
  const planIsFresh = () => {
    if (!plan) return false;
    try { checkTarget(); return true; } catch { return false; }
  };
  /** Reads the video and returns a plan. Throws with the reason if it cannot. */
  const runAnalyze = async (id: string): Promise<MusicPlan> => {
    setPhase('analyzing'); setProgress('Watching the video...');
    if (scope === 'selection' && !selected.length) throw new Error('Select timeline clips first.');
    const timeline = musicTimeline(range[0] / state.settings.fps, range[1] / state.settings.fps);
    const owned = { timeline, key: musicTimelineKey(timeline), sequenceId: state.activeSequenceId, projectPath: openProjectPath(), direction: creativeDirection };
    if (!useVideo) {
      const cues = [];
      for (let frame = timeline.startFrame; frame < timeline.endFrame; frame += timeline.fps * 120) {
        cues.push({ startFrame: frame, endFrame: Math.min(timeline.endFrame, frame + timeline.fps * 120), prompt: creativeDirection, mood: style, reason: 'Based on your musical direction.', energy: 0.4 });
      }
      const next: MusicPlan = { title: 'Smart BGM', summary: 'Composed from your musical direction. Video analysis was disabled.', prompt: creativeDirection, bpm: 90, keyScale: 'C Major', fps: timeline.fps, startFrame: timeline.startFrame, endFrame: timeline.endFrame, cues };
      target.current = owned;
      if (mounted.current) setPlan(next);
      return next;
    }
    if (!status?.visionReady) throw new Error('Video reader is unavailable. Uncheck Match music to video to compose from musical direction.');
    const response = await window.cuetwin?.analyzeMusic?.({ ...timeline, jobId: id, direction: creativeDirection });
    if (!response?.ok || !response.plan) throw new Error(response?.error || 'Music analysis failed.');
    target.current = owned;
    if (mounted.current) { setPlan(response.plan); setProgress(`Read ${response.plan.sampledFrames || 0} video frames. Composing...`); }
    return response.plan;
  };
  /**
   * One button does the whole job: bring the engine up, watch the video if the
   * plan is missing or stale, then compose. Analysing was never a separate
   * decision - it is just the first half of making music from a video.
   */
  const compose = async () => {
    setError(''); setResult(null); setAdded(false);
    const id = uuid(); job.current = id;
    try {
      let engine = await refresh();
      if (provider === 'elevenlabs' && !engine?.elevenLabsReady) throw new Error(engine?.elevenLabsError || 'Connect ElevenLabs in Settings first.');
      if (provider === 'local' && !engine?.musicReady) {
        if (!engine?.runtimeReady) {
          throw new Error(engine?.musicError || 'Press "Locate music engine" and pick your installed ACE-Step 1.5 folder.');
        }
        setPhase('starting'); setProgress('Starting the local music engine...');
        const started = await window.cuetwin?.startMusicEngine();
        if (!started?.ok) throw new Error(started?.error || 'Could not start the music engine.');
        engine = await refresh();
        if (!engine?.musicReady) throw new Error(engine?.musicError || 'The music engine did not finish starting.');
      }
      const ready = planIsFresh() && plan ? plan : await runAnalyze(id);
      if (!mounted.current) return;
      const owned = checkTarget();
      setPhase('generating'); setProgress(provider === 'elevenlabs' ? 'Composing with ElevenLabs...' : 'Composing on this PC...');
      const response = await window.cuetwin?.generateMusic?.({ jobId: id, timeline: owned.timeline, plan: ready, projectPath: owned.projectPath, duckNarration: duck, provider });
      if (!mounted.current) return;
      if (!response?.ok || !response.path || !response.url || !response.generation || !response.durationFrames) throw new Error(response?.error || 'Music generation failed.');
      setResult(response as SmartMusicResult); setAdded(false); setProgress('Music ready. Listen, then add it to the timeline.');
    } catch (e) { if (mounted.current) setError(e instanceof Error ? e.message : String(e)); }
    finally { job.current = ''; if (mounted.current) setPhase('idle'); }
  };
  const startEngine = async () => {
    setPhase('starting'); setError(''); setProgress('Loading local music models...');
    try { const response = await window.cuetwin?.startMusicEngine(); if (!response?.ok) throw new Error(response?.error || 'Could not start music engine.'); await refresh(); setProgress('Music engine ready.'); }
    catch (e) { if (mounted.current) setError(e instanceof Error ? e.message : String(e)); }
    finally { if (mounted.current) setPhase('idle'); }
  };
  return <div className="smart-music-tab">
    <div><h3>Smart AI BGM</h3><p>Compose music from your video or musical direction.</p></div>
    <label>Music provider<select aria-label="Music provider" disabled={busy} value={provider} onChange={async event => { const response = await window.cuetwin?.configureMusic({ provider: event.target.value as 'local' | 'elevenlabs' }); if (response?.error) setError(response.error); clear(); await refresh(); }}><option value="local">Local ACE-Step (offline)</option><option value="elevenlabs">ElevenLabs Music (online)</option></select></label>
    <div className="smart-music-status"><span data-ready={!!status?.visionReady}>Video reader {status?.visionReady ? 'ready' : 'offline'}</span><span data-ready={musicReady}>Music engine {musicReady ? 'ready' : 'offline'}</span></div>
    {provider === 'elevenlabs' && <><p>Uses your ElevenLabs key from Settings and account credits. The music prompt is sent to ElevenLabs.</p><label>ElevenLabs music model<select disabled={busy} value={status?.config.elevenLabsModel || 'music_v2_5'} onChange={async event => { const response = await window.cuetwin?.configureMusic({ elevenLabsModel: event.target.value as 'music_v1' | 'music_v2' | 'music_v2_5' }); if (response?.error) setError(response.error); await refresh(); }}><option value="music_v2_5">Music v2.5</option><option value="music_v2">Music v2</option><option value="music_v1">Music v1</option></select></label>{status?.elevenLabsError && <p className="smart-music-help">{status.elevenLabsError}</p>}<button disabled={busy} onClick={() => void refresh()}>Refresh</button></>}
    {provider === 'local' && <>
    {status && <p>{/turbo/.test(status.config.musicModel) ? 'Turbo draft' : 'Detailed SFT score'} - {status.config.musicModel}</p>}
    <div className="smart-music-actions">
      <button disabled={busy} onClick={() => void refresh()}>Refresh</button>
      <button disabled={busy} onClick={async () => { const response = await window.cuetwin?.chooseMusicRuntime(); if (response?.error) setError(response.error); await refresh(); }}>Locate music engine</button>
      {!status?.musicReady && <button disabled={busy || !status?.runtimeReady} onClick={() => void startEngine()}>Start engine</button>}
      {status?.engineRunning && <button disabled={busy} onClick={async () => { await window.cuetwin?.stopMusicEngine(); await refresh(); }}>Release music GPU</button>}
    </div>
    {(status?.musicError || status?.engineError) && <p className="smart-music-help">{status.engineError || status.musicError}</p>}
    <details><summary>Local engine settings</summary>
      <label>Music device<select disabled={busy} value={status?.config.device || 'auto'} onChange={async event => { const response = await window.cuetwin?.configureMusic({ device: event.target.value as 'auto' | 'cpu' | 'cuda' }); if (response?.error) setError(response.error); await refresh(); }}><option value="auto">Auto</option><option value="cuda">NVIDIA GPU</option><option value="cpu">CPU</option></select></label>
      <p>CPU mode works while your GPU is busy, with slower generation. Restart the music engine after changing its device.</p>
      <label>Video model<input disabled={busy} key={status?.config.visionModel} defaultValue={status?.config.visionModel || 'qwen3.5:4b'} onBlur={async event => { await window.cuetwin?.configureMusic({ visionModel: event.target.value }); clear(); await refresh(); }} /></label>
      <label>Music model<select disabled={busy} value={status?.config.musicModel || 'acestep-v15-turbo'} onChange={async event => { const response = await window.cuetwin?.configureMusic({ musicModel: event.target.value }); if (response?.error) setError(response.error); await refresh(); }}>
        {[...new Set(['acestep-v15-turbo', 'acestep-v15-sft', 'acestep-v15-xl-turbo', 'acestep-v15-xl-sft', ...(status?.models.map(m => m.name) || [])])].map(model => <option key={model} value={model}>{model}</option>)}
      </select></label>
      <p>Turbo for fast drafts. SFT or XL for final quality. Download models once before offline use. Changing the model requires restarting the music engine.</p>
    </details>
    </>}
    <label className="smart-music-check"><input type="checkbox" checked={useVideo} disabled={busy} onChange={event => { setUseVideo(event.target.checked); clear(); }} />Match music to video</label>
    {!useVideo && <p>Compose from musical direction. No local video reader is required.</p>}
    {useVideo && status?.visionError && <p className="smart-music-help">{status.visionError}</p>}
    <label>Timeline range<select value={scope} disabled={busy} onChange={event => { setScope(event.target.value); clear(); }}><option value="timeline">Whole video timeline</option><option value="selection">Selected clips</option><option value="custom">Custom range</option></select></label>
    {scope === 'custom' && <div className="smart-music-range"><label>Start (seconds)<input type="number" min="0" value={start} disabled={busy} onChange={event => { setStart(event.target.value); clear(); }} /></label><label>End (seconds)<input type="number" min="0" value={end} disabled={busy} onChange={event => { setEnd(event.target.value); clear(); }} /></label></div>}
    <p>{clock(range[0])} - {clock(range[1])} - {((range[1] - range[0]) / state.settings.fps).toFixed(1)} seconds</p>
    <label>Musical direction<select value={style} disabled={busy} onChange={event => { setStyle(event.target.value as keyof typeof MUSIC_DIRECTIONS); clear(); }}><option value="melodic">Melodic - match the video</option><option value="cinematic">Cinematic melody</option><option value="acoustic">Warm acoustic melody</option><option value="ambient">Ambient atmosphere</option></select></label>
    <label>Creative direction (optional)<textarea spellCheck={true} value={direction} disabled={busy} placeholder="e.g. lyrical piano theme, acoustic guitar, hopeful reveal" onChange={event => { setDirection(event.target.value); clear(); }} rows={3} /></label>
    <label className="smart-music-check"><input type="checkbox" checked={duck} disabled={busy} onChange={event => setDuck(event.target.checked)} />Lower music under narration</label>
    {/* One button: it starts the engine, watches the video and composes. */}
    <div className="smart-music-actions"><button className="primary" disabled={busy || !(range[1] > range[0])} onClick={() => void compose()}>{result ? 'Generate another take' : 'Generate music'}</button>{busy && phase !== 'starting' && <button onClick={() => void window.cuetwin?.cancelMusic(job.current)}>Cancel</button>}</div>
    {!busy && provider === 'local' && !status?.musicReady && status?.runtimeReady && <p className="smart-music-help">The music engine starts when you press Generate music.</p>}
    {!busy && provider === 'local' && status?.config.device === 'cpu' && <p className="smart-music-help">Composing on the CPU, which takes several minutes per cue. Switch the music device to NVIDIA GPU below when the card is free.</p>}
    {progress && <p role="status" aria-live="polite">{progress}</p>}
    {error && <p className="smart-music-error" role="alert">{error}</p>}
    {plan && <div className="smart-music-plan"><h4>{plan.title}</h4><p>{plan.summary}</p><p>{plan.bpm} BPM - {plan.keyScale} - {plan.cues.length} cues</p><label>Music prompt<textarea spellCheck={true} value={plan.prompt} disabled={busy} onChange={event => setPlan({ ...plan, prompt: event.target.value })} rows={4} /></label><ol>{plan.cues.map((cue, i) => <li key={i}><strong>{clock(cue.startFrame)} - {clock(cue.endFrame)} - {cue.mood}</strong><p>{cue.reason}</p></li>)}</ol></div>}
    {result && <div className="smart-music-result"><audio key={result.url} controls src={result.url} /><button disabled={busy || added} onClick={() => { try { const owned = checkTarget(); insertSmartMusic(result, owned.projectPath, owned.sequenceId); setAdded(true); toast('Smart BGM added to the timeline.'); } catch (e) { setError(e instanceof Error ? e.message : String(e)); } }}>{added ? 'Added to timeline' : 'Add to timeline'}</button><button onClick={() => void window.cuetwin?.revealProject(result.path)}>Show music file</button></div>}
  </div>;
}
