// Tells the page it runs inside the desktop app (web/src/lib/desktop.js), and
// what it may ask of the app. The page gets nothing else from Electron.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('pkgShelfApp', {
  // Addresses other devices on the network can open PKG Shelf at.
  addresses: () => ipcRenderer.invoke('pkgshelf:addresses'),
  openInBrowser: () => ipcRenderer.invoke('pkgshelf:open-in-browser'),
});
