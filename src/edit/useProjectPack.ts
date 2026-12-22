import { v4 as uuid } from 'uuid';
import { getProjectSnapshot } from '../store/persist';
import { useProjectTransfer, type ProjectTransferNotice } from '../ui/projectTransfer';

const isActive = (job: ProjectTransferNotice) => ['queued', 'preparing', 'rendering'].includes(job.status);

export function useProjectPack(getProjectPath: () => string, openProject: (result: { ok: true; path: string; project: unknown }) => Promise<void>) {
  const active = useProjectTransfer(state => state.jobs.find(isActive));
  const busy = !!active;
  const status = active ? { label: 'Project transfer', detail: active.message || '' } : null;
  const cancelPack = () => useProjectTransfer.getState().jobs.find(isActive)?.cancel();

  const transfer = async (direction: 'export' | 'import') => {
    const jobId = uuid();
    let cancelRequested = false;
    const updateNotice = (patch: Partial<ProjectTransferNotice>) => useProjectTransfer.getState().updateJob(jobId, patch);
    const fail = (message: string) => updateNotice({ status: 'error', message });
    const cancel = () => {
      if (cancelRequested) return;
      cancelRequested = true;
      updateNotice({ message: 'Cancelling transfer...' });
      void window.cuetwin?.cancelProjectPack(jobId).catch(error => fail(String(error)));
    };
    useProjectTransfer.getState().addJob({
      id: jobId, direction, status: 'preparing', progress: 0,
      fileName: direction === 'export' ? 'Project (.CuePack)' : 'Import project (.CuePack)',
      message: 'Preparing transfer...', cancel,
    });
    const bridge = window.cuetwin;
    if (!bridge?.exportProjectPack || !bridge.importProjectPack || !bridge.onProjectPackProgress || !bridge.cancelProjectPack) {
      fail('CuePack transfer needs the updated desktop app. Install the waiting update and restart CueTwin.');
      return;
    }
    const notify = (label: string, detail: string, bundleName = '', progress = 0) => {
      if (cancelRequested) return;
      updateNotice({ status: 'rendering', message: detail, progress,
        ...(bundleName ? { fileName: bundleName } : {}) });
    };
    let off: (() => void) | undefined;
    try {
      notify('Preparing transfer…', direction === 'export' ? 'Preparing your project for export…' : 'Opening the CuePack file picker…');
      off = bridge.onProjectPackProgress(progress => {
        if (progress.jobId !== jobId) return;
        const label = progress.phase === 'choosing' ? 'Choose a location…'
          : progress.phase === 'preparing' ? 'Checking project files…'
          : `${direction === 'export' ? 'Exporting' : 'Importing'} ${Math.floor(progress.progress)}%`;
        notify(label, progress.message || `${label} — ${progress.fileName}`, progress.bundleName, progress.progress);
      });
      // Capture before the native dialog: a later tab switch must not change the bundle.
      const projectPath = getProjectPath();
      const project = direction === 'export' ? getProjectSnapshot() : null;
      if (project?.assets.some(asset => asset.recordingStatus)) {
        throw new Error('This project has a recording in progress or still being saved. Stop recording and wait for it to finish saving, then export the CuePack again.');
      }
      // Paint acknowledgement before opening a native dialog or starting IPC work.
      await new Promise<void>(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)));
      if (cancelRequested) { updateNotice({ status: 'cancelled', message: 'Project transfer cancelled.' }); return; }
      const result = direction === 'export'
        ? await bridge.exportProjectPack({ jobId, projectPath, project: project! })
        : await bridge.importProjectPack({ jobId });
      if (!result.ok) {
        if (result.cancelled) updateNotice({ status: 'cancelled', message: 'Project transfer cancelled.' });
        else fail(result.error || 'CuePack transfer failed.');
        return;
      }
      if ('project' in result) await openProject(result);
      updateNotice({ status: 'done', progress: 100, outputPath: result.path,
        fileName: result.path.split(/[/\\]/).pop(),
        message: `${result.fileCount} files ${direction === 'export' ? 'bundled' : 'restored'}.` });
    } catch (error) {
      fail(error instanceof Error ? error.message : 'CuePack transfer failed.');
    } finally {
      off?.();
    }
  };

  return { busy, status, cancelPack, exportPack: () => transfer('export'), importPack: () => transfer('import') };
}
