const { contextBridge, ipcRenderer } = require("electron");

/** @type {import("../src/electron").LiveSyncAPI} */
const liveSync = {
  selectFolder: () => ipcRenderer.invoke("liveSync:selectFolder"),
  verifyFolder: (folderPath) => ipcRenderer.invoke("liveSync:verifyFolder", folderPath),
  writeFile: (request) => ipcRenderer.invoke("liveSync:writeFile", request),
  deleteFile: (request) => ipcRenderer.invoke("liveSync:deleteFile", request),
};

/** @type {import("../src/electron").ExternalEditorAPI} */
const externalEditor = {
  openTexture: (request) => ipcRenderer.invoke("externalEditor:openTexture", request),
  stopWatching: (request = {}) => ipcRenderer.invoke("externalEditor:stopWatching", request),
  notifySelfWrite: (request) => ipcRenderer.invoke("externalEditor:notifySelfWrite", request),
  onFileUpdated: (callback) => {
    const listener = (_event, update) => callback(update);
    ipcRenderer.on("externalEditor:fileUpdated", listener);
    return () => ipcRenderer.removeListener("externalEditor:fileUpdated", listener);
  },
};

contextBridge.exposeInMainWorld("electronAPI", { liveSync, externalEditor });
