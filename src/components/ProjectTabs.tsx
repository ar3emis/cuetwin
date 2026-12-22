import React, { useEffect, useRef, useState } from 'react';
import { ASSET_FILES_MIME, ASSET_MIME, isAssetDragTypes } from '../media/assetDrag';
import {
  PROJECT_TAB_MIME,
  beginProjectTabDrag,
  endProjectTabDrag,
  insertSideFromClientX,
  peekProjectTabDragId,
  type TabInsertSide,
} from '../projectTabsOrder';

export interface ProjectTabView {
  id: string;
  name: string;
  path: string;
}

interface Props {
  tabs: ProjectTabView[];
  activeId: string;
  disabled?: boolean;
  onSelect: (id: string) => void;
  /** Save the project and close its tab. */
  onClose: (id: string) => void;
  /** Commit an inline rename (Enter/blur). Escape cancels in the tab itself. */
  onRename?: (id: string, name: string) => void;
  /** Copy dragged media-bin files into this project. */
  onDropMedia?: (id: string, event: React.DragEvent) => void;
  /** Move a tab before or after another tab. */
  onReorder?: (fromId: string, toId: string, side: TabInsertSide) => void;
}

export const ProjectTabs: React.FC<Props> = ({
  tabs,
  activeId,
  disabled,
  onSelect,
  onClose,
  onRename,
  onDropMedia,
  onReorder,
}) => {
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [dropTabId, setDropTabId] = useState<string | null>(null);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [insert, setInsert] = useState<{ id: string; side: TabInsertSide } | null>(null);
  const renameRef = useRef<HTMLInputElement>(null);
  const skipClickRef = useRef(false);

  const canReorder = Boolean(onReorder) && !disabled && tabs.length > 1;

  useEffect(() => {
    if (!renamingId) return;
    const frame = requestAnimationFrame(() => renameRef.current?.select());
    return () => cancelAnimationFrame(frame);
  }, [renamingId]);

  useEffect(() => {
    const clear = () => {
      endProjectTabDrag();
      setDraggingId(null);
      setInsert(null);
      window.setTimeout(() => {
        skipClickRef.current = false;
      }, 50);
    };
    window.addEventListener('dragend', clear);
    return () => window.removeEventListener('dragend', clear);
  }, []);

  const beginRename = (tab: ProjectTabView) => {
    if (disabled || !onRename) return;
    setRenamingId(tab.id);
    setDraft(tab.name);
  };

  const commitRename = (tab: ProjectTabView) => {
    const name = draft.trim();
    setRenamingId(null);
    if (!name || name === tab.name) return;
    onRename?.(tab.id, name);
  };

  const cancelRename = () => setRenamingId(null);

  const startTabDrag = (tab: ProjectTabView, e: React.DragEvent) => {
    if (!canReorder || renamingId === tab.id) {
      e.preventDefault();
      return;
    }
    const target = e.target as HTMLElement | null;
    if (target?.closest('.project-tab-close, .project-tab-rename')) {
      e.preventDefault();
      return;
    }
    skipClickRef.current = true;
    beginProjectTabDrag(tab.id);
    setDraggingId(tab.id);
    setInsert(null);
    e.dataTransfer.setData(PROJECT_TAB_MIME, tab.id);
    e.dataTransfer.effectAllowed = 'move';
  };

  const tabReorderOver = (tab: ProjectTabView, e: React.DragEvent) => {
    const fromId = peekProjectTabDragId();
    if (!fromId || !canReorder) return false;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'move';
    if (fromId === tab.id) {
      setInsert(null);
      return true;
    }
    const side = insertSideFromClientX(e.clientX, e.currentTarget.getBoundingClientRect());
    setInsert((prev) => (prev?.id === tab.id && prev.side === side ? prev : { id: tab.id, side }));
    setDropTabId(null);
    return true;
  };

  return (
    <nav className="project-tabs" aria-label="Open projects">
      {tabs.map((tab) => (
        // A div, not a button: the close control is itself a button, and a button
        // inside a button is invalid and swallows the inner click.
        <div
          key={tab.id}
          className={`project-tab${tab.id === activeId ? ' active' : ''}${disabled ? ' disabled' : ''}${renamingId === tab.id ? ' renaming' : ''}${dropTabId === tab.id ? ' drop-target' : ''}${draggingId === tab.id ? ' is-dragging' : ''}${insert?.id === tab.id ? ` drop-${insert.side}` : ''}${canReorder && renamingId !== tab.id ? ' reorderable' : ''}`}
          title={
            tab.id === activeId
              ? tab.path || 'Unsaved project'
              : `${tab.path || 'Unsaved project'}\nDrop media here to copy it into this project`
          }
          onDragOver={(e) => {
            if (tabReorderOver(tab, e)) return;
            if (disabled || !onDropMedia) return;
            if (!isAssetDragTypes(Array.from(e.dataTransfer.types || []))) return;
            if (tab.id === activeId) return;
            e.preventDefault();
            e.stopPropagation();
            e.dataTransfer.dropEffect = 'copy';
            setDropTabId(tab.id);
          }}
          onDragLeave={(e) => {
            if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
            setDropTabId((id) => (id === tab.id ? null : id));
            setInsert((cur) => (cur?.id === tab.id ? null : cur));
          }}
          onDrop={(e) => {
            const fromId = peekProjectTabDragId();
            if (fromId && canReorder) {
              e.preventDefault();
              e.stopPropagation();
              const side =
                insert?.id === tab.id
                  ? insert.side
                  : insertSideFromClientX(e.clientX, e.currentTarget.getBoundingClientRect());
              setInsert(null);
              setDraggingId(null);
              endProjectTabDrag();
              if (fromId !== tab.id) onReorder?.(fromId, tab.id, side);
              return;
            }
            if (disabled || !onDropMedia) return;
            if (!isAssetDragTypes(Array.from(e.dataTransfer.types || [])) &&
                !e.dataTransfer.getData(ASSET_MIME) &&
                !e.dataTransfer.getData(ASSET_FILES_MIME)) {
              return;
            }
            e.preventDefault();
            e.stopPropagation();
            setDropTabId(null);
            if (tab.id === activeId) return;
            onDropMedia(tab.id, e);
          }}
        >
          <button
            type="button"
            className="project-tab-main"
            disabled={disabled}
            draggable={canReorder && renamingId !== tab.id}
            onDragStart={(e) => startTabDrag(tab, e)}
            onClick={() => {
              if (renamingId === tab.id) return;
              if (skipClickRef.current) return;
              setRenamingId(null);
              onSelect(tab.id);
            }}
            onDoubleClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              beginRename(tab);
            }}
          >
            <span className="project-tab-dot" aria-hidden="true" />
            {renamingId === tab.id ? (
              <input
                ref={renameRef}
                className="project-tab-rename"
                value={draft}
                size={Math.max(tab.name.length, draft.length, 4)}
                aria-label="Rename project"
                title="Rename project"
                draggable={false}
                onChange={(e) => setDraft(e.target.value)}
                onClick={(e) => e.stopPropagation()}
                onPointerDown={(e) => e.stopPropagation()}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    commitRename(tab);
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    cancelRename();
                  }
                }}
                onBlur={() => commitRename(tab)}
              />
            ) : (
              <span className="project-tab-name">{tab.name}</span>
            )}
          </button>
          {/* The last tab has no close button: closing it would leave the editor
              with no project at all, which is a state nothing else handles. */}
          {tabs.length > 1 && renamingId !== tab.id && (
            <button
              type="button"
              className="project-tab-close"
              disabled={disabled}
              draggable={false}
              title="Save and close this project"
              aria-label={`Close ${tab.name}`}
              onClick={(e) => {
                e.stopPropagation();
                onClose(tab.id);
              }}
            >
              x
            </button>
          )}
        </div>
      ))}
    </nav>
  );
};
