#!/usr/bin/env node
// Builds the OpenFuse macOS desktop installer (DMG) from the working tree:
//   1. compile the API server (tsc -> dist/)
//   2. export the web bundle (EXPO_PUBLIC_API_URL points at the local API)
//   3. deploy production node_modules (pnpm deploy --legacy)
//   4. assemble OpenFuse.app from the Electron runtime + server + web + deps
//   5. wrap it in a drag-to-Applications DMG (hdiutil)
//
// Prerequisites: node tarball at /tmp/openfuse-dmg/node.tar.gz and the
// Electron zip at /tmp/electron-dl/electron.zip (both cached locally; see
// docs/LOCAL-THREADS.md for mirrors when the default CDNs stall).
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();
const build = join(root, "build");
const dmgRoot = join(build, "dmg-root");
const app = join(dmgRoot, "OpenFuse.app");
const contents = join(app, "Contents");
const resources = join(contents, "Resources");

const NODE_TARBALL = "/tmp/openfuse-dmg/node-v22.22.2-darwin-arm64";
const ELECTRON_DIR = "/tmp/electron-dl/extracted/Electron.app";
const run = (command, args, options = {}) => {
  const result = spawnSync(command, args, { stdio: "inherit", ...options });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed`);
};

console.log("1/6 building the API server");
run("pnpm", ["build:server"], { cwd: root });

console.log("2/6 exporting the web bundle");
rmSync(join(root, "apps/mobile/dist/web"), { recursive: true, force: true });
run(
  "pnpm",
  [
    "--dir",
    "apps/mobile",
    "exec",
    "expo",
    "export",
    "--platform",
    "web",
    "--output-dir",
    "dist/web",
  ],
  {
    cwd: root,
    env: { ...process.env, EXPO_PUBLIC_API_URL: "http://127.0.0.1:8787" },
  },
);

console.log("3/6 deploying production dependencies");
rmSync(join(build, "deploy"), { recursive: true, force: true });
run("pnpm", ["--filter=openfuse", "deploy", "--prod", "--legacy", "build/deploy"], { cwd: root });
// The legacy deploy wipes the workspace .bin links; restore them so the
// working tree (tests, further builds) keeps working after packaging.
run("pnpm", ["install", "--frozen-lockfile", "--force", "--reporter=append-only"], {
  cwd: root,
  env: { ...process.env, CI: "true" },
});

console.log("4/6 assembling OpenFuse.app");
rmSync(dmgRoot, { recursive: true, force: true });
mkdirSync(resources, { recursive: true });
if (!existsSync(join(NODE_TARBALL, "bin/node"))) throw new Error("missing node tarball");
if (!existsSync(ELECTRON_DIR)) throw new Error("missing Electron.app");
cpSync(ELECTRON_DIR, app, { recursive: true });
const electronResources = join(contents, "Resources");
// Electron loads the app from Resources/app (its default-app otherwise shows).
mkdirSync(join(electronResources, "app"), { recursive: true });
for (const file of ["main.cjs", "preload.cjs", "package.json"])
  cpSync(join(root, "apps/desktop", file), join(electronResources, "app", file));
// The shell resolves everything else relative to Resources/.
cpSync(join(NODE_TARBALL, "bin/node"), join(resources, "node"));
run("chmod", ["755", join(resources, "node")]);
cpSync(join(build, "deploy/node_modules"), join(resources, "node_modules"), { recursive: true });
mkdirSync(join(resources, "server"), { recursive: true });
for (const entry of ["apps", "packages", "package.json"])
  cpSync(join(root, "dist", entry), join(resources, "server/dist", entry), { recursive: true });
writeFileSync(join(resources, "server/entry.js"), 'import "./dist/apps/server/src/index.js";\n');
cpSync(join(root, "apps/mobile/dist/web"), join(resources, "web"), { recursive: true });
writeFileSync(
  join(resources, "package.json"),
  `${JSON.stringify({ name: "openfuse", version: "0.1.0", private: true, type: "module" }, null, 2)}\n`,
);
run("plutil", [
  "-replace",
  "CFBundleDisplayName",
  "-string",
  "OpenFuse",
  join(contents, "Info.plist"),
]);
run("plutil", ["-replace", "CFBundleName", "-string", "OpenFuse", join(contents, "Info.plist")]);
run("plutil", [
  "-replace",
  "CFBundleIdentifier",
  "-string",
  "com.openfuse.desktop",
  join(contents, "Info.plist"),
]);
run("plutil", [
  "-replace",
  "CFBundleShortVersionString",
  "-string",
  "0.1.0",
  join(contents, "Info.plist"),
]);

console.log("5/6 staging the installer volume");
cpSync(join(root, "scripts/dmg-README.txt"), join(dmgRoot, "README.txt"));
if (!existsSync(join(dmgRoot, "Applications"))) {
  run("ln", ["-s", "/Applications", join(dmgRoot, "Applications")]);
}

console.log("6/6 creating the DMG");
const output = join(root, "..", "OpenFuse-0.1.0-mac.dmg");
rmSync(output, { force: true });
run("hdiutil", [
  "create",
  "-volname",
  "OpenFuse",
  "-srcfolder",
  dmgRoot,
  "-ov",
  "-format",
  "UDZO",
  output,
]);
console.log(`done: ${output}`);
