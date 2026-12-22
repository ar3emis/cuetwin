import React, { useEffect, useRef, useState } from 'react';
import { endProjectTabDrag, insertSideFromClientX, peekProjectTabDragId, type TabInsertSide } from '../projectTabsOrder';
import type { WorkspaceTreeNode, WorkspaceTreeProject } from '../workspaces';

const WORKSPACE_MIME = 'application/cuetwin-workspace';
const WORKSPACE_PROJECT_MIME = 'application/cuetwin-workspace-project';

// dataTransfer cannot be read during dragover, so the live drag is kept here.
type LiveDrag =
  | { kind: 'workspace'; id: string }
  | { kind: 'project'; path: string; tabId: string; from: string };
let liveDrag: LiveDrag | null = null;

interface Props {
  nodes: WorkspaceTreeNode[];
  /** A workspace is being opened; rows stay visible but ignore clicks. */
  busy: boolean;
  /** Show the full tree; false draws a narrow rail of workspace badges. */
  open: boolean;
  /** Start renaming this workspace (a new one). */
  renameId: string | null;
  onRenameStarted: () => void;
  onToggleOpen: () => void;
  onSelectWorkspace: (id: string) => void;
  onSelectProject: (workspaceId: string, project: WorkspaceTreeProject) => void;
  onToggleExpanded: (id: string) => void;
  onCreateWorkspace: () => void;
  onRenameWorkspace: (id: string, name: string) => void;
  onDeleteWorkspace: (id: string) => void;
  onNewProject: (workspaceId: string) => void;
  onRemoveProject: (workspaceId: string, project: WorkspaceTreeProject) => void;
  /** A project row or a project tab was dropped on another workspace. */
  onMoveProject: (target: { path: string; tabId: string }, toWorkspaceId: string) => void;
  onReorderWorkspace: (fromId: string, toId: string, side: TabInsertSide) => void;
}

const Chevron = ({ open }: { open: boolean }) => (
  <svg className={`workspace-chevron${open ? ' open' : ''}`} viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
    <path d="M6 4l4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

const FolderIcon = ({ open }: { open: boolean }) => (
  <svg className="workspace-folder-icon" viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
    {open ? (
      <path d="M1.5 4.5v8a1 1 0 0 0 1 1h10.2a1 1 0 0 0 .95-.68l1.6-4.8a.75.75 0 0 0-.7-1H4.4a1 1 0 0 0-.95.68L1.5 13M1.5 4.5v-1a1 1 0 0 1 1-1h3.3l1.5 1.5h5.2a1 1 0 0 1 1 1V7" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
    ) : (
      <path d="M1.5 3.5a1 1 0 0 1 1-1h3.3l1.5 1.5h6.2a1 1 0 0 1 1 1v7.5a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1z" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
    )}
  </svg>
);

const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((word) => word[0]?.toUpperCase() || '')
    .join('') || '?';

export const WorkspaceTree: React.FC<Props> = ({
  nodes,
  busy,
  open,
  renameId,
  onRenameStarted,
  onToggleOpen,
  onSelectWorkspace,
  onSelectProject,
  onToggleExpanded,
  onCreateWorkspace,
  onRenameWorkspace,
  onDeleteWorkspace,
  onNewProject,
  onRemoveProject,
  onMoveProject,
  onReorderWorkspace,
}) => {
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [dropId, setDropId] = useState<string | null>(null);
  const [insert, setInsert] = useState<{ id: string; side: TabInsertSide } | null>(null);
  const [draggingKey, setDraggingKey] = useState<string | null>(null);
  const renameRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!renameId) return;
    const node = nodes.find((item) => item.id === renameId);
    if (!node) return;
    setRenamingId(node.id);
    setDraft(node.name);
    onRenameStarted();
  }, [renameId, nodes, onRenameStarted]);

  useEffect(() => {
    if (!renamingId) return;
    const frame = requestAnimationFrame(() => renameRef.current?.select());
    return () => cancelAnimationFrame(frame);
  }, [renamingId]);

  useEffect(() => {
    const clear = () => {
      liveDrag = null;
      setDropId(null);
      setInsert(null);
      setDraggingKey(null);
    };
    window.addEventListener('dragend', clear);
    return () => window.removeEventListener('dragend', clear);
  }, []);

  const commitRename = (node: WorkspaceTreeNode) => {
    const name = draft.trim();
    setRenamingId(null);
    if (name && name !== node.name) onRenameWorkspace(node.id, name);
  };

  /** What a drag over this workspace row would do, if anything. */
  const dragIntent = (node: WorkspaceTreeNode): 'move' | 'reorder' | null => {
    if (busy) return null;
    if (liveDrag?.kind === 'workspace') return liveDrag.id === node.id ? null : 'reorder';
    if (liveDrag?.kind === 'project') return liveDrag.from === node.id ? null : 'move';
    return peekProjectTabDragId() ? 'move' : null;
  };

  const dropOnWorkspace = (node: WorkspaceTreeNode, e: React.DragEvent) => {
    const intent = dragIntent(node);
    if (!intent) return;
    e.preventDefault();
    e.stopPropagation();
    const drag = liveDrag;
    const tabId = peekProjectTabDragId();
    const side = insert?.id === node.id ? insert.side : 'after';
    liveDrag = null;
    setDropId(null);
    setInsert(null);
    setDraggingKey(null);
    if (drag?.kind === 'workspace') onReorderWorkspace(drag.id, node.id, side);
    else if (drag?.kind === 'project') onMoveProject({ path: drag.path, tabId: drag.tabId }, node.id);
    else if (tabId) {
      endProjectTabDrag();
      onMoveProject({ path: '', tabId }, node.id);
    }
  };

  if (!open) {
    return (
      <nav className="workspace-rail" aria-label="Workspaces">
        <button type="button" className="workspace-rail-toggle" title="Show workspaces" onClick={onToggleOpen}>
          <Chevron open={false} />
        </button>
        {nodes.map((node) => (
          <button
            key={node.id}
            type="button"
            className={`workspace-rail-badge${node.active ? ' active' : ''}`}
            title={`${node.name} (${node.projects.length} project${node.projects.length === 1 ? '' : 's'})`}
            disabled={busy}
            onClick={() => onSelectWorkspace(node.id)}
          >
            {initials(node.name)}
          </button>
        ))}
        <button type="button" className="workspace-rail-add" title="New workspace" disabled={busy} onClick={onCreateWorkspace}>
          +
        </button>
      </nav>
    );
  }

  return (
    <nav className={`workspace-tree${busy ? ' busy' : ''}`} aria-label="Workspaces">
      <header className="workspace-tree-header">
        <span>Workspaces</span>
        <div className="workspace-tree-actions">
          <button type="button" className="workspace-tree-btn" title="New workspace" disabled={busy} onClick={onCreateWorkspace}>
            +
          </button>
          <button type="button" className="workspace-tree-btn" title="Hide workspaces" onClick={onToggleOpen}>
            <Chevron open={false} />
          </button>
        </div>
      </header>
      <div className="workspace-tree-body" role="tree">
        {nodes.map((node) => {
          const openTabs = node.projects.filter((project) => project.tabId).length;
          return (
            <div key={node.id} className="workspace-node" role="treeitem" aria-expanded={node.expanded} aria-selected={node.active}>
              <div
                className={`workspace-row${node.active ? ' active' : ''}${dropId === node.id ? ' drop-target' : ''}${insert?.id === node.id ? ` drop-${insert.side}` : ''}${draggingKey === `ws:${node.id}` ? ' is-dragging' : ''}`}
                title={`${node.active ? node.name : `Open ${node.name}`} (${node.projects.length} project${node.projects.length === 1 ? '' : 's'})${node.folder ? `\n${node.folder}` : ''}`}
                draggable={!busy && renamingId !== node.id && nodes.length > 1}
                onDragStart={(e) => {
                  liveDrag = { kind: 'workspace', id: node.id };
                  setDraggingKey(`ws:${node.id}`);
                  e.dataTransfer.setData(WORKSPACE_MIME, node.id);
                  e.dataTransfer.effectAllowed = 'move';
                }}
                onDragOver={(e) => {
                  const intent = dragIntent(node);
                  if (!intent) return;
                  e.preventDefault();
                  e.stopPropagation();
                  e.dataTransfer.dropEffect = 'move';
                  if (intent === 'reorder') {
                    const rect = e.currentTarget.getBoundingClientRect();
                    const side = insertSideFromClientX(e.clientY, { left: rect.top, width: rect.height });
                    setInsert((prev) => (prev?.id === node.id && prev.side === side ? prev : { id: node.id, side }));
                  } else {
                    setDropId(node.id);
                  }
                }}
                onDragLeave={(e) => {
                  if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
                  setDropId((id) => (id === node.id ? null : id));
                  setInsert((cur) => (cur?.id === node.id ? null : cur));
                }}
                onDrop={(e) => dropOnWorkspace(node, e)}
              >
                <button
                  type="button"
                  className="workspace-expand"
                  title={node.expanded ? 'Hide its projects' : 'List its projects here'}
                  aria-label={node.expanded ? `Collapse ${node.name}` : `Expand ${node.name}`}
                  onClick={() => onToggleExpanded(node.id)}
                >
                  <Chevron open={node.expanded} />
                </button>
                <button
                  type="button"
                  className="workspace-main"
                  disabled={busy}
                  onClick={() => {
                    if (renamingId === node.id) return;
                    onSelectWorkspace(node.id);
                  }}
                  onDoubleClick={(e) => {
                    e.preventDefault();
                    setRenamingId(node.id);
                    setDraft(node.name);
                  }}
                >
                  <FolderIcon open={node.active} />
                  {renamingId === node.id ? (
                    <input
                      ref={renameRef}
                      className="workspace-rename"
                      value={draft}
                      aria-label="Rename workspace"
                      draggable={false}
                      onChange={(e) => setDraft(e.target.value)}
                      onClick={(e) => e.stopPropagation()}
                      onPointerDown={(e) => e.stopPropagation()}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          commitRename(node);
                        } else if (e.key === 'Escape') {
                          e.preventDefault();
                          setRenamingId(null);
                        }
                      }}
                      onBlur={() => commitRename(node)}
                    />
                  ) : (
                    <span className="workspace-name">{node.name}</span>
                  )}
                  <span className="workspace-count">{node.projects.length}</span>
                </button>
                {renamingId !== node.id && (
                  <span className="workspace-row-actions">
                    <button
                      type="button"
                      className="workspace-row-btn"
                      title={`New project in ${node.name}`}
                      aria-label={`New project in ${node.name}`}
                      disabled={busy}
                      onClick={() => onNewProject(node.id)}
                    >
                      +
                    </button>
                    {nodes.length > 1 && (
                      <button
                        type="button"
                        className="workspace-row-btn danger"
                        title="Remove this workspace (its projects are saved and stay on disk)"
                        aria-label={`Remove workspace ${node.name}`}
                        disabled={busy}
                        onClick={() => onDeleteWorkspace(node.id)}
                      >
                        x
                      </button>
                    )}
                  </span>
                )}
              </div>
              {node.expanded && (
                <div className="workspace-projects" role="group">
                  {node.projects.length === 0 && (
                    <div className="workspace-empty">No projects yet</div>
                  )}
                  {node.projects.map((project) => {
                    // The last open tab of a workspace stays: an editor with no
                    // project is a state nothing else handles.
                    const removable = !project.tabId || openTabs > 1;
                    const dragKey = `p:${project.key}`;
                    return (
                      <div
                        key={project.key}
                        className={`workspace-project${project.active ? ' active' : ''}${project.tabId ? ' is-open' : ''}${draggingKey === dragKey ? ' is-dragging' : ''}`}
                        title={project.path || 'Unsaved project'}
                        draggable={!busy && nodes.length > 1}
                        onDragStart={(e) => {
                          liveDrag = { kind: 'project', path: project.path, tabId: project.tabId, from: node.id };
                          setDraggingKey(dragKey);
                          e.dataTransfer.setData(WORKSPACE_PROJECT_MIME, project.path || project.tabId);
                          e.dataTransfer.effectAllowed = 'move';
                        }}
                      >
                        <button
                          type="button"
                          className="workspace-project-main"
                          disabled={busy}
                          onClick={() => onSelectProject(node.id, project)}
                        >
                          <span className="workspace-project-dot" aria-hidden="true" />
                          <span className="workspace-project-name">{project.name}</span>
                        </button>
                        {removable && (
                          <button
                            type="button"
                            className="workspace-row-btn danger"
                            title={project.tabId ? 'Save and close this project' : 'Remove from this workspace (the file stays on disk)'}
                            aria-label={`Remove ${project.name}`}
                            disabled={busy}
                            onClick={() => onRemoveProject(node.id, project)}
                          >
                            x
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </nav>
  );
};
