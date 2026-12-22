/**
 * Per-project media folders / recents isolation.
 * Run: node tests/project-isolation.test.cjs
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const root = path.join(__dirname, '..');
const app = fs.readFileSync(path.join(root, 'src/App.tsx'), 'utf8');
const persist = fs.readFileSync(path.join(root, 'src/store/persist.ts'), 'utf8');
const store = fs.readFileSync(path.join(root, 'src/store/projectStore.ts'), 'utf8');
const scope = fs.readFileSync(path.join(root, 'src/store/projectScope.ts'), 'utf8');
const projects = fs.readFileSync(path.join(root, 'electron/projects.cjs'), 'utf8');
const main = fs.readFileSync(path.join(root, 'electron/main.cjs'), 'utf8');

assert.ok(scope.includes('isolateSnapshotForProject'), 'isolate helper exists');
assert.ok(scope.includes('dedupeRecentProjects'), 'recent dedupe helper exists');
assert.ok(persist.includes('createEmptyProjectSnapshot'), 'empty snapshot helper');
assert.ok(/mediaFolders:\s*\[\]/.test(persist), 'empty snapshot has no folders');
assert.ok(persist.includes('isolateSnapshotForProject(raw, filePath)'), 'autosave isolates media to the open project');
assert.ok(app.includes('loadTabSnapshot'), 'tab switch loads an isolated snapshot');
assert.ok(app.includes('flushAutosave()'), 'project switch flushes the previous project first');
assert.ok(/currentProjectPathRef = useRef\(['"]{2}\)/.test(app), 'autosave path starts empty until a project is loaded');
assert.ok(app.includes('lockAutosaveToPath'), 'autosave is locked to the hydrated project path');
assert.ok(app.includes('Reloaded') || app.includes('hydrateOpenProject'), 'opening an existing tab reloads from disk');
assert.ok(persist.includes('lockAutosaveToPath'), 'persist can refuse autosave until a path is armed');
assert.ok(persist.includes('autosaveLockedPath'), 'autosave requires an armed path');
assert.ok(main.includes('projectWriteGuard'), 'main process write guard is wired');
assert.ok(main.includes('writeGuardedFile'), 'project writes go through the destructive-write guard');
assert.ok(
  store.includes('JSON.parse(JSON.stringify(healed))') || store.includes('JSON.parse(JSON.stringify(snapshot))'),
  'hydrate clones so tabs cannot share arrays',
);
assert.ok(store.includes('next.aiMessages?.length ? next.aiMessages : defaultAiMessages()'), 'hydrate does not keep the previous project chat');
assert.ok(projects.includes('body.mediaFolders = []'), 'new project files never copy another project\'s folders');
assert.ok(projects.includes('function dedupeRecentProjects'), 'main-process recents are deduped');
assert.ok(projects.includes('isTransientProjectFile'), 'backup json files are not recent projects');
assert.ok(main.includes('sanitizeRecentProjects'), 'Open Recent menu uses sanitized recents');

const start = projects.indexOf('function stripProjectExt') >= 0
  ? projects.indexOf('function stripProjectExt')
  : projects.indexOf('function normalizeProjectPath');
const end = projects.indexOf('function listRecentProjectsMerged');
assert.ok(start > 0 && end > start, 'recent helpers present');
const chunk = projects.slice(start, end);
const api = new Function(
  'path',
  'fs',
  `${chunk}; return { normalizeProjectPath, isTransientProjectFile, projectNameFromPath, recentProjectKey, normalizeRecentEntry, dedupeRecentProjects };`,
)(path, fs);

const slashA = 'G:/Video Files/Aura Showcase/Aura Showcase.doppelcut.json';
const slashB = 'G:\\Video Files\\Aura Showcase\\Aura Showcase.doppelcut.json';
const leaked = {
  path: 'G:\\Video Files\\01_Projects\\Aura Showcase\\Style-rebuild-20260908\\style-project.doppelcut.json',
  name: 'Aura Showcase - Tutorial edit',
  openedAt: 3,
};
const backup = {
  path: 'G:\\Video Files\\01_Projects\\Aura Showcase\\Aura Showcase.backup-1.doppelcut.json',
  name: 'Aura Showcase',
  openedAt: 4,
};
const recents = api.dedupeRecentProjects([
  { path: slashA, name: 'Aura Showcase', openedAt: 1 },
  { path: slashB, name: 'Aura Showcase', openedAt: 2 },
  leaked,
  backup,
]);
assert.equal(recents.length, 2, 'slash duplicates and backups collapse');
assert.ok(recents.some((p) => /Aura Showcase\.doppelcut\.json$/i.test(p.path)));
assert.ok(recents.some((p) => p.name === 'style-project'), 'recent names come from the file, not a leaked snapshot name');
assert.ok(!recents.some((p) => /backup/i.test(p.path)), 'backup files excluded');
assert.equal(api.projectNameFromPath(leaked.path), 'style-project');

console.log('project-isolation.test.cjs OK');
