import assert from "node:assert/strict";
import { test } from "node:test";
import { createStore } from "../apps/server/src/db.ts";
import { ThreadManager } from "../apps/server/src/orchestrator/thread-manager.ts";

test("getOrCreate creates a new thread and returns it", async () => {
  const db = await createStore();
  try {
    const manager = new ThreadManager(db);
    const { thread, created } = await manager.getOrCreate("owner1", "thread-1", "default");
    assert.equal(created, true);
    assert.equal(thread.threadId, "thread-1");
    assert.equal(thread.agentId, "default");
    assert.equal(thread.status, "active");
    assert.ok(thread.createdAt);
    assert.ok(thread.updatedAt);
  } finally {
    await db.close();
  }
});

test("getOrCreate returns existing thread without creating", async () => {
  const db = await createStore();
  try {
    const manager = new ThreadManager(db);
    const first = await manager.getOrCreate("owner1", "thread-1", "default");
    assert.equal(first.created, true);

    const second = await manager.getOrCreate("owner1", "thread-1", "default");
    assert.equal(second.created, false);
    assert.equal(second.thread.threadId, "thread-1");
  } finally {
    await db.close();
  }
});

test("listThreads returns threads for an owner", async () => {
  const db = await createStore();
  try {
    const manager = new ThreadManager(db);
    await manager.getOrCreate("owner1", "thread-1", "default");
    await manager.getOrCreate("owner1", "thread-2", "reviewer");
    await manager.getOrCreate("owner2", "thread-3", "default");

    const threads = await manager.listThreads("owner1");
    assert.equal(threads.length, 2);
    const ids = threads.map((t) => t.threadId).sort();
    assert.deepEqual(ids, ["thread-1", "thread-2"]);
  } finally {
    await db.close();
  }
});

test("listThreads filters by agentId", async () => {
  const db = await createStore();
  try {
    const manager = new ThreadManager(db);
    await manager.getOrCreate("owner1", "thread-1", "default");
    await manager.getOrCreate("owner1", "thread-2", "reviewer");

    const filtered = await manager.listThreads("owner1", { agentId: "reviewer" });
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0].threadId, "thread-2");
  } finally {
    await db.close();
  }
});

test("updateThread renames a thread", async () => {
  const db = await createStore();
  try {
    const manager = new ThreadManager(db);
    await manager.getOrCreate("owner1", "thread-1", "default");

    const updated = await manager.updateThread("owner1", "thread-1", {
      title: "My Chat",
    });
    assert.ok(updated);
    assert.equal(updated.title, "My Chat");
    assert.equal(updated.threadId, "thread-1");
  } finally {
    await db.close();
  }
});

test("updateThread archives a thread", async () => {
  const db = await createStore();
  try {
    const manager = new ThreadManager(db);
    await manager.getOrCreate("owner1", "thread-1", "default");

    const updated = await manager.updateThread("owner1", "thread-1", {
      status: "archived",
    });
    assert.ok(updated);
    assert.equal(updated.status, "archived");
  } finally {
    await db.close();
  }
});

test("updateThread unarchives a thread", async () => {
  const db = await createStore();
  try {
    const manager = new ThreadManager(db);
    await manager.getOrCreate("owner1", "thread-1", "default");
    await manager.updateThread("owner1", "thread-1", { status: "archived" });

    const unarchived = await manager.updateThread("owner1", "thread-1", {
      status: "active",
    });
    assert.ok(unarchived);
    assert.equal(unarchived.status, "active");
  } finally {
    await db.close();
  }
});

test("appendEvent and getEvents persist and retrieve events", async () => {
  const db = await createStore();
  try {
    const manager = new ThreadManager(db);
    await manager.getOrCreate("owner1", "thread-1", "default");

    await manager.appendEvent("owner1", "thread-1", {
      type: "TEXT_MESSAGE_CONTENT",
      messageId: "msg-1",
      delta: "Hello",
    });
    await manager.appendEvent("owner1", "thread-1", {
      type: "RUN_FINISHED",
      threadId: "thread-1",
      runId: "run-1",
    });

    const events = await manager.getEvents("owner1", "thread-1");
    assert.equal(events.length, 2);
    assert.equal(events[0].type, "TEXT_MESSAGE_CONTENT");
    assert.equal(events[1].type, "RUN_FINISHED");
  } finally {
    await db.close();
  }
});

test("appendEvents persists multiple events at once", async () => {
  const db = await createStore();
  try {
    const manager = new ThreadManager(db);
    await manager.getOrCreate("owner1", "thread-1", "default");

    await manager.appendEvents("owner1", "thread-1", [
      { type: "TEXT_MESSAGE_START", messageId: "msg-1", role: "assistant" },
      { type: "TEXT_MESSAGE_CONTENT", messageId: "msg-1", delta: "Hi" },
      { type: "TEXT_MESSAGE_END", messageId: "msg-1" },
    ]);

    const events = await manager.getEvents("owner1", "thread-1");
    assert.equal(events.length, 3);
  } finally {
    await db.close();
  }
});

test("getMessages reconstructs messages from events", async () => {
  const db = await createStore();
  try {
    const manager = new ThreadManager(db);
    await manager.getOrCreate("owner1", "thread-1", "default");

    // Simulate a complete run with messages
    await manager.appendEvents("owner1", "thread-1", [
      {
        type: "RUN_STARTED",
        threadId: "thread-1",
        runId: "run-1",
        input: {
          messages: [{ id: "user-1", role: "user", content: "Hello" }],
        },
      },
      { type: "TEXT_MESSAGE_START", messageId: "assistant-1", role: "assistant" },
      { type: "TEXT_MESSAGE_CONTENT", messageId: "assistant-1", delta: "Hi " },
      { type: "TEXT_MESSAGE_CONTENT", messageId: "assistant-1", delta: "there" },
      { type: "TEXT_MESSAGE_END", messageId: "assistant-1" },
    ]);

    const messages = await manager.getMessages("owner1", "thread-1");
    // Should have user message from RUN_STARTED input + assistant message
    assert.ok(messages.length >= 2);
    const roles = messages.map((m) => m.role);
    assert.ok(roles.includes("user"));
    assert.ok(roles.includes("assistant"));
  } finally {
    await db.close();
  }
});

test("remove deletes a thread and its events", async () => {
  const db = await createStore();
  try {
    const manager = new ThreadManager(db);
    await manager.getOrCreate("owner1", "thread-1", "default");
    await manager.appendEvent("owner1", "thread-1", { type: "RUN_FINISHED" });

    const removed = await manager.remove("owner1", "thread-1");
    assert.equal(removed, true);

    // Verify thread is gone
    const events = await manager.getEvents("owner1", "thread-1");
    assert.equal(events.length, 0);

    // Verify list no longer includes it
    const threads = await manager.listThreads("owner1");
    assert.equal(threads.length, 0);
  } finally {
    await db.close();
  }
});

test("remove returns false for non-existent thread", async () => {
  const db = await createStore();
  try {
    const manager = new ThreadManager(db);
    const removed = await manager.remove("owner1", "nonexistent");
    assert.equal(removed, false);
  } finally {
    await db.close();
  }
});

test("touch updates lastRunAt", async () => {
  const db = await createStore();
  try {
    const manager = new ThreadManager(db);
    const { thread } = await manager.getOrCreate("owner1", "thread-1", "default");

    await manager.touch("owner1", "thread-1");

    // List threads and verify lastRunAt is set
    const threads = await manager.listThreads("owner1");
    assert.equal(threads.length, 1);
    assert.ok(threads[0].lastRunAt);
  } finally {
    await db.close();
  }
});

test("threads are isolated by owner", async () => {
  const db = await createStore();
  try {
    const manager = new ThreadManager(db);
    await manager.getOrCreate("owner1", "shared-id", "default");
    await manager.getOrCreate("owner2", "shared-id", "default");

    // Each owner sees their own thread with the same id
    const t1 = await manager.listThreads("owner1");
    const t2 = await manager.listThreads("owner2");
    assert.equal(t1.length, 1);
    assert.equal(t2.length, 1);

    // Events are also isolated
    await manager.appendEvent("owner1", "shared-id", { type: "RUN_FINISHED", runId: "r1" });
    await manager.appendEvent("owner2", "shared-id", { type: "RUN_FINISHED", runId: "r2" });

    const e1 = await manager.getEvents("owner1", "shared-id");
    const e2 = await manager.getEvents("owner2", "shared-id");
    assert.equal(e1.length, 1);
    assert.equal(e2.length, 1);
  } finally {
    await db.close();
  }
});

test("schema compatibility: existing ThreadStore reads threads created by ThreadManager", async () => {
  const db = await createStore();
  try {
    const manager = new ThreadManager(db);
    await manager.getOrCreate("owner1", "thread-1", "default");

    // The underlying kind is "threads" — verify it can be read via raw Store
    const raw = await db.get("owner1", "threads", "thread-1");
    assert.ok(raw);
    assert.equal((raw as any).id, "thread-1");
    assert.equal((raw as any).agentId, "default");
    assert.equal((raw as any).archived, false);
    assert.ok((raw as any).createdAt);
    assert.ok((raw as any).updatedAt);
  } finally {
    await db.close();
  }
});
