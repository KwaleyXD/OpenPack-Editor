const { contextBridge, ipcRenderer } = require("electron");

/** @type {import("../src/electron").LiveSyncAPI} */
const liveSync = {
  selectFolder: () => ipcRenderer.invoke("liveSync:selectFolder"),
  verifyFolder: (folderPath) => ipcRenderer.invoke("liveSync:verifyFolder", folderPath),
  writeFile: (request) => ipcRenderer.invoke("liveSync:writeFile", request),
  deleteFile: (request) => ipcRenderer.invoke("liveSync:deleteFile", request),
};

contextBridge.exposeInMainWorld("electronAPI", { liveSync });
