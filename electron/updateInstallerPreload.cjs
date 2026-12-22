const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('updateInstaller', {
  later: () => ipcRenderer.send('update:later'),
  install: () => ipcRenderer.send('update:install'),
  onState: (handler) => {
    const listener = (_event, payload) => handler(payload);
    ipcRenderer.on('update:state', listener);
    return () => ipcRenderer.removeListener('update:state', listener);
  },
});
