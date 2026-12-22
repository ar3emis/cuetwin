const path = require('node:path');
const fs = require('node:fs/promises');
const { exportProjectPack, importProjectPack } = require('./projectPack.cjs');

function registerProjectPackIpc({ ipcMain, dialog, getWindow, projects }) {
  const jobs = new Map();
  const outputs = new Set();
  const register = (channel, run) => ipcMain.handle(channel, async (event, payload) => {
    if (!payload || typeof payload.jobId !== 'string') return { ok: false, error: 'Missing CuePack job ID.' };
    const key = `${event.sender.id}:${payload.jobId}`;
    if (jobs.has(key)) return { ok: false, error: 'This CuePack job is already running.' };
    const controller = new AbortController();
    const job = { id: payload.jobId, controller };
    jobs.set(key, job);
    const onDestroyed = () => controller.abort();
    event.sender.once('destroyed', onDestroyed);
    try {
      return await run(payload, {
        signal: controller.signal,
        onProgress: progress => {
          if (!event.sender.isDestroyed()) event.sender.send('projectPack:progress', { jobId: job.id, ...progress });
        },
      });
    } catch (error) {
      return controller.signal.aborted ? { ok: false, cancelled: true } : { ok: false, error: error.message };
    } finally {
      event.sender.removeListener('destroyed', onDestroyed);
      jobs.delete(key);
    }
  });
  register('projectPack:export', async (payload, options) => {
    options.onProgress({ phase: 'choosing', progress: 0, fileName: '', bundleName: `${projects.safeName(payload.project?.name || 'Untitled project')}.CuePack`, message: 'Choose where to save the CuePack in the Save dialog.' });
    const result = await dialog.showSaveDialog(getWindow(), {
      title: 'Export Project as CuePack',
      defaultPath: `${projects.safeName(payload.project?.name || 'Untitled project')}.CuePack`,
      filters: [{ name: 'CueTwin Project Bundle', extensions: ['CuePack'] }],
    });
    if (result.canceled || !result.filePath || options.signal.aborted) return { ok: false, cancelled: true };
    const outputPath = /\.cuepack$/i.test(result.filePath) ? result.filePath : `${result.filePath}.CuePack`;
    const resolved = path.resolve(outputPath);
    const outputKey = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (outputs.has(outputKey)) return { ok: false, error: 'Another CuePack export is writing this file. Choose a different filename.' };
    outputs.add(outputKey);
    try {
      if (outputPath !== result.filePath && await fs.stat(outputPath).then(() => true, () => false)) {
        const replace = await dialog.showMessageBox(getWindow(), {
          type: 'question', title: 'Replace CuePack?', message: `${path.basename(outputPath)} already exists. Replace it?`,
          buttons: ['Replace', 'Cancel'], defaultId: 1, cancelId: 1,
        });
        if (replace.response !== 0 || options.signal.aborted) return { ok: false, cancelled: true };
      }
      return await exportProjectPack({ project: payload.project, projectPath: payload.projectPath, outputPath, ...options });
    } finally { outputs.delete(outputKey); }
  });
  register('projectPack:import', async (_payload, options) => {
    options.onProgress({ phase: 'choosing', progress: 0, fileName: '', bundleName: '', message: 'Choose a CuePack file to import.' });
    const picked = await dialog.showOpenDialog(getWindow(), {
      title: 'Import Project from CuePack', properties: ['openFile'],
      filters: [{ name: 'CueTwin Project Bundle', extensions: ['CuePack'] }],
    });
    if (picked.canceled || !picked.filePaths?.length || options.signal.aborted) return { ok: false, cancelled: true };
    options.onProgress({ phase: 'choosing', progress: 0, fileName: '', bundleName: path.basename(picked.filePaths[0]), message: 'Choose the destination folder for the imported project.' });
    const destination = await dialog.showOpenDialog(getWindow(), {
      title: 'Choose where to unpack the project', defaultPath: projects.getRoot(),
      properties: ['openDirectory', 'createDirectory'], buttonLabel: 'Import Project Here',
    });
    if (destination.canceled || !destination.filePaths?.length || options.signal.aborted) return { ok: false, cancelled: true };
    return importProjectPack({ inputPath: path.resolve(picked.filePaths[0]), destination: destination.filePaths[0], ...options });
  });
  ipcMain.handle('projectPack:cancel', (event, jobId) => {
    const job = jobs.get(`${event.sender.id}:${jobId}`);
    job?.controller.abort();
  });
}

module.exports = { registerProjectPackIpc };
