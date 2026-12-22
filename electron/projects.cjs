/**
 * Project folders.
 *
 * Until now a CueTwin project was a single .cuetwin.json pointing at media
 * scattered wherever it happened to live, and there was no way to make a new
 * one at all - a project only came into existence by opening a file. That makes
 * a project impossible to move, back up, or hand to someone else.
 *
 * A project is now a folder:
 *
 *     <projects root>/<Project name>/
 *       <Project name>.cuetwin.json      the edit itself
 *       recordings/                      screen and camera captures
 *       voiceover/                       generated and recorded voice
 *       media/                           imported footage, copied in
 *       exports/                         finished renders
 *
 * The root defaults to Videos/CueTwin (a leftover Videos/Doppelcut library is
 * still accepted until it is renamed) and is settable, so captures land on
 * whichever drive has the room rather than filling the system disk.
 */
const fs = require('fs');
const path = require('path');
const { app } = require('electron');
const { killJobsUnder } = require('./childJobs.cjs');
const { renameWithRetry, busyRenameMessage } = require('./renameRetry.cjs');

const SUBFOLDERS = ['recordings', 'voiceover', 'media', 'exports'];
const CONFIG_NAME = 'projects.json';

function configPath() {
  return path.join(app.getPath('userData'), CONFIG_NAME);
}

function readConfig() {
  try {
    return JSON.parse(fs.readFileSync(configPath(), 'utf8'));
  } catch {
    return {};
  }
}

function writeConfig(patch) {
  const next = { ...readConfig(), ...patch };
  try {
    fs.mkdirSync(path.dirname(configPath()), { recursive: true });
    fs.writeFileSync(configPath(), JSON.stringify(next, null, 1), 'utf8');
  } catch (err) {
    // A settings write failure must not take the app down; the caller keeps
    // working against the default root for this session.
    console.error('[projects] could not save config:', err.message);
  }
  return next;
}

/** Where new projects are created. Videos/, not Documents/: captures are big. */
function defaultRoot() {
  let base;
  try {
    base = app.getPath('videos');
  } catch {
    base = app.getPath('home');
  }
  const next = path.join(base, 'CueTwin');
  const legacy = path.join(base, 'Doppelcut');
  try {
    if (fs.existsSync(legacy) && !fs.existsSync(next)) return legacy;
  } catch { /* keep the CueTwin default if the videos folder is unreadable */ }
  return next;
}

function getRoot() {
  const configured = readConfig().root;
  return configured && typeof configured === 'string' ? configured : defaultRoot();
}

function setRoot(dir) {
  if (!dir || typeof dir !== 'string') return { ok: false, error: 'No folder given.' };
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.accessSync(dir, fs.constants.W_OK);
  } catch (err) {
    return { ok: false, error: `Cannot write to ${dir}: ${err.message}` };
  }
  writeConfig({ root: dir });
  return { ok: true, root: dir };
}

/** Strip characters Windows will not accept, and refuse the reserved names. */
function safeName(name) {
  const cleaned = String(name || '')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^\.+/, '')
    .replace(/[. ]+$/, '')
    .trim()
    .slice(0, 80);
  if (!cleaned) return 'Untitled project';
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(cleaned)) return `${cleaned} project`;
  return cleaned;
}

/** `<root>/<name>`, with a numeric suffix if that folder is taken. */
function uniqueFolder(root, name) {
  const base = path.join(root, name);
  if (!fs.existsSync(base)) return base;
  for (let i = 2; i < 500; i++) {
    const candidate = path.join(root, `${name} ${i}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  return path.join(root, `${name} ${Date.now()}`);
}

/**
 * Create the folder, its subfolders and an empty project file.
 * `snapshot` is the renderer's own empty-project state, so the file that lands
 * on disk is one the app can reopen without a migration path.
 */
function createProject(name, snapshot, parentDir) {
  // A workspace keeps its projects in its own folder; otherwise the projects root.
  const root = typeof parentDir === 'string' && parentDir.trim() ? parentDir.trim() : getRoot();
  try {
    fs.mkdirSync(root, { recursive: true });
  } catch (err) {
    return { ok: false, error: `Cannot create ${root}: ${err.message}` };
  }
  const clean = safeName(name);
  const dir = uniqueFolder(root, clean);
  try {
    fs.mkdirSync(dir, { recursive: true });
    for (const sub of SUBFOLDERS) fs.mkdirSync(path.join(dir, sub), { recursive: true });
    const file = path.join(dir, `${path.basename(dir)}.cuetwin.json`);
    const body = snapshot && typeof snapshot === 'object' ? { ...snapshot } : { version: 1 };
    body.name = path.basename(dir);
    body.assets = [];
    body.mediaFolders = [];
    body.clips = [];
    body.transitions = [];
    body.dismissedMediaPaths = [];
    body.dismissedCaptureIds = [];
    body.sequences = Array.isArray(body.sequences) ? body.sequences : [];
    fs.writeFileSync(file, JSON.stringify(body, null, 1), 'utf8');
    return { ok: true, path: file, dir, name: path.basename(dir), folders: folders(file) };
  } catch (err) {
    return { ok: false, error: `Could not create the project folder: ${err.message}` };
  }
}

/** A new workspace's folder under the projects root, numbered if the name is taken. */
function createWorkspaceFolder(name) {
  const root = getRoot();
  try {
    const dir = uniqueFolder(root, safeName(name || 'Workspace'));
    fs.mkdirSync(dir, { recursive: true });
    return { ok: true, dir };
  } catch (err) {
    return { ok: false, error: `Could not create the workspace folder: ${err.message}` };
  }
}

/**
 * The asset folders belonging to a project file.
 *
 * A project opened from somewhere else (an older loose .cuetwin.json, or one
 * handed over by someone) has no folder structure; its own directory is used so
 * assets still land beside the edit rather than in the user profile.
 */
function folders(projectPath) {
  if (!projectPath) {
    const fallback = path.join(app.getPath('userData'), 'scratch');
    return Object.fromEntries([['dir', fallback], ...SUBFOLDERS.map((s) => [s, fallback])]);
  }
  const dir = path.dirname(projectPath);
  const out = { dir };
  for (const sub of SUBFOLDERS) out[sub] = path.join(dir, sub);
  return out;
}

/** Make sure a project's asset folder exists, and hand back its path. */
function ensureFolder(projectPath, kind) {
  const set = folders(projectPath);
  const target = set[kind] || set.dir;
  fs.mkdirSync(target, { recursive: true });
  return target;
}

/** A filename inside a project folder that will not collide with an existing one. */
function uniqueFile(dir, base, ext) {
  const clean = safeName(base).replace(/\s+/g, '-').toLowerCase() || 'clip';
  const dot = ext.startsWith('.') ? ext : `.${ext}`;
  let candidate = path.join(dir, `${clean}${dot}`);
  for (let i = 2; fs.existsSync(candidate) && i < 1000; i++) {
    candidate = path.join(dir, `${clean}-${i}${dot}`);
  }
  return candidate;
}

/** Copy an imported file into the project's media folder, skipping files already inside it. */
function adopt(projectPath, srcPath, kind = 'media') {
  const set = folders(projectPath);
  const inside = path.resolve(srcPath).toLowerCase().startsWith(path.resolve(set.dir).toLowerCase());
  if (inside) return { ok: true, path: srcPath, copied: false };
  try {
    const dir = ensureFolder(projectPath, kind);
    const ext = path.extname(srcPath);
    const target = uniqueFile(dir, path.basename(srcPath, ext), ext);
    fs.copyFileSync(srcPath, target);
    require('./voiceScripts.cjs').copyScriptManifest(srcPath, target);
    return { ok: true, path: target, copied: true };
  } catch (err) {
    // Falling back to the original path keeps the import working; the project
    // is simply not self-contained for that file.
    return { ok: false, path: srcPath, copied: false, error: err.message };
  }
}


function ensureCwdNotInside(dir) {
  try {
    const resolved = path.resolve(dir);
    const cwd = process.cwd();
    const cwdN = cwd.toLowerCase();
    const dirN = resolved.toLowerCase();
    if (cwdN === dirN || cwdN.startsWith(dirN + path.sep)) {
      process.chdir(path.dirname(resolved));
    }
  } catch {
    /* ignore */
  }
}

/**
 * Rename an existing project in place: same project, new name.
 * Renames the project folder and the .cuetwin.json inside it when they
 * follow the usual `<Name>/<Name>.cuetwin.json` layout. Never copies.
 */
async function renameProject(projectPath, newName) {
  if (!projectPath) return { ok: false, error: 'That project has never been saved to a file.' };
  const clean = safeName(newName);
  if (!clean) return { ok: false, error: 'Give the project a name.' };
  try {
    if (!fs.existsSync(projectPath)) {
      return { ok: false, error: 'The project file is missing on disk.' };
    }
    const oldFile = path.resolve(projectPath);
    const oldDir = path.dirname(oldFile);
    const oldBase = path.basename(oldFile);
    const oldStem = stripProjectExt(oldBase);
    const parent = path.dirname(oldDir);
    const folderIsProject = path.basename(oldDir).toLowerCase() === oldStem.toLowerCase();

    let nextDir = oldDir;
    if (folderIsProject && path.basename(oldDir) !== clean) {
      const candidate = path.join(parent, clean);
      if (fs.existsSync(candidate)) {
        return { ok: false, error: `A project named "${clean}" already exists.` };
      }
      ensureCwdNotInside(oldDir);
      killJobsUnder(oldDir);
      try {
        await renameWithRetry(oldDir, candidate);
      } catch (err) {
        return { ok: false, error: busyRenameMessage(err, path.basename(oldDir)) };
      }
      nextDir = candidate;
    }

    const nextFileName = `${clean}.cuetwin.json`;
    const currentFile = path.join(nextDir, path.basename(oldFile));
    // After a folder rename the file still has the old basename inside nextDir.
    const fromFile = fs.existsSync(currentFile)
      ? currentFile
      : path.join(nextDir, oldBase);
    const toFile = path.join(nextDir, nextFileName);
    if (path.resolve(fromFile) !== path.resolve(toFile)) {
      if (fs.existsSync(toFile)) {
        return { ok: false, error: `A project file named "${nextFileName}" already exists.` };
      }
      try {
        await renameWithRetry(fromFile, toFile);
      } catch (err) {
        return { ok: false, error: busyRenameMessage(err, oldBase) };
      }
    }

    // Keep JSON in sync: optional name, and absolute asset paths that lived
    // under the old folder (path / url / thumbnailUrl) so media keeps resolving.
    const prevDir = oldDir;
    try {
      const raw = fs.readFileSync(toFile, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        if ('name' in parsed) parsed.name = clean;
        const remap = (value) => {
          if (typeof value !== 'string' || !value) return value;
          const normPrev = prevDir.replace(/[\\/]+$/, '');
          const normNext = nextDir.replace(/[\\/]+$/, '');
          // file:///C:/? and plain Windows/Unix paths
          const filePrefix = 'file:///';
          if (value.toLowerCase().startsWith(filePrefix)) {
            const decoded = decodeURIComponent(value.slice(filePrefix.length));
            const asPath = decoded.replace(/\//g, path.sep);
            if (asPath.toLowerCase().startsWith(normPrev.toLowerCase())) {
              const rest = asPath.slice(normPrev.length);
              const mapped = normNext + rest;
              return filePrefix + mapped.replace(/\\/g, '/');
            }
            return value;
          }
          if (value.toLowerCase().startsWith(normPrev.toLowerCase())) {
            return normNext + value.slice(normPrev.length);
          }
          return value;
        };
        const walk = (node) => {
          if (!node || typeof node !== 'object') return;
          if (Array.isArray(node)) {
            for (let i = 0; i < node.length; i++) {
              if (typeof node[i] === 'string') node[i] = remap(node[i]);
              else walk(node[i]);
            }
            return;
          }
          for (const key of Object.keys(node)) {
            const v = node[key];
            if (typeof v === 'string') node[key] = remap(v);
            else walk(v);
          }
        };
        if (path.resolve(prevDir) !== path.resolve(nextDir)) walk(parsed);
        fs.writeFileSync(toFile, JSON.stringify(parsed, null, 2), 'utf8');
      }
    } catch {
      // Rename already succeeded; a JSON tweak failure must not undo it.
    }

    return {
      ok: true,
      path: toFile,
      dir: nextDir,
      previousDir: prevDir,
      name: clean,
      folders: folders(toFile),
    };
  } catch (err) {
    return { ok: false, error: `Could not rename the project: ${err.message}` };
  }
}


function stripProjectExt(base) {
  return String(base)
    .replace(/\.cuetwin\.json$/i, '')
    .replace(/\.doppelcut\.json$/i, '')
    .replace(/\.luminacut\.json$/i, '')
    .replace(/\.json$/i, '');
}

function normalizeProjectPath(filePath) {
  return String(filePath || '').trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function isTransientProjectFile(filePath) {
  const base = String(filePath || '').split(/[\\/]+/).pop() || '';
  return /\.backup/i.test(base) || /backup-/i.test(base) || /^before[-._]/i.test(base) || /\.bak(?:\.|$)/i.test(base);
}

function projectNameFromPath(filePath) {
  // Split on both separators so Windows paths name correctly on any host.
  const parts = String(filePath || '').split(/[\\/]+/).filter(Boolean);
  const base = parts[parts.length - 1] || '';
  const stem = stripProjectExt(base);
  if (stem && stem.toLowerCase() !== 'project' && !/^untitled(\s+project)...$/i.test(stem)) return stem;
  const folder = parts[parts.length - 2] || '';
  if (folder && !/^untitled(\s+project)...$/i.test(folder)) return folder;
  return stem || 'Untitled project';
}

function recentProjectKey(filePath) {
  const norm = normalizeProjectPath(filePath);
  if (!norm) return '';
  const parts = norm.split('/');
  const file = parts.pop() || '';
  const dir = parts.join('/');
  const dirName = parts[parts.length - 1] || '';
  const stem = stripProjectExt(file);
  if (!stem || stem === 'project' || stem === dirName) return dir || norm;
  return norm;
}

function normalizeRecentEntry(entry) {
  if (!entry || typeof entry.path !== 'string' || !entry.path.trim()) return null;
  const filePath = entry.path.trim();
  if (isTransientProjectFile(filePath)) return null;
  return {
    path: filePath,
    name: projectNameFromPath(filePath),
    openedAt: Number(entry.openedAt) || Date.now(),
  };
}

function dedupeRecentProjects(list, limit = 12) {
  const byKey = new Map();
  for (const item of (list || []).map(normalizeRecentEntry).filter(Boolean)) {
    const key = recentProjectKey(item.path);
    if (!key) continue;
    const prev = byKey.get(key);
    if (!prev || item.openedAt >= prev.openedAt) byKey.set(key, item);
  }
  return [...byKey.values()].sort((a, b) => b.openedAt - a.openedAt).slice(0, limit);
}

function getRecentProjects() {
  const raw = readConfig().recent;
  const list = Array.isArray(raw) ? raw : [];
  const existing = [];
  for (const item of list) {
    const entry = normalizeRecentEntry(item);
    if (!entry) continue;
    try { if (fs.existsSync(entry.path)) existing.push(entry); } catch { /* ignore */ }
  }
  return dedupeRecentProjects(existing, 12);
}

function setRecentProjects(list) {
  const cleaned = dedupeRecentProjects(list, 12).filter((item) => {
    try { return fs.existsSync(item.path); } catch { return false; }
  });
  writeConfig({ recent: cleaned });
  return cleaned;
}

function rememberRecentProject(filePath, name) {
  if (!filePath) return getRecentProjects();
  const entry = normalizeRecentEntry({ path: filePath, name, openedAt: Date.now() });
  if (!entry) return getRecentProjects();
  return setRecentProjects([entry, ...getRecentProjects()]);
}

function scanRootRecent(limit = 8) {
  const root = getRoot();
  const found = [];
  const walk = (dir, depth) => {
    if (depth > 3 || found.length >= 40) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (ent.name.startsWith('.')) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (/^(node_modules|recordings|voiceover|media|exports|__pycache__)$/i.test(ent.name)) continue;
        walk(full, depth + 1);
      } else if (/\.(cuetwin|doppelcut|luminacut)\.json$/i.test(ent.name)) {
        if (isTransientProjectFile(full)) continue;
        try {
          const st = fs.statSync(full);
          found.push({ path: full, name: projectNameFromPath(full), openedAt: st.mtimeMs || Date.now() });
        } catch { /* ignore */ }
      }
    }
  };
  try { if (fs.existsSync(root)) walk(root, 0); } catch { /* ignore */ }
  return dedupeRecentProjects(found, limit);
}

function sanitizeRecentProjects(list) {
  return dedupeRecentProjects(list, 12);
}

function listRecentProjectsMerged() {
  const stored = getRecentProjects();
  if (stored.length) return stored;
  const scanned = scanRootRecent(8);
  if (scanned.length) setRecentProjects(scanned);
  return scanned;
}


const OPEN_TABS_NAME = 'open-tabs.json';

function openTabsPath() {
  return path.join(app.getPath('userData'), OPEN_TABS_NAME);
}

/**
 * Durable multi-tab session: every open project path + which tab was active.
 * Separate from projects.json (Open Recent) so restoring tabs never wipes recents.
 */
function normalizeOpenTabsSession(raw) {
  const empty = { version: 1, tabs: [], activePath: '', savedAt: 0 };
  if (!raw || typeof raw !== 'object') return empty;
  const tabs = [];
  const seen = new Set();
  const list = Array.isArray(raw.tabs) ? raw.tabs : [];
  for (const item of list) {
    const filePath = typeof item === 'string' ? item : (item && item.path);
    if (typeof filePath !== 'string' || !filePath.trim()) continue;
    const trimmed = filePath.trim();
    const key = trimmed.replace(/\\/g, '/').toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tabs.push({ path: trimmed });
  }
  let activePath = typeof raw.activePath === 'string' ? raw.activePath.trim() : '';
  if (activePath) {
    const activeKey = activePath.replace(/\\/g, '/').toLowerCase();
    if (!tabs.some((t) => t.path.replace(/\\/g, '/').toLowerCase() === activeKey)) {
      activePath = tabs.length ? tabs[tabs.length - 1].path : '';
    }
  } else if (tabs.length) {
    activePath = tabs[tabs.length - 1].path;
  }
  return {
    version: 1,
    tabs,
    activePath,
    savedAt: Number(raw.savedAt) || Date.now(),
  };
}

function getOpenTabsSession() {
  try {
    const raw = JSON.parse(fs.readFileSync(openTabsPath(), 'utf8'));
    return normalizeOpenTabsSession(raw);
  } catch {
    return normalizeOpenTabsSession(null);
  }
}

function setOpenTabsSession(payload) {
  const next = normalizeOpenTabsSession(payload);
  next.savedAt = Date.now();
  try {
    fs.mkdirSync(path.dirname(openTabsPath()), { recursive: true });
    fs.writeFileSync(openTabsPath(), JSON.stringify(next, null, 1), 'utf8');
  } catch (err) {
    console.error('[projects] could not save open-tabs:', err && err.message);
  }
  return next;
}

const WORKSPACES_NAME = 'workspaces.json';

function workspacesPath() {
  return path.join(app.getPath('userData'), WORKSPACES_NAME);
}

/**
 * Workspaces: folders that each hold several projects, shown as that
 * workspace's tabs (src/workspaces.ts owns the rules). Only the shape is
 * checked here so a bad write can never brick the session; the renderer
 * de-duplicates paths and picks the active workspace.
 */
function normalizeWorkspacesSession(raw) {
  const empty = { version: 1, activeId: '', workspaces: [], savedAt: 0 };
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.workspaces)) return empty;
  const workspaces = [];
  for (const item of raw.workspaces) {
    if (!item || typeof item !== 'object' || typeof item.id !== 'string' || !item.id.trim()) continue;
    const projects = (Array.isArray(item.projects) ? item.projects : [])
      .map((p) => (typeof p === 'string' ? p : p && p.path))
      .filter((p) => typeof p === 'string' && p.trim())
      .map((p) => ({ path: p.trim() }));
    workspaces.push({
      id: item.id.trim(),
      name: typeof item.name === 'string' ? item.name.trim().slice(0, 80) : '',
      folder: typeof item.folder === 'string' ? item.folder.trim() : '',
      expanded: item.expanded === true,
      activePath: typeof item.activePath === 'string' ? item.activePath.trim() : '',
      projects,
    });
  }
  return {
    version: 1,
    activeId: typeof raw.activeId === 'string' ? raw.activeId : '',
    workspaces,
    savedAt: Number(raw.savedAt) || 0,
  };
}

function getWorkspacesSession() {
  // A pending split (workspace-plan.json) runs here: the renderer asks for its
  // workspaces before it opens any project, so nothing can autosave over it.
  try {
    const report = require('./workspaceSplit.cjs').applyPendingPlan(app.getPath('userData'));
    if (report) console.log('[projects] workspace plan applied:', JSON.stringify(report));
  } catch (err) {
    console.error('[projects] workspace plan failed:', err && err.message);
  }
  try {
    return normalizeWorkspacesSession(JSON.parse(fs.readFileSync(workspacesPath(), 'utf8')));
  } catch {
    return normalizeWorkspacesSession(null);
  }
}

function setWorkspacesSession(payload) {
  const next = normalizeWorkspacesSession(payload);
  next.savedAt = Date.now();
  // Written whole and swapped in: a crash mid-write must not lose every workspace.
  const file = workspacesPath();
  const temp = `${file}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(temp, JSON.stringify(next, null, 1), 'utf8');
    fs.renameSync(temp, file);
  } catch (err) {
    console.error('[projects] could not save workspaces:', err && err.message);
  }
  return next;
}

/** Folder that holds finished renders for a project file, created on demand. */
function exportsDir(projectFile) {
  const folder = projectFile && typeof projectFile === 'string' ? path.dirname(projectFile) : '';
  const dir = folder && folder !== '.'
    ? path.join(folder, 'exports')
    : path.join(app.getPath('videos'), 'CueTwin-exports');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function suggestedExportFile(projectFile, format = 'mp4', fileName) {
  const ext = String(format || 'mp4').replace(/^\./, '').toLowerCase() || 'mp4';
  const dir = exportsDir(projectFile);
  // Prefer the timeline name. Fall back to a dated stamp only when empty.
  const raw = String(fileName || '').trim();
  const stem = raw
    ? safeName(raw)
    : `export-${new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)}`;
  // Keep readable timeline casing/spaces (safeName already strips illegal chars).
  const clean = stem || 'export';
  let candidate = path.join(dir, `${clean}.${ext}`);
  for (let i = 2; fs.existsSync(candidate) && i < 1000; i++) {
    candidate = path.join(dir, `${clean}-${i}.${ext}`);
  }
  return candidate;
}


module.exports = {
  SUBFOLDERS, defaultRoot, getRoot, setRoot, createProject, createWorkspaceFolder, renameProject,
  folders, ensureFolder, uniqueFile, adopt, safeName, exportsDir, suggestedExportFile,
  getRecentProjects, setRecentProjects, rememberRecentProject, listRecentProjectsMerged, scanRootRecent, sanitizeRecentProjects, dedupeRecentProjects,
  getOpenTabsSession, setOpenTabsSession, normalizeOpenTabsSession,
  getWorkspacesSession, setWorkspacesSession, normalizeWorkspacesSession,
};
