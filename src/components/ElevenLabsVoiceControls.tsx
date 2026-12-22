import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { StableSelect } from './StableSelect';
import { elevenLabsAccountWarning, elevenLabsVoiceWarning, type ElevenLabsCatalog, type ElevenLabsPrefs, type ElevenLabsUsage } from '../media/elevenLabs';

type VoiceGroup = 'preset' | 'mine' | 'library';

interface Props {
  catalog: ElevenLabsCatalog | null;
  usage: ElevenLabsUsage | null;
  prefs: ElevenLabsPrefs;
  onChange: (next: ElevenLabsPrefs) => void;
  loading: boolean;
  error: string;
  onRefresh: () => void;
  textLength: number;
  lastCost: number | null;
  lastRequestId: string | null;
}

const fmt = (value: number | null | undefined) => value == null ? '—' : value.toLocaleString(undefined, { maximumFractionDigits: 3 });

export const ElevenLabsVoiceControls: React.FC<Props> = ({
  catalog, usage, prefs, onChange, loading, error, onRefresh, textLength, lastCost, lastRequestId,
}) => {
  const [group, setGroup] = useState<VoiceGroup>('preset');
  const [search, setSearch] = useState('');
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerPosition, setPickerPosition] = useState<{ top?: number; bottom?: number; left: number; width: number; maxHeight: number } | null>(null);
  const pickerId = useId();
  const pickerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const voices = catalog?.voices || [];
  const selectedVoice = voices.find((voice) => voice.id === prefs.voiceId);
  const voiceWarning = catalog && prefs.voiceId ? elevenLabsVoiceWarning(selectedVoice, prefs) : '';
  const models = catalog?.models || [];
  const model = models.find((item) => item.id === prefs.modelId);
  const options = useMemo(() => voices.filter((voice) => {
    return voice.group === group && `${voice.name} ${voice.description} ${Object.values(voice.labels || {}).join(' ')}`.toLowerCase().includes(search.toLowerCase());
  }), [voices, group, search]);
  const update = (patch: Partial<ElevenLabsPrefs>) => onChange({ ...prefs, ...patch });
  const updateSetting = (patch: Partial<ElevenLabsPrefs['voiceSettings']>) =>
    update({ voiceSettings: { ...prefs.voiceSettings, ...patch } });
  const selectVoice = (id: string) => {
    const voice = voices.find((item) => item.id === id);
    const settings = voice?.settings;
    onChange({
      ...prefs, voiceId: id,
      voiceSettings: settings ? {
        stability: settings.stability ?? 0.5,
        similarityBoost: settings.similarity_boost ?? 0.75,
        style: settings.style ?? 0,
        speakerBoost: settings.use_speaker_boost ?? true,
        speed: settings.speed ?? 1,
      } : prefs.voiceSettings,
    });
    setPickerOpen(false);
    triggerRef.current?.focus();
  };
  const placePicker = useCallback(() => {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const width = Math.min(Math.max(rect.width, 280), window.innerWidth - 16);
    const below = window.innerHeight - rect.bottom - 12;
    const above = rect.top - 12;
    const openAbove = below < 260 && above > below;
    setPickerPosition({
      ...(openAbove ? { bottom: window.innerHeight - rect.top + 6 } : { top: rect.bottom + 6 }),
      left: Math.max(8, Math.min(rect.left, window.innerWidth - width - 8)),
      width,
      maxHeight: Math.min(440, Math.max(160, openAbove ? above : below)),
    });
  }, []);
  useEffect(() => {
    if (!pickerOpen) return;
    placePicker();
    const onPointerDown = (event: PointerEvent) => {
      const path = event.composedPath();
      if (!path.includes(triggerRef.current as EventTarget) && !path.includes(pickerRef.current as EventTarget)) setPickerOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { setPickerOpen(false); triggerRef.current?.focus(); }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown);
    const onScroll = (event: Event) => {
      if (!pickerRef.current?.contains(event.target as Node)) placePicker();
    };
    document.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', placePicker);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', placePicker);
    };
  }, [pickerOpen, placePicker]);
  useEffect(() => {
    if (pickerOpen && pickerPosition && document.activeElement === triggerRef.current) searchRef.current?.focus();
  }, [pickerOpen, pickerPosition]);
  const used = usage?.used ?? 0;
  const limit = usage?.limit ?? 0;
  const accountWarning = elevenLabsAccountWarning(usage);

  return (
    <section className="eleven-panel" aria-label="ElevenLabs speech settings">
      <div className="eleven-hero">
        <div><span className="eleven-eyebrow">CLOUD VOICE STUDIO</span><h4>ElevenLabs</h4><p>Speak with a preset, your own clone, or a saved library voice.</p></div>
        <button type="button" className="btn" onClick={onRefresh} disabled={loading}>{loading ? 'Loading...' : 'Refresh'}</button>
      </div>

      {!catalog && error ? <p className="recorder-error">{error} Add or check your API key in Settings → ElevenLabs.</p> : null}
      {accountWarning && <p className="recorder-error" role="alert">{accountWarning}</p>}
      {catalog && <>
        <div className="eleven-credits">
          <div><small>REMAINING</small><strong>{fmt(usage?.remaining)}</strong></div>
          <div><small>USED THIS PERIOD</small><strong>{fmt(usage?.used)}</strong></div>
          <div><small>LAST TAKE</small><strong>{lastCost == null ? '—' : fmt(lastCost)}</strong></div>
          <div className="eleven-credit-meter" role="meter" aria-label="ElevenLabs credits used" aria-valuemin={0} aria-valuemax={limit || 1} aria-valuenow={Math.min(used, limit || 1)}>
            <span style={{ width: `${limit > 0 ? Math.min(100, Math.max(0, used / limit * 100)) : 0}%` }} />
          </div>
          <p>{fmt(usage?.limit)} total · {usage?.tier || 'Account'} plan{usage?.resetAt ? ` · resets ${new Date(usage.resetAt * 1000).toLocaleDateString()}` : ''}</p>
        </div>

        <div className="eleven-voice-heading"><h5>Voice</h5><span>{voices.length} available</span></div>
        <button ref={triggerRef} type="button" className={`eleven-voice-trigger${pickerOpen ? ' open' : ''}`}
          aria-haspopup="dialog" aria-expanded={pickerOpen} aria-controls={pickerOpen ? pickerId : undefined}
          onClick={() => {
            if (!pickerOpen) { setGroup(selectedVoice?.group || 'preset'); setSearch(''); setPickerPosition(null); }
            setPickerOpen((open) => !open);
          }}>
          <span className="eleven-voice-avatar">{selectedVoice?.name.slice(0, 1).toUpperCase() || '♪'}</span>
          <span className="eleven-voice-copy"><strong>{selectedVoice?.name || 'Choose a voice'}</strong><small>{selectedVoice ? ({ preset: 'Preset voice', mine: 'My voices', library: 'Library voice' }[selectedVoice.group]) : 'Preset, My voices, Library'}</small></span>
          <span className="eleven-voice-chevron" aria-hidden="true">⌄</span>
        </button>
        {pickerOpen && pickerPosition && createPortal(
          <div ref={pickerRef} id={pickerId} className="eleven-voice-menu" role="dialog" aria-label="Choose an ElevenLabs voice" style={pickerPosition}>
            <div className="eleven-voice-menu-heading"><strong>Voice library</strong><span>{voices.length} voices</span></div>
            <div className="eleven-voice-groups" role="tablist" aria-label="ElevenLabs voice groups">
              {([['preset', 'Preset'], ['mine', 'My voices'], ['library', 'Library']] as const).map(([id, label]) => (
                <button type="button" role="tab" aria-selected={group === id} className={group === id ? 'active' : ''} key={id}
                  onClick={() => { setGroup(id); setSearch(''); searchRef.current?.focus(); }}>{label}<span>{voices.filter((voice) => voice.group === id).length}</span></button>
              ))}
            </div>
            <input ref={searchRef} className="eleven-search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search voices" aria-label="Search ElevenLabs voices" />
            <div className="eleven-voice-list">
              {options.map((voice) => (
                <button type="button" className={`eleven-voice-card${voice.id === prefs.voiceId ? ' selected' : ''}`} key={voice.id}
                  onClick={() => selectVoice(voice.id)} title={voice.description || voice.name} aria-pressed={voice.id === prefs.voiceId}>
                  <span className="eleven-voice-avatar">{voice.name.slice(0, 1).toUpperCase()}</span>
                  <span className="eleven-voice-copy"><strong>{voice.name}</strong><small>{[voice.category, voice.labels?.accent, voice.labels?.gender].filter(Boolean).join(' · ') || 'Voice'}</small></span>
                  <span className="eleven-voice-check">{voice.id === prefs.voiceId ? '✓' : ''}</span>
                </button>
              ))}
              {!options.length && <p className="voice-clone-hint">No voices here. Refresh after adding voices in ElevenLabs.</p>}
            </div>
          </div>, document.body)}
        {voiceWarning && <p className="recorder-error" role="alert">{voiceWarning}</p>}
        {selectedVoice?.previewUrl && <div className="eleven-preview"><span>Voice preview · {selectedVoice.name}</span><audio controls preload="none" src={selectedVoice.previewUrl} /></div>}

        <div className="eleven-fields">
          <div className="field"><label>Speech model</label><StableSelect value={prefs.modelId} title="ElevenLabs speech model" className="eleven-select-trigger" menuClassName="eleven-select-menu" onChange={(value) => update({ modelId: value, languageCode: '' })}>
            {models.map((item) => <option value={item.id} key={item.id}>{item.name}</option>)}
          </StableSelect></div>
          <div className="field"><label>Audio quality</label><StableSelect value={prefs.outputFormat} title="ElevenLabs audio quality" className="eleven-select-trigger" menuClassName="eleven-select-menu" onChange={(value) => update({ outputFormat: value })}>
            <option value="mp3_22050_32">MP3 · 22 kHz · compact</option>
            <option value="mp3_44100_128">MP3 · 44.1 kHz · standard</option>
            <option value="mp3_44100_192">MP3 · 44.1 kHz · high quality</option>
            <option value="wav_44100">WAV · 44.1 kHz · lossless</option>
          </StableSelect></div>
          <div className="field"><label>Language</label><StableSelect value={prefs.languageCode} title="ElevenLabs language" className="eleven-select-trigger" menuClassName="eleven-select-menu" disabled={prefs.modelId === 'eleven_multilingual_v2' || !model?.languages.length}
            onChange={(value) => update({ languageCode: value })}>
            <option value="">Automatic</option>{model?.languages.map((language) => <option value={language.id} key={language.id}>{language.name}</option>)}
          </StableSelect></div>
          <div className="field"><label>Text normalization</label><StableSelect value={prefs.normalization} title="ElevenLabs text normalization" className="eleven-select-trigger" menuClassName="eleven-select-menu" onChange={(value) => update({ normalization: value as ElevenLabsPrefs['normalization'] })}>
            <option value="auto">Automatic</option><option value="on">Always on</option><option value="off">Off</option>
          </StableSelect></div>
        </div>
        {model?.description && <p className="eleven-model-note">{model.description}</p>}
        {prefs.modelId === 'eleven_v3' && <p className="eleven-model-note">Eleven v3 supports direction tags such as [whispers], [laughs], and [pause] in the script. Speed, style, and speaker boost are unavailable.</p>}
        {model?.maxTextLength && textLength > model.maxTextLength && <p className="recorder-error">This model accepts at most {model.maxTextLength.toLocaleString()} characters per request.</p>}

        <div className="eleven-sliders">
          {([
            ['stability', 'Stability', 0, 1, 0.05],
            ['similarityBoost', 'Similarity', 0, 1, 0.05],
            ['style', 'Style', 0, 1, 0.05],
            ['speed', 'Speed', 0.7, 1.2, 0.05],
          ] as const).map(([field, label, min, max, step]) => (
            <label key={field} className="eleven-slider"><span>{label}<b>{prefs.voiceSettings[field].toFixed(2)}{field === 'speed' ? '×' : ''}</b></span>
              <input type="range" min={min} max={max} step={step} value={prefs.voiceSettings[field]}
                disabled={(field === 'style' && (model?.canUseStyle === false || prefs.modelId === 'eleven_v3')) || (field === 'speed' && prefs.modelId === 'eleven_v3')}
                onChange={(event) => updateSetting({ [field]: Number(event.target.value) })} />
            </label>
          ))}
          <label className="eleven-check"><input type="checkbox" checked={prefs.voiceSettings.speakerBoost} disabled={model?.canUseSpeakerBoost === false || prefs.modelId === 'eleven_v3'}
            onChange={(event) => updateSetting({ speakerBoost: event.target.checked })} /> Speaker boost</label>
        </div>

        <details className="voice-section eleven-advanced"><summary>More speech controls</summary>
          <div className="eleven-fields">
            <div className="field"><label>Seed (optional)</label><input type="number" min={0} max={4294967295} step={1} value={prefs.seed ?? ''} placeholder="Random"
              onChange={(event) => update({ seed: event.target.value ? Number(event.target.value) : null })} /></div>
          </div>
          {catalog.dictionaries.length > 0 && <div className="field"><label>Pronunciation dictionaries (up to 3)</label>
            <div className="eleven-dictionaries">{catalog.dictionaries.map((item) => {
              const checked = prefs.dictionaries.some((selected) => selected.id === item.id);
              return <label className="eleven-check" key={item.id}><input type="checkbox" checked={checked}
                disabled={!checked && prefs.dictionaries.length >= 3}
                onChange={(event) => update({ dictionaries: event.target.checked
                  ? [...prefs.dictionaries, { id: item.id, versionId: item.versionId }]
                  : prefs.dictionaries.filter((selected) => selected.id !== item.id) })} /> {item.name}</label>;
            })}</div>
          </div>}
          <div className="field"><label>Previous text for continuity</label><textarea value={prefs.previousText} rows={2} onChange={(event) => update({ previousText: event.target.value })} /></div>
          <div className="field"><label>Next text for continuity</label><textarea value={prefs.nextText} rows={2} onChange={(event) => update({ nextText: event.target.value })} /></div>
          <div className="field"><label>Previous request IDs (up to 3, comma separated)</label><input value={prefs.previousRequestIds} disabled={prefs.zeroRetention}
            onChange={(event) => update({ previousRequestIds: event.target.value })} /></div>
          {lastRequestId && !prefs.zeroRetention && <button type="button" className="btn" onClick={() => update({ previousRequestIds: lastRequestId })}>Use last take for continuity</button>}
          <div className="field"><label>Next request IDs (up to 3, comma separated)</label><input value={prefs.nextRequestIds} disabled={prefs.zeroRetention}
            onChange={(event) => update({ nextRequestIds: event.target.value })} /></div>
          <label className="eleven-check"><input type="checkbox" checked={prefs.japaneseNormalization} onChange={(event) => update({ japaneseNormalization: event.target.checked })} /> Japanese text normalization</label>
          <label className="eleven-check"><input type="checkbox" checked={prefs.usePvcAsIvc} onChange={(event) => update({ usePvcAsIvc: event.target.checked })} /> Use instant version of professional clone</label>
          <label className="eleven-check"><input type="checkbox" checked={prefs.zeroRetention} onChange={(event) => update({ zeroRetention: event.target.checked })} /> Zero retention (Enterprise only; disables request history)</label>
        </details>
        <p className="eleven-cost-note">{textLength.toLocaleString()} script characters · exact credits used appear after generation.</p>
        {error && <p className="recorder-error">{error}</p>}
      </>}
    </section>
  );
};
