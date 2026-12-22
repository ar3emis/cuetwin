/**
 * One request/response shape for every model backend the agent can talk to.
 *
 * The agent loop only ever sees `Transport.complete`: it hands over the system
 * prompt, the conversation so far and the tool catalog, and gets back text plus
 * zero or more tool calls. Each adapter below owns exactly one wire format -
 * Ollama's native /api/chat, an OpenAI-style /chat/completions endpoint, the
 * Anthropic Messages API, or a CLI process that answers with a JSON envelope -
 * and knows nothing about editing. Keeping the wire formats out of the loop is
 * what lets one loop, with one set of rules, drive every provider.
 */
import type { AGENT_TOOLS, ToolProgress } from './tools';
import { asArgObject, extractAgentPlan, extractEmbeddedToolCalls, realPlanActions } from './agentPlan';

export type AgentTool = (typeof AGENT_TOOLS)[number];

export type ToolCall = { id: string; name: string; arguments: Record<string, unknown> };

export type TransportResult = {
  text: string;
  toolCalls: ToolCall[];
  stopReason: 'end' | 'tool_use' | 'max_tokens' | 'error';
  usage?: { promptTokens?: number; replyTokens?: number };
};

/** A still from view_timeline. CLI backends open the file; API backends get the bytes. */
export type ChatImage = { label: string; path: string; dataBase64?: string };

/**
 * Provider-neutral conversation. Tool results carry both the call id (what
 * OpenAI and Anthropic match on) and the tool name (what Ollama matches on), so
 * no adapter has to keep its own id table.
 */
export type ChatMessage =
  | { role: 'user'; content: string; images?: ChatImage[] }
  | { role: 'assistant'; content: string; toolCalls?: ToolCall[] }
  | { role: 'tool'; callId: string; name: string; content: string };

export type TransportRequest = {
  system: string;
  messages: ChatMessage[];
  tools: AgentTool[];
  /** Ask the backend to call this tool now. Honoured natively where the API allows it. */
  forceTool?: string;
  maxReplyTokens: number;
  signal?: AbortSignal;
  onProgress?: ToolProgress;
};

export interface Transport {
  readonly kind: 'ollama' | 'openai' | 'anthropic' | 'cli';
  complete(req: TransportRequest): Promise<TransportResult>;
}

// ---------------------------------------------------------------------------
// Errors
//
// A transport failure is never turned into assistant prose: it is thrown, the
// UI prints it with an "Error:" prefix, and the transcript stays honest about
// what the model did and did not do.
// ---------------------------------------------------------------------------

export type AgentErrorKind = 'unreachable' | 'timeout' | 'http' | 'context' | 'config' | 'empty';

export class AgentError extends Error {
  readonly provider: string;
  readonly model: string;
  readonly kind: AgentErrorKind;

  constructor(message: string, info: { provider: string; model: string; kind: AgentErrorKind }) {
    super(message);
    this.name = 'AgentError';
    this.provider = info.provider;
    this.model = info.model;
    this.kind = info.kind;
  }
}

export class AgentCancelledError extends Error {
  constructor(message = 'Stopped.') {
    super(message);
    this.name = 'AgentCancelledError';
  }
}

// ---------------------------------------------------------------------------
// Shared fetch plumbing
// ---------------------------------------------------------------------------

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const defaultFetch: FetchLike = (input, init) => fetch(input, init);

const DEFAULT_TIMEOUT_MS = 600_000;

function withTimeout(user: AbortSignal | undefined, ms: number): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  if (!user) return timeout;
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([user, timeout]);
  return timeout;
}

function errorDetail(err: unknown): string {
  if (err instanceof Error) return err.message || err.name;
  if (typeof err === 'string') return err;
  if (err && typeof err === 'object' && 'message' in err) {
    return String((err as { message?: unknown }).message || '');
  }
  return String(err);
}

function isFetchTimeout(err: unknown): boolean {
  // Chromium AbortSignal.timeout() -> DOMException TimeoutError / "signal timed out".
  // Electron sometimes rejects with a bare string; AbortSignal.any may use AbortError.
  // Never treat these as "the server is down".
  if (err == null) return false;
  const name =
    typeof err === 'object' && err && 'name' in err ? String((err as { name?: string }).name || '') : '';
  const cause =
    typeof err === 'object' && err && 'cause' in err ? errorDetail((err as { cause?: unknown }).cause) : '';
  const blob = `${name} ${errorDetail(err)} ${cause}`;
  return (
    name === 'AbortError' ||
    name === 'TimeoutError' ||
    /signal timed out/i.test(blob) ||
    /the operation was aborted/i.test(blob) ||
    /timed?\s*out/i.test(blob)
  );
}

/** Server messages that mean "the prompt did not fit", whichever backend said it. */
function kindForServerError(message: string): AgentErrorKind {
  return /context size|n_ctx|context length|context window|too long|too many tokens|maximum context/i.test(message)
    ? 'context'
    : 'http';
}

type RequestContext = {
  provider: string;
  model: string;
  signal?: AbortSignal;
  timeoutMs: number;
  /** Appended to "could not reach" errors - e.g. how to start the local server. */
  unreachableHint?: string;
  /**
   * Aborts when a streamed reply goes quiet. Reported as a stall with its own
   * message, never as the user pressing Stop.
   */
  stall?: { signal: AbortSignal; fired: () => boolean; message: () => string };
};

/**
 * The user's Stop button is checked before anything else: an aborted fetch
 * rejects with the same AbortError a timeout does, and reporting a cancel as
 * "the model timed out" is exactly the confusion this avoids.
 */
async function send(fetchImpl: FetchLike, url: string, init: RequestInit, ctx: RequestContext): Promise<Response> {
  const deadline = withTimeout(ctx.signal, ctx.timeoutMs);
  const signal = ctx.stall ? AbortSignal.any([deadline, ctx.stall.signal]) : deadline;
  try {
    return await fetchImpl(url, { ...init, signal });
  } catch (err) {
    if (ctx.signal?.aborted) throw new AgentCancelledError();
    if (ctx.stall?.fired()) {
      throw new AgentError(ctx.stall.message(), { provider: ctx.provider, model: ctx.model, kind: 'timeout' });
    }
    if (isFetchTimeout(err)) {
      throw new AgentError(
        `${ctx.provider} (${ctx.model}) did not answer within ${Math.round(ctx.timeoutMs / 1000)}s.`,
        { provider: ctx.provider, model: ctx.model, kind: 'timeout' },
      );
    }
    throw new AgentError(`Could not reach ${url} - ${errorDetail(err)}.${ctx.unreachableHint ? ` ${ctx.unreachableHint}` : ''}`, {
      provider: ctx.provider,
      model: ctx.model,
      kind: 'unreachable',
    });
  }
}

async function readServerError(res: Response): Promise<string> {
  let text = '';
  try {
    text = await res.text();
  } catch {
    text = '';
  }
  try {
    const data = JSON.parse(text) as { error?: { message?: string } | string };
    if (typeof data.error === 'string') return data.error;
    if (data.error?.message) return data.error.message;
  } catch {
    /* not JSON */
  }
  return text.trim().slice(0, 400) || `HTTP ${res.status}`;
}

async function throwIfNotOk(res: Response, ctx: RequestContext): Promise<void> {
  if (res.ok) return;
  const message = await readServerError(res);
  throw new AgentError(`${ctx.provider} error (${ctx.model}): ${message}`, {
    provider: ctx.provider,
    model: ctx.model,
    kind: kindForServerError(message),
  });
}

/** Call ids must be unique across the rounds of one turn, so each adapter counts. */
function callIdFactory(prefix: string) {
  let seq = 0;
  return (name: string) => `${prefix}_${seq++}_${name}`;
}

function toolNames(tools: AgentTool[]): Set<string> {
  return new Set(tools.map((t) => t.function.name));
}

// ---------------------------------------------------------------------------
// Ollama native /api/chat
//
// Ollama's OpenAI-compatible shim drops `options` on the floor, so there is no
// way through it to ask for a bigger context window; /api/chat honours
// options.num_ctx, streams, and reports how many prompt tokens it actually
// evaluated - which is how the loop notices a silently truncated prompt.
// ---------------------------------------------------------------------------

type OllamaWireToolCall = { function: { name: string; arguments: unknown } };

type OllamaWireMessage = {
  role: string;
  content: string;
  images?: string[];
  tool_name?: string;
  tool_calls?: Array<{ function: { name: string; arguments: Record<string, unknown> } }>;
};

type OllamaEvent = {
  message?: { content?: string; thinking?: string; tool_calls?: OllamaWireToolCall[] };
  thinking?: string;
  done?: boolean;
  done_reason?: string;
  prompt_eval_count?: number;
  eval_count?: number;
  error?: string;
};

function toOllamaMessages(system: string, messages: ChatMessage[]): OllamaWireMessage[] {
  const out: OllamaWireMessage[] = [{ role: 'system', content: system }];
  for (const m of messages) {
    if (m.role === 'tool') {
      out.push({ role: 'tool', content: m.content, tool_name: m.name });
      continue;
    }
    if (m.role === 'assistant') {
      out.push({
        role: 'assistant',
        content: m.content,
        ...(m.toolCalls?.length
          ? { tool_calls: m.toolCalls.map((c) => ({ function: { name: c.name, arguments: c.arguments } })) }
          : {}),
      });
      continue;
    }
    // Stills ride in `images`; the labels stay in the text so the model can
    // tell which timecode each frame came from.
    const images = (m.images || []).map((i) => i.dataBase64).filter((d): d is string => Boolean(d));
    const labels = (m.images || []).map((i) => i.label).join('\n');
    out.push({
      role: 'user',
      content: labels ? `${m.content}\n${labels}` : m.content,
      ...(images.length ? { images } : {}),
    });
  }
  return out;
}

export type OllamaTransportOptions = {
  /** `http://127.0.0.1:11434` - the origin above /api. */
  origin: string;
  model: string;
  provider: string;
  numCtx: number;
  think: boolean;
  temperature: number;
  timeoutMs?: number;
  /** Give up if nothing at all has come back by now. */
  firstTokenMs?: number;
  /** Give up if a reply that had started goes quiet for this long. */
  stallMs?: number;
  keepAlive?: string;
  fetchImpl?: FetchLike;
};

/**
 * A deadline that every chunk pushes back.
 *
 * The flat request timeout can only say "nothing for ten minutes", which is
 * both too long to wait and too vague to act on. Watching the gaps instead
 * lets a stuck local model fail in a couple of minutes with a reason.
 */
class StallGuard {
  readonly controller = new AbortController();
  fired = false;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private ms: number) {
    this.touch(ms);
  }

  touch(ms = this.ms) {
    this.ms = ms;
    if (this.timer) clearTimeout(this.timer);
    if (!Number.isFinite(ms) || ms <= 0) return;
    this.timer = setTimeout(() => {
      this.fired = true;
      this.controller.abort();
    }, ms);
  }

  stop() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}

export function createOllamaTransport(opts: OllamaTransportOptions): Transport {
  const fetchImpl = opts.fetchImpl || defaultFetch;
  const nextId = callIdFactory('call');
  const url = `${opts.origin}/api/chat`;
  const ctx: RequestContext = {
    provider: opts.provider,
    model: opts.model,
    timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    unreachableHint: 'Is `ollama serve` running?',
  };

  return {
    kind: 'ollama',
    async complete(req) {
      // Loading is the slow part, so the first token gets a longer leash than
      // the gaps that follow it.
      const firstTokenMs = opts.firstTokenMs ?? ctx.timeoutMs;
      const stallMs = opts.stallMs ?? ctx.timeoutMs;
      const guard = new StallGuard(firstTokenMs);
      let started = false;
      const reqCtx: RequestContext = {
        ...ctx,
        signal: req.signal,
        stall: {
          signal: guard.controller.signal,
          fired: () => guard.fired,
          message: () =>
            started
              ? `${ctx.provider} (${ctx.model}) stopped mid-answer - nothing for ${Math.round(stallMs / 1000)}s. The GPU may be busy; free some VRAM or switch to the bundled CueTwin AI.`
              : `${ctx.provider} (${ctx.model}) did not start answering within ${Math.round(firstTokenMs / 1000)}s. It is probably still loading on a busy GPU - free some VRAM, pick a smaller model, or switch to the bundled CueTwin AI.`,
        },
      };
      const res = await send(
        fetchImpl,
        url,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: opts.model,
            messages: toOllamaMessages(req.system, req.messages),
            ...(req.tools.length ? { tools: req.tools } : {}),
            stream: true,
            think: opts.think,
            keep_alive: opts.keepAlive ?? '30m',
            options: {
              temperature: opts.temperature,
              num_predict: req.maxReplyTokens,
              num_ctx: opts.numCtx,
            },
          }),
        },
        reqCtx,
      ).catch((err) => {
        // Every way out of this call has to disarm the watchdog, or it fires
        // into an abandoned request long after the turn ended.
        guard.stop();
        throw err;
      });
      try {
        await throwIfNotOk(res, reqCtx);
      } catch (err) {
        guard.stop();
        throw err;
      }

      const reader = res.body?.getReader();
      if (!reader) {
        guard.stop();
        throw new AgentError('Ollama returned no response body.', { provider: ctx.provider, model: ctx.model, kind: 'http' });
      }

      let content = '';
      // Tool calls arrive one chunk at a time; a later chunk never repeats an
      // earlier one, so they accumulate rather than replace.
      const calls: OllamaWireToolCall[] = [];
      let doneReason = '';
      let usage: TransportResult['usage'];

      const ingest = (line: string) => {
        const s = line.trim();
        if (!s) return;
        let evt: OllamaEvent;
        try {
          evt = JSON.parse(s) as OllamaEvent;
        } catch {
          return;
        }
        if (evt.error) {
          throw new AgentError(`${ctx.provider} error (${ctx.model}): ${evt.error}`, {
            provider: ctx.provider,
            model: ctx.model,
            kind: kindForServerError(evt.error),
          });
        }
        const msg = evt.message || {};
        const thought = String(msg.thinking || evt.thinking || '');
        if (thought) req.onProgress?.(thought, 'thinking');
        if (typeof msg.content === 'string' && msg.content) {
          content += msg.content;
          req.onProgress?.(msg.content, 'thinking');
        }
        if (Array.isArray(msg.tool_calls)) calls.push(...msg.tool_calls);
        if (evt.done) {
          doneReason = String(evt.done_reason || '');
          usage = { promptTokens: evt.prompt_eval_count, replyTokens: evt.eval_count };
        }
      };

      const decoder = new TextDecoder();
      let buf = '';
      try {
        while (true) {
          if (req.signal?.aborted) throw new AgentCancelledError();
          const { done, value } = await reader.read();
          if (done) break;
          // Anything at all counts as alive; from here the shorter gap budget
          // applies, because loading is over.
          started = true;
          guard.touch(stallMs);
          buf += decoder.decode(value, { stream: true });
          const lines = buf.split(/\r?\n/);
          buf = lines.pop() || '';
          for (const line of lines) ingest(line);
        }
        if (buf.trim()) ingest(buf);
      } catch (err) {
        try {
          await reader.cancel();
        } catch {
          /* already closed */
        }
        if (err instanceof AgentCancelledError || req.signal?.aborted) throw new AgentCancelledError();
        if (err instanceof AgentError) throw err;
        if (isFetchTimeout(err)) {
          // A reply that was cut off mid-stream is still a reply.
          if (!content.trim() && !calls.length) {
            throw new AgentError(
              guard.fired ? reqCtx.stall!.message() : `${ctx.provider} (${ctx.model}) stopped answering after ${Math.round(reqCtx.timeoutMs / 1000)}s.`,
              { provider: ctx.provider, model: ctx.model, kind: 'timeout' },
            );
          }
          doneReason = 'length';
        } else {
          throw new AgentError(`${ctx.provider} stream failed: ${errorDetail(err)}`, {
            provider: ctx.provider,
            model: ctx.model,
            kind: 'http',
          });
        }
      } finally {
        guard.stop();
      }

      let toolCalls: ToolCall[] = calls.map((c) => ({
        id: nextId(c.function.name),
        name: String(c.function.name || ''),
        arguments: asArgObject(c.function.arguments),
      }));

      // Some templates emit the call as text instead of `tool_calls`. Only a
      // reply that is nothing but one well-formed block is trusted; prose that
      // merely mentions a tool stays prose.
      if (!toolCalls.length && /^<tool_call>[\s\S]*<\/tool_call>$/i.test(content.trim())) {
        const embedded = extractEmbeddedToolCalls(content, toolNames(req.tools));
        if (embedded.length) {
          console.info('[agent] ollama sent the tool call as text; parsed it from <tool_call>');
          toolCalls = embedded.map((c) => ({ id: nextId(c.name), name: c.name, arguments: c.args }));
          content = '';
        }
      }

      return {
        text: content,
        toolCalls,
        stopReason: toolCalls.length ? 'tool_use' : doneReason === 'length' ? 'max_tokens' : 'end',
        usage,
      };
    },
  };
}

// ---------------------------------------------------------------------------
// OpenAI-compatible /chat/completions (OpenAI, OpenRouter, Groq, DeepSeek, custom)
// ---------------------------------------------------------------------------

type OpenAIWireMessage =
  | { role: 'system' | 'user'; content: string | Array<Record<string, unknown>> }
  | {
      role: 'assistant';
      content: string | null;
      tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>;
    }
  | { role: 'tool'; tool_call_id: string; content: string };

type OpenAIResponse = {
  choices?: Array<{
    message?: {
      content?: string | null;
      tool_calls?: Array<{ id?: string; function: { name: string; arguments: unknown } }>;
    };
    finish_reason?: string;
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
  error?: { message?: string };
};

function toOpenAIMessages(system: string, messages: ChatMessage[]): OpenAIWireMessage[] {
  const out: OpenAIWireMessage[] = [{ role: 'system', content: system }];
  for (const m of messages) {
    if (m.role === 'tool') {
      out.push({ role: 'tool', tool_call_id: m.callId, content: m.content });
      continue;
    }
    if (m.role === 'assistant') {
      out.push({
        role: 'assistant',
        content: m.content || null,
        ...(m.toolCalls?.length
          ? {
              tool_calls: m.toolCalls.map((c) => ({
                id: c.id,
                type: 'function' as const,
                function: { name: c.name, arguments: JSON.stringify(c.arguments) },
              })),
            }
          : {}),
      });
      continue;
    }
    if (!m.images?.length) {
      out.push({ role: 'user', content: m.content });
      continue;
    }
    // Vision-capable endpoints accept image_url parts; text-only ones ignore
    // them rather than erroring, so this is safe either way.
    out.push({
      role: 'user',
      content: [
        { type: 'text', text: m.content },
        ...m.images.flatMap((img) => [
          { type: 'text', text: img.label },
          img.dataBase64
            ? { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${img.dataBase64}` } }
            : { type: 'text', text: '(frame unavailable)' },
        ]),
      ],
    });
  }
  return out;
}

export type OpenAITransportOptions = {
  /** Base URL up to (not including) `/chat/completions`. */
  baseUrl: string;
  apiKey: string;
  model: string;
  provider: string;
  temperature: number;
  timeoutMs?: number;
  extraHeaders?: Record<string, string>;
  fetchImpl?: FetchLike;
};

export function createOpenAITransport(opts: OpenAITransportOptions): Transport {
  const fetchImpl = opts.fetchImpl || defaultFetch;
  const nextId = callIdFactory('call');
  const url = `${opts.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const ctx: RequestContext = {
    provider: opts.provider,
    model: opts.model,
    timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  };
  const headers: Record<string, string> = { 'Content-Type': 'application/json', ...(opts.extraHeaders || {}) };
  if (opts.apiKey) headers.Authorization = `Bearer ${opts.apiKey}`;

  return {
    kind: 'openai',
    async complete(req) {
      const reqCtx = { ...ctx, signal: req.signal };
      const res = await send(
        fetchImpl,
        url,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            model: opts.model,
            messages: toOpenAIMessages(req.system, req.messages),
            ...(req.tools.length
              ? {
                  tools: req.tools,
                  tool_choice: req.forceTool ? { type: 'function', function: { name: req.forceTool } } : 'auto',
                }
              : {}),
            temperature: opts.temperature,
            max_tokens: req.maxReplyTokens,
          }),
        },
        reqCtx,
      );
      await throwIfNotOk(res, reqCtx);

      let data: OpenAIResponse;
      try {
        data = (await res.json()) as OpenAIResponse;
      } catch (err) {
        throw new AgentError(`${ctx.provider} returned unreadable JSON: ${errorDetail(err)}`, {
          provider: ctx.provider,
          model: ctx.model,
          kind: 'http',
        });
      }
      const choice = data.choices?.[0];
      const msg = choice?.message;
      if (!msg) {
        throw new AgentError(`${ctx.provider} (${ctx.model}) returned an empty response.`, {
          provider: ctx.provider,
          model: ctx.model,
          kind: 'empty',
        });
      }
      const toolCalls: ToolCall[] = (msg.tool_calls || [])
        .filter((c) => c?.function?.name)
        .map((c) => ({
          id: c.id || nextId(c.function.name),
          name: c.function.name,
          arguments: asArgObject(c.function.arguments),
        }));
      return {
        text: String(msg.content || ''),
        toolCalls,
        stopReason: toolCalls.length ? 'tool_use' : choice?.finish_reason === 'length' ? 'max_tokens' : 'end',
        usage: data.usage
          ? { promptTokens: data.usage.prompt_tokens, replyTokens: data.usage.completion_tokens }
          : undefined,
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Anthropic Messages API
// ---------------------------------------------------------------------------

type AnthropicBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_result'; tool_use_id: string; content: string };

type AnthropicMessage = { role: 'user' | 'assistant'; content: AnthropicBlock[] };

type AnthropicResponse = {
  content?: AnthropicBlock[];
  stop_reason?: string;
  usage?: { input_tokens?: number; output_tokens?: number };
  error?: { message?: string };
};

/**
 * The API wants strict user/assistant alternation and tool results at the
 * head of a user turn, so neighbouring same-role messages (a batch of tool
 * results followed by the stills they produced) collapse into one turn.
 */
function toAnthropicMessages(messages: ChatMessage[]): AnthropicMessage[] {
  const out: AnthropicMessage[] = [];
  const push = (role: 'user' | 'assistant', blocks: AnthropicBlock[]) => {
    if (!blocks.length) return;
    const last = out[out.length - 1];
    if (last && last.role === role) last.content.push(...blocks);
    else out.push({ role, content: blocks });
  };
  for (const m of messages) {
    if (m.role === 'tool') {
      push('user', [{ type: 'tool_result', tool_use_id: m.callId, content: m.content }]);
      continue;
    }
    if (m.role === 'assistant') {
      const blocks: AnthropicBlock[] = [];
      const text = m.content.trim();
      if (text) blocks.push({ type: 'text', text });
      for (const c of m.toolCalls || []) blocks.push({ type: 'tool_use', id: c.id, name: c.name, input: c.arguments });
      push('assistant', blocks);
      continue;
    }
    const blocks: AnthropicBlock[] = [];
    if (m.content.trim()) blocks.push({ type: 'text', text: m.content });
    for (const img of m.images || []) {
      blocks.push({ type: 'text', text: img.label });
      if (img.dataBase64) {
        blocks.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: img.dataBase64 } });
      }
    }
    push('user', blocks);
  }
  while (out.length && out[0].role !== 'user') out.shift();
  return out;
}

export type AnthropicTransportOptions = {
  baseUrl: string;
  apiKey: string;
  model: string;
  provider: string;
  timeoutMs?: number;
  fetchImpl?: FetchLike;
};

export function createAnthropicTransport(opts: AnthropicTransportOptions): Transport {
  const fetchImpl = opts.fetchImpl || defaultFetch;
  const url = `${opts.baseUrl.replace(/\/+$/, '')}/v1/messages`;
  const ctx: RequestContext = {
    provider: opts.provider,
    model: opts.model,
    timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  };

  return {
    kind: 'anthropic',
    async complete(req) {
      const reqCtx = { ...ctx, signal: req.signal };
      const res = await send(
        fetchImpl,
        url,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-api-key': opts.apiKey,
            'anthropic-version': '2023-06-01',
            'anthropic-dangerous-direct-browser-access': 'true',
          },
          body: JSON.stringify({
            model: opts.model,
            max_tokens: req.maxReplyTokens,
            system: req.system,
            messages: toAnthropicMessages(req.messages),
            tools: req.tools.map((t) => ({
              name: t.function.name,
              description: t.function.description,
              input_schema: t.function.parameters,
            })),
            ...(req.forceTool ? { tool_choice: { type: 'tool', name: req.forceTool } } : {}),
          }),
        },
        reqCtx,
      );
      await throwIfNotOk(res, reqCtx);

      let data: AnthropicResponse;
      try {
        data = (await res.json()) as AnthropicResponse;
      } catch (err) {
        throw new AgentError(`${ctx.provider} returned unreadable JSON: ${errorDetail(err)}`, {
          provider: ctx.provider,
          model: ctx.model,
          kind: 'http',
        });
      }
      const content = data.content || [];
      const toolCalls: ToolCall[] = content
        .filter((c): c is Extract<AnthropicBlock, { type: 'tool_use' }> => c.type === 'tool_use')
        .map((c) => ({ id: c.id, name: c.name, arguments: asArgObject(c.input) }));
      const text = content
        .filter((c): c is Extract<AnthropicBlock, { type: 'text' }> => c.type === 'text')
        .map((c) => c.text)
        .join('\n');
      const stop = String(data.stop_reason || '');
      return {
        text,
        toolCalls,
        stopReason: toolCalls.length ? 'tool_use' : stop === 'max_tokens' ? 'max_tokens' : 'end',
        usage: data.usage ? { promptTokens: data.usage.input_tokens, replyTokens: data.usage.output_tokens } : undefined,
      };
    },
  };
}

// ---------------------------------------------------------------------------
// CLI agents (Claude Code, Cursor, Grok, Codex)
//
// A CLI agent is a fresh process per turn, so instead of native tool calling
// it gets the tool catalog plus the running transcript and answers with a JSON
// plan. The plan's actions become tool calls; their results are quoted back in
// the next prompt.
// ---------------------------------------------------------------------------

export type CliBackend = 'claude' | 'cursor' | 'grok' | 'codex';

/** How each CLI backend is named in errors and the progress feed. */
export const CLI_LABELS: Record<CliBackend, string> = {
  claude: 'Claude',
  cursor: 'Cursor',
  grok: 'Grok',
  codex: 'Codex',
};

/** The slice of the preload bridge a CLI turn needs. */
export type CliBridge = {
  runAgent: (payload: {
    backend: string;
    model?: string;
    effort?: string;
    prompt: string;
    binPath?: string;
    jobId?: string;
    timeoutMs?: number;
  }) => Promise<{ ok: boolean; text: string; error?: string; cancelled?: boolean }>;
  cancelAgent?: (jobId?: string) => Promise<unknown>;
  onAgentProgress?: (
    handler: (payload: { jobId?: string; message: string; kind?: 'thinking' | 'tool' | 'status' }) => void,
  ) => () => void;
};

export type CliTransportOptions = {
  backend: CliBackend;
  model: string;
  effort?: string;
  binPath?: string;
  provider: string;
  maxRounds: number;
  timeoutMs?: number;
  bridge: CliBridge | undefined;
};

function toolListing(tools: AgentTool[]): string {
  return tools
    .map((t) => {
      const props =
        (t.function.parameters as unknown as { properties?: Record<string, { type?: string }> })?.properties || {};
      const params = Object.keys(props).length
        ? Object.entries(props)
            .map(([key, value]) => `${key}: ${value?.type || 'any'}`)
            .join(', ')
        : 'no arguments';
      return `- ${t.function.name}(${params})\n    ${t.function.description}`;
    })
    .join('\n');
}

/**
 * Everything up to the first tool call reads as the conversation; everything
 * after it is this turn's working transcript - calls with their results,
 * stills to open, and any nudges from the loop.
 */
function splitCliTranscript(messages: ChatMessage[]): { conversation: string[]; results: string[] } {
  const conversation: string[] = [];
  const results: string[] = [];
  const argsByCall = new Map<string, Record<string, unknown>>();
  let working = false;
  for (const m of messages) {
    if (m.role === 'assistant' && m.toolCalls?.length) working = true;
    if (m.role === 'tool') working = true;
    if (!working) {
      conversation.push(`${m.role.toUpperCase()}: ${m.content}`);
      continue;
    }
    if (m.role === 'assistant') {
      for (const c of m.toolCalls || []) argsByCall.set(c.id, c.arguments);
      if (m.content.trim()) results.push(`Your note: "${m.content.trim()}"`);
      continue;
    }
    if (m.role === 'tool') {
      results.push(`${m.name}(${JSON.stringify(argsByCall.get(m.callId) || {})}) -> ${m.content}`);
      continue;
    }
    if (m.images?.length) {
      // The CLI can open image files itself, so it gets paths, not bytes.
      results.push(
        [
          'FRAMES TO LOOK AT - use your Read tool on each of these image files before you answer.',
          'They are stills from the timeline; the label gives the timecode each one came from:',
          ...m.images.map((f) => `  ${f.path}   (${f.label})`),
        ].join('\n'),
      );
      continue;
    }
    results.push(`NOTE FROM CUETWIN: ${m.content}`);
  }
  return { conversation, results };
}

function cliPrompt(req: TransportRequest, round: number, maxRounds: number): string {
  const { conversation, results } = splitCliTranscript(req.messages);
  return [
    req.system,
    '',
    'You edit the project only by calling tools. Reply with a single JSON object and nothing else:',
    '{"say": "short note", "actions": [{"tool": "inspect_timeline", "args": {}}], "done": false}',
    '',
    'Rules:',
    '- Output raw JSON only. No prose outside it, no markdown fence.',
    '- "actions" must include the tools that do the work. Empty actions + done:true is only for greetings or questions - never for edit / cut / generate / write / speak requests.',
    req.forceTool ? `- This turn you must call ${req.forceTool}. Put it in "actions" and set done:true in the same reply.` : '',
    '- Prefer ONE primary tool per round (at most four). Execute step-by-step so the user sees progress.',
    '- Set "done": false after tools whose results you need, or when more editing remains; you will be called again with the results.',
    '- Set "done": true only when "say" is the final user-facing reply.',
    '- Put a short plain-language summary in "say". Never put tool names, JSON, asset IDs, or filenames in "say".',
    `- You are on round ${round} of ${maxRounds}. Finish before the last round.`,
    '',
    'Available tools:',
    toolListing(req.tools),
    '',
    results.length ? `Results so far:\n${results.join('\n')}` : '',
    '',
    'Conversation:',
    ...conversation,
    '',
    'Your JSON reply:',
  ]
    .filter(Boolean)
    .join('\n');
}

export function createCliTransport(opts: CliTransportOptions): Transport {
  const label = CLI_LABELS[opts.backend];
  let round = 0;

  return {
    kind: 'cli',
    async complete(req) {
      const bridge = opts.bridge;
      if (!bridge?.runAgent) {
        throw new AgentError(`${label} CLI mode only works in the CueTwin desktop app.`, {
          provider: opts.provider,
          model: opts.model,
          kind: 'config',
        });
      }
      round += 1;
      const jobId = `${opts.backend}-${Date.now()}-${round}`;
      const unsubscribe = bridge.onAgentProgress?.((payload) => {
        if (payload?.jobId && payload.jobId !== jobId) return;
        if (payload?.message) req.onProgress?.(payload.message, payload.kind);
      });
      const onAbort = () => {
        void bridge.cancelAgent?.(jobId);
      };
      req.signal?.addEventListener('abort', onAbort);

      let result: Awaited<ReturnType<CliBridge['runAgent']>>;
      try {
        result = await bridge.runAgent({
          backend: opts.backend,
          model: opts.model,
          effort: opts.effort,
          prompt: cliPrompt(req, round, opts.maxRounds),
          binPath: opts.binPath || undefined,
          jobId,
          timeoutMs: opts.timeoutMs,
        });
      } catch (err) {
        if (req.signal?.aborted) throw new AgentCancelledError();
        throw new AgentError(`${label} CLI failed: ${errorDetail(err)}`, {
          provider: opts.provider,
          model: opts.model,
          kind: 'unreachable',
        });
      } finally {
        unsubscribe?.();
        req.signal?.removeEventListener('abort', onAbort);
      }

      if (req.signal?.aborted || result.cancelled || /cancelled/i.test(result.error || '')) {
        throw new AgentCancelledError();
      }
      if (!result.ok) {
        const hint =
          /authenticate|401|oauth/i.test(result.error || '') && opts.backend === 'claude'
            ? ' Press "sign in" next to the model selector - it opens the normal Claude browser sign-in. (Or run `claude auth login` in a terminal, or switch Claude to API-key transport in Settings.)'
            : '';
        throw new AgentError(`${label} CLI error: ${result.error || 'unknown failure'}${hint}`, {
          provider: opts.provider,
          model: opts.model,
          kind: 'http',
        });
      }

      const plan = extractAgentPlan(result.text);
      if (!plan) {
        // Plain prose is a final answer; the loop decides whether it owed a tool call.
        return { text: String(result.text || '').trim(), toolCalls: [], stopReason: 'end' };
      }
      const actions = realPlanActions(plan);
      const toolCalls: ToolCall[] = actions.map((a, i) => ({
        id: `cli_${round}_${i}_${a.tool}`,
        name: a.tool,
        arguments: asArgObject(a.args ?? {}),
      }));
      // `done` left out while actions are queued means "call me again with the
      // results"; only an explicit true alongside actions ends the turn.
      const stopReason: TransportResult['stopReason'] = toolCalls.length
        ? plan.done === true
          ? 'end'
          : 'tool_use'
        : 'end';
      return { text: String(plan.say || '').trim(), toolCalls, stopReason };
    },
  };
}
