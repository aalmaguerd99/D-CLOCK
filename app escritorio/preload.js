const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("dclock", {
  getLicense:    ()    => ipcRenderer.invoke("get-license"),
  activate:      (key) => ipcRenderer.invoke("activate", key),
  deactivate:    ()    => ipcRenderer.invoke("deactivate"),
  getServerInfo: ()    => ipcRenderer.invoke("get-server-info"),
  getStats:      ()    => ipcRenderer.invoke("get-stats"),
  resetAdminPassword:  () => ipcRenderer.invoke("reset-admin-password"),
  resetNominaPassword: () => ipcRenderer.invoke("reset-nomina-password"),
  checkForUpdate:()    => ipcRenderer.invoke("check-for-update"),
  triggerUpdate: ()    => ipcRenderer.invoke("trigger-update"),
  exportPdf:     (html, defaultName) => ipcRenderer.invoke("export-pdf", html, defaultName),
  onStatus:      (cb)  => ipcRenderer.on("status-update",   (_, d) => cb(d)),
  onUpdateState: (cb)  => ipcRenderer.on("update-state",    (_, d) => cb(d)),
});
