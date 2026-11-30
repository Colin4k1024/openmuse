import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createApp } from "../apps/server/src/app.ts";
import type { Config } from "../apps/server/src/config.ts";
import { createStore, type Store } from "../apps/server/src/db.ts";

/**
 * Onboarding (issue #32): the first-run signal, the save flow, proof that a
 * restart applies the saved model without manual environment setup, and the
 * skip path (sample assistant unchanged).
 */
let db: Store, directory: string, token: string;
let server: Awaited<ReturnType<typeof createApp>>;
const headers = () => ({ Authorization: `Bearer ${token}`, "Content-Type": "application/json" });

before(async () => {
  directory = await mkdtemp(join(tmpdir(), "openfuse-onboarding-"));
  db = await createStore({ dataDir: join(directory, "db") });
  const config: Config = {
    mode: "sample",
    port: 8787,
    host: "127.0.0.1",
    publicUrl: "http://localhost:8787",
    dataDir: directory,
    agentBackend: "sample",
    googleRedirectUri: "http://localhost:8787/api/google/callback",
    allowedOrigins: ["http://localhost:8081"],
  };
  server = await createApp(db, config);
  const session = await server.app.request("/api/session", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  token = (await session.json()).token;
});
after(async () => {
  await db?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});

const modelSettings = () => server.app.request("/api/agent/model-settings", { headers: headers() });

test("a fresh install reports firstRun; saving model + identity clears it", async () => {
  const fresh = await (await modelSettings()).json();
  assert.equal(fresh.firstRun, true);

  // The onboarding save flow: model settings, then identity.
  const saved = await server.app.request("/api/agent/model-settings", {
    method: "PUT",
    headers: headers(),
    body: JSON.stringify({
      agentBackend: "model",
      model: "ollama/llama3.1",
      openaiBaseUrl: "http://127.0.0.1:11434/v1",
    }),
  });
  assert.equal(saved.status, 200, await saved.clone().text());
  const identity = await server.app.request("/api/agent/identity", {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({ name: "Moss", tone: "concise", language: "zh" }),
  });
  assert.equal(identity.status, 200, await identity.clone().text());

  const after = await (await modelSettings()).json();
  assert.equal(after.firstRun, false);
});

test("a restart applies the saved model from the settings file alone", () => {
  // The desktop shell restarts the API child after onboarding; the child
  // reads only DATA_DIR — no env vars — so prove a fresh config load with
  // just DATA_DIR picks up what the wizard saved.
  const result = spawnSync("npx", ["tsx", "tests/helpers/print-config.ts"], {
    encoding: "utf8",
    env: { ...process.env, DATA_DIR: directory },
  });
  assert.equal(result.status, 0, result.stderr);
  const loaded = JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "{}");
  assert.equal(loaded.backend, "model");
  assert.equal(loaded.model, "ollama/llama3.1");
  assert.equal(loaded.baseUrl, "http://127.0.0.1:11434/v1");
});

test("skipping onboarding leaves the sample assistant unchanged", async () => {
  // No settings file, no identity writes: the sample backend answers its
  // canned greeting exactly as before.
  const freshDir = await mkdtemp(join(tmpdir(), "openfuse-onboarding-skip-"));
  const freshDb = await createStore({ dataDir: join(freshDir, "db") });
  const fresh = await createApp(freshDb, {
    mode: "sample",
    port: 8787,
    host: "127.0.0.1",
    publicUrl: "http://localhost:8787",
    dataDir: freshDir,
    agentBackend: "sample",
    googleRedirectUri: "http://localhost:8787/api/google/callback",
    allowedOrigins: ["http://localhost:8081"],
  });
  try {
    const session = await fresh.app.request("/api/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    const freshToken = (await session.json()).token;
    const settings = await (
      await fresh.app.request("/api/agent/model-settings", {
        headers: { Authorization: `Bearer ${freshToken}` },
      })
    ).json();
    assert.equal(settings.firstRun, true);
    // Nothing was written: no backend/model configured, sample assistant intact.
    assert.equal(settings.agentBackend, undefined);
    assert.equal(settings.model, undefined);
  } finally {
    await freshDb.close();
    await rm(freshDir, { recursive: true, force: true });
  }
});
