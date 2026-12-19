const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  isElectron: true,
  platform: process.platform,
  minimizeWindow: () => ipcRenderer.send('window-minimize'),
  maximizeWindow: () => ipcRenderer.send('window-maximize'),
  closeWindow: () => ipcRenderer.send('window-close'),
  printToPDF: (options) => ipcRenderer.invoke('print-to-pdf', options),
  exportPDF: (html, fileName, options) => ipcRenderer.invoke('export-pdf', html, fileName, options),
  getAppVersion: () => ipcRenderer.invoke('get-app-version'),
  downloadUpdate: (url, fileName) => ipcRenderer.invoke('download-update', { url, fileName }),
  onUpdateProgress: (callback) => {
    const listener = (_, progress) => callback(progress);
    ipcRenderer.on('update-download-progress', listener);
    return () => ipcRenderer.removeListener('update-download-progress', listener);
  },
  quitAndInstall: () => ipcRenderer.invoke('quit-and-install')
});
