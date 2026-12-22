/**

 * `'ollama'` is a legacy spelling of `'local'` that older builds saved to

 * localStorage. It stays in the union so those settings still type-check on

 * the way in, but `normalizeProvider` folds it into `'local'` before anything

 * branches on it - there is exactly one local provider.

 */

export type AIProviderId =

  | 'builtin'

  | 'claude'

  | 'cursor'

  | 'grok'

  | 'local'

  | 'openai'

  | 'openrouter'

  | 'groq'

  | 'deepseek'

  | 'ollama'

  | 'custom';



export type EffortLevel = 'low' | 'medium' | 'high' | 'xhigh' | 'max';



export function normalizeProvider(provider: string | undefined | null): AIProviderId {

  if (provider === 'ollama') return 'local';

  return (provider || 'builtin') as AIProviderId;

}



/**

 * The one provider that talks Ollama's native `/api/chat`. Decided by the

 * provider id alone: a `custom` endpoint that happens to sit on 127.0.0.1 is

 * still an OpenAI-compatible server and goes through `/chat/completions`.

 */

export function isLocalProvider(settings: Pick<AISettings, 'provider'>): boolean {

  return normalizeProvider(settings.provider) === 'local';

}



export type AISettings = {

  provider: AIProviderId;

  apiKey: string;

  baseUrl: string;

  model: string;

  /** Reasoning effort. Native for Claude; approximated elsewhere. */

  effort: EffortLevel;

  /** Claude only: run through the local Claude Code CLI or the Anthropic API. */

  claudeTransport: 'cli' | 'api';

  /** Optional explicit binary paths when a CLI is not on PATH. */

  claudeBinPath: string;

  cursorBinPath: string;

  grokBinPath: string;

  /** Local models only: let the model think before replying. Off by default because it spends context and seconds. */

  localThink?: boolean;

  /** Keep approved rewrites and successful tool turns on disk as fine-tuning material. Off until asked for. */

  trainingCapture?: boolean;

};



const STORAGE_KEY = 'cuetwin_ai_settings';



export const EFFORT_LEVELS: EffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max'];



/** Providers that shell out to a locally installed CLI. */

export const CLI_PROVIDERS: AIProviderId[] = ['claude', 'cursor', 'grok'];



export const CLAUDE_MODELS = [

  { id: 'claude-opus-5-5', label: 'Opus 5.5' },

  { id: 'claude-fable-5-1', label: 'Fable 5.1' },

  { id: 'claude-opus-5', label: 'Opus 5' },

  { id: 'claude-sonnet-5', label: 'Sonnet 5 - balanced' },

  { id: 'claude-fable-5', label: 'Fable 5' },

  { id: 'claude-haiku-4-5-20251001', label: 'Haiku 4.5 - fastest' },

];



/**

 * xAI's own models, as served by the signed-in `grok` CLI. Kept in step with

 * `~/.grok/models_cache.json`, which is what the CLI itself offers.

 */

export const GROK_MODELS = [

  { id: 'grok-4.6', label: 'Grok 4.6 - latest' },

  { id: 'grok-4.5', label: 'Grok 4.5' },

];





export const DEEPSEEK_MODELS = [

  { id: 'deepseek-flash', label: 'DeepSeek Flash - fastest' },

  { id: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro - strongest' },

  { id: 'deepseek-chat', label: 'DeepSeek Chat' },

  { id: 'deepseek-reasoner', label: 'DeepSeek Reasoner' },

];



export const CURSOR_MODELS = [

  { id: 'auto', label: 'Auto (Cursor picks)' },

  { id: 'sonnet-4.5', label: 'Claude Sonnet 4.5' },

  { id: 'opus-4.1', label: 'Claude Opus 4.1' },

  { id: 'gpt-5', label: 'GPT-5' },

  { id: 'grok', label: 'Grok' },

];



/**

 * OpenAI / ChatGPT models shown in the picker.

 * Prefer live values from Codex desktop (`~/.codex/models_cache.json`) via

 * `listOpenAIModels()`; this list is the offline fallback.

 *

 * Billing note:

 * - Codex CLI / ChatGPT desktop auth uses a ChatGPT Plus, Pro, or Codex

 *   subscription (not OpenAI Platform API credits).

 * - Pasting an API key uses OpenAI API billing instead.

 */

export const OPENAI_MODELS = [

  { id: 'gpt-6-astra', label: 'GPT-6 Astra' },

  { id: 'gpt-5.6-sol', label: 'GPT-5.6 Sol' },

  { id: 'gpt-5.6-terra', label: 'GPT-5.6 Terra' },

  { id: 'gpt-5.6-luna', label: 'GPT-5.6 Luna' },

  { id: 'gpt-5.5', label: 'GPT-5.5' },

  { id: 'gpt-5.4-mini', label: 'GPT-5.4 Mini' },

  { id: 'gpt-4.1', label: 'GPT-4.1 (API)' },

  { id: 'gpt-4o', label: 'GPT-4o (API)' },

  { id: 'o4-mini', label: 'o4-mini (API)' },

];



/**

 * Local models worth defaulting to, best first.

 *

 * Only the two that have been seen to drive the editor's tools correctly on a

 * 16 GB consumer GPU while the voice engine is resident: the 9B executes

 * multi-step edits reliably, the 4B is the fallback when VRAM is squeezed.

 * Anything larger spills to CPU and answers so slowly it is the worse default;

 * other models stay selectable but are never picked automatically.

 */

export const LOCAL_MODEL_PREFERENCE = ['qwen3.5:9b', 'qwen3.5:4b'];



/**

 * VRAM each preferred model needs with a 16k context window - weights plus

 * KV cache plus headroom, measured with the voice worker loaded alongside.

 */

export const LOCAL_MODEL_TIERS = [

  { model: 'qwen3.5:9b', needMiB: 7000 },

  { model: 'qwen3.5:4b', needMiB: 4200 },

] as const;



/** A model Ollama has loaded right now and the VRAM it holds, from `/api/ps`. */

export type ResidentOllamaModel = { model: string; sizeVramMiB: number };



/**

 * What the picker knows beyond the free-VRAM number. Both are optional and an

 * empty `installed` list means Ollama could not be asked, not that nothing is

 * pulled.

 */

export type LocalModelFacts = { resident?: ResidentOllamaModel[]; installed?: string[] };



/**

 * Model for this turn given how much VRAM is free right now. The user's pick

 * wins when it fits (or when we cannot measure), otherwise the best installed

 * tier that fits, otherwise the smallest installed tier - a slow answer beats

 * no answer, and a tier that is not pulled is no answer at all (Ollama 404s).

 *

 * "Free" is nvidia-smi's number, which already counts a loaded model's

 * weights as used: once the 9B is resident, free VRAM sits well under its

 * tier and it would be demoted every turn while idling on the GPU. A resident

 * model gets its own footprint credited back before the comparison.

 */

export function pickLocalModel(freeMiB: number | null, preferred?: string, facts?: LocalModelFacts): string {

  const installed = facts?.installed?.length ? new Set(facts.installed) : null;

  const resident = new Map((facts?.resident || []).map((r) => [r.model, r.sizeVramMiB]));

  const pulled = (model: string) => !installed || installed.has(model);

  const room = (model: string) => (freeMiB ?? 0) + (resident.get(model) || 0);

  const smallestPulled = [...LOCAL_MODEL_TIERS].reverse().find((t) => pulled(t.model));

  if (freeMiB == null || !Number.isFinite(freeMiB)) {

    return preferred || LOCAL_MODEL_TIERS.find((t) => pulled(t.model))?.model || LOCAL_MODEL_TIERS[0].model;

  }

  if (preferred) {

    const tier = LOCAL_MODEL_TIERS.find((t) => t.model === preferred);

    // A model outside the tier table has no measured footprint; trust the pick.

    if (!tier || tier.needMiB <= room(preferred)) return preferred;

  }

  for (const tier of LOCAL_MODEL_TIERS) {

    if (pulled(tier.model) && tier.needMiB <= room(tier.model)) return tier.model;

  }

  return smallestPulled?.model || preferred || LOCAL_MODEL_TIERS[LOCAL_MODEL_TIERS.length - 1].model;

}



/** `http://127.0.0.1:11434/v1` -> `http://127.0.0.1:11434` - `/api` sits above `/v1`. */

export function ollamaOrigin(baseUrl: string): string {

  const origin = String(baseUrl || '').trim().replace(/\/v1\/?$/, '').replace(/\/+$/, '');

  return origin || 'http://127.0.0.1:11434';

}



/** Catalog shown in the Local (Ollama) dropdown whether or not each is pulled. */

export const LOCAL_MODELS: Array<{ id: string; label: string; sizeHint?: string }> = [

  { id: 'qwen3.5:9b', label: 'Qwen3.5 9B - best default', sizeHint: '~6 GB' },

  { id: 'qwen3:8b', label: 'Qwen3 8B', sizeHint: '~5 GB' },

  { id: 'qwen3.5:4b', label: 'Qwen3.5 4B - lighter', sizeHint: '~3 GB' },

  { id: 'qwen3-coder:30b', label: 'Qwen3 Coder 30B - heavy', sizeHint: '~18 GB' },

  { id: 'qwen3.6:27b', label: 'Qwen3.6 27B', sizeHint: '~16 GB' },

  { id: 'gemma3:4b', label: 'Gemma 3 4B', sizeHint: '~3 GB' },

  { id: 'llama3.2:3b', label: 'Llama 3.2 3B', sizeHint: '~2 GB' },

  { id: 'mistral:7b', label: 'Mistral 7B', sizeHint: '~4 GB' },

];



/** Merge the recommended catalog with whatever Ollama already has installed. */

export function buildLocalModelOptions(installed: string[]): Array<{ id: string; label: string; installed: boolean }> {

  const have = new Set(installed);

  const seen = new Set<string>();

  const out: Array<{ id: string; label: string; installed: boolean }> = [];

  for (const m of LOCAL_MODELS) {

    seen.add(m.id);

    const ready = have.has(m.id);

    out.push({

      id: m.id,

      installed: ready,

      label: ready

        ? m.label

        : `${m.label}${m.sizeHint ? ` - ${m.sizeHint}` : ''} - not installed`,

    });

  }

  for (const id of installed) {

    if (seen.has(id)) continue;

    out.push({ id, label: `${id} - installed`, installed: true });

  }

  return out;

}



const DEFAULTS: Record<AIProviderId, { baseUrl: string; model: string }> = {

  builtin: { baseUrl: '', model: 'cuetwin' },

  claude: { baseUrl: 'https://api.anthropic.com', model: 'claude-opus-5' },

  cursor: { baseUrl: '', model: 'auto' },

  grok: { baseUrl: '', model: 'grok-4.6' },

  local: { baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen3.5:9b' },

  openai: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-5.5' },

  openrouter: { baseUrl: 'https://openrouter.ai/api/v1', model: 'openai/gpt-4o-mini' },

  groq: { baseUrl: 'https://api.groq.com/openai/v1', model: 'llama-3.3-70b-versatile' },

  deepseek: { baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash' },

  ollama: { baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen3.5:9b' },

  // Custom is any OpenAI-compatible server and always speaks /chat/completions,

  // even when it is pointed at Ollama's shim - only 'local' gets the native API.

  custom: { baseUrl: 'http://127.0.0.1:11434/v1', model: 'llama3.2' },

};



export const PROVIDER_LABELS: Record<AIProviderId, string> = {

  builtin: 'CueTwin (built-in)',

  claude: 'Claude',

  cursor: 'Cursor',

  grok: 'Grok (xAI)',

  local: 'Local (Ollama)',

  openai: 'OpenAI',

  openrouter: 'OpenRouter',

  groq: 'Groq',

  deepseek: 'DeepSeek',

  ollama: 'Ollama',

  custom: 'Custom OpenAI-compatible',

};



export function providerDefaults(provider: AIProviderId) {

  return DEFAULTS[provider];

}



export function providerSupportsEffort(provider: AIProviderId): boolean {

  return provider !== 'cursor' && provider !== 'builtin' && provider !== 'local' && provider !== 'ollama';

}



export function providerNeedsKey(provider: AIProviderId, transport: AISettings['claudeTransport']): boolean {

  if (provider === 'builtin') return false;

  if (provider === 'claude') return transport === 'api';

  if (provider === 'cursor' || provider === 'grok' || isLocalProvider({ provider })) return false;

  // OpenAI can run through signed-in Codex CLI (ChatGPT subscription) with no API key.

  if (provider === 'openai') return false;

  return true;

}



const FALLBACK: AISettings = {

  provider: 'builtin',

  apiKey: '',

  baseUrl: DEFAULTS.builtin.baseUrl,

  model: DEFAULTS.builtin.model,

  effort: 'medium',

  claudeTransport: 'cli',

  claudeBinPath: '',

  cursorBinPath: '',

  grokBinPath: '',

};



export function loadAISettings(): AISettings {

  try {

    const raw = localStorage.getItem(STORAGE_KEY);

    if (raw) {

      const parsed = JSON.parse(raw) as Partial<AISettings>;

      const provider = normalizeProvider(parsed.provider || FALLBACK.provider);

      const d = DEFAULTS[provider] || DEFAULTS.claude;

      return {

        provider,

        apiKey:

          parsed.apiKey ||

          (provider === 'deepseek'

            ? localStorage.getItem('cuetwin_deepseek_key') || ''

            : '') ||

          localStorage.getItem('cuetwin_openai_key') ||

          '',

        baseUrl: parsed.baseUrl || d.baseUrl,

        model: parsed.model || d.model,

        effort: (parsed.effort as EffortLevel) || 'medium',

        claudeTransport: parsed.claudeTransport === 'api' ? 'api' : 'cli',

        claudeBinPath: parsed.claudeBinPath || '',

        cursorBinPath: parsed.cursorBinPath || '',

        grokBinPath: parsed.grokBinPath || '',

        localThink: parsed.localThink === true,

        trainingCapture: parsed.trainingCapture === true,

      };

    }

  } catch {

    // ignore malformed settings

  }



  const legacy = localStorage.getItem('cuetwin_openai_key') || '';

  if (legacy) {

    return {

      ...FALLBACK,

      provider: 'openai',

      apiKey: legacy,

      baseUrl: DEFAULTS.openai.baseUrl,

      model: DEFAULTS.openai.model,

    };

  }

  return { ...FALLBACK };

}



export function saveAISettings(settings: AISettings) {

  localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));

  if (settings.apiKey) localStorage.setItem('cuetwin_openai_key', settings.apiKey);

  if (settings.provider === 'deepseek' && settings.apiKey) {

    localStorage.setItem('cuetwin_deepseek_key', settings.apiKey);

  }

  else localStorage.removeItem('cuetwin_openai_key');

}



export type AgentDetection = {

  claude: { available: boolean; path: string | null; version: string | null };

  cursor: { available: boolean; path: string | null; version: string | null };

  grok: { available: boolean; path: string | null; version: string | null };

  ollama: { available: boolean; path: string | null; version: string | null; models: string[] };

  codex?: { available: boolean; path: string | null; version: string | null; models?: string[]; signedIn?: boolean };

};



const EMPTY_DETECTION: AgentDetection = {

  claude: { available: false, path: null, version: null },

  cursor: { available: false, path: null, version: null },

  grok: { available: false, path: null, version: null },

  ollama: { available: false, path: null, version: null, models: [] },

  codex: { available: false, path: null, version: null, models: [], signedIn: false },

};



export async function detectAgents(overrides?: Record<string, string>): Promise<AgentDetection> {

  if (!window.cuetwin?.detectAgents) return EMPTY_DETECTION;

  try {

    const result = await window.cuetwin.detectAgents(overrides);

    return { ...EMPTY_DETECTION, ...(result as AgentDetection) };

  } catch {

    return EMPTY_DETECTION;

  }

}



export async function probeOllama(): Promise<boolean> {

  try {

    const res = await fetch('http://127.0.0.1:11434/api/tags', { method: 'GET' });

    return res.ok;

  } catch {

    return false;

  }

}



/** Ask Ollama directly (works even when the CLI is not on PATH). */

export async function listOllamaModels(baseUrl = 'http://127.0.0.1:11434'): Promise<string[]> {

  try {

    const res = await fetch(`${ollamaOrigin(baseUrl)}/api/tags`, { signal: AbortSignal.timeout(3000) });

    if (!res.ok) return [];

    const data = (await res.json()) as { models?: Array<{ name: string }> };

    return (data.models || []).map((m) => m.name);

  } catch {

    return [];

  }

}



/**

 * Models Ollama has loaded right now, with how much of each sits in VRAM.

 * `size_vram` is bytes on the wire; below what `size` reports, the model is

 * partly on the CPU and only the GPU share counts toward fitting.

 */

export async function listResidentOllamaModels(baseUrl = 'http://127.0.0.1:11434'): Promise<ResidentOllamaModel[]> {

  try {

    const res = await fetch(`${ollamaOrigin(baseUrl)}/api/ps`, { signal: AbortSignal.timeout(3000) });

    if (!res.ok) return [];

    const data = (await res.json()) as { models?: Array<{ name?: string; model?: string; size_vram?: number }> };

    return (data.models || [])

      .map((m) => ({

        model: String(m.model || m.name || ''),

        sizeVramMiB: typeof m.size_vram === 'number' && m.size_vram > 0 ? Math.round(m.size_vram / (1024 * 1024)) : 0,

      }))

      .filter((m) => m.model);

  } catch {

    return [];

  }

}



/**

 * Installed models with the two facts the picker gates on. Ollama reports the

 * on-disk size only from `/api/tags`, so it is read here rather than per model.

 */

export type OllamaModelFacts = { name: string; sizeMiB: number | null; capabilities: string[] | null };



export async function listOllamaModelDetails(baseUrl = 'http://127.0.0.1:11434'): Promise<OllamaModelFacts[]> {

  try {

    const res = await fetch(`${ollamaOrigin(baseUrl)}/api/tags`, { signal: AbortSignal.timeout(3000) });

    if (!res.ok) return [];

    const data = (await res.json()) as { models?: Array<{ name: string; size?: number; capabilities?: string[] }> };

    return (data.models || []).map((m) => ({

      name: m.name,

      sizeMiB: typeof m.size === 'number' && m.size > 0 ? Math.round(m.size / (1024 * 1024)) : null,

      capabilities: Array.isArray(m.capabilities) ? m.capabilities : null,

    }));

  } catch {

    return [];

  }

}



/** Is an Ollama server answering at all? Used before committing to a turn. */
export async function ollamaReachable(baseUrl = 'http://127.0.0.1:11434'): Promise<boolean> {

  try {

    const res = await fetch(`${ollamaOrigin(baseUrl)}/api/version`, { signal: AbortSignal.timeout(2500) });

    return res.ok;

  } catch {

    return false;

  }

}



export type OllamaWarmResult = {

  ok: boolean;

  ms: number;

  /** Share of the loaded model that sits in VRAM: 1 is fully on the GPU. */

  vramShare: number | null;

  error?: string;

};



/**

 * Load a model before the real request, at the context size the turn will use.

 *

 * Ollama loads on first use, and a cold 8B on a busy card can take minutes -

 * time the chat request would otherwise spend looking like a hang. Warming it

 * separately makes that wait visible, bounded and reportable, and asking for

 * the same `num_ctx` matters: a different one makes Ollama unload the model

 * and load it a second time.

 */

export async function warmOllamaModel(

  model: string,

  {

    baseUrl = 'http://127.0.0.1:11434',

    numCtx,

    signal,

    timeoutMs = 180_000,

  }: { baseUrl?: string; numCtx?: number; signal?: AbortSignal; timeoutMs?: number } = {},

): Promise<OllamaWarmResult> {

  const origin = ollamaOrigin(baseUrl);

  const started = Date.now();

  const timeout = AbortSignal.timeout(timeoutMs);

  try {

    const res = await fetch(`${origin}/api/generate`, {

      method: 'POST',

      headers: { 'Content-Type': 'application/json' },

      body: JSON.stringify({

        model,

        prompt: '',

        keep_alive: '30m',

        stream: false,

        ...(numCtx ? { options: { num_ctx: numCtx } } : {}),

      }),

      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,

    });

    if (!res.ok) {

      const text = (await res.text().catch(() => '')).trim().slice(0, 300);

      return { ok: false, ms: Date.now() - started, vramShare: null, error: text || `HTTP ${res.status}` };

    }

    await res.json().catch(() => null);

  } catch {

    return {

      ok: false,

      ms: Date.now() - started,

      vramShare: null,

      error: signal?.aborted ? 'cancelled' : `${model} did not finish loading within ${Math.round(timeoutMs / 1000)}s`,

    };

  }

  // How much of it actually reached the GPU: a model that spilled into system

  // RAM answers so slowly that saying so up front is the whole point.

  let vramShare: number | null = null;

  try {

    const res = await fetch(`${origin}/api/ps`, { signal: AbortSignal.timeout(3000) });

    const data = (await res.json()) as {

      models?: Array<{ model?: string; name?: string; size?: number; size_vram?: number }>;

    };

    const entry = (data.models || []).find((m) => (m.model || m.name) === model);

    if (entry?.size) vramShare = Math.max(0, Math.min(1, (entry.size_vram || 0) / entry.size));

  } catch {

    vramShare = null;

  }

  return { ok: true, ms: Date.now() - started, vramShare };

}



/**

 * What one model can do, straight from Ollama. Older servers omit

 * `capabilities` from `/api/tags`, and this is the only place that lists

 * whether a model can call tools - a model without that capability answers in

 * prose no matter how it is prompted.

 */

export async function showOllamaModel(

  name: string,

  baseUrl = 'http://127.0.0.1:11434',

): Promise<{ capabilities: string[] } | null> {

  if (!name) return null;

  try {

    const res = await fetch(`${ollamaOrigin(baseUrl)}/api/show`, {

      method: 'POST',

      headers: { 'Content-Type': 'application/json' },

      body: JSON.stringify({ name }),

      signal: AbortSignal.timeout(10_000),

    });

    if (!res.ok) return null;

    const data = (await res.json()) as { capabilities?: string[] };

    return { capabilities: Array.isArray(data.capabilities) ? data.capabilities : [] };

  } catch {

    return null;

  }

}



export function pickBestLocalModel(installed: string[]): string {

  for (const preferred of LOCAL_MODEL_PREFERENCE) {

    if (installed.includes(preferred)) return preferred;

  }

  return installed[0] || DEFAULTS.local.model;

}





export type OpenAIModelInfo = { id: string; label: string; api?: boolean };





/**

 * Kick the selected Ollama model into VRAM so the first chat turn is not a

 * cold load. An empty `messages` array makes Ollama load without generating,

 * and the window must match what chat asks for: a model loaded at a smaller

 * `num_ctx` is thrown away and reloaded the moment a real turn wants more.

 */

export async function warmOllama(model: string, baseUrl = 'http://127.0.0.1:11434'): Promise<void> {

  if (!model) return;

  try {

    await fetch(`${ollamaOrigin(baseUrl)}/api/chat`, {

      method: 'POST',

      headers: { 'Content-Type': 'application/json' },

      body: JSON.stringify({

        model,

        messages: [],

        stream: false,

        keep_alive: '30m',

        options: { num_ctx: 8192 },

      }),

      signal: AbortSignal.timeout(120_000),

    });

  } catch {

    // Best-effort; chat path reports real failures.

  }

}



export async function listClaudeModels(settings: AISettings): Promise<Array<{ id: string; label: string }>> {
  try {
    const result = await window.cuetwin?.listClaudeModels?.({
      transport: settings.claudeTransport,
      binPath: settings.claudeBinPath,
      apiKey: settings.claudeTransport === 'api' ? settings.apiKey : undefined,
      baseUrl: settings.baseUrl,
    });
    if (result?.models?.length) return result.models;
  } catch { /* Use the offline catalog until discovery recovers. */ }
  return CLAUDE_MODELS;
}

export async function listOpenAIModels(): Promise<{

  models: OpenAIModelInfo[];

  source: string;

  signedIn: boolean;

  note?: string;

}> {

  try {

    const res = await window.cuetwin?.listOpenAIModels?.();

    if (res?.models?.length) {

      return {

        models: res.models,

        source: res.source || 'codex-cache',

        signedIn: !!res.signedIn,

        note: res.note,

      };

    }

  } catch {

    // fall through

  }

  return { models: OPENAI_MODELS, source: 'fallback', signedIn: false };

}

