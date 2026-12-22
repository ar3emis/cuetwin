const { contextBridge, ipcRenderer, webUtils } = require('electron');

function subscribe(channel, handler) {
  const listener = (_event, payload) => handler(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('cuetwin', {
  personalPreferences: () => ipcRenderer.sendSync('personal:preferences'),
  ensureBuiltinAI: () => ipcRenderer.invoke('builtin:ensure'),
  builtinAIStatus: () => ipcRenderer.invoke('builtin:status'),
  releaseBuiltinAI: () => ipcRenderer.invoke('builtin:release'),
  onAutomationRequest: (handler) => subscribe('automation:request', handler),
  onAutomationCancel: (handler) => subscribe('automation:cancel', handler),
  automationReply: (payload) => ipcRenderer.send('automation:reply', payload),
  automationReady: () => ipcRenderer.send('automation:ready'),
  automationMediaFiles: (paths) => ipcRenderer.invoke('automation:mediaFiles', paths),
  automationCapturePreview: () => ipcRenderer.invoke('automation:capturePreview'),
  automationExport: payload => ipcRenderer.invoke('automation:export', payload),
  // Background editors (a hidden window per project that automation edits
  // while the user works elsewhere) and the editor's side of the handover.
  automationWorkerInit: () => ipcRenderer.invoke('automation:workerInit'),
  automationWorkerSaved: (projectPath) => ipcRenderer.send('automation:workerSaved', projectPath),
  automationWorkerFailed: (message) => ipcRenderer.send('automation:workerFailed', String(message || '')),
  automationHandoff: (projectPath) => ipcRenderer.invoke('automation:handoff', projectPath),
  onAutomationProjectSaved: (handler) => subscribe('automation:project-saved', handler),
  // A hidden editor for one timeline of the project that is open in the editor
  // window: it gets the project from that window and hands the timeline back
  // to be merged and saved there. The last one is the editor window's side.
  automationSectionSync: (payload) => ipcRenderer.invoke('automation:sectionSync', payload),
  automationSectionBegin: (payload) => ipcRenderer.invoke('automation:sectionBegin', payload),
  automationSectionMerge: (payload) => ipcRenderer.invoke('automation:sectionMerge', payload),
  automationSectionSave: () => ipcRenderer.invoke('automation:sectionSave'),
  automationSectionRelease: (projectPath) => ipcRenderer.invoke('automation:sectionRelease', projectPath),
  openMedia: (filters) => ipcRenderer.invoke('dialog:openMedia', filters),
  openFolder: () => ipcRenderer.invoke('dialog:openFolder'),
  listVideos: (dirPath) => ipcRenderer.invoke('fs:listVideos', dirPath),
  getPathForFile: (file) => webUtils.getPathForFile(file),
  saveExport: (opts) => ipcRenderer.invoke('dialog:saveExport', opts),
  suggestExportPath: (payload) => ipcRenderer.invoke('dialog:suggestExport', payload),
  warmExportEncoder: () => ipcRenderer.invoke('media:warmExportEncoder'),
  exportCapabilities: () => ipcRenderer.invoke('media:exportCapabilities'),
  writeFile: (filePath, dataBase64, options) => ipcRenderer.invoke('fs:writeFile', filePath, dataBase64, options),
  getAppInfo: () => ipcRenderer.invoke('app:getInfo'),
  bootstrapProject: () => ipcRenderer.invoke('app:bootstrapProject'),
  openProjectFile: () => ipcRenderer.invoke('dialog:openProject'),
  openRecentProject: (filePath) => ipcRenderer.invoke('project:openRecent', filePath),
  saveProjectFile: (defaultName) => ipcRenderer.invoke('dialog:saveProject', defaultName),
  exportProjectPack: (payload) => ipcRenderer.invoke('projectPack:export', payload),
  importProjectPack: (payload) => ipcRenderer.invoke('projectPack:import', payload),
  cancelProjectPack: (jobId) => ipcRenderer.invoke('projectPack:cancel', jobId),
  onProjectPackProgress: (handler) => subscribe('projectPack:progress', handler),
  setRecentProjects: (projects) => ipcRenderer.send('menu:updateRecentProjects', projects),
  listRecentProjects: () => ipcRenderer.invoke('projects:listRecent'),
  rememberRecentProject: (payload) => ipcRenderer.invoke('projects:rememberRecent', payload),
  getOpenTabs: () => ipcRenderer.invoke('projects:getOpenTabs'),
  loadChatHistory: () => ipcRenderer.invoke('chat:loadHistory'),
  saveChatHistory: (history) => ipcRenderer.invoke('chat:saveHistory', history),
  setOpenTabs: (payload) => ipcRenderer.invoke('projects:setOpenTabs', payload),
  getWorkspaces: () => ipcRenderer.invoke('projects:getWorkspaces'),
  setWorkspaces: (payload) => ipcRenderer.invoke('projects:setWorkspaces', payload),
  listOpenAIModels: () => ipcRenderer.invoke('openai:listModels'),
  listClaudeModels: (options) => ipcRenderer.invoke('claude:listModels', options),
  onMenuAction: (handler) => subscribe('menu:action', handler),
  onCloseRequest: (handler) => subscribe('app:close-request', handler),
  confirmClose: () => ipcRenderer.send('app:confirm-close'),
  cancelClose: () => ipcRenderer.send('app:cancel-close'),

  // Project folders - every project is a directory holding its own assets.
  projectsRoot: () => ipcRenderer.invoke('projects:getRoot'),
  chooseProjectsRoot: () => ipcRenderer.invoke('projects:chooseRoot'),
  createProject: (payload) => ipcRenderer.invoke('projects:create', payload),
  createWorkspaceFolder: (name) => ipcRenderer.invoke('projects:createWorkspaceFolder', name),
  renameProject: (payload) => ipcRenderer.invoke('projects:rename', payload),
  setWindowTitle: (title) => ipcRenderer.invoke('app:setTitle', title),
  projectFolders: (projectPath) => ipcRenderer.invoke('projects:folders', projectPath),
  revealProject: (target) => ipcRenderer.invoke('projects:reveal', target),
  revealInFolder: (filePath) => ipcRenderer.invoke('fs:revealInFolder', filePath),
  adoptIntoProject: (payload) => ipcRenderer.invoke('projects:adopt', payload),

  // Screen and window capture. Chunks are sent, not invoked: they arrive every
  // second and must never make the renderer wait on a disk write mid-recording.
  captureSources: () => ipcRenderer.invoke('capture:sources'),
  beginCapture: (payload) => ipcRenderer.invoke('capture:begin', payload),
  captureCursorPause: (payload) => ipcRenderer.send('capture:cursorPause', payload),
  cursorTrack: (mediaPath) => ipcRenderer.invoke('capture:cursorTrack', mediaPath),
  captureChunk: (payload) => {
    const id = payload?.id;
    const src = payload?.buffer != null ? payload.buffer : payload?.bytes;
    if (src instanceof ArrayBuffer) {
      ipcRenderer.send('capture:chunk', { id, buffer: src });
      return;
    }
    if (ArrayBuffer.isView(src)) {
      ipcRenderer.send('capture:chunk', {
        id,
        buffer: src.buffer,
        byteOffset: src.byteOffset,
        byteLength: src.byteLength,
      });
      return;
    }
    ipcRenderer.send('capture:chunk', payload);
  },
  flushCapture: () => ipcRenderer.invoke('capture:flush'),
  finishCapture: (payload) => ipcRenderer.invoke('capture:finish', payload),
  discardCapture: (payload) => ipcRenderer.invoke('capture:discard', payload),
  pendingCaptures: (projectPath) => ipcRenderer.invoke('capture:pending', projectPath),
  recoverCapture: (payload) => ipcRenderer.invoke('capture:recover', payload),
  writeBackup: (json) => ipcRenderer.send('project:writeBackup', json),
  readBackup: () => ipcRenderer.invoke('project:readBackup'),
  writeTimestampedBackup: (json) => ipcRenderer.invoke('project:writeTimestampedBackup', json),
  listBackups: () => ipcRenderer.invoke('project:listBackups'),
  readBackupFile: (file) => ipcRenderer.invoke('project:readBackupFile', file),

  // AI agent CLIs
  detectAgents: (overrides) => ipcRenderer.invoke('agents:detect', overrides),
  getEnvApiKey: (name) => ipcRenderer.invoke('env:apiKey', name),
  runAgent: (payload) => ipcRenderer.invoke('agent:run', payload),
  cancelAgent: (jobId) => ipcRenderer.invoke('agent:cancel', jobId),
  claudeAuthStatus: (binPath) => ipcRenderer.invoke('claude:authStatus', binPath),
  // Account checks and terminal-free sign-in for every external assistant CLI.
  agentAuthStatus: (backend, binPath) => ipcRenderer.invoke('agent:authStatus', backend, binPath),
  agentSignIn: (payload) => ipcRenderer.invoke('agent:signIn', payload),
  agentSignInSubmit: (sessionId, text) => ipcRenderer.invoke('agent:signInSubmit', sessionId, text),
  agentSignInOpen: (sessionId) => ipcRenderer.invoke('agent:signInOpen', sessionId),
  agentSignInCancel: (sessionId) => ipcRenderer.invoke('agent:signInCancel', sessionId),
  onAgentSignInProgress: (handler) => subscribe('agent:signin-progress', handler),
  pullOllamaModel: (model) => ipcRenderer.invoke('ollama:pull', model),
  onOllamaPullProgress: (handler) => subscribe('ollama:pull-progress', handler),
  // Live VRAM so a turn can pick a local model that fits, and the per-turn log.
  gpuMemory: () => ipcRenderer.invoke('gpu:memory'),
  appendAgentLog: (record) => ipcRenderer.invoke('agentlog:append', record),
  readLastAgentLog: () => ipcRenderer.invoke('agentlog:readLast'),
  appendTrainingExample: (kind, record) => ipcRenderer.invoke('training:append', kind, record),
  musicStatus: () => ipcRenderer.invoke('music:status'),
  configureMusic: (patch) => ipcRenderer.invoke('music:configure', patch),
  chooseMusicRuntime: () => ipcRenderer.invoke('music:chooseRuntime'),
  startMusicEngine: () => ipcRenderer.invoke('music:start'),
  stopMusicEngine: () => ipcRenderer.invoke('music:stop'),
  analyzeMusic: (input) => ipcRenderer.invoke('music:analyze', input),
  generateMusic: (input) => ipcRenderer.invoke('music:generate', input),
  cancelMusic: (jobId) => ipcRenderer.invoke('music:cancel', jobId),
  onMusicProgress: (handler) => subscribe('music:progress', handler),
  onAgentProgress: (handler) => subscribe('agent:progress', handler),

  // Media analysis
  probeMedia: (filePath) => ipcRenderer.invoke('media:probe', filePath),
  prepareMedia: (filePath, options) => ipcRenderer.invoke('media:prepare', filePath, options),
  makeProxy: (filePath, options) => ipcRenderer.invoke('media:makeProxy', filePath, options),
  previewCacheSize: () => ipcRenderer.invoke('previewCache:size'),
  clearPreviewCache: () => ipcRenderer.invoke('previewCache:clear'),
  previewCachePrefs: (next) => ipcRenderer.invoke('previewCache:prefs', next),
  cleanPreviewCacheNow: (opts) => ipcRenderer.invoke('previewCache:cleanNow', opts),
  saveRecording: (payload) => ipcRenderer.invoke('media:saveRecording', payload),
  extractFrames: (filePath, timestamps, options) =>
    ipcRenderer.invoke('media:extractFrames', filePath, timestamps, options),
  thumbnailStrip: (filePath, options) => ipcRenderer.invoke('media:thumbnails', filePath, options),
  waveform: (filePath, options) => ipcRenderer.invoke('media:waveform', filePath, options),
  analyzeSilence: (filePath, options) => ipcRenderer.invoke('media:analyzeSilence', filePath, options),
  analyzeLoudness: (filePath, options) => ipcRenderer.invoke('media:analyzeLoudness', filePath, options),
  processAudioFile: (filePath, mix) => ipcRenderer.invoke('media:processAudio', filePath, mix),
  projectVoiceLevel: (options) => ipcRenderer.invoke('media:projectVoiceLevel', options),
  transcribeMedia: (filePath, options) => ipcRenderer.invoke('media:transcribe', filePath, options),
  warmTranscriber: (options) => ipcRenderer.invoke('media:warmTranscriber', options),
  saveCaptions: (payload) => ipcRenderer.invoke('captions:save', payload),
  analyzeMotion: (filePath, options) => ipcRenderer.invoke('media:analyzeMotion', filePath, options),
  analyzeActivity: (filePath, options) => ipcRenderer.invoke('media:analyzeActivity', filePath, options),
  analyzeTitleBar: (filePath, options) => ipcRenderer.invoke('media:analyzeTitleBar', filePath, options),
  renderTimeline: (payload) => ipcRenderer.invoke('media:renderTimeline', payload),
  onMediaProgress: (handler) => subscribe('media:progress', handler),
  enqueueExportJob: (payload) => ipcRenderer.invoke('export:enqueue', payload),
  listTemplates: () => ipcRenderer.invoke('templates:list'),
  saveTemplate: (template) => ipcRenderer.invoke('templates:save', template),
  deleteTemplate: (id) => ipcRenderer.invoke('templates:delete', id),
  overlayPayload: () => ipcRenderer.invoke('overlay:payload'),
  overlayReady: () => ipcRenderer.send('overlay:ready'),
  listExportJobs: (projectPath) => ipcRenderer.invoke('export:list', projectPath),
  dismissExportJob: (jobId) => ipcRenderer.invoke('export:dismiss', jobId),
  cancelExportJob: (jobId) => ipcRenderer.invoke('export:cancel', jobId),
  dismissProjectExportJobs: (projectPath) => ipcRenderer.invoke('export:dismissProject', projectPath),
  onExportJob: (handler) => subscribe('export:job', handler),
  onExportJobs: (handler) => subscribe('export:jobs', handler),

  // Local voice library and generation
  ensureVoiceEngine: (voiceId) => ipcRenderer.invoke('voice:ensureRunning', voiceId),
  voiceRequest: (payload) => ipcRenderer.invoke('voice:request', payload),
  releaseVoiceModels: () => ipcRenderer.invoke('voice:releaseModels'),
  finishVoiceGeneration: (resumeDesign) => ipcRenderer.invoke('voice:finishGeneration', resumeDesign),
  enqueueVoiceJob: (payload) => ipcRenderer.invoke('voice:enqueueJob', payload),
  cancelVoiceJob: (jobId) => ipcRenderer.invoke('voice:cancelJob', jobId),
  listVoiceJobs: (projectPath) => ipcRenderer.invoke('voice:listJobs', projectPath),
  onVoiceJob: (handler) => subscribe('voice:job', handler),
  elevenLabsConnection: () => ipcRenderer.invoke('elevenlabs:connection'),
  elevenLabsSaveKey: (key) => ipcRenderer.invoke('elevenlabs:saveKey', key),
  elevenLabsClearKey: () => ipcRenderer.invoke('elevenlabs:clearKey'),
  elevenLabsCatalog: () => ipcRenderer.invoke('elevenlabs:catalog'),
  elevenLabsUsage: () => ipcRenderer.invoke('elevenlabs:usage'),
  onVoiceProgress: (handler) => subscribe('voice:progress', handler),
  /** Current load state - the engine starts warming at app launch. */
  voiceEngineState: () => ipcRenderer.invoke('voice:getState'),
  exportVoiceMp3: (payload) => ipcRenderer.invoke('voice:exportMp3', payload),
  voiceProfile: (voiceId) => ipcRenderer.invoke('voice:getProfile', voiceId),
  setVoiceProfile: (payload) => ipcRenderer.invoke('voice:setProfile', payload),
  onVoiceEngineState: (handler) => subscribe('voice:state', handler),

  licenseStatus: (refresh) => ipcRenderer.invoke('cuetwin:licenseStatus', refresh),
  activateLicense: (key) => ipcRenderer.invoke('cuetwin:activateLicense', key),
  deactivateLicense: () => ipcRenderer.invoke('cuetwin:deactivateLicense'),
  openSales: () => ipcRenderer.invoke('cuetwin:openSales'),
  openBilling: () => ipcRenderer.invoke('cuetwin:openBilling'),
  voiceRuntimeStatus: () => ipcRenderer.invoke('cuetwin:voiceRuntimeStatus'),
  installVoiceRuntime: (opts) => ipcRenderer.invoke('cuetwin:installVoiceRuntime', opts),
  onVoiceRuntimeInstallProgress: (fn) => {
    const handler = (_e, ev) => fn(ev);
    ipcRenderer.on('cuetwin:voiceRuntimeInstallProgress', handler);
    return () => ipcRenderer.removeListener('cuetwin:voiceRuntimeInstallProgress', handler);
  },
  chooseVoiceRuntime: () => ipcRenderer.invoke('cuetwin:chooseVoiceRuntime'),
  getAppUpdateStatus: () => ipcRenderer.invoke('app:updateStatus'),
  checkForAppUpdate: () => ipcRenderer.invoke('app:checkForUpdate'),
  installAppUpdate: () => ipcRenderer.invoke('app:installUpdate'),
  onAppUpdate: (handler) => subscribe('app:update-ready', handler),
  openAppLink: (kind) => ipcRenderer.invoke('cuetwin:openAppLink', kind),
  bugReportPrepare: (draft, options) => ipcRenderer.invoke('bugReport:prepare', draft, options),
  bugReportSend: (id) => ipcRenderer.invoke('bugReport:send', id),
  bugReportQueue: () => ipcRenderer.invoke('bugReport:queue'),
  bugReportRetry: (id) => ipcRenderer.invoke('bugReport:retry', id),
  bugReportDiscard: (id) => ipcRenderer.invoke('bugReport:discard', id),
  openBugReportIssue: (url) => ipcRenderer.invoke('bugReport:openIssue', url),
  modelsStatus: () => ipcRenderer.invoke('models:status'),
  modelsDownload: (id) => ipcRenderer.invoke('models:download', id),
  modelsPause: (id) => ipcRenderer.invoke('models:pause', id),
  modelsDismiss: () => ipcRenderer.invoke('models:dismiss'),
  modelsOpenFolder: () => ipcRenderer.invoke('models:openFolder'),
  onModelsProgress: (handler) => subscribe('models:progress', handler),
});
