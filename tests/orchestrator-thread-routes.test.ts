import assert from "node:assert/strict";
import { test } from "node:test";
import { Hono } from "hono";
import { createStore } from "../apps/server/src/db.ts";
import { ThreadManager } from "../apps/server/src/orchestrator/thread-manager.ts";

/**
 * Thread CRUD route tests.
 *
 * These tests verify the HTTP contract the frontend threads store
 * (apps/mobile/src/stores/threads-store.tsx) expects from the server:
 *
 *   GET    /api/threads        → { threads: ThreadInfo[], nextCursor: null }
 *   PATCH  /api/threads/:id    → rename (name), archive (archived: true/false)
 *   DELETE /api/threads/:id    → { ok: true }
 */

/** Build a minimal Hono app with the thread CRUD routes wired to a ThreadManager. */
function threadApp(manager: ThreadManager, owner: string) {
  const app = new Hono();

  // Inject the owner into context for each request
  app.use("*", async (c, next) => {
    (c as any).set("owner", owner);
    await next();
  });

  app.get("/api/threads", async (c) => {
    const o = (c as any).get("owner") as string;
    const agentId = c.req.query("agentId");
    const includeArchived = c.req.query("includeArchived") === "true";
    const limit = Math.max(1, Math.min(Number(c.req.query("limit")) || 50, 100));
    const threads = await manager.listThreads(o, {
      agentId: agentId || undefined,
      includeArchived,
      limit,
    });
    return c.json({
      threads: threads.map((t) => ({
        id: t.threadId,
        name: t.title ?? null,
        archived: t.status === "archived",
        createdAt: t.createdAt,
        updatedAt: t.updatedAt,
        lastRunAt: t.lastRunAt,
      })),
      nextCursor: null,
    });
  });

  app.patch("/api/threads/:id", async (c) => {
    const o = (c as any).get("owner") as string;
    const threadId = c.req.param("id");
    if (!threadId) return c.json({ error: "Thread ID is required" }, 400);

    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: "Invalid request body" }, 400);
    }

    if (typeof body.name === "string") {
      const updated = await manager.updateThread(o, threadId, { title: body.name });
      if (!updated) return c.json({ error: "Thread not found" }, 404);
      return c.json({
        id: updated.threadId,
        name: updated.title ?? null,
        archived: updated.status === "archived",
        createdAt: updated.createdAt,
        updatedAt: updated.updatedAt,
      });
    }

    if (typeof body.archived === "boolean") {
      const updated = await manager.updateThread(o, threadId, {
        status: body.archived ? "archived" : "active",
      });
      if (!updated) return c.json({ error: "Thread not found" }, 404);
      return c.json({
        id: updated.threadId,
        name: updated.title ?? null,
        archived: updated.status === "archived",
        createdAt: updated.createdAt,
        updatedAt: updated.updatedAt,
      });
    }

    return c.json({ error: "Provide name (string) or archived (boolean)" }, 400);
  });

  app.delete("/api/threads/:id", async (c) => {
    const o = (c as any).get("owner") as string;
    const threadId = c.req.param("id");
    const removed = await manager.remove(o, threadId);
    if (!removed) return c.json({ error: "Thread not found" }, 404);
    return c.json({ ok: true });
  });

  return app;
}

// ── GET /api/threads ──────────────────────────────────────────────────────

test("GET /api/threads returns empty list when no threads exist", async () => {
  const db = await createStore();
  try {
    const manager = new ThreadManager(db);
    const app = threadApp(manager, "owner1");

    const res = await app.request("/api/threads");
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepStrictEqual(body, { threads: [], nextCursor: null });
  } finally {
    await db.close();
  }
});

test("GET /api/threads lists threads for the owner", async () => {
  const db = await createStore();
  try {
    const manager = new ThreadManager(db);
    await manager.getOrCreate("owner1", "t1", "default");
    await manager.getOrCreate("owner1", "t2", "reviewer");
    await manager.getOrCreate("owner2", "t3", "default");

    const app = threadApp(manager, "owner1");
    const res = await app.request("/api/threads");
    assert.equal(res.status, 200);

    const body = (await res.json()) as { threads: unknown[]; nextCursor: null };
    assert.equal(body.threads.length, 2);
    assert.equal(body.nextCursor, null);

    const ids = body.threads.map((t: any) => t.id).sort();
    assert.deepStrictEqual(ids, ["t1", "t2"]);
  } finally {
    await db.close();
  }
});

test("GET /api/threads filters by agentId", async () => {
  const db = await createStore();
  try {
    const manager = new ThreadManager(db);
    await manager.getOrCreate("owner1", "t1", "default");
    await manager.getOrCreate("owner1", "t2", "reviewer");

    const app = threadApp(manager, "owner1");
    const res = await app.request("/api/threads?agentId=reviewer");
    assert.equal(res.status, 200);

    const body = (await res.json()) as { threads: unknown[] };
    assert.equal(body.threads.length, 1);
    assert.equal((body.threads[0] as any).id, "t2");
  } finally {
    await db.close();
  }
});

test("GET /api/threads excludes archived by default", async () => {
  const db = await createStore();
  try {
    const manager = new ThreadManager(db);
    await manager.getOrCreate("owner1", "t1", "default");
    await manager.getOrCreate("owner1", "t2", "default");
    await manager.updateThread("owner1", "t2", { status: "archived" });

    const app = threadApp(manager, "owner1");
    const res = await app.request("/api/threads");
    assert.equal(res.status, 200);

    const body = (await res.json()) as { threads: unknown[] };
    assert.equal(body.threads.length, 1);
    assert.equal((body.threads[0] as any).id, "t1");
  } finally {
    await db.close();
  }
});

test("GET /api/threads includes archived with query param", async () => {
  const db = await createStore();
  try {
    const manager = new ThreadManager(db);
    await manager.getOrCreate("owner1", "t1", "default");
    await manager.updateThread("owner1", "t1", { status: "archived" });

    const app = threadApp(manager, "owner1");
    const res = await app.request("/api/threads?includeArchived=true");
    assert.equal(res.status, 200);

    const body = (await res.json()) as { threads: unknown[] };
    assert.equal(body.threads.length, 1);
    assert.equal((body.threads[0] as any).archived, true);
  } finally {
    await db.close();
  }
});

test("GET /api/threads returns correct field shape", async () => {
  const db = await createStore();
  try {
    const manager = new ThreadManager(db);
    const now = new Date().toISOString();
    await manager.getOrCreate("owner1", "my-thread", "default");
    await manager.updateThread("owner1", "my-thread", { title: "My Chat" });

    const app = threadApp(manager, "owner1");
    const res = await app.request("/api/threads");
    assert.equal(res.status, 200);

    const body = (await res.json()) as { threads: unknown[] };
    assert.equal(body.threads.length, 1);

    const thread = body.threads[0] as Record<string, unknown>;
    // Verify the frontend-expected shape (ThreadInfo)
    assert.equal(typeof thread.id, "string");
    assert.equal(thread.name, "My Chat");
    assert.equal(thread.archived, false);
    assert.equal(typeof thread.createdAt, "string");
    assert.equal(typeof thread.updatedAt, "string");
    // lastRunAt is optional for threads that haven't run yet
    assert.ok(thread.lastRunAt === undefined || typeof thread.lastRunAt === "string");
  } finally {
    await db.close();
  }
});

// ── PATCH /api/threads/:id (rename) ───────────────────────────────────────

test("PATCH /api/threads/:id renames a thread", async () => {
  const db = await createStore();
  try {
    const manager = new ThreadManager(db);
    await manager.getOrCreate("owner1", "t1", "default");

    const app = threadApp(manager, "owner1");
    const res = await app.request("/api/threads/t1", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Renamed Chat" }),
    });

    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.id, "t1");
    assert.equal(body.name, "Renamed Chat");
    assert.equal(body.archived, false);
  } finally {
    await db.close();
  }
});

test("PATCH /api/threads/:id returns 404 for non-existent thread", async () => {
  const db = await createStore();
  try {
    const manager = new ThreadManager(db);
    const app = threadApp(manager, "owner1");

    const res = await app.request("/api/threads/nonexistent", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Ghost" }),
    });

    assert.equal(res.status, 404);
  } finally {
    await db.close();
  }
});

test("PATCH /api/threads/:id returns 400 for missing name/archived", async () => {
  const db = await createStore();
  try {
    const manager = new ThreadManager(db);
    await manager.getOrCreate("owner1", "t1", "default");

    const app = threadApp(manager, "owner1");
    const res = await app.request("/api/threads/t1", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ foo: "bar" }),
    });

    assert.equal(res.status, 400);
  } finally {
    await db.close();
  }
});

// ── PATCH /api/threads/:id (archive / restore) ────────────────────────────

test("PATCH /api/threads/:id archives a thread", async () => {
  const db = await createStore();
  try {
    const manager = new ThreadManager(db);
    await manager.getOrCreate("owner1", "t1", "default");

    const app = threadApp(manager, "owner1");
    const res = await app.request("/api/threads/t1", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ archived: true }),
    });

    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.archived, true);

    // Verify it's excluded from list
    const listRes = await app.request("/api/threads");
    const listBody = (await listRes.json()) as { threads: unknown[] };
    assert.equal(listBody.threads.length, 0);
  } finally {
    await db.close();
  }
});

test("PATCH /api/threads/:id restores an archived thread", async () => {
  const db = await createStore();
  try {
    const manager = new ThreadManager(db);
    await manager.getOrCreate("owner1", "t1", "default");
    await manager.updateThread("owner1", "t1", { status: "archived" });

    const app = threadApp(manager, "owner1");
    const res = await app.request("/api/threads/t1", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ archived: false }),
    });

    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.archived, false);

    // Verify it's back in the default list
    const listRes = await app.request("/api/threads");
    const listBody = (await listRes.json()) as { threads: unknown[] };
    assert.equal(listBody.threads.length, 1);
  } finally {
    await db.close();
  }
});

// ── DELETE /api/threads/:id ────────────────────────────────────────────────

test("DELETE /api/threads/:id removes a thread and its events", async () => {
  const db = await createStore();
  try {
    const manager = new ThreadManager(db);
    await manager.getOrCreate("owner1", "t1", "default");
    await manager.appendEvent("owner1", "t1", {
      type: "RUN_FINISHED",
      threadId: "t1",
      runId: "r1",
    });

    const app = threadApp(manager, "owner1");
    const res = await app.request("/api/threads/t1", { method: "DELETE" });

    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.ok, true);

    // Verify thread is gone from list
    const listRes = await app.request("/api/threads");
    const listBody = (await listRes.json()) as { threads: unknown[] };
    assert.equal(listBody.threads.length, 0);

    // Verify events are gone
    const events = await manager.getEvents("owner1", "t1");
    assert.equal(events.length, 0);
  } finally {
    await db.close();
  }
});

test("DELETE /api/threads/:id returns 404 for non-existent thread", async () => {
  const db = await createStore();
  try {
    const manager = new ThreadManager(db);
    const app = threadApp(manager, "owner1");

    const res = await app.request("/api/threads/nonexistent", { method: "DELETE" });
    assert.equal(res.status, 404);
  } finally {
    await db.close();
  }
});

// ── Owner isolation ────────────────────────────────────────────────────────

test("threads are isolated by owner at HTTP level", async () => {
  const db = await createStore();
  try {
    const manager = new ThreadManager(db);
    await manager.getOrCreate("owner1", "shared-id", "default");
    await manager.getOrCreate("owner2", "shared-id", "default");

    const app1 = threadApp(manager, "owner1");
    const app2 = threadApp(manager, "owner2");

    const res1 = await app1.request("/api/threads");
    assert.equal(((await res1.json()) as { threads: unknown[] }).threads.length, 1);

    const res2 = await app2.request("/api/threads");
    assert.equal(((await res2.json()) as { threads: unknown[] }).threads.length, 1);
  } finally {
    await db.close();
  }
});
