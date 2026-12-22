import { StableSelect } from './StableSelect';
import React, { useEffect, useMemo, useRef, useState } from 'react';

import {

  CLAUDE_MODELS,

  CURSOR_MODELS,

  DEEPSEEK_MODELS,

  GROK_MODELS,

  OPENAI_MODELS,

  EFFORT_LEVELS,

  LOCAL_MODEL_TIERS,

  buildLocalModelOptions,

  detectAgents,

  isLocalProvider,

  listOllamaModelDetails,

  listOllamaModels,

  listOpenAIModels,
  listClaudeModels,

  warmOllama,

  loadAISettings,

  pickBestLocalModel,

  providerDefaults,

  providerSupportsEffort,

  saveAISettings,

  showOllamaModel,

  type AISettings,

  type AgentDetection,

  type EffortLevel,

  type OllamaModelFacts,

} from '../ai/config';

import type { AgentAuthBackend, AgentAuthStatus, AgentSignInEvent } from '../types';

import { cleanPullStatus, pullPercent } from '../ai/ollamaPullStatus';



/** Flattened provider choices - Claude's two transports get their own entries. */

type Choice = {

  id: string;

  label: string;

  provider: AISettings['provider'];

  transport?: AISettings['claudeTransport'];

};



/** What the bundled engine reports about itself; it picks its own tier. */

type BuiltinAIStatus = {

  available: boolean;

  modelsMissing?: boolean;

  running: boolean;

  starting: boolean;

  baseModel: string;

  customFineTuned: boolean;

  tier?: string | null;

  label?: string | null;

  backend?: string | null;

  tiers?: Array<{ tier: string; label: string; baseModel: string; installed: boolean }>;

};



const CHOICES: Choice[] = [

  { id: 'builtin', label: 'CueTwin (built-in)', provider: 'builtin' },

  { id: 'claude-cli', label: 'Claude (Claude Code CLI)', provider: 'claude', transport: 'cli' },

  { id: 'claude-api', label: 'Claude (API key)', provider: 'claude', transport: 'api' },

  { id: 'cursor', label: 'Cursor CLI', provider: 'cursor' },

  { id: 'grok', label: 'Grok - xAI (CLI)', provider: 'grok' },

  { id: 'local', label: 'Local (Ollama)', provider: 'local' },

  { id: 'openai', label: 'OpenAI', provider: 'openai' },

  { id: 'openrouter', label: 'OpenRouter', provider: 'openrouter' },

  { id: 'groq', label: 'Groq - Llama cloud (API key)', provider: 'groq' },

  { id: 'custom', label: 'Custom OpenAI-compatible', provider: 'custom' },

];



function choiceId(settings: AISettings): string {

  if (settings.provider === 'claude') return `claude-${settings.claudeTransport}`;

  if (isLocalProvider(settings)) return 'local';

  return settings.provider;

}

/** Which assistant CLI owns the account for the chosen provider, if any. */
function cliBackendFor(settings: AISettings): AgentAuthBackend | null {
  if (settings.provider === 'claude') return settings.claudeTransport === 'cli' ? 'claude' : null;
  if (settings.provider === 'cursor') return 'cursor';
  if (settings.provider === 'grok') return 'grok';
  if (settings.provider === 'openai') return 'codex';
  return null;
}

function binPathFor(settings: AISettings, backend: AgentAuthBackend): string | undefined {
  if (backend === 'claude') return settings.claudeBinPath || undefined;
  if (backend === 'cursor') return settings.cursorBinPath || undefined;
  if (backend === 'grok') return settings.grokBinPath || undefined;
  return undefined;
}

const BACKEND_LABELS: Record<AgentAuthBackend, string> = {
  claude: 'Claude Code',
  cursor: 'Cursor',
  grok: 'Grok',
  codex: 'Codex',
};

/** A sign-in in flight: the link to finish it, and anything the CLI asks for. */
type SignInState = {
  backend: AgentAuthBackend;
  sessionId?: string;
  url?: string;
  prompt?: string;
  message: string;
  error?: string;
  done?: boolean;
};



type GpuMemory = { totalMiB: number; usedMiB: number; freeMiB: number };



/**

 * Ollama loads a model's weights plus a KV cache plus CUDA scratch; the voice

 * engine holds its own share of the card. Weights within this much of the

 * total leave nothing for either, so the model spills to CPU and answers at a

 * crawl - better to grey it out than let it look like a working choice.

 */

const VRAM_HEADROOM_MIB = 3000;



const gb = (mib: number) => (mib / 1024).toFixed(mib >= 10240 ? 0 : 1);



/**

 * Whether a local model is worth offering, and the one-line reason shown next

 * to it. Only judged from facts Ollama and the GPU actually reported - an

 * unknown size or capability set never disables anything.

 */

function localFit(

  id: string,

  installed: boolean,

  facts: OllamaModelFacts | undefined,

  gpu: GpuMemory | null,

): { disabled: boolean; hint: string } {

  if (/:cloud$/i.test(id)) return { disabled: true, hint: 'runs on Ollama cloud, not this GPU' };

  if (facts?.capabilities && !facts.capabilities.includes('tools')) {

    return { disabled: true, hint: 'cannot call tools' };

  }

  if (installed && gpu && facts?.sizeMiB != null && facts.sizeMiB > gpu.totalMiB - VRAM_HEADROOM_MIB) {

    return { disabled: true, hint: `${gb(facts.sizeMiB)} GB of weights will not fit a ${gb(gpu.totalMiB)} GB GPU` };

  }

  const tier = LOCAL_MODEL_TIERS.find((t) => t.model === id);

  if (tier) {

    const free = gpu ? `, ${gb(gpu.freeMiB)} GB free now` : '';

    return { disabled: false, hint: `needs ~${gb(tier.needMiB)} GB free${free}` };

  }

  if (installed && facts?.sizeMiB != null) return { disabled: false, hint: `~${gb(facts.sizeMiB)} GB` };

  return { disabled: false, hint: '' };

}



interface Props {

  onSettingsChange?: (settings: AISettings) => void;

  onNotice?: (message: string) => void;

}



export const ModelPicker: React.FC<Props> = ({ onSettingsChange, onNotice }) => {

  const [settings, setSettings] = useState<AISettings>(() => loadAISettings());
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const refreshEpoch = useRef(0);

  const [detection, setDetection] = useState<AgentDetection | null>(null);

  const [localModels, setLocalModels] = useState<string[]>([]);

  const [localFacts, setLocalFacts] = useState<Record<string, OllamaModelFacts>>({});

  const [gpu, setGpu] = useState<GpuMemory | null>(null);

  const [openaiModels, setOpenaiModels] = useState<Array<{ id: string; label: string }>>(OPENAI_MODELS);
  const [claudeModels, setClaudeModels] = useState<Array<{ id: string; label: string }>>(CLAUDE_MODELS);

  const [openaiMeta, setOpenaiMeta] = useState<{ source: string; signedIn: boolean; note?: string }>({

    source: 'fallback',

    signedIn: false,

  });

  const [checking, setChecking] = useState(false);

  const [agentAuth, setAgentAuth] = useState<Partial<Record<AgentAuthBackend, AgentAuthStatus>>>({});

  /** The sign-in running right now, if any - CueTwin drives it, no terminal. */
  const [signIn, setSignIn] = useState<SignInState | null>(null);

  const [signInCode, setSignInCode] = useState('');

  const [pulling, setPulling] = useState<string | null>(null);

  const [pullStatus, setPullStatus] = useState('');

  const [builtinStatus, setBuiltinStatus] = useState<BuiltinAIStatus | null>(null);



  const refresh = async () => {
    const epoch = ++refreshEpoch.current;
    const requestedSettings = settingsRef.current;
    // Only the chosen assistant's account is probed; asking every CLI would
    // spawn four processes every time the picker opens.
    const authBackend = cliBackendFor(settings);

    setChecking(true);

    // Publish Claude's catalog independently of slower local-engine checks.
    if (settings.provider === 'claude') {
      void listClaudeModels(requestedSettings).then((models) => {
        if (epoch === refreshEpoch.current) setClaudeModels(models);
      });
    }

    const [agents, models, auth, openai, details, vram] = await Promise.all([

      detectAgents({

        claude: settings.claudeBinPath,

        cursor: settings.cursorBinPath,

        grok: settings.grokBinPath,

      }),

      listOllamaModels(),

      authBackend && window.cuetwin?.agentAuthStatus

        ? window.cuetwin.agentAuthStatus(authBackend, binPathFor(settings, authBackend))

        : Promise.resolve(null),

      listOpenAIModels(),

      listOllamaModelDetails(),

      window.cuetwin?.gpuMemory ? window.cuetwin.gpuMemory().catch(() => null) : Promise.resolve(null),

    ]);

    if (epoch !== refreshEpoch.current) return { agents, merged: models.length ? models : agents.ollama.models, openai };
    setDetection(agents);

    if (authBackend && auth) setAgentAuth((prev) => ({ ...prev, [authBackend]: auth }));

    setGpu(vram);

    const merged = models.length ? models : agents.ollama.models;

    setLocalModels(merged);



    // Size comes from the listing; capabilities from /api/show, which is the

    // authoritative answer and the only one older servers give at all.

    const facts: Record<string, OllamaModelFacts> = {};

    for (const d of details) facts[d.name] = d;

    const shown = await Promise.all(merged.map((name) => showOllamaModel(name)));

    merged.forEach((name, i) => {

      const caps = shown[i]?.capabilities ?? facts[name]?.capabilities ?? null;

      facts[name] = { name, sizeMiB: facts[name]?.sizeMiB ?? null, capabilities: caps };

    });

    if (epoch !== refreshEpoch.current) return { agents, merged, openai };
    setLocalFacts(facts);



    if (settingsRef.current === requestedSettings && isLocalProvider(settings) && merged.length && !merged.includes(settings.model)) {

      const next = { ...settings, model: pickBestLocalModel(merged) };

      setSettings(next);

      saveAISettings(next);

      onSettingsChange?.(next);

    }

    if (openai.models?.length) {

      setOpenaiModels(openai.models.map((m) => ({ id: m.id, label: m.label })));

      setOpenaiMeta({ source: openai.source, signedIn: openai.signedIn, note: openai.note });

      if (settingsRef.current === requestedSettings && settings.provider === 'openai' && !openai.models.some((m) => m.id === settings.model)) {

        const next = { ...settings, model: openai.models[0].id };

        setSettings(next);

        saveAISettings(next);

        onSettingsChange?.(next);

      }

    }

    setChecking(false);

    return { agents, merged, openai };

  };



  useEffect(() => {

    if (settings.provider === 'builtin') {

      setChecking(false);

      // Which tier is installed and whether one is already loaded; the engine

      // itself decides per turn, so this only reports, it never chooses.

      void window.cuetwin?.builtinAIStatus?.().then(setBuiltinStatus).catch(() => setBuiltinStatus(null));

      return;

    }

    void refresh();
    return () => { refreshEpoch.current++; };

    // eslint-disable-next-line react-hooks/exhaustive-deps

  }, [settings.provider, settings.claudeTransport, settings.claudeBinPath, settings.apiKey, settings.baseUrl]);



  useEffect(() => {

    if (!window.cuetwin?.onOllamaPullProgress) return;

    return window.cuetwin.onOllamaPullProgress((payload) => {

      if (payload?.message) setPullStatus(cleanPullStatus(payload.message));

    });

  }, []);



  const apply = (next: AISettings) => {
    settingsRef.current = next;

    setSettings(next);

    saveAISettings(next);

    onSettingsChange?.(next);

  };



  const isLocal = isLocalProvider(settings);



  const models = useMemo(() => {

    if (settings.provider === 'builtin') {

      const installed = (builtinStatus?.tiers || []).filter((t) => t.installed);

      const label = builtinStatus?.running && builtinStatus.label

        ? `${builtinStatus.label} · loaded`

        : installed.length > 1

          ? `${installed.map((t) => t.label).join(' / ')} · picked per turn`

          : installed[0]?.label || 'Bundled model not installed';

      return [{ id: 'cuetwin', label, installed: installed.length > 0, disabled: false }];

    }

    if (settings.provider === 'claude') {
      const list = claudeModels.some((m) => m.id === settings.model)
        ? claudeModels
        : [...claudeModels, { id: settings.model, label: settings.model }];
      return list.map((m) => ({ ...m, installed: true, disabled: false }));
    }

    if (settings.provider === 'cursor') return CURSOR_MODELS.map((m) => ({ ...m, installed: true, disabled: false }));

    if (settings.provider === 'grok') return GROK_MODELS.map((m) => ({ ...m, installed: true, disabled: false }));

    if (settings.provider === 'deepseek') return DEEPSEEK_MODELS.map((m) => ({ ...m, installed: true, disabled: false }));

    if (settings.provider === 'openai') {

      const list = openaiModels.length ? openaiModels : OPENAI_MODELS;

      return list.map((m) => ({ ...m, installed: true, disabled: false }));

    }

    if (isLocal) {

      return buildLocalModelOptions(localModels).map((m) => {

        const fit = localFit(m.id, m.installed, localFacts[m.id], gpu);

        return {

          ...m,

          disabled: fit.disabled,

          label: fit.hint ? `${m.label} - ${fit.hint}` : m.label,

        };

      });

    }

    return [];

  }, [settings.provider, settings.model, localModels, localFacts, gpu, openaiModels, claudeModels, isLocal, builtinStatus]);



  const startInstall = async (modelId: string) => {

    if (!isLocal) return;

    if (localModels.includes(modelId)) return;

    if (pulling) return;

    if (!window.cuetwin?.pullOllamaModel) {

      onNotice?.(

        `"${modelId}" is not installed. Run \`ollama pull ${modelId}\` in a terminal, then press recheck.`,

      );

      return;

    }

    setPulling(modelId);

    setPullStatus(`Downloading ${modelId}...`);

    try {

      const res = await window.cuetwin.pullOllamaModel(modelId);

      if (!res?.ok) {

        onNotice?.(res?.error || `Could not install ${modelId}.`);

        return;

      }

      await refresh();

      onNotice?.(`Installed ${modelId}. Ready to chat.`);

    } catch (err) {

      onNotice?.(err instanceof Error ? err.message : `Could not install ${modelId}.`);

    } finally {

      setPulling(null);

      setPullStatus('');

    }

  };



  const status = useMemo(() => {

    if (settings.provider === 'builtin') {

      if (builtinStatus?.modelsMissing) return { ok: false, text: 'AI model not downloaded · Help > AI Models... to download it' };
      if (builtinStatus && !builtinStatus.available) return { ok: false, text: 'Bundled model missing · install the complete CueTwin AI update' };

      const engine = builtinStatus?.running && builtinStatus.label

        ? `${builtinStatus.label} running${builtinStatus.backend === 'CPU' ? ' on CPU' : ''}`

        : 'starts inside CueTwin';

      const trained = builtinStatus?.customFineTuned ? ' · CueTwin fine-tune' : '';

      return { ok: builtinStatus?.available ? true : null, text: `Bundled AI · ${engine} · no separate model app or API key${trained}` };

    }

    if (pulling) return { ok: null as boolean | null, text: pullStatus || `Installing ${pulling}...` };

    if (!detection) return { ok: null as boolean | null, text: 'checking...' };

    /** "signed in as ..." for an installed CLI, or a plain not-signed-in. */
    const accountStatus = (backend: AgentAuthBackend, ready: string) => {

      const auth = agentAuth[backend];

      if (auth && auth.loggedIn === false) {

        return { ok: false, text: `${BACKEND_LABELS[backend]} found - not signed in` };

      }

      if (auth?.account) {

        return { ok: true, text: `${auth.account}${auth.plan ? ` - ${auth.plan}` : ''}` };

      }

      if (auth?.loggedIn) return { ok: true, text: `signed in - ${ready}` };

      return { ok: true, text: ready };

    };

    if (settings.provider === 'claude' && settings.claudeTransport === 'cli') {

      if (!detection.claude.available) return { ok: false, text: 'claude CLI not found' };

      return accountStatus('claude', detection.claude.version || 'claude ready');

    }

    if (settings.provider === 'claude') {

      return settings.apiKey

        ? { ok: true, text: 'API key set' }

        : { ok: false, text: 'no API key - open Settings' };

    }

    if (settings.provider === 'cursor') {

      if (!detection.cursor.available) return { ok: false, text: 'cursor-agent not found' };

      return accountStatus('cursor', detection.cursor.version || 'cursor-agent ready');

    }

    if (settings.provider === 'grok') {

      if (!detection.grok.available) return { ok: false, text: 'grok CLI not found' };

      return accountStatus('grok', detection.grok.version || 'grok ready');

    }

    if (isLocal) {

      if (!detection.ollama?.available && localModels.length === 0) {

        return { ok: false, text: 'Ollama not found - install from ollama.com' };

      }

      if (settings.model && !localModels.includes(settings.model)) {

        return { ok: false, text: `${settings.model} is not installed` };

      }

      if (settings.model) {

        const fit = localFit(settings.model, true, localFacts[settings.model], gpu);

        if (fit.disabled) return { ok: false, text: `${settings.model} - ${fit.hint}` };

      }

      const vram = gpu ? ` - ${gb(gpu.freeMiB)} of ${gb(gpu.totalMiB)} GB VRAM free` : '';

      return localModels.length

        ? { ok: true, text: `${localModels.length} local model${localModels.length === 1 ? '' : 's'} installed${vram}` }

        : { ok: false, text: 'No models yet - pick one, then press install' };

    }

    if (settings.provider === 'deepseek') {

      return settings.apiKey

        ? { ok: true, text: 'DeepSeek API key set' }

        : { ok: false, text: 'no DeepSeek API key - open Settings' };

    }

    if (settings.provider === 'openai') {

      if (detection?.codex?.available || openaiMeta.signedIn) {

        const auth = agentAuth.codex;

        if (auth && auth.loggedIn === false && !openaiMeta.signedIn) {

          return { ok: false, text: 'Codex CLI found - not signed in' };

        }

        return {

          ok: true,

          text: auth?.account

            ? `Codex - ${auth.account}`

            : openaiMeta.signedIn

              ? `Codex/ChatGPT session (${openaiMeta.source})`

              : detection?.codex?.version || 'Codex CLI ready',

        };

      }

      return settings.apiKey

        ? { ok: true, text: 'API key set (API billing)' }

        : { ok: false, text: 'sign in via Codex CLI or paste API key in Settings' };

    }

    return settings.apiKey

      ? { ok: true, text: 'API key set' }

      : { ok: false, text: 'no API key - open Settings' };

  }, [detection, settings, localModels, localFacts, gpu, agentAuth, openaiMeta, isLocal, pulling, pullStatus, builtinStatus]);



  const authBackend = cliBackendFor(settings);

  const backendAuth = authBackend ? agentAuth[authBackend] : null;

  const showSignIn = !!authBackend && !!detection?.[authBackend]?.available;



  /**

   * Sign in without a console window. The CLI runs hidden, CueTwin opens the

   * authorize link, and the panel below collects anything it asks for.

   */

  const startSignIn = async (backend: AgentAuthBackend) => {

    setSignInCode('');

    setSignIn({ backend, message: `Starting ${BACKEND_LABELS[backend]} sign-in...` });

    const res = await window.cuetwin?.agentSignIn?.({ backend, binPath: binPathFor(settings, backend) });

    if (!res?.ok) {

      setSignIn({ backend, message: '', error: res?.error || 'Could not start sign-in.', done: true });

      return;

    }

    setSignIn((prev) => (prev && prev.backend === backend ? { ...prev, sessionId: res.sessionId } : prev));

  };



  useEffect(() => {

    if (!window.cuetwin?.onAgentSignInProgress) return;

    return window.cuetwin.onAgentSignInProgress((event: AgentSignInEvent) => {

      setSignIn((prev) => {

        if (!prev || (prev.sessionId && event.sessionId !== prev.sessionId)) return prev;

        if (event.phase === 'url') return { ...prev, url: event.url, message: 'Finish in your browser...' };

        if (event.phase === 'prompt') return { ...prev, prompt: event.prompt };

        if (event.phase === 'output') return { ...prev, message: event.text || prev.message };

        if (event.phase === 'error') return { ...prev, error: event.error, done: true };

        if (event.phase === 'done') {

          if (event.status) setAgentAuth((all) => ({ ...all, [event.backend]: event.status as AgentAuthStatus }));

          if (event.loggedIn) {

            onNotice?.(

              `Signed in to ${BACKEND_LABELS[event.backend]}${event.status?.account ? ` as ${event.status.account}` : ''}.`,

            );

            return null;

          }

          return { ...prev, error: event.error || 'Sign-in did not finish.', done: true };

        }

        return prev;

      });

    });

    // eslint-disable-next-line react-hooks/exhaustive-deps

  }, []);



  const onChoice = (id: string) => {

    const choice = CHOICES.find((c) => c.id === id);

    if (!choice) return;

    const defaults = providerDefaults(choice.provider);

    let model = defaults.model;

    if (choice.provider === 'local') model = pickBestLocalModel(localModels) || defaults.model;

    apply({

      ...settings,

      provider: choice.provider,

      claudeTransport: choice.transport || settings.claudeTransport,

      baseUrl: defaults.baseUrl || settings.baseUrl,

      model,

    });

    if (choice.provider === 'local') {

      void warmOllama(model, defaults.baseUrl || 'http://127.0.0.1:11434');

    }

    if (choice.provider === 'deepseek') {

      void (async () => {

        const fromEnv = await window.cuetwin?.getEnvApiKey?.('DEEPSEEK_API_KEY');

        const stored = localStorage.getItem('cuetwin_deepseek_key') || '';

        const key = (fromEnv || stored || '').trim();

        if (!key) return;

        const cur = loadAISettings();

        if (cur.provider !== 'deepseek') return;

        if (cur.apiKey) return;

        const next = { ...cur, apiKey: key };

        saveAISettings(next);

        setSettings(next);

        onSettingsChange?.(next);

      })();

    }

  };



  const supportsEffort = providerSupportsEffort(settings.provider);

  const freeTextModel = models.length === 0 && !isLocal;



  return (

    <div className="model-picker">

      <div className="model-picker-row">

        <StableSelect

          className="mp-select"

          title="AI backend"

          value={choiceId(settings)}

          disabled={!!pulling}

          onChange={(value) => onChoice(value)}

        >

          {CHOICES.map((c) => (

            <option key={c.id} value={c.id}>

              {c.label}

            </option>

          ))}

        </StableSelect>



        {freeTextModel ? (

          <input

            className="mp-input"

            title="Model"

            value={settings.model}

            placeholder="model id"

            disabled={!!pulling}

            onChange={(e) => apply({ ...settings, model: e.target.value })}

          />

        ) : (

          <StableSelect

            className="mp-select"

            title={isLocal ? 'Local Ollama model' : 'Model'}

            value={settings.model}

            disabled={!!pulling}

            onChange={(value) => apply({ ...settings, model: value })}

          >

            {models.some((m) => m.id === settings.model) ? null : (

              <option value={settings.model}>

                {settings.model}

                {isLocal && !localModels.includes(settings.model) ? ' - not installed' : ''}

              </option>

            )}

            {models.map((m) => (

              <option key={m.id} value={m.id} disabled={m.disabled}>

                {m.label}

              </option>

            ))}

          </StableSelect>

        )}



        <StableSelect

          className="mp-select effort"

          title={

            supportsEffort

              ? 'Reasoning effort'

              : 'Reasoning effort is not used by this assistant'

          }

          value={settings.effort}

          disabled={!supportsEffort || !!pulling}

          onChange={(value) => apply({ ...settings, effort: value as EffortLevel })}

        >

          {EFFORT_LEVELS.map((level) => (

            <option key={level} value={level}>

              {level}

            </option>

          ))}

        </StableSelect>

      </div>



      <div className="model-picker-status">

        <span

          className={`mp-dot ${status.ok === null ? '' : status.ok ? 'ok' : 'bad'}`}

          aria-hidden

        />

        <span className="mp-status-text" title={status.text}>

          {checking && !pulling ? 'checking...' : status.text}

        </span>

        {showSignIn && authBackend && (

          <button

            className="mp-recheck"

            type="button"

            disabled={!!signIn && !signIn.done}

            title={`Sign in to ${BACKEND_LABELS[authBackend]} in your browser. No terminal window, and CueTwin never sees your credentials.`}

            onClick={() => void startSignIn(authBackend)}

          >

            {backendAuth?.loggedIn ? 're-auth' : 'sign in'}

          </button>

        )}

        {isLocal && settings.model && !localModels.includes(settings.model) && !pulling ? (

          <button

            className="mp-recheck mp-install"

            type="button"

            title={`Download ${settings.model} with Ollama`}

            onClick={() => void startInstall(settings.model)}

          >

            install

          </button>

        ) : null}

        <button

          className="mp-recheck"

          type="button"

          disabled={!!pulling}

          title="Re-detect installed agents and local models"

          onClick={async () => {

            const { agents, merged } = await refresh();

            onNotice?.(

              [

                `Claude Code CLI: ${agents.claude.available ? agents.claude.version || 'found' : 'not found'}`,

                `Cursor CLI: ${agents.cursor.available ? agents.cursor.version || 'found' : 'not found'}`,

                `Ollama models: ${merged.length ? merged.join(', ') : 'none (pick a model to install)'}`,

              ].join('\n'),

            );

          }}

        >

          recheck

        </button>

      </div>

      {signIn && (

        <div className={`mp-signin${signIn.error ? ' bad' : ''}`}>

          <div className="mp-signin-head">

            <strong>{BACKEND_LABELS[signIn.backend]} sign-in</strong>

            <button

              className="mp-recheck"

              type="button"

              onClick={() => {

                if (signIn.sessionId && !signIn.done) void window.cuetwin?.agentSignInCancel?.(signIn.sessionId);

                setSignIn(null);

              }}

            >

              {signIn.done ? 'close' : 'cancel'}

            </button>

          </div>

          {signIn.error ? (

            <p className="mp-signin-line">{signIn.error}</p>

          ) : (

            <p className="mp-signin-line">{signIn.message || 'Working...'}</p>

          )}

          {signIn.url && !signIn.done && (

            <div className="mp-signin-link">

              <button

                className="mp-recheck"

                type="button"

                title="Open the sign-in page again"

                onClick={() => void window.cuetwin?.agentSignInOpen?.(signIn.sessionId as string)}

              >

                open page

              </button>

              <button

                className="mp-recheck"

                type="button"

                title="Copy the sign-in link"

                onClick={() => void navigator.clipboard?.writeText(signIn.url as string)}

              >

                copy link

              </button>

            </div>

          )}

          {signIn.prompt && !signIn.done && (

            <form

              className="mp-signin-code"

              onSubmit={(event) => {

                event.preventDefault();

                if (!signIn.sessionId || !signInCode.trim()) return;

                void window.cuetwin?.agentSignInSubmit?.(signIn.sessionId, signInCode.trim());

                setSignInCode('');

                setSignIn((prev) => (prev ? { ...prev, prompt: undefined, message: 'Checking the code...' } : prev));

              }}

            >

              <input

                type="text"

                value={signInCode}

                placeholder={signIn.prompt}

                autoFocus

                onChange={(event) => setSignInCode(event.target.value)}

              />

              <button className="mp-recheck" type="submit" disabled={!signInCode.trim()}>

                submit

              </button>

            </form>

          )}

        </div>

      )}

      {pulling ? (

        <div className="mp-pull-bar" aria-hidden>

          <i style={{ width: `${pullPercent(pullStatus) ?? 8}%` }} />

        </div>

      ) : null}

    </div>

  );

};

