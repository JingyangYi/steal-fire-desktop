const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("sfDesktop", {
  getSettings: () => ipcRenderer.invoke("desktop:get-settings"),
  saveSettings: (patch) => ipcRenderer.invoke("desktop:save-settings", patch),
  reloadMain: () => ipcRenderer.invoke("desktop:reload-main"),
  openSettings: () => ipcRenderer.invoke("desktop:open-settings"),
  checkUpdates: () => ipcRenderer.invoke("desktop:check-updates"),
  installUpdate: () => ipcRenderer.invoke("desktop:install-update"),
  getUpdaterState: () => ipcRenderer.invoke("desktop:get-updater-state"),
});

ipcRenderer.on("desktop:updater-changed", () => {
  window.dispatchEvent(new Event("sf-updater-changed"));
});
