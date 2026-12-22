import type { MediaAsset, MediaFolder } from '../types';
import type { ProjectSnapshot } from './projectStore';

export type RecentProject = { path: string; name: string; openedAt: number };

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Slash-stable, case-insensitive path for comparing project files on Windows. */
export function normalizeProjectPath(filePath: string): string {
  return String(filePath || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase();
}

export function projectFileStem(filePath: string): string {
  const base = String(filePath || '').split(/[\\/]/).pop() || '';
  return base
    .replace(/\.cuetwin\.json$/i, '')
    .replace(/\.doppelcut\.json$/i, '')
    .replace(/\.luminacut\.json$/i, '')
    .replace(/\.json$/i, '');
}

export function projectFolderName(filePath: string): string {
  const parts = String(filePath || '').split(/[\\/]/).filter(Boolean);
  return parts.length >= 2 ? parts[parts.length - 2] : '';
}

/**
 * Backup / scratch JSON files that live beside a real project and must never
 * appear in Open Recent as if they were separate projects.
 */
export function isTransientProjectFile(filePath: string): boolean {
  const base = String(filePath || '').split(/[\\/]/).pop() || '';
  return (
    /\.backup/i.test(base) ||
    /backup-/i.test(base) ||
    /^before[-._]/i.test(base) ||
    /\.bak(?:\.|$)/i.test(base)
  );
}

/**
 * Identity for recents: `project.cuetwin.json` and `<Folder>/<Folder>.cuetwin.json`
 * in the same folder are the same project. Distinct JSON files in one folder stay distinct.
 */
export function recentProjectKey(filePath: string): string {
  const norm = normalizeProjectPath(filePath);
  if (!norm) return '';
  const parts = norm.split('/');
  const file = parts.pop() || '';
  const dir = parts.join('/');
  const dirName = parts[parts.length - 1] || '';
  const stem = projectFileStem(file);
  if (!stem || stem === 'project' || stem === dirName) return dir || norm;
  return norm;
}

/** Tab / recent label from the file path - never a name copied out of another project. */
export function projectNameFromPath(filePath: string): string {
  const stem = projectFileStem(filePath);
  if (stem && stem.toLowerCase() !== 'project' && !/^untitled(\s+project)...$/i.test(stem)) {
    return stem;
  }
  const folder = projectFolderName(filePath);
  if (folder && !/^untitled(\s+project)...$/i.test(folder)) return folder;
  return stem || 'Untitled project';
}

export function dedupeRecentProjects(list: RecentProject[], limit = 12): RecentProject[] {
  const byKey = new Map<string, RecentProject>();
  for (const item of list || []) {
    if (!item || typeof item.path !== 'string' || !item.path.trim()) continue;
    if (isTransientProjectFile(item.path)) continue;
    const key = recentProjectKey(item.path);
    if (!key) continue;
    const openedAt = Number(item.openedAt) || 0;
    const next: RecentProject = {
      path: item.path.trim(),
      name: projectNameFromPath(item.path),
      openedAt,
    };
    const prev = byKey.get(key);
    if (!prev || openedAt >= prev.openedAt) byKey.set(key, next);
  }

  return [...byKey.values()].sort((a, b) => b.openedAt - a.openedAt).slice(0, limit);
}

export function cloneProjectSnapshot<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function isUserMediaFolderId(id: string): boolean {
  return UUID_RE.test(id);
}

/**
 * Keep a project's own media-bin tree, drop folders that were copied in from
 * another project (stable template ids with nothing in them). User-created
 * empty folders use UUIDs and are kept.
 */
export function isolateSnapshotForProject(
  snapshot: ProjectSnapshot,
  projectPath?: string,
): ProjectSnapshot {
  const cloned = cloneProjectSnapshot(snapshot);
  const folders: MediaFolder[] = Array.isArray(cloned.mediaFolders) ? cloned.mediaFolders : [];
  const assets: MediaAsset[] = Array.isArray(cloned.assets) ? cloned.assets : [];
  const used = new Set(assets.map((a) => a.folderId).filter((id): id is string => !!id));
  const byId = new Map(folders.map((f) => [f.id, f]));
  const keep = new Set<string>();

  for (const folder of folders) {
    if (used.has(folder.id) || isUserMediaFolderId(folder.id)) {
      let walk: string | null = folder.id;
      while (walk) {
        if (keep.has(walk)) break;
        keep.add(walk);
        walk = byId.get(walk)?.parentId ?? null;
      }
    }
  }

  cloned.mediaFolders = folders.filter((f) => keep.has(f.id));
  cloned.assets = assets.map((asset) =>
    asset.folderId && !keep.has(asset.folderId) ? { ...asset, folderId: null } : asset,
  );

  if (projectPath && !cloned.name) {
    cloned.name = projectNameFromPath(projectPath);
  }
  return cloned;
}
