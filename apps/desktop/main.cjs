// OpenFuse desktop main process. Boots the local API server as a child of
// the bundled Node runtime, serves the exported web bundle on loopback, and
// presents it in a native window. Saving model settings in the app asks the
// main process (via the preload bridge) to restart the API server so the
// new model configuration applies without a manual relaunch.
const { spawn } = require("node:child_process");
const { createReadStream, existsSync, statSync } = require("node:fs");
const { createServer } = require("node:http");
const { extname, join, normalize } = require("node:path");
const { app, BrowserWindow, Menu, ipcMain } = require("electron");

const resourceRoot = join(__dirname, "..");
const API_PORT = 8787;
const WEB_PORT = 8081;

let apiChild;
let mainWindow;

function startApiServer() {
  if (apiChild) return;
  apiChild = spawn(join(resourceRoot, "node"), [join(resourceRoot, "server", "entry.js")], {
    cwd: app.getPath("userData"),
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: String(API_PORT),
      DATA_DIR: join(app.getPath("userData"), "data"),
      ALLOWED_ORIGINS: `http://localhost:${WEB_PORT},http://127.0.0.1:${WEB_PORT}`,
      DO_NOT_TRACK: process.env.DO_NOT_TRACK ?? "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  apiChild.stdout.on("data", (chunk) => process.stdout.write(`[api] ${chunk}`));
  apiChild.stderr.on("data", (chunk) => process.stderr.write(`[api] ${chunk}`));
  apiChild.on("exit", () => {
    apiChild = undefined;
  });
}

function stopApiServer() {
  if (!apiChild) return;
  apiChild.kill("SIGTERM");
  apiChild = undefined;
}

async function waitForApi(attempts = 150) {
  for (let i = 0; i < attempts; i += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${API_PORT}/api/health`);
      if (response.ok) return true;
    } catch {
      /* not up yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return false;
}

const contentTypes = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".map": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".ico": "image/x-icon",
};

function startWebServer() {
  const root = join(resourceRoot, "web");
  createServer((incoming, response) => {
    const url = new URL(incoming.url ?? "/", `http://127.0.0.1:${WEB_PORT}`);
    let file = join(root, normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, ""));
    if (!file.startsWith(root)) {
      response.writeHead(403).end();
      return;
    }
    if (!existsSync(file) || statSync(file).isDirectory()) file = join(root, "index.html");
    response.writeHead(200, {
      "content-type": contentTypes[extname(file)] ?? "application/octet-stream",
      "cache-control": extname(file) === ".html" ? "no-store" : "public, max-age=3600",
    });
    createReadStream(file).pipe(response);
  }).listen(WEB_PORT, "127.0.0.1");
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 720,
    minHeight: 560,
    title: "OpenFuse",
    show: false,
    autoHideMenuBar: false,
  });
  mainWindow.once("ready-to-show", () => mainWindow.show());
  mainWindow.on("closed", () => {
    mainWindow = undefined;
  });
  void mainWindow.loadURL(`http://127.0.0.1:${WEB_PORT}`);
}

function buildMenu() {
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: app.name,
        submenu: [
          { role: "about" },
          { type: "separator" },
          {
            label: "Reload Assistant",
            accelerator: "CmdOrCtrl+R",
            click: () => {
              stopApiServer();
              startApiServer();
              mainWindow?.reload();
            },
          },
          { type: "separator" },
          { role: "quit" },
        ],
      },
      { role: "editMenu" },
      { role: "viewMenu" },
      { role: "windowMenu" },
    ]),
  );
}

ipcMain.handle("restart-server", async () => {
  stopApiServer();
  startApiServer();
  await waitForApi();
  mainWindow?.webContents.reload();
  return { ok: true };
});

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
  app.whenReady().then(() => {
    buildMenu();
    startWebServer();
    startApiServer();
    createWindow();
    void waitForApi().then((ready) => {
      if (!ready) mainWindow?.webContents.reload();
    });
    app.on("activate", () => {
      if (!BrowserWindow.getAllWindows().length) createWindow();
    });
  });
  app.on("window-all-closed", () => {
    stopApiServer();
    app.quit();
  });
  app.on("before-quit", stopApiServer);
}
