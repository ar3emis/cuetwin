import { normalizeProjectPath, projectNameFromPath } from './store/projectScope';

/**
 * Workspaces: containers of projects.
 *
 * The hierarchy is workspace > project > timelines and sections. The sidebar
 * lists the workspaces; choosing one shows its projects as the tab row, and
 * each project's own timelines and sections stay in its timeline strip. A
 * workspace has a folder on disk where its new projects are created, and a
 * project file belongs to one workspace at a time, so opening a project that
 * lives in another workspace (listed there, or inside its folder) switches to
 * that workspace instead of showing the project twice.
 *
 * Only the open workspace's projects are loaded at launch; the others load the
 * first time they are opened, which keeps startup as fast as one set of tabs.
 */
export interface Workspace {
  id: string;
  name: string;
  /** Where new projects in this workspace are created; '' = the projects root. */
  folder: string;
  /** Project files in tab order. Unsaved tabs have no file and are not listed. */
  paths: string[];
  /** The project in front when this workspace was last open. */
  activePath: string;
  /** The sidebar lists its projects under it. */
  expanded: boolean;
}

/** workspaces.json in AppData. */
export interface WorkspacesFile {
  version: 1;
  activeId: string;
  workspaces: Array<{
    id: string;
    name: string;
    folder?: string;
    expanded: boolean;
    activePath: string;
    projects: Array<{ path: string }>;
  }>;
  savedAt?: number;
}

export interface WorkspaceTab {
  id: string;
  path: string;
  name: string;
  workspaceId: string;
}

export interface WorkspaceTreeProject {
  /** Stable React key: the file, or the tab id for an unsaved tab. */
  key: string;
  name: string;
  path: string;
  /** Empty when the project is listed but not open (not loaded yet, or missing). */
  tabId: string;
  active: boolean;
}

export interface WorkspaceTreeNode {
  id: string;
  name: string;
  folder: string;
  expanded: boolean;
  active: boolean;
  projects: WorkspaceTreeProject[];
}

export const DEFAULT_WORKSPACE_ID = 'workspace-default';
export const DEFAULT_WORKSPACE_NAME = 'My Workspace';

const MAX_NAME = 80;

const pathKey = (filePath: string) => normalizeProjectPath(filePath);

export function samePath(a: string, b: string): boolean {
  return !!a && !!b && pathKey(a) === pathKey(b);
}

export function defaultWorkspace(): Workspace {
  return { id: DEFAULT_WORKSPACE_ID, name: DEFAULT_WORKSPACE_NAME, folder: '', paths: [], activePath: '', expanded: false };
}

export function cleanWorkspaceName(name: string): string {
  return String(name || '').replace(/\s+/g, ' ').trim().slice(0, MAX_NAME);
}

/** "Workspace 2", "Workspace 3"... whichever is free. */
export function uniqueWorkspaceName(workspaces: Workspace[], base = 'Workspace'): string {
  const taken = new Set(workspaces.map((ws) => ws.name.toLowerCase()));
  for (let n = workspaces.length + 1; ; n++) {
    const name = `${base} ${n}`;
    if (!taken.has(name.toLowerCase())) return name;
  }
}

/**
 * Read workspaces.json. Null when it holds no workspace, so the caller falls
 * back to the plain open-tabs session (installs from before workspaces).
 * A file listed twice keeps its first workspace.
 */
export function parseWorkspacesFile(raw: unknown): { workspaces: Workspace[]; activeId: string } | null {
  if (!raw || typeof raw !== 'object') return null;
  const data = raw as { workspaces?: unknown; activeId?: unknown };
  const list = Array.isArray(data.workspaces) ? data.workspaces : [];
  const ids = new Set<string>();
  const seen = new Set<string>();
  const workspaces: Workspace[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const entry = item as { id?: unknown; name?: unknown; folder?: unknown; projects?: unknown; paths?: unknown; activePath?: unknown; expanded?: unknown };
    let id = typeof entry.id === 'string' ? entry.id.trim() : '';
    if (!id || ids.has(id)) {
      let n = workspaces.length + 1;
      while (ids.has(`workspace-${n}`)) n++;
      id = `workspace-${n}`;
    }
    ids.add(id);
    const rawPaths = Array.isArray(entry.projects)
      ? entry.projects.map((p) => (typeof p === 'string' ? p : (p as { path?: unknown } | null)?.path))
      : Array.isArray(entry.paths) ? entry.paths : [];
    const paths: string[] = [];
    for (const value of rawPaths) {
      const filePath = typeof value === 'string' ? value.trim() : '';
      if (!filePath || seen.has(pathKey(filePath))) continue;
      seen.add(pathKey(filePath));
      paths.push(filePath);
    }
    const wantedActive = typeof entry.activePath === 'string' ? entry.activePath.trim() : '';
    workspaces.push({
      id,
      name: cleanWorkspaceName(typeof entry.name === 'string' ? entry.name : '') || `Workspace ${workspaces.length + 1}`,
      folder: typeof entry.folder === 'string' ? entry.folder.trim() : '',
      paths,
      activePath: paths.find((p) => samePath(p, wantedActive)) || '',
      expanded: entry.expanded === true,
    });
  }
  if (!workspaces.length) return null;
  const wanted = typeof data.activeId === 'string' ? data.activeId : '';
  return { workspaces, activeId: workspaces.some((ws) => ws.id === wanted) ? wanted : workspaces[0].id };
}

export function toWorkspacesFile(workspaces: Workspace[], activeId: string): WorkspacesFile {
  return {
    version: 1,
    activeId,
    workspaces: workspaces.map((ws) => ({
      id: ws.id,
      name: ws.name,
      folder: ws.folder,
      expanded: ws.expanded,
      activePath: ws.activePath,
      projects: ws.paths.map((path) => ({ path })),
    })),
  };
}

export function workspaceOfPath(workspaces: Workspace[], filePath: string): Workspace | undefined {
  if (!filePath) return undefined;
  return workspaces.find((ws) => ws.paths.some((p) => samePath(p, filePath)));
}

/**
 * The workspace a project file belongs in: the one listing it, else the one
 * whose folder holds it (the innermost folder when they nest).
 */
export function workspaceForPath(workspaces: Workspace[], filePath: string): Workspace | undefined {
  const listed = workspaceOfPath(workspaces, filePath);
  if (listed || !filePath) return listed;
  const file = pathKey(filePath);
  let best: Workspace | undefined;
  for (const ws of workspaces) {
    const folder = ws.folder ? pathKey(ws.folder) : '';
    if (folder && file.startsWith(`${folder}/`) && (!best || folder.length > pathKey(best.folder).length)) best = ws;
  }
  return best;
}

/**
 * Fold the open tabs back into the workspace lists. A workspace's open
 * projects take their tab order in the slots they already had, new ones go at
 * the end, and files it lists that are not open (not loaded yet, or missing)
 * keep their place. A file open in one workspace leaves every other list.
 * Returns the same array when nothing changed.
 */
export function syncWorkspacePaths(workspaces: Workspace[], tabs: WorkspaceTab[]): Workspace[] {
  const owner = new Map<string, string>();
  for (const tab of tabs) {
    if (tab.path && !owner.has(pathKey(tab.path))) owner.set(pathKey(tab.path), tab.workspaceId);
  }
  let changed = false;
  const next = workspaces.map((ws) => {
    const open: string[] = [];
    const openKeys = new Set<string>();
    for (const tab of tabs) {
      if (tab.workspaceId !== ws.id || !tab.path) continue;
      const key = pathKey(tab.path);
      if (openKeys.has(key) || owner.get(key) !== ws.id) continue;
      openKeys.add(key);
      open.push(tab.path);
    }
    const queue = open.slice();
    const paths: string[] = [];
    for (const listed of ws.paths) {
      const key = pathKey(listed);
      if (openKeys.has(key)) {
        const nextOpen = queue.shift();
        if (nextOpen) paths.push(nextOpen);
      } else if ((owner.get(key) ?? ws.id) === ws.id) {
        paths.push(listed);
      }
    }
    paths.push(...queue);
    const same = paths.length === ws.paths.length && paths.every((p, i) => p === ws.paths[i]);
    const activePath = ws.activePath && !paths.some((p) => samePath(p, ws.activePath)) ? '' : ws.activePath;
    if (same && activePath === ws.activePath) return ws;
    changed = true;
    return { ...ws, paths, activePath };
  });
  return changed ? next : workspaces;
}

export function withActivePath(workspaces: Workspace[], workspaceId: string, filePath: string): Workspace[] {
  if (!filePath) return workspaces;
  const ws = workspaces.find((item) => item.id === workspaceId);
  if (!ws || ws.activePath === filePath) return workspaces;
  return workspaces.map((item) => (item.id === workspaceId ? { ...item, activePath: filePath } : item));
}

/** Take a file out of every workspace (its tab was closed). */
export function removeWorkspacePath(workspaces: Workspace[], filePath: string): Workspace[] {
  if (!filePath || !workspaceOfPath(workspaces, filePath)) return workspaces;
  return workspaces.map((ws) =>
    ws.paths.some((p) => samePath(p, filePath))
      ? {
          ...ws,
          paths: ws.paths.filter((p) => !samePath(p, filePath)),
          activePath: samePath(ws.activePath, filePath) ? '' : ws.activePath,
        }
      : ws,
  );
}

/** A project's file moved (rename, Save As): it keeps its workspace and place. */
export function renameWorkspacePath(workspaces: Workspace[], fromPath: string, toPath: string): Workspace[] {
  if (!fromPath || !toPath || samePath(fromPath, toPath) || !workspaceOfPath(workspaces, fromPath)) return workspaces;
  return removeWorkspacePath(workspaces, toPath).map((ws) => ({
    ...ws,
    paths: ws.paths.map((p) => (samePath(p, fromPath) ? toPath : p)),
    activePath: samePath(ws.activePath, fromPath) ? toPath : ws.activePath,
  }));
}

/** Carry every tab whose file changed between two tab lists (rename, Save As) across. */
export function followTabPaths(workspaces: Workspace[], before: WorkspaceTab[], after: WorkspaceTab[]): Workspace[] {
  let next = workspaces;
  for (const tab of after) {
    const was = before.find((item) => item.id === tab.id);
    if (was?.path && tab.path && !samePath(was.path, tab.path)) next = renameWorkspacePath(next, was.path, tab.path);
  }
  return next;
}

/** Move a file to the end of another workspace's list. */
export function moveWorkspacePath(workspaces: Workspace[], filePath: string, toId: string): Workspace[] {
  if (!filePath || !workspaces.some((ws) => ws.id === toId)) return workspaces;
  return removeWorkspacePath(workspaces, filePath).map((ws) =>
    ws.id === toId ? { ...ws, paths: [...ws.paths, filePath] } : ws,
  );
}

/** What the sidebar draws: every workspace with its projects, open or not. */
export function workspaceTree(
  workspaces: Workspace[],
  tabs: WorkspaceTab[],
  activeTabId: string,
): WorkspaceTreeNode[] {
  const activeWorkspaceId = tabs.find((tab) => tab.id === activeTabId)?.workspaceId || '';
  return workspaces.map((ws) => {
    const own = tabs.filter((tab) => tab.workspaceId === ws.id);
    const projects: WorkspaceTreeProject[] = ws.paths.map((filePath) => {
      const tab = own.find((item) => samePath(item.path, filePath));
      return {
        key: pathKey(filePath),
        name: tab?.name || projectNameFromPath(filePath),
        path: filePath,
        tabId: tab?.id || '',
        active: !!tab && tab.id === activeTabId,
      };
    });
    for (const tab of own) {
      if (tab.path) continue;
      projects.push({ key: `tab:${tab.id}`, name: tab.name, path: '', tabId: tab.id, active: tab.id === activeTabId });
    }
    return { id: ws.id, name: ws.name, folder: ws.folder, expanded: ws.expanded, active: ws.id === activeWorkspaceId, projects };
  });
}
