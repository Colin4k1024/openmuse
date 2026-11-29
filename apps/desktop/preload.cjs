// Preload bridge: the web app detects the desktop shell through this API
// and asks it to restart the assistant (after saving model settings).
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("openfuseDesktop", {
  restartServer: () => ipcRenderer.invoke("restart-server"),
  platform: process.platform,
});
