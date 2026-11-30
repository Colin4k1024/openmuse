import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createApp } from "../apps/server/src/app.ts";
import type { Config } from "../apps/server/src/config.ts";
import { agentSettingsFileFor } from "../apps/server/src/config.ts";
import { createStore, type Store } from "../apps/server/src/db.ts";

let db: Store, directory: string, token: string;
let server: Awaited<ReturnType<typeof createApp>>;
const headers = () => ({ Authorization: `Bearer ${token}`, "Content-Type": "application/json" });
// A fake key built at runtime; never a real credential.
const fixtureKey = ["sk-fake", "key", "never", "sent"].join("-");

before(async () => {
  directory = await mkdtemp(join(tmpdir(), "openfuse-export-"));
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
  // Seed one record of every personal data category, plus sensitive rows
  // that must NOT appear in the archive.
  await db.put("local-user", "threads", {
    id: "thread-1",
    name: "Planning",
    archived: false,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    agentId: "default",
  });
  await db.put("local-user", "thread-events", {
    id: "thread-1",
    events: [{ type: "TEXT_MESSAGE_CONTENT", delta: "hello" }],
  });
  await db.put("local-user", "memories", {
    id: "mem-1",
    text: "Likes tea",
    source: "You",
    createdAt: "2026-01-01T00:00:00Z",
  });
  await db.put("local-user", "goals", {
    id: "goal-1",
    title: "Ship it",
    status: "active",
    milestones: [],
  });
  await db.put("local-user", "tasks", {
    id: "task-1",
    title: "Do the thing",
    status: "completed",
  });
  await db.put("local-user", "actions", { id: "action-1", status: "executed" });
  await db.put("local-user", "notifications", { id: "note-1", text: "Done", read: false });
  await db.put("local-user", "monitors", { id: "mon-1", url: "https://example.com" });
  await db.put("local-user", "digests", { id: "dig-1", repos: ["a/b"] });
  await db.put("local-user", "ideas", { id: "idea-1", title: "Try this" });
  await db.put("local-user", "agent-settings", {
    id: "identity",
    name: "Ava",
    tone: "warm",
    language: "zh",
  });
  // Sensitive: OAuth credentials live in the store, the model API key in the
  // settings file. Neither may leave the machine via the export.
  await db.put("local-user", "credentials", {
    id: "google",
    connectionId: "conn-1",
    secret: "oauth-secret-never-exported",
  });
  await writeFile(
    agentSettingsFileFor(directory),
    JSON.stringify({
      agentBackend: "model",
      model: "openai/gpt-4o-mini",
      openaiBaseUrl: "http://127.0.0.1:11434/v1",
      openaiApiKey: fixtureKey,
    }),
  );
});
after(async () => {
  await db?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});

test("export archive contains every personal data category", async () => {
  const response = await server.app.request("/api/agent/export", { headers: headers() });
  assert.equal(response.status, 200, await response.clone().text());
  assert.match(
    response.headers.get("content-disposition") ?? "",
    /^attachment; filename="openfuse-export-/,
  );
  const archive = await response.json();
  assert.equal(archive.format, "openfuse-export");
  assert.equal(archive.version, 1);
  assert.equal(archive.owner, "local-user");
  assert.ok(archive.exportedAt);
  const { data, manifest } = archive;
  assert.equal(data.threads[0].id, "thread-1");
  assert.equal(data.threadEvents[0].events[0].delta, "hello");
  assert.equal(data.memories[0].text, "Likes tea");
  assert.equal(data.goals[0].title, "Ship it");
  assert.equal(data.tasks[0].title, "Do the thing");
  assert.equal(data.actions[0].id, "action-1");
  assert.equal(data.notifications[0].id, "note-1");
  assert.equal(data.monitors[0].id, "mon-1");
  assert.equal(data.digests[0].id, "dig-1");
  assert.equal(data.ideas[0].id, "idea-1");
  assert.equal(data.agentSettings[0].name, "Ava");
  assert.equal(data.modelSettings.model, "openai/gpt-4o-mini");
  for (const category of manifest.included) assert.ok(category in data, `${category} missing`);
});

test("export withholds credentials and the model API key, and says so", async () => {
  const response = await server.app.request("/api/agent/export", { headers: headers() });
  const archive = await response.json();
  const serialized = JSON.stringify(archive);
  assert.ok(!serialized.includes(fixtureKey), "API key leaked into the export");
  assert.ok(!serialized.includes("oauth-secret-never-exported"), "OAuth secret leaked");
  assert.ok(!("credentials" in archive.data), "credentials category must not be exported");
  assert.equal(archive.data.modelSettings.openaiApiKey, undefined);
  const categories = archive.manifest.excluded.map((e: { category: string }) => e.category);
  assert.ok(categories.includes("credentials"));
  assert.ok(categories.includes("modelSettings.openaiApiKey"));
  for (const entry of archive.manifest.excluded) assert.ok(entry.reason);
});

test("export is rejected on a remote multi-owner deployment", async () => {
  const remoteDb = await createStore({ dataDir: join(directory, "db-remote") });
  const remote = await createApp(remoteDb, {
    mode: "live",
    port: 8787,
    host: "0.0.0.0",
    publicUrl: "https://agent.example.com",
    dataDir: directory,
    agentBackend: "sample",
    accessKey: "remote-test-key",
    googleRedirectUri: "https://agent.example.com/api/google/callback",
    allowedOrigins: ["https://agent.example.com"],
  });
  try {
    const session = await remote.app.request("/api/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accessKey: "remote-test-key" }),
    });
    const remoteToken = (await session.json()).token;
    const response = await remote.app.request("/api/agent/export", {
      headers: { Authorization: `Bearer ${remoteToken}` },
    });
    assert.equal(response.status, 403);
  } finally {
    await remoteDb.close();
  }
});
