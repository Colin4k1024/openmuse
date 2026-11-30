// Preload bridge: the web app detects the desktop shell through this API
// and asks it to restart the assistant (after saving model settings).
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("openfuseDesktop", {
  restartServer: () => ipcRenderer.invoke("restart-server"),
  platform: process.platform,
  // The main process sends this after a failed restart so the web app can
  // show a user-readable error instead of silently staying broken.
  // Returns an unsubscribe function.
  onApiUnavailable: (callback) => {
    const listener = () => callback();
    ipcRenderer.on("api-unavailable", listener);
    return () => ipcRenderer.removeListener("api-unavailable", listener);
  },
});
