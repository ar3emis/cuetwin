/**
 * Splitting a crowded project into a workspace of projects.
 *
 * Before workspaces, one project file often carried several unrelated videos
 * as top-level timelines (Latest Marketplace Plugins held eight products, each
 * with its own sections), so every timeline strip and media bin showed all of
 * them. A workspace is the container those belonged in: the old project's
 * folder becomes the workspace folder, and each video becomes a project of its
 * own in a subfolder there, carrying only its timelines, the sections and
 * nested timelines they use, and the media they reference.
 *
 * The split is driven by a plan (workspace-plan.json in userData) and applied
 * when the renderer first asks for its workspaces, before any project is open,
 * so no autosave can write the old file back over it. The original file is
 * renamed, never deleted, and a project with a single timeline is left alone.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PLAN_NAME = 'workspace-plan.json';
const WORKSPACES_NAME = 'workspaces.json';
const OPEN_TABS_NAME = 'open-tabs.json';
const PROJECT_SUBFOLDERS = ['recordings', 'voiceover', 'media', 'exports'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const isSection = (seq) => !!seq && seq.role === 'section';
const pathKey = (filePath) => String(filePath || '').trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

/** Every string inside `value` that is one of `ids`, added to `out`. */
function collectIds(value, ids, out = new Set()) {
  const stack = [value];
  while (stack.length) {
    const node = stack.pop();
    if (typeof node === 'string') {
      if (ids.has(node)) out.add(node);
    } else if (Array.isArray(node)) {
      for (const item of node) stack.push(item);
    } else if (node && typeof node === 'object') {
      for (const key of Object.keys(node)) stack.push(node[key]);
    }
  }
  return out;
}

/** What a sequence holds: its clips, tracks and transitions, not its own id or parent. */
const contentOf = (seq) => [seq.tracks, seq.clips, seq.transitions, seq.dividers];

/**
 * The project's sequences with the open one's live contents folded in. The
 * open timeline's clips live in the top-level arrays, which is also what
 * hydrate reads first.
 */
function liveSequences(snap) {
  const list = Array.isArray(snap.sequences) ? snap.sequences : [];
  const liveClips = Array.isArray(snap.clips) ? snap.clips : [];
  return list.map((seq) => {
    if (seq.id !== snap.activeSequenceId || !liveClips.length) return seq;
    return {
      ...seq,
      tracks: Array.isArray(snap.tracks) && snap.tracks.length ? snap.tracks : seq.tracks,
      clips: liveClips,
      transitions: Array.isArray(snap.transitions) ? snap.transitions : seq.transitions || [],
      dividers: Array.isArray(snap.dividers) ? snap.dividers : seq.dividers || [],
    };
  });
}

/** A sequence plus every section under it and every sequence its clips nest, recursively. */
function sequenceClosure(roots, sequences, seqIds) {
  const members = new Set(roots);
  let grew = true;
  while (grew) {
    grew = false;
    for (const seq of sequences) {
      if (members.has(seq.id)) {
        for (const id of collectIds(contentOf(seq), seqIds)) {
          if (!members.has(id)) {
            members.add(id);
            grew = true;
          }
        }
      } else if (seq.parentSequenceId && members.has(seq.parentSequenceId)) {
        members.add(seq.id);
        grew = true;
      }
    }
  }
  return members;
}

/** Assets the given sequences use, plus any asset those assets point at. */
function assetClosure(sequences, assets, assetIds) {
  const used = new Set();
  for (const seq of sequences) collectIds(contentOf(seq), assetIds, used);
  const byId = new Map(assets.map((asset) => [asset.id, asset]));
  let queue = [...used];
  while (queue.length) {
    const next = [];
    for (const id of queue) {
      const asset = byId.get(id);
      if (!asset) continue;
      for (const ref of collectIds(asset, assetIds)) {
        if (!used.has(ref)) {
          used.add(ref);
          next.push(ref);
        }
      }
    }
    queue = next;
  }
  return used;
}

const dirOf = (filePath) => (filePath ? pathKey(path.win32.dirname(String(filePath))) : '');

/**
 * Decide which project each timeline goes to.
 *
 * `planned` names projects and the timelines (by id or exact name) they hold;
 * `sections` places parentless sections, whose timeline was deleted. A timeline
 * the plan does not mention becomes a project of its own, unless another
 * timeline nests it, in which case it travels with that one.
 */
function planGroups(sequences, planned = []) {
  const seqIds = new Set(sequences.map((seq) => seq.id));
  const nestedByOthers = new Set();
  for (const seq of sequences) {
    for (const id of collectIds(contentOf(seq), seqIds)) if (id !== seq.id) nestedByOthers.add(id);
  }
  const timelines = sequences.filter((seq) => !isSection(seq));
  const orphans = sequences.filter((seq) =>
    isSection(seq) && !(seq.parentSequenceId && seqIds.has(seq.parentSequenceId)) && !nestedByOthers.has(seq.id));
  const find = (key, list) => list.find((seq) => seq.id === key) || list.find((seq) => seq.name === key);
  const claimed = new Set();
  const groups = [];
  for (const spec of Array.isArray(planned) ? planned : []) {
    if (!spec || typeof spec !== 'object') continue;
    const roots = [];
    for (const key of Array.isArray(spec.timelines) ? spec.timelines : []) {
      const seq = find(key, timelines);
      if (seq && !claimed.has(seq.id)) {
        claimed.add(seq.id);
        roots.push(seq.id);
      }
    }
    for (const key of Array.isArray(spec.sections) ? spec.sections : []) {
      const seq = find(key, orphans);
      if (seq && !claimed.has(seq.id)) {
        claimed.add(seq.id);
        roots.push(seq.id);
      }
    }
    if (roots.length) {
      groups.push({
        name: String(spec.name || '').trim() || sequences.find((s) => s.id === roots[0]).name,
        roots,
        media: Array.isArray(spec.media) ? spec.media.filter((word) => typeof word === 'string') : [],
      });
    }
  }
  for (const seq of timelines) {
    if (claimed.has(seq.id) || nestedByOthers.has(seq.id)) continue;
    claimed.add(seq.id);
    groups.push({ name: seq.name || 'Timeline', roots: [seq.id], media: [] });
  }
  return { groups, orphans: orphans.filter((seq) => !claimed.has(seq.id)) };
}

/**
 * Split one project snapshot into several. Returns one entry per project with
 * the snapshot to write; `home` marks the one holding the timeline that was
 * open, which also keeps the project's chat and any media no video claims.
 * `folder` is the workspace folder the projects will live in and `sourceName`
 * the old project's name, used to label a bin folder of leftovers.
 */
function splitSnapshot(snap, planned, { now = Date.now(), workspaceFolder = '', sourceName = '' } = {}) {
  const sequences = liveSequences(snap);
  const seqIds = new Set(sequences.map((seq) => seq.id));
  const assets = Array.isArray(snap.assets) ? snap.assets : [];
  const assetIds = new Set(assets.map((asset) => asset.id));
  const folders = Array.isArray(snap.mediaFolders) ? snap.mediaFolders : [];
  const { groups, orphans } = planGroups(sequences, planned);
  if (groups.length < 2) return null;

  const parts = groups.map((group) => {
    const members = sequenceClosure(group.roots, sequences, seqIds);
    return { ...group, members, assets: new Set() };
  });

  // A section whose timeline was deleted goes with the project whose media it shares.
  const assetDirs = (seqList) => {
    const dirs = new Map();
    for (const id of assetClosure(seqList, assets, assetIds)) {
      const dir = dirOf(assets.find((asset) => asset.id === id)?.path);
      if (dir) dirs.set(dir, (dirs.get(dir) || 0) + 1);
    }
    return dirs;
  };
  const home = parts.find((part) => part.members.has(snap.activeSequenceId)) || parts[0];
  if (orphans.length) {
    const partDirs = parts.map((part) => assetDirs(sequences.filter((seq) => part.members.has(seq.id))));
    for (const orphan of orphans) {
      const mine = assetDirs([orphan]);
      let best = home;
      let bestScore = 0;
      parts.forEach((part, i) => {
        let score = 0;
        for (const [dir, count] of mine) if (partDirs[i].has(dir)) score += count;
        if (score > bestScore) {
          best = part;
          bestScore = score;
        }
      });
      for (const id of sequenceClosure([orphan.id], sequences, seqIds)) best.members.add(id);
    }
  }

  const ownerOfAsset = new Map();
  for (const part of parts) {
    part.assets = assetClosure(sequences.filter((seq) => part.members.has(seq.id)), assets, assetIds);
    for (const id of part.assets) {
      if (!ownerOfAsset.has(id)) ownerOfAsset.set(id, new Set());
      ownerOfAsset.get(id).add(part);
    }
  }

  // Media nothing uses yet (takes not placed, spare renders) goes to the
  // project it is named after, else the one whose used media shares its bin
  // folder or disk folder. The workspace's own media/voiceover/... roots are
  // shared by every project, so they never decide on their own.
  const alnum = (text) => String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  const workspaceDir = pathKey(workspaceFolder);
  const sharedDirs = new Set(workspaceDir ? [workspaceDir, ...PROJECT_SUBFOLDERS.map((sub) => `${workspaceDir}/${sub}`)] : []);
  const seqById = new Map(sequences.map((seq) => [seq.id, seq]));
  // Section names ("Trailer", "Tutorial") say nothing about which product a file is.
  const generic = new Set(['trailer', 'tutorial', 'timeline', 'section', 'opening', 'closing', 'intro', 'outro', 'main', 'final']);
  const nameKeys = parts.map((part) => {
    const timelineNames = part.roots.map((id) => seqById.get(id)).filter((seq) => seq && !isSection(seq)).map((seq) => seq.name);
    return [...new Set([part.name, ...timelineNames, ...(part.media || [])].map(alnum))]
      .filter((key) => key.length >= 3 && !generic.has(key));
  });
  const byName = (asset) => {
    const full = pathKey(asset.path || asset.name);
    const hay = alnum(workspaceDir && full.startsWith(`${workspaceDir}/`) ? full.slice(workspaceDir.length) : full) || alnum(asset.name);
    let best = null;
    let bestLength = 0;
    let tie = false;
    parts.forEach((part, i) => {
      const length = Math.max(0, ...nameKeys[i].filter((key) => hay.includes(key)).map((key) => key.length));
      if (length > bestLength) {
        best = part;
        bestLength = length;
        tie = false;
      } else if (length && length === bestLength && part !== best) {
        tie = true;
      }
    });
    return tie ? null : best;
  };
  const byFolder = new Map();
  const byDir = new Map();
  const tally = (map, key, part) => {
    if (!map.has(key)) map.set(key, new Set());
    map.get(key).add(part);
  };
  const upDirs = (dir) => {
    const out = [];
    for (let walk = dir; walk && out.length < 3; walk = walk.includes('/') ? walk.slice(0, walk.lastIndexOf('/')) : '') {
      if (sharedDirs.has(walk) || (workspaceDir && workspaceDir.startsWith(`${walk}/`)) || !walk.includes('/')) break;
      out.push(walk);
    }
    return out;
  };
  for (const asset of assets) {
    for (const part of ownerOfAsset.get(asset.id) || []) {
      if (asset.folderId) tally(byFolder, asset.folderId, part);
      for (const dir of upDirs(dirOf(asset.path))) tally(byDir, dir, part);
    }
  }
  const sole = (owners) => (owners && owners.size === 1 ? [...owners][0] : null);
  const byDisk = (asset) => {
    for (const dir of upDirs(dirOf(asset.path))) {
      if (byDir.has(dir)) return sole(byDir.get(dir));
    }
    return null;
  };
  // When the open timeline's project used little of the old bin, its leftovers
  // go in a bin folder of their own rather than burying that project's media.
  const usedTotal = ownerOfAsset.size;
  const homeUsed = [...ownerOfAsset.values()].filter((owners) => owners.has(home)).length;
  const leftoverFolder = usedTotal && homeUsed * 2 < usedTotal
    ? { id: crypto.randomUUID(), name: `From ${sourceName || 'the old project'}`, parentId: null, order: folders.length }
    : null;
  const leftovers = new Set();
  for (const asset of assets) {
    if (ownerOfAsset.has(asset.id)) continue;
    const part = byName(asset) || sole(byFolder.get(asset.folderId)) || byDisk(asset);
    if (part) {
      part.assets.add(asset.id);
    } else {
      home.assets.add(asset.id);
      leftovers.add(asset.id);
    }
  }

  const folderById = new Map(folders.map((folder) => [folder.id, folder]));
  const foldersFor = (part) => {
    const keep = new Set();
    for (const asset of assets) {
      if (!part.assets.has(asset.id) || !asset.folderId) continue;
      for (let walk = asset.folderId; walk && !keep.has(walk); walk = folderById.get(walk)?.parentId ?? null) keep.add(walk);
    }
    // Empty folders the user made stay in the project that was open.
    if (part === home) {
      for (const folder of folders) {
        if (!UUID_RE.test(folder.id) || keep.has(folder.id)) continue;
        for (let walk = folder.id; walk && !keep.has(walk); walk = folderById.get(walk)?.parentId ?? null) keep.add(walk);
      }
    }
    return folders.filter((folder) => keep.has(folder.id));
  };

  return parts.map((part) => {
    const own = sequences.filter((seq) => part.members.has(seq.id));
    const firstTimeline = own.find((seq) => part.roots.includes(seq.id) && !isSection(seq)) || own.find((seq) => part.roots.includes(seq.id)) || own[0];
    const active = part === home && part.members.has(snap.activeSequenceId)
      ? own.find((seq) => seq.id === snap.activeSequenceId)
      : firstTimeline;
    const keptFolders = new Set(foldersFor(part).map((item) => item.id));
    const binLeftovers = part === home && leftoverFolder && leftovers.size ? leftoverFolder : null;
    const snapshot = {
      ...snap,
      version: 1,
      savedAt: now,
      name: part.name,
      assets: assets
        .filter((asset) => part.assets.has(asset.id))
        .map((asset) => {
          const kept = asset.folderId && keptFolders.has(asset.folderId);
          if (binLeftovers && leftovers.has(asset.id) && !kept) return { ...asset, folderId: binLeftovers.id };
          return asset.folderId && !kept ? { ...asset, folderId: null } : asset;
        }),
      mediaFolders: [...folders.filter((item) => keptFolders.has(item.id)), ...(binLeftovers ? [binLeftovers] : [])],
      tracks: active.tracks || [],
      clips: active.clips || [],
      transitions: active.transitions || [],
      dividers: active.dividers || [],
      sequences: own,
      activeSequenceId: active.id,
      playhead: active.id === snap.activeSequenceId ? snap.playhead || 0 : active.view?.playhead ?? 0,
      zoom: active.id === snap.activeSequenceId ? snap.zoom ?? 1 : active.view?.zoom ?? snap.zoom ?? 1,
      aiMessages: part === home ? snap.aiMessages || [] : [],
      dismissedMediaPaths: snap.dismissedMediaPaths || [],
      dismissedCaptureIds: snap.dismissedCaptureIds || [],
    };
    return {
      name: part.name,
      home: part === home,
      snapshot,
      timelines: own.filter((seq) => !isSection(seq)).map((seq) => seq.name),
      sections: own.filter(isSection).length,
      assets: snapshot.assets.length,
      leftovers: part === home ? leftovers.size : 0,
      leftoverFolder: binLeftovers ? binLeftovers.name : '',
    };
  });
}

/** Same rules as projects.cjs: no characters Windows refuses, no reserved names. */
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

function uniquePath(base, suffix = '') {
  if (!fs.existsSync(`${base}${suffix}`)) return `${base}${suffix}`;
  for (let i = 2; i < 500; i++) {
    if (!fs.existsSync(`${base} ${i}${suffix}`)) return `${base} ${i}${suffix}`;
  }
  return `${base} ${Date.now()}${suffix}`;
}

/** `<folder>/<Name>/<Name>.cuetwin.json` with the usual subfolders, checked after writing. */
function writeProjectFolder(folder, name, snapshot) {
  const dir = uniquePath(path.join(folder, safeName(name)));
  fs.mkdirSync(dir, { recursive: true });
  for (const sub of PROJECT_SUBFOLDERS) fs.mkdirSync(path.join(dir, sub), { recursive: true });
  const file = path.join(dir, `${path.basename(dir)}.cuetwin.json`);
  const body = { ...snapshot, name: path.basename(dir) };
  fs.writeFileSync(file, JSON.stringify(body, null, 1), 'utf8');
  const back = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(back.sequences) || back.sequences.length !== snapshot.sequences.length) {
    throw new Error(`${file} did not read back intact`);
  }
  return { dir, file };
}

/** Remove a project folder this run created: only our file and the empty subfolders. */
function removeCreatedFolder(dir) {
  try {
    for (const sub of PROJECT_SUBFOLDERS) {
      try { fs.rmdirSync(path.join(dir, sub)); } catch { /* not empty or gone */ }
    }
    for (const entry of fs.readdirSync(dir)) {
      if (/\.cuetwin\.json$/i.test(entry)) fs.unlinkSync(path.join(dir, entry));
    }
    fs.rmdirSync(dir);
  } catch { /* leave what we could not remove */ }
}

/**
 * One plan entry: split its project (or keep it whole) and describe the
 * workspace it becomes.
 */
function applyEntry(entry, { tag, now }) {
  const source = String(entry.source || '').trim();
  const report = { name: entry.name || '', source, projects: [], backup: '', error: '' };
  if (!source || !fs.existsSync(source)) {
    report.error = 'project file not found';
    return { report, workspace: null };
  }
  const folder = String(entry.folder || '').trim() || path.dirname(source);
  const stem = path.basename(source).replace(/\.cuetwin\.json$/i, '');
  const name = String(entry.name || '').trim() || stem;
  report.name = name;
  const whole = { name, folder, paths: [source], activePath: source };
  if (entry.keep) {
    report.projects.push({ name: stem, path: source, kept: true });
    return { report, workspace: whole };
  }
  let snap;
  try {
    snap = JSON.parse(fs.readFileSync(source, 'utf8'));
  } catch (err) {
    report.error = `could not read: ${err.message}`;
    return { report, workspace: whole };
  }
  const parts = splitSnapshot(snap, entry.projects, { now, workspaceFolder: folder, sourceName: stem });
  if (!parts) {
    report.projects.push({ name: stem, path: source, kept: true });
    return { report, workspace: whole };
  }
  const written = [];
  try {
    for (const part of parts) {
      const out = writeProjectFolder(folder, part.name, part.snapshot);
      written.push({ ...part, ...out });
    }
  } catch (err) {
    for (const item of written) removeCreatedFolder(item.dir);
    report.error = `split failed, kept the project whole: ${err.message}`;
    return { report, workspace: whole };
  }
  const backup = uniquePath(path.join(path.dirname(source), `${stem}.before-workspaces-${tag}`), '.cuetwin.json');
  try {
    fs.renameSync(source, backup);
    report.backup = backup;
  } catch (err) {
    report.error = `split done, but the original could not be renamed: ${err.message}`;
  }
  for (const item of written) {
    report.projects.push({
      name: path.basename(item.dir),
      path: item.file,
      timelines: item.timelines,
      sections: item.sections,
      assets: item.assets,
      leftovers: item.leftovers,
    });
  }
  const homePart = written.find((item) => item.home) || written[0];
  return {
    report,
    workspace: { name, folder, paths: written.map((item) => item.file), activePath: homePart.file, source },
  };
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function writeJsonAtomic(file, data) {
  const temp = `${file}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(data, null, 1), 'utf8');
  fs.renameSync(temp, file);
}

/**
 * Apply workspace-plan.json if there is one. Builds the workspaces, folds in
 * any existing workspace whose projects the plan did not touch, points the
 * open-tabs session at the new active workspace, and files the plan away with
 * a report of what happened. Returns that report, or null with no plan.
 */
function applyPendingPlan(userData, { now = Date.now(), newId = () => `workspace-${crypto.randomUUID()}` } = {}) {
  const planFile = path.join(userData, PLAN_NAME);
  if (!fs.existsSync(planFile)) return null;
  const stamp = new Date(now).toISOString().replace(/[-:]/g, '').replace(/\..*$/, '');
  const plan = readJson(planFile);
  if (!plan || !Array.isArray(plan.workspaces)) {
    try { fs.renameSync(planFile, path.join(userData, `workspace-plan.unreadable-${stamp}.json`)); } catch { /* leave it */ }
    return { ok: false, error: 'workspace-plan.json is not a plan' };
  }
  const tag = String(plan.tag || stamp.slice(0, 8)).replace(/[^\w-]+/g, '-');
  const report = { ok: true, appliedAt: new Date(now).toISOString(), workspaces: [] };
  const made = [];
  for (const entry of plan.workspaces) {
    if (!entry || typeof entry !== 'object') continue;
    const result = applyEntry(entry, { tag, now });
    report.workspaces.push(result.report);
    if (result.workspace) made.push(result.workspace);
  }

  const existing = readJson(path.join(userData, WORKSPACES_NAME));
  const oldList = Array.isArray(existing?.workspaces) ? existing.workspaces : [];
  const claimed = new Set();
  for (const ws of made) {
    for (const p of ws.paths) claimed.add(pathKey(p));
    if (ws.source) claimed.add(pathKey(ws.source));
  }
  const oldActive = oldList.find((ws) => ws && ws.id === existing?.activeId);
  const workspaces = made.map((ws) => ({
    id: newId(),
    name: ws.name,
    folder: ws.folder,
    expanded: false,
    activePath: ws.activePath,
    projects: ws.paths.map((p) => ({ path: p })),
    source: ws.source || ws.paths[0],
  }));
  for (const ws of oldList) {
    if (!ws || typeof ws !== 'object') continue;
    const projects = (Array.isArray(ws.projects) ? ws.projects : [])
      .map((p) => (typeof p === 'string' ? p : p && p.path))
      .filter((p) => typeof p === 'string' && p && !claimed.has(pathKey(p)));
    if (!projects.length) continue;
    workspaces.push({ ...ws, projects: projects.map((p) => ({ path: p })) });
  }
  const wantedName = String(plan.activeWorkspace || '').trim().toLowerCase();
  const active =
    (wantedName && workspaces.find((ws) => ws.name.toLowerCase() === wantedName))
    || (oldActive && workspaces.find((ws) => ws.source && pathKey(ws.source) === pathKey(oldActive.activePath)))
    || workspaces.find((ws) => ws.id === existing?.activeId)
    || workspaces[0];
  if (workspaces.length) {
    const file = {
      version: 1,
      activeId: active.id,
      workspaces: workspaces.map(({ source, ...ws }) => ws),
      savedAt: now,
    };
    writeJsonAtomic(path.join(userData, WORKSPACES_NAME), file);
    writeJsonAtomic(path.join(userData, OPEN_TABS_NAME), {
      version: 1,
      tabs: active.projects,
      activePath: active.activePath || active.projects[0]?.path || '',
      savedAt: now,
    });
  }
  report.activeWorkspace = active?.name || '';
  try {
    fs.writeFileSync(path.join(userData, `workspace-plan.applied-${stamp}.json`), JSON.stringify({ plan, report }, null, 1), 'utf8');
    fs.unlinkSync(planFile);
  } catch (err) {
    report.ok = false;
    report.error = `could not file the plan away: ${err.message}`;
  }
  return report;
}

module.exports = { PLAN_NAME, collectIds, liveSequences, planGroups, splitSnapshot, applyEntry, applyPendingPlan, safeName };
