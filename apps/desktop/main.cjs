// OpenFuse desktop main process. Boots the local API server as a child of
// the bundled Node runtime, serves the exported web bundle on loopback, and
// presents it in a native window. Saving model settings in the app asks the
// main process (via the preload bridge) to restart the API server so the
// new model configuration applies without a manual relaunch.
const { spawn } = require("node:child_process");
const { createReadStream, existsSync, readFileSync, statSync, writeFileSync } = require("node:fs");
const { createServer } = require("node:http");
const { extname, join, normalize, sep } = require("node:path");
const { app, BrowserWindow, Menu, Notification, ipcMain, powerSaveBlocker } = require("electron");
const { markAllSeen, pickNewNotifications } = require("./notify-core.cjs");

// The API child does real work (database init, HTTP serving) from the moment
// it spawns, but macOS can App-Nap a background child's threads — the server
// then sits at 0% CPU awaiting a promise that never resolves. Holding a
// prevent-app-suspension blocker for the app's lifetime keeps the child
// scheduled.
let powerBlockerId;

const resourceRoot = join(__dirname, "..");
const API_PORT = 8787;
const WEB_PORT = 8081;
// The API child owns the settings file; a quit/restart mid-write could
// truncate it, so shutdown waits (bounded) for the child to exit cleanly.
const SHUTDOWN_TIMEOUT_MS = 8000;

let apiChild;
let mainWindow;
// Set when the local web server fails (e.g. the port is taken): the window
// then shows an explanatory page instead of a blank one.
let webServerFailure = "";
// True while a stop/quit is in flight: crash recovery must not respawn then.
let stopping = false;
// Serializes restarts: stop (await exit, bounded) then start, so a second
// restart request waits instead of racing into EADDRINUSE.
let restartChain = Promise.resolve();

function startApiServer() {
  if (apiChild) return;
  // spawn can also throw synchronously (bad path types); the crash-recovery
  // respawn path must not turn that into an uncaught exception in main.
  try {
    apiChild = spawn(process.execPath, [join(resourceRoot, "server", "entry.cjs")], {
      cwd: app.getPath("userData"),
      env: {
        // Electron's binary in pure-Node mode: already accepted by launchd
        // (the standard Electron packaging pattern), and immune to the
        // provenance checks that can stall an external binary.
        ELECTRON_RUN_AS_NODE: "1",
        // A minimal, explicit environment: the GUI process inherits a lot of
        // noise that must not leak into the server child.
        HOME: process.env.HOME,
        PATH: process.env.PATH,
        LANG: process.env.LANG,
        TERM: "dumb",
        HOST: "127.0.0.1",
        PORT: String(API_PORT),
        DATA_DIR: join(app.getPath("userData"), "data"),
        ALLOWED_ORIGINS: `http://localhost:${WEB_PORT},http://127.0.0.1:${WEB_PORT}`,
        // The desktop build opts out of SDK telemetry by default: a
        // privacy-first app must not beacon during startup, and a stalled
        // telemetry DNS lookup would otherwise block server bootstrap.
        DO_NOT_TRACK: "1",
        COPILOTKIT_TELEMETRY_DISABLED: "true",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    apiChild = undefined;
    process.stdout.write(`[api] could not start: ${error?.message ?? error}\n`);
    return;
  }
  // Bound the forwarded output: the packaged app logs go to the unified
  // log, and the child can be chatty.
  const forward = (stream, prefix) => {
    stream.on("data", (chunk) => {
      const text = String(chunk).slice(0, 2000).trimEnd();
      if (text) process.stdout.write(`${prefix}${text}\n`);
    });
  };
  forward(apiChild.stdout, "[api] ");
  forward(apiChild.stderr, "[api:err] ");
  const child = apiChild;
  // A failed spawn (missing/non-executable bundled node) emits 'error';
  // without a listener that crashes the Electron main process.
  child.on("error", (error) => {
    apiChild = undefined;
    process.stdout.write(`[api] could not start: ${error.message}\n`);
  });
  child.on("exit", (code) => {
    apiChild = undefined;
    // Recovery: an unexpected crash (not a requested stop or quit) restarts
    // the assistant once after a short backoff, so a single bad crash does
    // not leave the app without its backend.
    if (code !== 0 && code !== null && !stopping) {
      process.stdout.write(`[api] exited with code ${code}; restarting\n`);
      setTimeout(() => {
        if (!apiChild && !stopping) startApiServer();
      }, 1500).unref?.();
    }
  });
}

async function stopApiServer() {
  stopping = true;
  const child = apiChild;
  apiChild = undefined;
  try {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGTERM");
    const timeout = new Promise((resolve) => {
      const timer = setTimeout(() => resolve(true), SHUTDOWN_TIMEOUT_MS);
      timer.unref?.();
    });
    const timedOut = await Promise.race([exited.then(() => false), timeout]);
    if (timedOut === true) child.kill("SIGKILL");
    await exited;
  } finally {
    // Also covers the early-return path: a stuck-true flag would disable
    // crash recovery for the rest of the session.
    stopping = false;
  }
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
  const server = createServer((incoming, response) => {
    const url = new URL(incoming.url ?? "/", `http://127.0.0.1:${WEB_PORT}`);
    let file = join(root, normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, ""));
    // Compare against root + separator so a sibling directory such as
    // "web-evil" cannot pass the prefix check.
    if (!file.startsWith(root + sep)) {
      response.writeHead(403).end();
      return;
    }
    if (!existsSync(file) || statSync(file).isDirectory()) file = join(root, "index.html");
    response.writeHead(200, {
      "content-type": contentTypes[extname(file)] ?? "application/octet-stream",
      "cache-control": extname(file) === ".html" ? "no-store" : "public, max-age=3600",
    });
    // A read error must degrade to a 404, not crash the main process.
    createReadStream(file)
      .on("error", () => {
        if (!response.headersSent) response.writeHead(404);
        response.end();
      })
      .pipe(response);
  });
  let retrying = false;
  server.on("error", (error) => {
    process.stdout.write(`[web] server error: ${error.message}\n`);
    webServerFailure =
      `The app window could not be served: ${error.message}. ` +
      `Another program is probably using port ${WEB_PORT} — this page recovers on its own once the port is free.`;
    if (mainWindow) void mainWindow.loadURL(failurePage(webServerFailure));
    // A port held by a stray process (dev server, zombie child) frees up
    // eventually; retry the bind instead of leaving a dead window.
    if (retrying) return;
    retrying = true;
    const retry = setInterval(() => {
      server.close(() => {});
      try {
        server.listen(WEB_PORT, "127.0.0.1");
      } catch {
        /* still taken; next interval retries */
      }
    }, 5000);
    retry.unref?.();
    server.once("listening", () => {
      clearInterval(retry);
      retrying = false;
      webServerFailure = "";
      process.stdout.write("[web] port recovered; loading the app\n");
      if (mainWindow) void mainWindow.loadURL(`http://127.0.0.1:${WEB_PORT}`);
    });
  });
  server.listen(WEB_PORT, "127.0.0.1");
}

/** A local, always-available page for failures that leave the UI dead. */
function failurePage(detail) {
  const html = `<!doctype html>
<html><head><meta charset="utf-8"><title>OpenFuse</title>
<style>
  body { font-family: -apple-system, system-ui, sans-serif; margin: 0; min-height: 100vh;
         display: flex; align-items: center; justify-content: center; background: #fafafa; color: #132631; }
  main { max-width: 480px; padding: 24px; }
  h1 { font-size: 22px; font-weight: 600; }
  p { line-height: 1.55; color: #4a5a63; }
  code { background: #eceff1; padding: 1px 5px; border-radius: 4px; }
</style></head>
<body><main>
  <h1>The assistant could not start</h1>
  <p>${detail}</p>
  <p>Diagnostics are written to the unified log: open <b>Console.app</b> and search for
     <code>[api]</code>, or launch OpenFuse from Terminal to watch them live.</p>
  <p>Quit and reopen OpenFuse to try again. If the problem persists, deleting
     <code>~/Library/Application Support/openfuse-desktop</code> resets all local data.</p>
</main></body></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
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
    webPreferences: {
      // Registers the openfuseDesktop bridge (restartServer / platform /
      // onApiUnavailable). Packaged next to main.cjs in Resources/app.
      preload: join(__dirname, "preload.cjs"),
    },
  });
  mainWindow.once("ready-to-show", () => mainWindow.show());
  mainWindow.on("closed", () => {
    mainWindow = undefined;
  });
  void mainWindow.loadURL(
    webServerFailure ? failurePage(webServerFailure) : `http://127.0.0.1:${WEB_PORT}`,
  );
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
            click: () => void restartApiAndReload(),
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

let pendingRestarts = 0;
async function restartApiAndReload() {
  // The chain link catches its own failure so one failed restart can never
  // poison the chain (a rejected .then propagates forever otherwise).
  // pendingRestarts counts QUEUED+in-flight links so quit defers correctly
  // even when several restarts overlap. The failure is per-call (closure):
  // a later successful restart must report success, not a stale error, and
  // overlapping callers must never read each other's errors.
  let failure = "";
  pendingRestarts += 1;
  restartChain = restartChain
    .then(async () => {
      await stopApiServer();
      startApiServer();
      const ready = await waitForApi();
      if (!ready) throw new Error("the assistant did not become healthy");
      mainWindow?.reload();
      // Delivered after the fresh page exists: a send before reload is
      // destroyed with the old renderer.
    })
    .catch((error) => {
      failure = error?.message ?? String(error);
      process.stdout.write(`[api] restart failed: ${failure}\n`);
      if (mainWindow?.webContents) {
        mainWindow.webContents.once("did-finish-load", () => {
          mainWindow?.webContents.send("api-unavailable");
        });
        mainWindow.reload();
      }
    })
    .finally(() => {
      pendingRestarts -= 1;
    });
  await restartChain;
  return failure;
}

ipcMain.handle("restart-server", async () => {
  const error = await restartApiAndReload();
  return error ? { ok: false, error } : { ok: true };
});

// ---- Native notifications (issue #33) ----
// The shell polls the local API for new task notifications and raises macOS
// notifications; clicking one focuses the window and opens the task. The
// setting persists next to the server data and defaults to ON; it is
// deliberately separate from the in-app "show background updates" toggle.
const desktopSettingsFile = () => join(app.getPath("userData"), "desktop-settings.json");
function nativeNotificationsEnabled() {
  try {
    const parsed = JSON.parse(readFileSync(desktopSettingsFile(), "utf8"));
    return parsed.nativeNotifications !== false;
  } catch {
    return true;
  }
}
ipcMain.handle("get-native-notifications", () => nativeNotificationsEnabled());
ipcMain.handle("set-native-notifications", (_event, enabled) => {
  writeFileSync(
    desktopSettingsFile(),
    `${JSON.stringify({ nativeNotifications: Boolean(enabled) })}\n`,
  );
  return { ok: true };
});

let apiToken;
async function apiFetch(path) {
  if (!apiToken) {
    const session = await fetch(`http://127.0.0.1:${API_PORT}/api/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    if (!session.ok) throw new Error(`session failed: ${session.status}`);
    apiToken = (await session.json()).token;
  }
  const response = await fetch(`http://127.0.0.1:${API_PORT}${path}`, {
    headers: { Authorization: `Bearer ${apiToken}` },
  });
  // A restarted server mints new tokens; refresh once and retry.
  if (response.status === 401) {
    apiToken = undefined;
    return apiFetch(path);
  }
  if (!response.ok) throw new Error(`API ${path} failed: ${response.status}`);
  return response.json();
}

const notifiedIds = new Set();
let firstPoll = true;
async function pollNotifications() {
  if (!nativeNotificationsEnabled() || !Notification.isSupported()) return;
  // A server that is down or restarting must not raise error notifications;
  // the next poll retries quietly.
  let notifications;
  try {
    notifications = await apiFetch("/api/agent/notifications");
  } catch {
    return;
  }
  if (!Array.isArray(notifications)) return;
  if (firstPoll) {
    // Bootstrapping: existing backlog is not news.
    markAllSeen(notifications, notifiedIds);
    firstPoll = false;
    return;
  }
  for (const notification of pickNewNotifications(notifications, notifiedIds)) {
    notifiedIds.add(notification.id);
    const native = new Notification({
      title: notification.title,
      body: notification.body,
      silent: false,
    });
    native.on("click", () => {
      if (mainWindow) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
        mainWindow.webContents.send("open-task", notification.taskId);
      }
    });
    native.show();
  }
}
function startNotificationPolling() {
  const timer = setInterval(() => {
    void pollNotifications().catch(() => {});
  }, 30000);
  timer.unref?.();
  void pollNotifications().catch(() => {});
}

async function shutdownThenQuit() {
  await restartChain.catch(() => {});
  await stopApiServer();
  app.quit();
}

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
    powerBlockerId = powerSaveBlocker.start("prevent-app-suspension");
    startWebServer();
    startApiServer();
    createWindow();
    void waitForApi().then((ready) => {
      if (ready) {
        startNotificationPolling();
        return;
      }
      if (!webServerFailure) {
        process.stdout.write("[api] not healthy at startup\n");
        void mainWindow?.loadURL(
          failurePage(
            "The local API server did not become healthy in time. It may still be starting; this page recovers on its own when it is ready.",
          ),
        );
        // Slow cold starts (first-run database init) must not be fatal: keep
        // waiting in the background and load the app once the API is up.
        void waitForApi().then((recovered) => {
          if (recovered && !webServerFailure) {
            process.stdout.write("[api] became healthy after the timeout; loading the app\n");
            startNotificationPolling();
            void mainWindow?.loadURL(`http://127.0.0.1:${WEB_PORT}`);
          }
        });
      }
    });
    app.on("activate", () => {
      if (!BrowserWindow.getAllWindows().length) createWindow();
    });
  });
  // Shutdown waits for any in-flight restart AND the API child, so a
  // settings write is never cut mid-file. A quit guard stops repeated
  // Cmd+Q from starting concurrent shutdowns.
  let quitting = false;
  const quitOnce = () => {
    if (quitting) return;
    quitting = true;
    void shutdownThenQuit();
  };
  app.on("window-all-closed", quitOnce);
  app.on("before-quit", (event) => {
    if (apiChild || pendingRestarts > 0) {
      event.preventDefault();
      quitOnce();
    }
  });
}
