import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createApp } from "../apps/server/src/app.ts";
import type { Config } from "../apps/server/src/config.ts";
import { createStore, type Store } from "../apps/server/src/db.ts";
import { activeMemories, selectMemories } from "../apps/server/src/memories.ts";
import type { AgentMemory } from "../packages/domain/src/agent.ts";

const makeMemory = (index: number, text: string, status?: "active" | "pending"): AgentMemory => ({
  id: `mem-${index}`,
  text,
  source: "test",
  createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
  ...(status ? { status } : {}),
});

test("selectMemories bounds the injection and ranks relevant memories first", () => {
  // 100 memories: 98 filler, 2 about the query topic, 1 pending candidate
  // that must never be injected.
  const memories = [
    ...Array.from({ length: 98 }, (_, i) => makeMemory(i, `Unrelated household note number ${i}`)),
    makeMemory(98, "Peanut allergy: no nuts in school snacks"),
    makeMemory(99, "Preferred peanut-free granola brand is MadeGood"),
    makeMemory(100, "pending candidate about peanuts", "pending"),
  ];
  const selected = selectMemories(memories, "pack school snacks for the peanut allergy", {
    maxCount: 12,
    maxChars: 2000,
  });
  assert.ok(selected.length <= 12);
  assert.ok(selected.reduce((chars, m) => chars + m.text.length, 0) <= 2000);
  assert.equal(selected[0].text.includes("granola") || selected[0].text.includes("allergy"), true);
  assert.ok(selected.some((m) => m.text.includes("allergy")));
  assert.ok(!selected.some((m) => m.status === "pending"), "pending candidates must not inject");
});

test("selectMemories falls back to recent memories when nothing matches", () => {
  const memories = Array.from({ length: 30 }, (_, i) => makeMemory(i, `note ${i}`));
  const selected = selectMemories(memories, "zzz-no-overlap-qqq", { maxCount: 5 });
  assert.equal(selected.length, 5);
  assert.equal(selected[0].id, "mem-29");
  // An empty query also degrades to recency, never an error.
  assert.equal(selectMemories(memories, "", { maxCount: 3 }).length, 3);
  assert.equal(selectMemories([], "anything").length, 0);
});

test("activeMemories treats a missing status as active (pre-#35 records)", () => {
  const memories = [makeMemory(1, "old record"), makeMemory(2, "candidate", "pending")];
  assert.deepEqual(
    activeMemories(memories).map((m) => m.id),
    ["mem-1"],
  );
});

let db: Store, directory: string, token: string;
let server: Awaited<ReturnType<typeof createApp>>;
const headers = () => ({ Authorization: `Bearer ${token}`, "Content-Type": "application/json" });

before(async () => {
  directory = await mkdtemp(join(tmpdir(), "openfuse-memories-"));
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

test("suggestMemories deduplicates and candidates require review to activate", async () => {
  const saved = await server.agent.suggestMemories(
    "local-user",
    ["Likes tea", "Likes tea"],
    "test",
  );
  assert.equal(saved.length, 1, "duplicates collapse onto one candidate");
  assert.equal(saved[0].status, "pending");

  const review = (action: string) =>
    server.app.request(`/api/agent/memories/${saved[0].id}/review`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ action }),
    });
  const accepted = await review("accept");
  assert.equal(accepted.status, 200, await accepted.clone().text());
  assert.equal((await accepted.json()).status, "active");
  // Reviewing twice is a 404, not a silent no-op.
  assert.equal((await review("accept")).status, 404);

  const dismissed = await server.agent.suggestMemories("local-user", ["Hates cilantro"], "test");
  const dismiss = await server.app.request(`/api/agent/memories/${dismissed[0].id}/review`, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({ action: "dismiss" }),
  });
  assert.equal(dismiss.status, 200);
  assert.equal(await db.get("local-user", "memories", dismissed[0].id), null);
  assert.equal(
    (
      await server.app.request(`/api/agent/memories/nope/review`, {
        method: "POST",
        headers: headers(),
        body: JSON.stringify({ action: "accept" }),
      })
    ).status,
    404,
  );
});
