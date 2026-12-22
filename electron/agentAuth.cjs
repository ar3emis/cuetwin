/**
 * Terminal-free sign-in and account checks for the external agent CLIs.
 *
 * Every one of these CLIs runs its browser sign-in happily with piped stdio: it
 * prints an authorize URL, waits for the browser, and some of them read a code
 * back on stdin. CueTwin drives that itself - it opens the link, shows the
 * prompt inside the app and writes the answer to the child - so no console
 * window is ever opened and the user never has to come back and press a
 * "recheck" button: the app rechecks when the CLI exits.
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const isWin = process.platform === 'win32';
const HOME = os.homedir();

/**
 * Per-CLI account commands. `status` is read-only; `login` is the interactive
 * flow. A backend with no `status` keeps its account in a file we can read.
 */
const BACKENDS = {
  claude: {
    label: 'Claude Code',
    status: ['auth', 'status'],
    login: ['auth', 'login', '--claudeai'],
    manual: 'claude auth login',
  },
  cursor: {
    label: 'Cursor',
    status: ['status', '--format', 'json'],
    login: ['login'],
    manual: 'cursor-agent login',
  },
  codex: {
    label: 'Codex',
    status: ['login', 'status'],
    login: ['login'],
    manual: 'codex login',
  },
  grok: {
    label: 'Grok',
    status: null,
    login: ['login'],
    manual: 'grok login',
  },
};

function backendLabel(backend) {
  return BACKENDS[backend]?.label || backend;
}

/** The first record in ~/.grok/auth.json tells us who is signed in. */
function grokFileStatus() {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(HOME, '.grok', 'auth.json'), 'utf8'));
    const record = Object.values(raw || {}).find((entry) => entry && typeof entry === 'object');
    if (!record) return { loggedIn: false };
    return {
      loggedIn: true,
      account: record.email || record.first_name || '',
      plan: record.auth_mode === 'api_key' ? 'API key' : '',
    };
  } catch {
    return { loggedIn: false };
  }
}

/** Codex writes its session to ~/.codex/auth.json whichever way you sign in. */
function codexFileStatus() {
  try {
    return { loggedIn: fs.existsSync(path.join(HOME, '.codex', 'auth.json')) };
  } catch {
    return { loggedIn: false };
  }
}

function parseStatus(backend, stdout, stderr) {
  const text = String(stdout || '').trim() || String(stderr || '').trim();
  if (backend === 'claude') {
    try {
      const parsed = JSON.parse(text);
      return {
        loggedIn: !!parsed.loggedIn,
        account: parsed.email || parsed.orgName || '',
        plan: parsed.subscriptionType || parsed.authMethod || '',
        detail: '',
      };
    } catch {
      return { loggedIn: /logged ?in|signed ?in/i.test(text) && !/not/i.test(text), detail: text.slice(0, 300) };
    }
  }
  if (backend === 'cursor') {
    try {
      const parsed = JSON.parse(text);
      return {
        loggedIn: !!(parsed.isAuthenticated || /^authenticated$/i.test(parsed.status || '')),
        account: parsed.email || parsed.user || parsed.userEmail || '',
        plan: parsed.plan || '',
        detail: parsed.message || '',
      };
    } catch {
      return { loggedIn: /logged ?in/i.test(text) && !/not logged ?in/i.test(text), detail: text.slice(0, 300) };
    }
  }
  if (backend === 'codex') {
    const loggedIn = /logged ?in/i.test(text) && !/not logged ?in/i.test(text);
    const using = /logged ?in using ([^\n.]+)/i.exec(text);
    return {
      loggedIn: loggedIn || (!text && codexFileStatus().loggedIn),
      account: using ? using[1].trim() : '',
      plan: '',
      detail: text.slice(0, 300),
    };
  }
  return { loggedIn: false, detail: text.slice(0, 300) };
}

/** Who is this CLI signed in as? Never touches or prints credentials. */
async function authStatus(backend, binPath) {
  const spec = BACKENDS[backend];
  if (!spec) return { ok: false, backend, available: false, loggedIn: false, error: `Unknown assistant "${backend}".` };
  const { resolveBinary, runProcess } = require('./agents.cjs');
  const bin = await resolveBinary(backend, binPath);
  if (!bin) {
    return { ok: false, backend, available: false, loggedIn: false, error: `${spec.label} CLI not found.` };
  }
  if (!spec.status) {
    const file = backend === 'grok' ? grokFileStatus() : codexFileStatus();
    return { ok: true, backend, available: true, path: bin, ...file };
  }
  const res = await runProcess(bin, spec.status, { timeoutMs: 30000 });
  const parsed = parseStatus(backend, res.stdout, res.stderr);
  // A CLI that cannot answer at all is still installed - say so plainly rather
  // than claiming the user is signed out.
  if (res.code !== 0 && !parsed.loggedIn && !String(res.stdout || '').trim()) {
    const fallback = backend === 'grok' ? grokFileStatus() : backend === 'codex' ? codexFileStatus() : null;
    if (fallback?.loggedIn) return { ok: true, backend, available: true, path: bin, ...fallback };
    return {
      ok: false,
      backend,
      available: true,
      loggedIn: false,
      path: bin,
      error: String(res.stderr || '').trim().slice(-300) || `${spec.label} could not report its account.`,
    };
  }
  return { ok: true, backend, available: true, path: bin, ...parsed };
}

/** id -> live sign-in child process. */
const sessions = new Map();
let nextSession = 1;

const URL_RE = /(https?:\/\/[^\s"'<>]+)/i;
// Trailing prompts these CLIs use when they want a code pasted back.
const PROMPT_RE = /(paste[^\n]*code[^\n]*|enter[^\n]*code[^\n]*|verification code[^\n]*|code\s*[:>]\s*|>\s*)$/i;

function killTree(child) {
  if (!child || child.killed) return;
  try {
    if (isWin && child.pid) {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } else {
      child.kill('SIGTERM');
    }
  } catch {
    try { child.kill(); } catch { /* already gone */ }
  }
}

/**
 * Start a sign-in. Returns as soon as the CLI is running; everything after
 * that arrives as events: the authorize URL, any prompt for a pasted code, and
 * finally the fresh account status when the CLI exits.
 */
async function startSignIn({ backend, binPath, onEvent, openUrl, idleTimeoutMs = 10 * 60 * 1000 }) {
  const spec = BACKENDS[backend];
  if (!spec) return { ok: false, error: `Unknown assistant "${backend}".` };
  const { resolveBinary } = require('./agents.cjs');
  const bin = await resolveBinary(backend, binPath);
  if (!bin) {
    return {
      ok: false,
      error: `${spec.label} CLI not found. Install it, then press recheck.`,
    };
  }

  const id = `signin-${nextSession++}`;
  const emit = (payload) => {
    try { onEvent?.({ sessionId: id, backend, ...payload }); } catch { /* window went away */ }
  };

  let child;
  try {
    child = spawn(bin, spec.login, {
      windowsHide: true,
      shell: /\.(cmd|bat)$/i.test(bin),
      env: {
        ...process.env,
        NO_COLOR: '1',
        FORCE_COLOR: '0',
        TERM: 'dumb',
        // We open the link ourselves, so the CLI never has to find a browser
        // from inside a hidden process.
        NO_OPEN_BROWSER: '1',
        BROWSER: '',
      },
    });
  } catch (err) {
    return { ok: false, error: `Could not start ${spec.label}: ${err.message}` };
  }

  const session = { backend, child, url: '', log: '', settled: false };
  sessions.set(id, session);

  let tail = '';
  let timer = null;
  const arm = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      emit({ phase: 'error', error: `${spec.label} sign-in timed out waiting for the browser.` });
      killTree(child);
    }, idleTimeoutMs);
  };
  arm();

  const consume = (chunk) => {
    arm();
    session.log = `${session.log}${chunk}`.slice(-4000);
    tail = `${tail}${chunk}`.slice(-600);
    const found = URL_RE.exec(chunk);
    if (found && !session.url) {
      session.url = found[1].replace(/[.,)]+$/, '');
      emit({ phase: 'url', url: session.url });
      Promise.resolve(openUrl?.(session.url)).catch(() => {});
    }
    for (const line of chunk.split(/\r?\n/)) {
      const text = line.trim();
      if (text && !URL_RE.test(text)) emit({ phase: 'output', text });
    }
    const prompt = PROMPT_RE.exec(tail.split(/\r?\n/).pop() || '');
    if (prompt) emit({ phase: 'prompt', prompt: prompt[0].trim() || 'Paste the code from your browser' });
  };

  child.stdout.on('data', (d) => consume(d.toString()));
  child.stderr.on('data', (d) => consume(d.toString()));
  child.on('error', (err) => {
    if (session.settled) return;
    session.settled = true;
    if (timer) clearTimeout(timer);
    sessions.delete(id);
    emit({ phase: 'error', error: `Could not run ${spec.label}: ${err.message}` });
  });
  child.on('close', async (code) => {
    if (session.settled) return;
    session.settled = true;
    if (timer) clearTimeout(timer);
    sessions.delete(id);
    // Credentials land on disk as the process exits; give the write a beat
    // before asking who is signed in. The check itself can take a few seconds,
    // so say what is happening rather than leaving the panel silent.
    emit({ phase: 'output', text: 'Checking your account...' });
    await new Promise((resolve) => setTimeout(resolve, 400));
    const status = await authStatus(backend, binPath).catch(() => null);
    emit({
      phase: 'done',
      status,
      loggedIn: !!status?.loggedIn,
      error: status?.loggedIn
        ? ''
        : `${spec.label} did not finish signing in${code ? ` (exit ${code})` : ''}. Try again, or run \`${spec.manual}\` yourself.`,
    });
  });

  emit({ phase: 'starting', text: `Starting ${spec.label} sign-in...` });
  return { ok: true, sessionId: id, backend };
}

/** Answer a prompt the CLI is waiting on (a pasted code, usually). */
function submitSignIn(sessionId, text) {
  const session = sessions.get(sessionId);
  if (!session) return { ok: false, error: 'That sign-in is no longer running.' };
  try {
    session.child.stdin.write(`${String(text || '').trim()}\n`);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

/** The authorize link a running sign-in printed, so the app can reopen it. */
function signInUrl(sessionId) {
  return sessions.get(sessionId)?.url || '';
}

function cancelSignIn(sessionId) {
  if (!sessionId) {
    for (const [, session] of sessions) killTree(session.child);
    sessions.clear();
    return { ok: true };
  }
  const session = sessions.get(sessionId);
  if (!session) return { ok: false, error: 'That sign-in is no longer running.' };
  killTree(session.child);
  return { ok: true };
}

module.exports = {
  BACKENDS,
  backendLabel,
  authStatus,
  startSignIn,
  submitSignIn,
  signInUrl,
  cancelSignIn,
};
