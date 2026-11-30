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
  // Native notification click: the main process asks the app to open a task.
  onOpenTask: (callback) => {
    const listener = (_event, taskId) => callback(taskId);
    ipcRenderer.on("open-task", listener);
    return () => ipcRenderer.removeListener("open-task", listener);
  },
  // Native notification setting (issue #33), default on.
  getNativeNotifications: () => ipcRenderer.invoke("get-native-notifications"),
  setNativeNotifications: (enabled) => ipcRenderer.invoke("set-native-notifications", enabled),
});
