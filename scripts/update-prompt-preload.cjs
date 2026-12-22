const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('updatePrompt', {
  later: () => ipcRenderer.send('update-prompt:later'),
  install: () => ipcRenderer.send('update-prompt:install'),
});
