import { NoticeTray } from './NoticeTray';
import { LicenseButton } from './LicenseButton';
import { GearIcon, ImportIcon, NewFileIcon, PackageIcon, RedoIcon, TextIcon, UndoIcon } from './Icons';
import React, { useEffect, useState } from 'react';
import { subscribeRecorder, type RecorderState } from '../media/recorderController';
import { formatElapsed } from '../media/screenCapture';
import { useProjectStore } from '../store/projectStore';
import type { AspectPreset, ResolutionPreset } from '../types';
import { TimelineFpsSelect } from './TimelineFpsControls';
import '../styles/projectPack.css';

interface Props {
  onNewProject: () => void;
  onExportProject: () => void;
  onImportProject: () => void;
  projectPackBusy: boolean;
  projectPackStatus: { label: string; detail: string } | null;
  onCancelProjectPack: () => void;
  /** Start or stop immediately, with the settings chosen last. */
  onToggleRecord: () => void;
  /** Show or hide the panel that chooses what gets recorded. */
  onRecordSettings: () => void;
  recordSettingsOpen: boolean;
  onImport: () => void;
  onExport: () => void;
  dockOpen: boolean;
  onToggleDock: () => void;
  /** Opens the Studio page - Voice Studio and Style Studio live there. */
  onOpenStudio: () => void;
  aiRunningCount?: number;
  /** Task and update notifications, owned by App and parked top-right. */
  updateNotice?: React.ReactNode;
}

export const TopBar: React.FC<Props> = ({
  onNewProject,
  onExportProject,
  onImportProject,
  projectPackBusy,
  projectPackStatus,
  onCancelProjectPack,
  onToggleRecord,
  onRecordSettings,
  recordSettingsOpen,
  onImport,
  onExport,
  dockOpen,
  onToggleDock,
  onOpenStudio,
  aiRunningCount = 0,
  updateNotice,
}) => {
  const settings = useProjectStore((s) => s.settings);
  const setAspect = useProjectStore((s) => s.setAspect);
  const setResolution = useProjectStore((s) => s.setResolution);
  const addTextClip = useProjectStore((s) => s.addTextClip);
  const undo = useProjectStore((s) => s.undo);
  const redo = useProjectStore((s) => s.redo);
  const past = useProjectStore((s) => s.past);
  const future = useProjectStore((s) => s.future);
  const [titleDraft, setTitleDraft] = useState('');
  const [rec, setRec] = useState<RecorderState>({
    phase: 'idle', elapsed: 0, bytes: 0, sourceName: '', error: null, notice: null, level: 0, previewStill: null,
  });
  useEffect(() => subscribeRecorder(setRec), []);
  const recording = rec.phase === 'recording' || rec.phase === 'paused';

  return (
    <header className="topbar">
      <div className="brand">
        <div className="brand-mark" aria-hidden />
        <span>CueTwin</span>
      </div>
      <details className="project-pack-menu" onBlur={e => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) e.currentTarget.open = false;
      }} onKeyDown={e => { if (e.key === 'Escape') e.currentTarget.open = false; }}>
        <summary aria-label="Project" className={`btn icon-btn${projectPackBusy ? ' project-pack-active' : ''}`} title={projectPackStatus?.detail || 'Move a complete project between computers'}>
          <PackageIcon />
          <span className="sr-only" role="status">Project</span>
        </summary>
        <div className="project-pack-options" onClick={e => { e.currentTarget.closest('details')?.removeAttribute('open'); }}>
          <button className="btn" onClick={onExportProject}>Export Project (.CuePack)…</button>
          <button className="btn" onClick={onImportProject}>Import Project (.CuePack)…</button>
          {projectPackBusy && <button className="btn" onClick={onCancelProjectPack}>Cancel latest project transfer</button>}
        </div>
      </details>
      <div className="toolbar">
        <button className="btn" onClick={onNewProject} title="New project (Ctrl+N) - creates a folder holding the edit and all its media">
          <NewFileIcon />
          New
        </button>
        {/* One button that records, and a separate one that decides what gets
            recorded. Pressing Record should never be a two-step. */}
        <div className="record-group">
          <button
            className={`btn record-btn${recording ? ' recording' : ''}`}
            onClick={onToggleRecord}
            disabled={rec.phase === 'arming'}
            title={recording ? 'Stop recording (Alt+Right)' : 'Start recording (Alt+Right)'}
            aria-pressed={recording}
          >
            <span className={`record-dot${recording ? ' on' : ''}`} aria-hidden />
            {rec.phase === 'arming'
              ? 'Starting...'
              : recording
                  ? `${rec.phase === 'paused' ? 'Paused' : 'Recording'} ${formatElapsed(rec.elapsed)}`
                  : 'Record'}
          </button>
          <button
            className={`btn record-settings${recordSettingsOpen ? ' open' : ''}`}
            onClick={onRecordSettings}
            title={recordSettingsOpen
              ? 'Hide recording settings'
              : 'Recording settings - what to capture, resolution, audio'}
            aria-label="Recording settings"
            aria-expanded={recordSettingsOpen}
          >
            <GearIcon />
          </button>
        </div>
        <button className="btn import-btn" onClick={onImport} title="Import media files">
          <ImportIcon />
          Import
        </button>
        <button
          className="btn"
          onClick={() => {
            const t = titleDraft.trim() || 'Title';
            addTextClip(t);
            setTitleDraft('');
          }}
          title="Add a text clip with the title typed beside it"
        >
          <TextIcon />
          Text
        </button>
        <input
          className="topbar-title"
          value={titleDraft}
          onChange={(e) => setTitleDraft(e.target.value)}
          placeholder="Title text"
        />
        <button
          className="btn icon-btn"
          onClick={undo}
          disabled={!past.length}
          title={past.length ? `Undo ${past[past.length - 1].label} (Ctrl+Z)` : 'Nothing to undo'}
        >
          <UndoIcon />
        </button>
        <button
          className="btn icon-btn"
          onClick={redo}
          disabled={!future.length}
          title={future.length ? `Redo ${future[0].label} (Ctrl+Shift+Z)` : 'Nothing to redo'}
        >
          <RedoIcon />
        </button>
        <select
          className="btn"
          value={settings.aspect}
          onChange={(e) => setAspect(e.target.value as AspectPreset)}
          title="Aspect ratio"
        >
          {(['16:9', '9:16', '1:1', '4:5', '21:9'] as AspectPreset[]).map((a) => (
            <option key={a} value={a}>
              {a}
            </option>
          ))}
        </select>
        <select
          className="btn"
          value={settings.resolution}
          onChange={(e) => setResolution(e.target.value as ResolutionPreset)}
          title="Resolution"
        >
          {(['720p', '1080p', '1440p', '4K'] as ResolutionPreset[]).map((r) => (
            <option key={r} value={r}>
              {r}
            </option>
          ))}
        </select>
        <TimelineFpsSelect />
      </div>
      <NoticeTray />
      <div className="top-actions">
        <LicenseButton />
        {/* One way into the studios; the page itself switches between Voice
            and Style. Settings and Backups live in the Edit and File menus. */}
        <button
          className="btn voice-studio-launch"
          onClick={onOpenStudio}
          title="Voice Studio and Style Studio"
        >
          Studio
        </button>
        <button
          className={`btn ghost ${dockOpen ? 'active' : ''} ${aiRunningCount ? 'ai-running' : ''}`}
          onClick={onToggleDock}
          aria-pressed={dockOpen}
          title={
            aiRunningCount
              ? `${aiRunningCount} CueTwin ${aiRunningCount === 1 ? 'task is' : 'tasks are'} running`
              : dockOpen
                ? 'Hide the CueTwin panel'
                : 'Show the CueTwin panel'
          }
        >
          {aiRunningCount ? `Panel - ${aiRunningCount}` : 'Panel'}
        </button>
        {updateNotice}
        <button className="btn primary" onClick={onExport}>
          Export
        </button>
      </div>
    </header>
  );
};
