/**
 * CLI agent bridge.
 *
 * CueTwin can talk to locally installed coding-agent CLIs (Claude Code, Cursor)
 * as if they were chat models. They receive a prompt on stdin and return text on
 * stdout; CueTwin parses a JSON action plan out of that text.
 */
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { progressFromCliChunk, pullViaHttp } = require('./ollamaPull.cjs');
const dataRoot = require('./dataRoot.cjs');

const isWin = process.platform === 'win32';
const HOME = os.homedir();

/** Extra places to look when a binary is not on PATH. */
const EXTRA_PATHS = {
  claude: [
    path.join(HOME, '.local', 'bin', isWin ? 'claude.exe' : 'claude'),
    path.join(HOME, '.claude', 'local', isWin ? 'claude.exe' : 'claude'),
    path.join(HOME, 'AppData', 'Roaming', 'npm', 'claude.cmd'),
  ],
  cursor: [
    path.join(HOME, '.local', 'bin', isWin ? 'cursor-agent.exe' : 'cursor-agent'),
    path.join(HOME, '.cursor', 'bin', isWin ? 'cursor-agent.exe' : 'cursor-agent'),
    path.join(HOME, 'AppData', 'Local', 'Programs', 'cursor-agent', 'cursor-agent.exe'),
    path.join(HOME, 'AppData', 'Local', 'cursor-agent', 'cursor-agent.cmd'),
    path.join(HOME, 'AppData', 'Local', 'cursor-agent', 'agent.cmd'),
    path.join(HOME, 'AppData', 'Local', 'cursor-agent', 'cursor-agent.exe'),
    path.join(HOME, 'AppData', 'Local', 'cursor-agent', 'agent.exe'),
    path.join(HOME, '.local', 'bin', isWin ? 'agent.exe' : 'agent'),
    path.join(HOME, 'AppData', 'Roaming', 'npm', 'cursor-agent.cmd'),
  ],
  grok: [
    path.join(HOME, '.grok', 'bin', isWin ? 'grok.exe' : 'grok'),
    path.join(HOME, '.grok', 'bin', 'grok'),
    path.join(HOME, '.local', 'bin', isWin ? 'grok.exe' : 'grok'),
    path.join(HOME, 'AppData', 'Roaming', 'npm', 'grok.cmd'),
  ],
  ollama: [
    path.join(HOME, 'AppData', 'Local', 'Programs', 'Ollama', 'ollama.exe'),
    '/usr/local/bin/ollama',
  ],
  codex: [
    path.join(HOME, 'AppData', 'Roaming', 'npm', 'codex.cmd'),
    path.join(HOME, '.local', 'bin', isWin ? 'codex.exe' : 'codex'),
    path.join(HOME, '.codex', 'bin', isWin ? 'codex.exe' : 'codex'),
  ],
};

const BIN_NAMES = {
  claude: 'claude',
  cursor: 'cursor-agent',
  grok: 'grok',
  ollama: 'ollama',
  codex: 'codex',
};

/** Windows can only spawn these directly; npm also drops a POSIX shim beside them. */
const WIN_RUNNABLE = ['.exe', '.com', '.cmd', '.bat'];

function whichSync(name) {
  return new Promise((resolve) => {
    const finder = isWin ? 'where' : 'which';
    execFile(finder, [name], { windowsHide: true, timeout: 8000 }, (err, stdout) => {
      if (err) return resolve(null);
      const hits = String(stdout || '')
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (!isWin) return resolve(hits[0] || null);
      // `where codex` lists npm's extensionless shell shim first; spawning that
      // fails as "not a valid Win32 application", which surfaces as a CLI that
      // is detected but never answers. Take the first runnable one instead.
      const runnable = hits.find((hit) => WIN_RUNNABLE.includes(path.extname(hit).toLowerCase()));
      resolve(runnable || hits[0] || null);
    });
  });
}

async function resolveBinary(backend, overridePath) {
  if (overridePath && fs.existsSync(overridePath)) return overridePath;
  const name = BIN_NAMES[backend];
  if (!name) return null;
  const onPath = await whichSync(name);
  if (onPath) return onPath;
  // Cursor ships both `cursor-agent` and `agent` after the 2026 Windows installer.
  if (backend === 'cursor') {
    const agentOnPath = await whichSync('agent');
    if (agentOnPath) return agentOnPath;
  }
  for (const candidate of EXTRA_PATHS[backend] || []) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/** Shared line splitter - kept here so version probes agree on it. */
const NEWLINE_RE = /\r?\n/;

const AGENT_MAX_ATTEMPTS = 3;
const AGENT_RETRY_BACKOFF_MS = [1000, 3000];

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Transport-level failures worth rerunning the prompt for. A stream that dies
 * partway through is not an answer, so surfacing it to the user as an error
 * just makes them retype what they already asked.
 *
 * Deliberately excludes anything the user has to fix themselves (missing
 * binary, auth, bad model, exhausted quota) - retrying those only wastes time.
 */
const USER_FIXABLE_ERROR_RE =
  /not found|not signed in|sign in|log ?in|auth|unauthorized|forbidden|invalid api key|invalid model|usage limit|quota exceeded|credit/i;
const TRANSIENT_ERROR_RE =
  /connection closed|mid-response|connection (reset|error|refused)|socket hang ?up|premature close|stream (error|closed)|network|ECONNRESET|ETIMEDOUT|ENOTFOUND|EPIPE|EAI_AGAIN|overloaded|temporarily unavailable|timed? ?out|\b(429|500|502|503|504)\b/i;

function isTransientAgentError(message) {
  const text = String(message || '');
  if (!text) return false;
  if (USER_FIXABLE_ERROR_RE.test(text)) return false;
  return TRANSIENT_ERROR_RE.test(text);
}

function runProcess(bin, args, { input, timeoutMs = 15 * 60 * 1000, onStderr, onStdout, jobId } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(bin, args, {
        windowsHide: true,
        shell: /\.(cmd|bat)$/i.test(bin),
        env: (() => {
          let modelsDir = process.env.OLLAMA_MODELS;
          try { modelsDir = dataRoot.ollamaModelsDir(dataRoot.ensureDataRoot()); } catch {}
          return {
            ...process.env,
            CI: '1',
            NO_COLOR: '1',
            FORCE_COLOR: '0',
            TERM: 'dumb',
            ...(modelsDir ? { OLLAMA_MODELS: modelsDir } : {}),
          };
        })(),
      });
    } catch (err) {
      return resolve({ code: -1, stdout: '', stderr: String(err && err.message) });
    }

    let stdout = '';
    let stderr = '';
    let settled = false;
    /** Partial trailing line, held back until its newline arrives. */
    let stdoutTail = '';

    const killChild = () => {
      if (!child || child.killed) return;
      try {
        if (process.platform === 'win32' && child.pid) {
          spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
          });
        } else {
          child.kill('SIGTERM');
        }
      } catch {
        try {
          child.kill();
        } catch {
          /* already gone */
        }
      }
    };

    if (jobId) {
      activeAgentJobs.set(jobId, {
        cancelled: false,
        kill: () => {
          const entry = activeAgentJobs.get(jobId);
          if (entry) entry.cancelled = true;
          killChild();
        },
      });
    }

    const flushStdoutLines = (final) => {
      if (!onStdout) return;
      const lines = stdoutTail.split(/\r?\n/);
      // Everything before the last newline is complete; the remainder is only a
      // whole line once the process has closed.
      stdoutTail = final ? '' : lines.pop() || '';
      for (const line of lines) if (line.trim()) onStdout(line);
    };

    const finish = (code, extraStderr = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (jobId) activeAgentJobs.delete(jobId);
      flushStdoutLines(true);
      resolve({
        code,
        stdout,
        stderr: extraStderr ? `${stderr}\n${extraStderr}`.trim() : stderr,
        cancelled: code === -2,
      });
    };

    const timer = setTimeout(() => {
      killChild();
      finish(-1, `Timed out after ${Math.round(timeoutMs / 1000)}s.`);
    }, timeoutMs);

    child.stdout.on('data', (d) => {
      const chunk = d.toString();
      stdout += chunk;
      if (!onStdout) return;
      stdoutTail += chunk;
      flushStdoutLines(false);
    });
    child.stderr.on('data', (d) => {
      const chunk = d.toString();
      stderr += chunk;
      if (onStderr) onStderr(chunk);
    });
    child.on('error', (err) => {
      finish(-1, err.message);
    });
    child.on('close', (code) => {
      const wasCancelled = !!(jobId && activeAgentJobs.get(jobId)?.cancelled);
      finish(wasCancelled ? -2 : code);
    });

    if (input != null) {
      child.stdin.write(input);
    }
    child.stdin.end();
  });
}

/** jobId  ->  { kill(), cancelled? } for in-flight CLI agent processes. */
const activeAgentJobs = new Map();

function cancelAgent(jobId) {
  if (jobId) {
    const job = activeAgentJobs.get(jobId);
    if (!job) return { ok: false, error: 'No matching agent job.' };
    job.cancelled = true;
    job.kill();
    return { ok: true, jobId };
  }
  let n = 0;
  for (const [, job] of activeAgentJobs) {
    job.cancelled = true;
    job.kill();
    n += 1;
  }
  return { ok: true, cancelled: n };
}


/** Read ChatGPT/Codex desktop model catalog - never touches auth secrets. */
function listOpenAIModels() {
  const cachePath = path.join(HOME, '.codex', 'models_cache.json');
  const authPath = path.join(HOME, '.codex', 'auth.json');
  let signedIn = false;
  try { signedIn = fs.existsSync(authPath); } catch { signedIn = false; }
  const fallback = [
    { id: 'gpt-5.5', label: 'GPT-5.5' },
    { id: 'gpt-5.4-mini', label: 'GPT-5.4 Mini' },
    { id: 'gpt-5.6-sol', label: 'GPT-5.6 Sol' },
    { id: 'gpt-5.6-terra', label: 'GPT-5.6 Terra' },
    { id: 'gpt-5.6-luna', label: 'GPT-5.6 Luna' },
    { id: 'gpt-6-astra', label: 'GPT-6 Astra' },
    { id: 'gpt-4.1', label: 'GPT-4.1 (API)' },
    { id: 'gpt-4o', label: 'GPT-4o (API)' },
    { id: 'o4-mini', label: 'o4-mini (API)' },
  ];
  try {
    if (!fs.existsSync(cachePath)) {
      return { models: fallback, source: 'fallback', signedIn, note: 'Codex models cache missing - using built-in list. ChatGPT Plus/Pro/Codex desktop subscription powers Codex CLI; API keys use separate API billing.' };
    }
    const raw = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    const models = (Array.isArray(raw.models) ? raw.models : [])
      .filter((m) => m && m.slug && m.visibility === 'list')
      .sort((a, b) => (a.priority || 99) - (b.priority || 99))
      .map((m) => ({
        id: String(m.slug),
        label: String(m.display_name || m.slug),
        api: !!m.supported_in_api,
      }));
    if (!models.length) {
      return { models: fallback, source: 'fallback', signedIn, note: 'Codex cache empty - using built-in list.' };
    }
    return {
      models,
      source: 'codex-cache',
      signedIn,
      fetchedAt: raw.fetched_at || null,
      note: signedIn
        ? 'Models from your Codex/ChatGPT desktop session. Uses ChatGPT Plus/Pro/Codex subscription - not OpenAI API billing. An API key is only needed for Platform API models.'
        : 'Codex model cache found but auth.json missing. Sign in with `codex login` or ChatGPT desktop, or use an OpenAI API key (API billing).',
    };
  } catch (err) {
    return { models: fallback, source: 'fallback', signedIn, note: String(err && err.message || err) };
  }
}

async function detectAgents(overrides = {}) {
  const openaiModels = listOpenAIModels();
  const [claudeBin, cursorBin, grokBin, ollamaBin, codexBin] = await Promise.all([
    resolveBinary('claude', overrides.claude),
    resolveBinary('cursor', overrides.cursor),
    resolveBinary('grok', overrides.grok),
    resolveBinary('ollama', overrides.ollama),
    resolveBinary('codex', overrides.codex),
  ]);

  const out = {
    claude: { available: !!claudeBin, path: claudeBin || null, version: null },
    cursor: { available: !!cursorBin, path: cursorBin || null, version: null },
    grok: { available: !!grokBin, path: grokBin || null, version: null },
    ollama: { available: !!ollamaBin, path: ollamaBin || null, version: null, models: [] },
    codex: { available: !!codexBin, path: codexBin || null, version: null, models: openaiModels.models.map((m) => m.id), signedIn: !!openaiModels.signedIn },
  };

  await Promise.all([
    claudeBin &&
      runProcess(claudeBin, ['--version'], { timeoutMs: 20000 }).then((r) => {
        out.claude.version = r.stdout.trim().split(/\r?\n/)[0] || null;
      }),
    cursorBin &&
      runProcess(cursorBin, ['--version'], { timeoutMs: 20000 }).then((r) => {
        out.cursor.version = r.stdout.trim().split(/\r?\n/)[0] || null;
      }),
    grokBin &&
      runProcess(grokBin, ['--version'], { timeoutMs: 20000 }).then((r) => {
        out.grok.version = r.stdout.trim().split(NEWLINE_RE)[0] || null;
      }),
    ollamaBin &&
      runProcess(ollamaBin, ['list'], { timeoutMs: 20000 }).then((r) => {
        out.ollama.models = r.stdout
          .split(/\r?\n/)
          .slice(1)
          .map((line) => line.trim().split(/\s+/)[0])
          .filter((n) => n && n !== 'NAME');
      }),
    codexBin &&
      runProcess(codexBin, ['--version'], { timeoutMs: 20000 }).then((r) => {
        out.codex.version = r.stdout.trim().split(/\r?\n/)[0] || r.stderr.trim().split(/\r?\n/)[0] || null;
      }),
  ]);

  return out;
}

/** Pull the last balanced {...} block out of arbitrary agent chatter. */
function extractJsonBlock(text) {
  if (!text) return null;
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidates = [];
  if (fenced) candidates.push(fenced[1]);
  candidates.push(text);

  for (const candidate of candidates) {
    let depth = 0;
    let start = -1;
    for (let i = 0; i < candidate.length; i++) {
      const ch = candidate[i];
      if (ch === '{') {
        if (depth === 0) start = i;
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0 && start >= 0) {
          const slice = candidate.slice(start, i + 1);
          try {
            return JSON.parse(slice);
          } catch {
            start = -1;
          }
        }
      }
    }
  }
  return null;
}

/** One-line description of a tool the agent is about to run, for the progress feed. */
function describeToolUse(name, input) {
  const i = input && typeof input === 'object' ? input : {};
  const base = (p) => path.basename(String(p));
  if (name === 'Read' && i.file_path) return `Looking at ${base(i.file_path)}`;
  if (name === 'TodoWrite') return 'Updating its plan';
  if (typeof i.description === 'string' && i.description.trim()) return i.description.trim();
  if (typeof i.file_path === 'string') return `${name}: ${base(i.file_path)}`;
  if (typeof i.pattern === 'string') return `${name}: ${i.pattern}`;
  return `Running ${name}`;
}

function looksLikePlanText(text) {
  const t = String(text || '').trim();
  return t.startsWith('{') && /"(say|actions|done)"\s*:/.test(t);
}

/** Stream thinking as deltas without duplicating later snapshot blocks. */
function makeThinkingEmitter(onProgress) {
  let emitted = 0;
  return {
    delta(text) {
      const s = String(text || '');
      if (!s) return;
      onProgress(s, 'thinking');
      emitted += s.length;
    },
    snapshot(text) {
      const s = String(text || '');
      if (!s || s.length <= emitted) return;
      onProgress(s.slice(emitted), 'thinking');
      emitted = s.length;
    },
  };
}

function thinkingFromDelta(delta) {
  if (!delta || typeof delta !== 'object') return '';
  if (delta.type === 'thinking_delta' && delta.thinking) return delta.thinking;
  if (typeof delta.thinking === 'string') return delta.thinking;
  return '';
}

/**
 * Parse Claude Code's `--output-format stream-json` NDJSON as it arrives, so the
 * UI can show reasoning and tool calls live instead of one frozen status line.
 *
 * The agent is instructed to answer with a raw JSON plan, so its final text block
 * is machinery, not narration - that gets filtered out of the progress feed and
 * returned as the result instead.
 */
function makeClaudeStreamParser(onProgress) {
  let result = '';
  let error = null;
  let sawEvent = false;
  const thinking = makeThinkingEmitter(onProgress);

  const handleInner = (evt) => {
    if (!evt || typeof evt !== 'object') return;
    const typ = evt.type || '';
    if (typ === 'content_block_delta' || typ === 'stream_event') {
      const delta = evt.delta || evt.event?.delta || {};
      const thought = thinkingFromDelta(delta);
      if (thought) thinking.delta(thought);
      return;
    }
    if (typ === 'content_block_start') {
      const block = evt.content_block || evt.block || {};
      if (block.type === 'thinking' && block.thinking) thinking.snapshot(block.thinking);
    }
  };

  const handleLine = (line) => {
    const s = line.trim();
    if (!s.startsWith('{')) return;

    let evt;
    try {
      evt = JSON.parse(s);
    } catch {
      return; // partial or non-JSON chatter
    }
    sawEvent = true;

    if (evt.type === 'stream_event') {
      handleInner(evt.event || evt.data || evt);
      return;
    }
    handleInner(evt);

    if (evt.type === 'assistant' && evt.message && Array.isArray(evt.message.content)) {
      for (const block of evt.message.content) {
        if (block.type === 'thinking' && block.thinking) {
          thinking.snapshot(block.thinking);
        } else if (block.type === 'text' && block.text && !looksLikePlanText(block.text)) {
          thinking.snapshot(block.text);
        } else if (block.type === 'tool_use') {
          onProgress(describeToolUse(block.name, block.input), 'tool');
        }
      }
      return;
    }

    if (evt.type === 'result') {
      if (evt.is_error) error = String(evt.result || 'Claude CLI reported an error.');
      else if (typeof evt.result === 'string') result = evt.result;
    }
  };

  return {
    handleLine,
    finish: (stdout) => {
      if (error) return { text: '', error };
      if (result) return { text: result };
      // No result event (older CLI, or the stream-json flags were rejected) - 
      // fall back to the single-envelope reader so the turn still completes.
      return sawEvent ? { text: '', error: 'Claude CLI ended without a result.' } : unwrapClaude(stdout);
    },
  };
}


/**
 * Parse Grok `--output-format streaming-messages-json` NDJSON so thinking and
 * interim text show up live. Falls back to unwrapGrok when the stream has no
 * usable result (older CLI or flags rejected).
 */
function makeGrokStreamParser(onProgress) {
  let result = '';
  let thoughtParts = [];
  let error = null;
  let sawEvent = false;
  let textBuf = '';
  const thinking = makeThinkingEmitter(onProgress);

  let thoughtBuf = '';
  const flushThought = () => {
    const s = thoughtBuf;
    if (!s) return;
    thoughtParts.push(s);
    thoughtBuf = '';
  };
  const pushThought = (chunk) => {
    const s = String(chunk || '');
    if (!s) return;
    thoughtBuf += s;
    thinking.delta(s);
  };

  const handleLine = (line) => {
    const s = line.trim();
    if (!s.startsWith('{')) return;
    let evt;
    try {
      evt = JSON.parse(s);
    } catch {
      return;
    }
    sawEvent = true;

    // Anthropic Messages wire-ish: content_block_delta / message_delta
    const typ = evt.type || evt.event || '';
    if (typ === 'content_block_delta' || typ === 'stream_event') {
      const delta = evt.delta || evt.event?.delta || evt.data?.delta || {};
      const thought = thinkingFromDelta(delta);
      if (thought) pushThought(thought);
      else if (delta.type === 'text_delta' && delta.text) {
        textBuf += delta.text;
        if (!looksLikePlanText(textBuf) && delta.text.trim()) {
          pushThought(delta.text);
        }
      } else if (typeof delta.text === 'string' && delta.text.trim() && !looksLikePlanText(delta.text)) {
        pushThought(delta.text);
      }
      return;
    }
    if (typ === 'content_block_start') {
      const block = evt.content_block || evt.block || {};
      if (block.type === 'thinking' && block.thinking) pushThought(block.thinking);
      return;
    }
    // ACP / message-shaped events
    if (evt.message && Array.isArray(evt.message.content)) {
      for (const block of evt.message.content) {
        if (block.type === 'thinking' && block.thinking) thinking.snapshot(block.thinking);
        else if (block.type === 'text' && block.text && !looksLikePlanText(block.text)) {
          thinking.snapshot(block.text);
        }
      }
      return;
    }
    if (typeof evt.thought === 'string' && evt.thought.trim()) pushThought(evt.thought);
    if (typeof evt.text === 'string' && evt.text.trim()) {
      if (looksLikePlanText(evt.text)) result = evt.text;
      else pushThought(evt.text);
    }
    if (evt.error) error = String(evt.error);
    if (typeof evt.result === 'string' && looksLikePlanText(evt.result)) result = evt.result;
  };

  return {
    handleLine,
    finish: (stdout) => {
      flushThought();
      if (error) return { text: '', error, thought: thoughtParts.join('') };
      if (result) return { text: result, thought: thoughtParts.join('') };
      if (textBuf.trim() && looksLikePlanText(textBuf)) {
        return { text: textBuf.trim(), thought: thoughtParts.join('') };
      }
      const fallback = unwrapGrok(stdout);
      if (!fallback.thought && thoughtParts.length) fallback.thought = thoughtParts.join('');
      if (sawEvent && !fallback.text && !fallback.error) {
        return { text: '', error: 'Grok CLI ended without a result.', thought: thoughtParts.join('') };
      }
      return fallback;
    },
  };
}


/** Claude Code `--output-format json` wraps the reply in an envelope. */
function unwrapClaude(stdout) {
  const trimmed = (stdout || '').trim();
  if (!trimmed) return { text: '', error: 'Claude CLI returned nothing.' };
  try {
    const env = JSON.parse(trimmed);
    if (env && typeof env === 'object' && 'result' in env) {
      if (env.is_error) return { text: '', error: String(env.result || 'Claude CLI error') };
      return { text: String(env.result || '') };
    }
  } catch {
    /* not an envelope - fall through to raw text */
  }
  return { text: trimmed };
}

/** Cursor CLI emits either a JSON envelope or newline-delimited stream events. */
function unwrapCursor(stdout) {
  const trimmed = (stdout || '').trim();
  if (!trimmed) return { text: '', error: 'Cursor CLI returned nothing.' };

  try {
    const env = JSON.parse(trimmed);
    if (env && typeof env === 'object') {
      if (env.is_error || env.error) {
        return { text: '', error: String(env.error || env.result || 'Cursor CLI error') };
      }
      if (typeof env.result === 'string') return { text: env.result };
      if (typeof env.text === 'string') return { text: env.text };
    }
  } catch {
    /* not a single JSON doc */
  }

  // stream-json: collect assistant text deltas
  const parts = [];
  for (const line of trimmed.split(/\r?\n/)) {
    const s = line.trim();
    if (!s.startsWith('{')) continue;
    try {
      const evt = JSON.parse(s);
      if (typeof evt.result === 'string') parts.push(evt.result);
      else if (evt.type === 'assistant' && evt.message?.content) {
        for (const c of evt.message.content) if (c.type === 'text' && c.text) parts.push(c.text);
      } else if (evt.type === 'text' && typeof evt.text === 'string') parts.push(evt.text);
    } catch {
      /* skip */
    }
  }
  return { text: parts.join('') || trimmed };
}

/**
 * The grok CLI's `--output-format json` answers with a flat object: the reply in
 * `text`, and the model's reasoning in `thought`.
 */
function unwrapCodex(stdout, outFile) {
  let text = '';
  if (outFile) {
    try { if (fs.existsSync(outFile)) text = fs.readFileSync(outFile, 'utf8').trim(); } catch { /* ignore */ }
    try { fs.unlinkSync(outFile); } catch { /* ignore */ }
  }
  if (!text && stdout) {
    const lines = String(stdout).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const ev = JSON.parse(lines[i]);
        const msg = ev && (ev.message || ev.last_agent_message || (ev.item && ev.item.text) || ev.text);
        if (typeof msg === 'string' && msg.trim()) { text = msg.trim(); break; }
        if (ev && ev.type === 'agent_message' && ev.text) { text = String(ev.text).trim(); break; }
      } catch { /* continue */ }
    }
    if (!text) {
      const block = extractJsonBlock(stdout);
      text = block ? JSON.stringify(block, null, 2) : stdout.trim();
    }
  }
  if (!text) return { text: '', error: 'Codex CLI returned nothing. Sign in with codex login (ChatGPT Plus/Pro/Codex subscription).' };
  return { text };
}

function unwrapGrok(stdout) {
  const trimmed = (stdout || '').trim();
  if (!trimmed) return { text: '', error: 'Grok CLI returned nothing.' };
  try {
    const env = JSON.parse(trimmed);
    if (env && typeof env === 'object') {
      if (env.error) return { text: '', error: String(env.error) };
      if (typeof env.text === 'string') return { text: env.text, thought: env.thought };
    }
  } catch {
    /* not JSON - hand back whatever it printed */
  }
  return { text: trimmed };
}

/**
 * Run a one-shot prompt through a CLI agent.
 * @returns {Promise<{ok:boolean,text:string,error?:string,backend:string,model:string}>}
 */
async function runAgent({ backend, model, effort, prompt, binPath, timeoutMs, jobId }, onProgress) {
  const bin = await resolveBinary(backend, binPath);
  if (!bin) {
    return {
      ok: false,
      backend,
      model: model || '',
      text: '',
      error:
        backend === 'claude'
          ? 'Claude Code CLI not found. Install it with `npm i -g @anthropic-ai/claude-code` (or set the binary path in Settings).'
          : backend === 'cursor'
            ? 'Cursor CLI not found. Install it from https://cursor.com/cli (or set the binary path in Settings).'
            : backend === 'grok'
              ? 'Grok CLI not found. Install it from https://github.com/xai-org/grok-cli, or set the binary path in Settings.'
              : backend === 'codex'
                ? 'Codex CLI not found. Install @openai/codex and run codex login (ChatGPT Plus/Pro/Codex subscription).'
              : `${backend} CLI not found.`,
    };
  }

  const notify = (m, kind) => {
    if (onProgress) onProgress(m, kind);
  };

  if (backend !== 'claude' && backend !== 'cursor' && backend !== 'grok' && backend !== 'codex') {
    return { ok: false, backend, model: model || '', text: '', error: `Unsupported CLI backend: ${backend}` };
  }

  // One attempt = one CLI process. The stream parser accumulates state, so it is
  // rebuilt per attempt rather than reused across a retry.
  const attempt = async () => {
    let args;
    let streamParser = null;
    if (backend === 'claude') {
      // stream-json (which requires --verbose in print mode) emits one NDJSON event
      // per assistant turn and tool call, so the UI can narrate the agent's work as
      // it happens rather than after it finishes.
      args = ['-p', '--output-format', 'stream-json', '--verbose', '--no-session-persistence'];
      if (model) args.push('--model', model);
      if (effort) args.push('--effort', effort);
      // CueTwin executes the edits, not the agent - but Read stays allowed so it
      // can open the extracted frames and actually see the footage.
      args.push('--disallowedTools', 'Bash Edit Write Glob Grep WebFetch WebSearch Task NotebookEdit');
      streamParser = makeClaudeStreamParser(notify);
    } else if (backend === 'codex') {
      const outFile = path.join(os.tmpdir(), `cuetwin-codex-out-${Date.now()}.txt`);
      args = [
        'exec',
        '--skip-git-repo-check',
        '--ephemeral',
        '--sandbox',
        'read-only',
        '--json',
        '--output-last-message',
        outFile,
      ];
      if (model) args.push('--model', model);
      args.push('-');
      args.__codexOut = outFile;
    } else if (backend === 'grok') {
      // Windows CreateProcess truncates huge argv - a full system+tools prompt
      // on `-p` was returning empty stdout ("Grok CLI returned nothing"). Put the
      // prompt in a temp file instead.
      const promptFile = path.join(
        os.tmpdir(),
        `cuetwin-grok-prompt-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`,
      );
      fs.writeFileSync(promptFile, prompt, 'utf8');
      // Prefer streaming so thinking shows live; fall back is handled if empty.
      args = [
        '--prompt-file',
        promptFile,
        '--output-format',
        'streaming-messages-json',
        '--include-partial-messages',
      ];
      if (model) args.push('--model', model);
      if (effort) args.push('--reasoning-effort', effort);
      args.push('--tools', 'read_file');
      args.push('--disable-web-search');
      streamParser = makeGrokStreamParser(notify);
      // Clean up after the process ends (attached below via finally in runProcess caller).
      args.__promptFile = promptFile;
    } else {
      args = ['-p', '--output-format', 'json'];
      if (model) args.push('--model', model);
    }

    const promptFile = args.__promptFile;
    const codexOutFile = args.__codexOut;
    delete args.__promptFile;
    delete args.__codexOut;
    let res;
    try {
      res = await runProcess(bin, args, {
        input: backend === 'grok' ? undefined : prompt,
        timeoutMs: timeoutMs || 10 * 60 * 1000,
        jobId,
        onStdout: streamParser ? streamParser.handleLine : undefined,
        onStderr: (chunk) => {
          const line = chunk.trim().split(/\r?\n/).pop();
          // Transient transport failures are retried below, so they must not be
          // narrated to the user as if something had gone wrong.
          if (line && line.length < 160 && !isTransientAgentError(line)) notify(line, 'status');
        },
      });
      if (res.cancelled || res.code === -2) {
        return {
          ok: false,
          backend,
          model: model || '',
          text: '',
          error: 'Cancelled.',
          cancelled: true,
        };
      }
    } finally {
      if (promptFile) {
        try {
          fs.unlinkSync(promptFile);
        } catch {
          /* ignore */
        }
      }
    }

    let parsed = streamParser
      ? streamParser.finish(res.stdout)
      : backend === 'claude'
        ? unwrapClaude(res.stdout)
        : backend === 'grok'
          ? unwrapGrok(res.stdout)
          : backend === 'codex'
            ? unwrapCodex(res.stdout, codexOutFile)
            : unwrapCursor(res.stdout);

    // Streaming flags rejected or empty - one plain JSON retry via prompt-file.
    if (
      backend === 'grok' &&
      (!parsed.text || parsed.error === 'Grok CLI returned nothing.' || parsed.error === 'Grok CLI ended without a result.')
    ) {
      notify('Grok stream empty - retrying with JSON output...', 'status');
      const retryFile = path.join(
        os.tmpdir(),
        `cuetwin-grok-prompt-${Date.now()}-retry.txt`,
      );
      fs.writeFileSync(retryFile, prompt, 'utf8');
      try {
        const retryArgs = ['--prompt-file', retryFile, '--output-format', 'json'];
        if (model) retryArgs.push('--model', model);
        if (effort) retryArgs.push('--reasoning-effort', effort);
        retryArgs.push('--tools', 'read_file', '--disable-web-search');
        const retryRes = await runProcess(bin, retryArgs, {
          timeoutMs: timeoutMs || 10 * 60 * 1000,
          onStderr: (chunk) => {
            const line = chunk.trim().split(/\r?\n/).pop();
            if (line && line.length < 160 && !isTransientAgentError(line)) notify(line, 'status');
          },
        });
        parsed = unwrapGrok(retryRes.stdout);
        if (parsed.error || (retryRes.code !== 0 && !parsed.text)) {
          parsed = {
            text: parsed.text || '',
            error:
              parsed.error ||
              retryRes.stderr.trim().slice(-600) ||
              `grok exited with code ${retryRes.code}`,
          };
        }
        res = retryRes;
      } finally {
        try {
          fs.unlinkSync(retryFile);
        } catch {
          /* ignore */
        }
      }
    }

    // Thought was already streamed live from the parser.
    if (parsed.error || (res.code !== 0 && !parsed.text)) {
      return {
        ok: false,
        text: parsed.text || '',
        error:
          parsed.error || res.stderr.trim().slice(-600) || `${BIN_NAMES[backend]} exited with code ${res.code}`,
      };
    }
    return { ok: true, text: parsed.text };
  };

  notify(`Running ${BIN_NAMES[backend]}${model ? ` (${model})` : ''}...`);

  let last = { ok: false, text: '', error: 'Agent did not run.' };
  for (let tryNo = 1; tryNo <= AGENT_MAX_ATTEMPTS; tryNo++) {
    last = await attempt();
    if (last.ok) return { ok: true, backend, model: model || '', text: last.text };
    // A dropped stream is a transport hiccup, not an answer - rerun the prompt
    // instead of handing the user a half-response and an error to read.
    if (!isTransientAgentError(last.error) || tryNo === AGENT_MAX_ATTEMPTS) break;
    notify(`Connection dropped - retrying (${tryNo + 1}/${AGENT_MAX_ATTEMPTS})...`, 'status');
    await delay(AGENT_RETRY_BACKOFF_MS[tryNo - 1] || 4000);
  }

  return { ok: false, backend, model: model || '', text: last.text || '', error: last.error };
}

/**
 * Read-only check of who the Claude Code CLI is signed in as.
 *
 * Kept as its own entry point because the model picker has always asked for it
 * by name; the account fields come from the shared reader so every assistant
 * reports the same shape.
 */
async function claudeAuthStatus(binPath) {
  const status = await require('./agentAuth.cjs').authStatus('claude', binPath);
  return {
    ...status,
    // Legacy field names the older renderer reads.
    email: status.account || '',
    subscriptionType: status.plan || '',
  };
}

async function pullOllamaModel(model, onProgress) {
  const name = String(model || '').trim();
  if (!name) return { ok: false, error: 'Pick a model to install.' };
  onProgress?.(`Downloading ${name}...`);
  const httpRes = await pullViaHttp(name, (message) => {
    if (message) onProgress?.(message);
  });
  if (!httpRes.unreachable) return httpRes;

  const bin = await resolveBinary('ollama');
  if (!bin) {
    return {
      ok: false,
      error: 'Ollama is not installed. Install it from https://ollama.com then try again.',
    };
  }
  onProgress?.(`Downloading ${name}...`);
  let last = '';
  const res = await runProcess(bin, ['pull', name], {
    timeoutMs: 60 * 60 * 1000,
    onStdout: (line) => {
      const text = progressFromCliChunk(line);
      if (text) {
        last = text;
        onProgress?.(text);
      }
    },
    onStderr: (chunk) => {
      const text = progressFromCliChunk(chunk);
      if (text) {
        last = text;
        onProgress?.(text);
      }
    },
  });
  if (res.code !== 0) {
    const raw = progressFromCliChunk(res.stderr || res.stdout || last) || last;
    return {
      ok: false,
      error: (raw || `ollama pull failed (code ${res.code})`).trim().slice(0, 400),
    };
  }
  return { ok: true, model: name };
}

module.exports = {
  listClaudeModels: (options) => require('./claudeModels.cjs').listClaudeModels(options, { resolveBinary, runProcess }),
  listOpenAIModels,
  detectAgents,
  runAgent,
  cancelAgent,
  resolveBinary,
  whichSync,
  extractJsonBlock,
  claudeAuthStatus,
  runProcess,
  makeClaudeStreamParser,
  isTransientAgentError,
  USER_FIXABLE_ERROR_RE,
  TRANSIENT_ERROR_RE,
  pullOllamaModel,
};
