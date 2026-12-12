import assert from "node:assert/strict";
import { test } from "node:test";
import type { BaseEvent } from "@ag-ui/core";
import { EventType, type RunAgentInput } from "@ag-ui/core";
import { Hono } from "hono";
import { Observable } from "rxjs";
import { createStore } from "../apps/server/src/db.ts";
import { createSSEHandler } from "../apps/server/src/orchestrator/handler.ts";
import { type AgentInstance, AgentRegistry } from "../apps/server/src/orchestrator/registry.ts";
import { ThreadManager } from "../apps/server/src/orchestrator/thread-manager.ts";

/** Collect SSE event lines from a ReadableStream body into parsed objects. */
async function readSSEBody(
  response: Response,
): Promise<Array<{ event: string; data: Record<string, unknown> }>> {
  const text = await response.text();
  const results: Array<{ event: string; data: Record<string, unknown> }> = [];
  const lines = text.split("\n");
  let currentEvent = "";
  for (const line of lines) {
    if (line.startsWith("event: ")) {
      currentEvent = line.slice(7).trim();
    } else if (line.startsWith("data: ") && currentEvent) {
      try {
        const data = JSON.parse(line.slice(6));
        results.push({ event: currentEvent, data });
      } catch {
        // Skip malformed lines
      }
    }
  }
  return results;
}

/** Stub agent that emits a specific sequence of events. */
function eventAgent(agentId: string, events: BaseEvent[]): AgentInstance {
  return {
    agentId,
    run(_input: RunAgentInput): Observable<BaseEvent> {
      return new Observable((subscriber) => {
        for (const event of events) subscriber.next(event);
        subscriber.complete();
      });
    },
  };
}

/** Create a Hono app with the SSE handler mounted at /api/copilotkit. */
function testApp(registry: AgentRegistry) {
  const app = new Hono();
  // Simulate the auth middleware (app.ts:171-184): resolve owner from
  // Authorization header and inject into Hono context. The real auth
  // middleware hashes the token and looks up session.owner; in tests
  // we use the stripped token directly as the resolved owner identity.
  app.use("*", async (c, next) => {
    const auth = c.req.header("authorization");
    if (auth) {
      const token = auth.startsWith("Bearer ") ? auth.slice(7) : auth;
      (c as any).set("owner", token || undefined);
    }
    await next();
  });
  const handler = createSSEHandler({ registry, defaultAgentId: "default" });
  app.post("/api/copilotkit", handler);
  return app;
}

test("handler returns 400 for missing body", async () => {
  const registry = new AgentRegistry();
  registry.register(eventAgent("default", []));
  const app = testApp(registry);

  const res = await app.request("/api/copilotkit", { method: "POST" });
  assert.equal(res.status, 400);
});

test("handler returns 400 for invalid body (missing threadId)", async () => {
  const registry = new AgentRegistry();
  registry.register(eventAgent("default", []));
  const app = testApp(registry);

  const res = await app.request("/api/copilotkit", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(res.status, 400);
  const json = await res.json();
  assert.ok((json as any).error);
});

test("handler returns 404 for unknown agent", async () => {
  const registry = new AgentRegistry();
  const app = testApp(registry);

  const res = await app.request("/api/copilotkit", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ threadId: "thread-1" }),
  });
  assert.equal(res.status, 404);
});

test("handler returns 200 with SSE stream for valid request", async () => {
  const registry = new AgentRegistry();
  registry.register(
    eventAgent("default", [
      {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: "msg-1",
        delta: "Hello",
      } as unknown as BaseEvent,
      {
        type: EventType.RUN_FINISHED,
        threadId: "thread-1",
        runId: "run-1",
      } as unknown as BaseEvent,
    ]),
  );
  const app = testApp(registry);

  const res = await app.request("/api/copilotkit", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ threadId: "thread-1", runId: "run-1" }),
  });
  assert.equal(res.status, 200);
  assert.ok(res.headers.get("Content-Type")?.includes("text/event-stream"));
});

test("SSE stream contains RUN_STARTED then agent events", async () => {
  const registry = new AgentRegistry();
  registry.register(
    eventAgent("default", [
      {
        type: EventType.TEXT_MESSAGE_START,
        messageId: "msg-1",
        role: "assistant",
      } as unknown as BaseEvent,
      {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: "msg-1",
        delta: "Hello world",
      } as unknown as BaseEvent,
      {
        type: EventType.TEXT_MESSAGE_END,
        messageId: "msg-1",
      } as unknown as BaseEvent,
      {
        type: EventType.RUN_FINISHED,
        threadId: "thread-1",
        runId: "run-1",
      } as unknown as BaseEvent,
    ]),
  );
  const app = testApp(registry);

  const res = await app.request("/api/copilotkit", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ threadId: "thread-1", runId: "run-1" }),
  });

  const events = await readSSEBody(res);
  assert.ok(events.length >= 5, `Expected at least 5 events, got ${events.length}`);

  // First event should be RUN_STARTED
  assert.equal(events[0].event, EventType.RUN_STARTED);
  assert.equal(events[0].data.threadId, "thread-1");
  assert.equal(events[0].data.runId, "run-1");

  // Last event should be RUN_FINISHED
  const lastEvent = events[events.length - 1];
  assert.equal(lastEvent.event, EventType.RUN_FINISHED);
});

test("handler resolves agent via agentId in forwardedProps", async () => {
  const registry = new AgentRegistry();
  registry.register(
    eventAgent("custom-agent", [
      {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: "msg-1",
        delta: "from custom",
      } as unknown as BaseEvent,
      {
        type: EventType.RUN_FINISHED,
        threadId: "thread-1",
        runId: "run-1",
      } as unknown as BaseEvent,
    ]),
  );
  const app = testApp(registry);

  const res = await app.request("/api/copilotkit", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      threadId: "thread-1",
      forwardedProps: { agentId: "custom-agent" },
    }),
  });

  const events = await readSSEBody(res);
  const textEvents = events.filter((e) => e.data.delta === "from custom");
  assert.equal(textEvents.length, 1);
});

test("handler falls back to defaultAgentId when no agent specified", async () => {
  const registry = new AgentRegistry();
  registry.register(
    eventAgent("default", [
      {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: "msg-1",
        delta: "default reply",
      } as unknown as BaseEvent,
      {
        type: EventType.RUN_FINISHED,
        threadId: "thread-1",
        runId: "run-1",
      } as unknown as BaseEvent,
    ]),
  );
  const app = testApp(registry);

  const res = await app.request("/api/copilotkit", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ threadId: "thread-1" }),
  });

  const events = await readSSEBody(res);
  const textEvents = events.filter((e) => e.data.delta === "default reply");
  assert.equal(textEvents.length, 1);
});

test("handler handles agent error by emitting RUN_ERROR", async () => {
  const registry = new AgentRegistry();
  const errorAgent: AgentInstance = {
    agentId: "default",
    run(_input: RunAgentInput): Observable<BaseEvent> {
      return new Observable((subscriber) => {
        subscriber.error(new Error("Agent crashed"));
      });
    },
  };
  registry.register(errorAgent);
  const app = testApp(registry);

  const res = await app.request("/api/copilotkit", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ threadId: "thread-1", runId: "run-1" }),
  });

  const events = await readSSEBody(res);
  // Should have RUN_STARTED + RUN_ERROR
  const errorEvents = events.filter((e) => e.event === EventType.RUN_ERROR);
  assert.ok(errorEvents.length >= 1, `Expected RUN_ERROR event, got ${errorEvents.length}`);
});

test("handler emits RUN_STARTED with the run input", async () => {
  const registry = new AgentRegistry();
  registry.register(
    eventAgent("default", [
      {
        type: EventType.RUN_FINISHED,
        threadId: "thread-1",
        runId: "run-1",
      } as unknown as BaseEvent,
    ]),
  );
  const app = testApp(registry);

  const res = await app.request("/api/copilotkit", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      threadId: "thread-1",
      runId: "run-1",
      messages: [{ id: "msg-1", role: "user", content: "Hello" }],
      tools: [{ name: "search", description: "Search", parameters: {} }],
    }),
  });

  const events = await readSSEBody(res);
  assert.equal(events[0].event, EventType.RUN_STARTED);
  // input should contain the messages we sent
  const input = events[0].data.input as any;
  assert.ok(input);
  assert.equal(input.messages.length, 1);
  assert.equal(input.messages[0].content, "Hello");
});

test("handler auto-generates runId when not provided", async () => {
  const registry = new AgentRegistry();
  registry.register(
    eventAgent("default", [
      {
        type: EventType.RUN_FINISHED,
        threadId: "thread-1",
        runId: "auto-run",
      } as unknown as BaseEvent,
    ]),
  );
  const app = testApp(registry);

  const res = await app.request("/api/copilotkit", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ threadId: "thread-1" }),
  });

  const events = await readSSEBody(res);
  assert.equal(events[0].event, EventType.RUN_STARTED);
  assert.ok(typeof events[0].data.runId === "string");
  assert.ok((events[0].data.runId as string).length > 0);
});

// ── Replay mode tests ─────────────────────────────────────────────────────

test("replay mode streams stored events without starting agent", async () => {
  const db = await createStore();
  try {
    const threadManager = new ThreadManager(db);
    // extractOwner strips "Bearer " — use the stripped value for writes
    const owner = "test-token";

    // Create thread and persist events
    await threadManager.getOrCreate(owner, "thread-rp1", "default");
    await threadManager.appendEvents(owner, "thread-rp1", [
      { type: EventType.RUN_STARTED, threadId: "thread-rp1", runId: "run-rp1" },
      { type: EventType.TEXT_MESSAGE_START, messageId: "msg-1", role: "assistant" },
      { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "msg-1", delta: "Hello from replay" },
      { type: EventType.TEXT_MESSAGE_END, messageId: "msg-1" },
      { type: EventType.RUN_FINISHED, threadId: "thread-rp1", runId: "run-rp1" },
    ]);

    const registry = new AgentRegistry();
    // Register a fake agent — it should NEVER be called in replay mode
    registry.register({
      agentId: "default",
      run(_input: RunAgentInput): Observable<BaseEvent> {
        return new Observable((subscriber) => {
          subscriber.next({
            type: EventType.RUN_ERROR,
            message: "Agent should not have run in replay mode",
          } as unknown as BaseEvent);
          subscriber.complete();
        });
      },
    });

    const app = new Hono();
    app.use("*", async (c, next) => {
      const auth = c.req.header("authorization");
      if (auth) {
        const token = auth.startsWith("Bearer ") ? auth.slice(7) : auth;
        (c as any).set("owner", token || undefined);
      }
      await next();
    });
    const handler = createSSEHandler({ registry, threadManager, defaultAgentId: "default" });
    app.post("/api/copilotkit", handler);

    const res = await app.request("/api/copilotkit", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer test-token",
      },
      body: JSON.stringify({ threadId: "thread-rp1", replay: true }),
    });

    assert.equal(res.status, 200);
    const events = await readSSEBody(res);

    // Should contain all 5 stored events (RUN_STARTED, TEXT_MESSAGE_START, etc.)
    assert.equal(events.length, 5, `Expected 5 replay events, got ${events.length}`);
    assert.equal(events[0].event, EventType.RUN_STARTED);
    assert.equal(events[1].event, EventType.TEXT_MESSAGE_START);
    assert.equal(events[2].event, EventType.TEXT_MESSAGE_CONTENT);
    assert.equal(events[3].event, EventType.TEXT_MESSAGE_END);
    assert.equal(events[4].event, EventType.RUN_FINISHED);

    // Verify the content was replayed correctly
    assert.equal(events[2].data.delta, "Hello from replay");
  } finally {
    await db.close();
  }
});

test("replay mode returns empty stream for thread with no events", async () => {
  const db = await createStore();
  try {
    const threadManager = new ThreadManager(db);
    const owner = "test-token";

    // Create thread but don't add events
    await threadManager.getOrCreate(owner, "thread-empty", "default");

    const registry = new AgentRegistry();
    const app = new Hono();
    app.use("*", async (c, next) => {
      const auth = c.req.header("authorization");
      if (auth) {
        const token = auth.startsWith("Bearer ") ? auth.slice(7) : auth;
        (c as any).set("owner", token || undefined);
      }
      await next();
    });
    const handler = createSSEHandler({ registry, threadManager, defaultAgentId: "default" });
    app.post("/api/copilotkit", handler);

    const res = await app.request("/api/copilotkit", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer test-token",
      },
      body: JSON.stringify({ threadId: "thread-empty", replay: true }),
    });

    assert.equal(res.status, 200);
    const events = await readSSEBody(res);
    assert.equal(events.length, 0, "Expected no events for empty thread replay");
  } finally {
    await db.close();
  }
});

test("normal mode still runs agent when replay is false", async () => {
  const db = await createStore();
  try {
    const threadManager = new ThreadManager(db);

    const registry = new AgentRegistry();
    registry.register(
      eventAgent("default", [
        {
          type: EventType.TEXT_MESSAGE_CONTENT,
          messageId: "msg-normal",
          delta: "normal run",
        } as unknown as BaseEvent,
        {
          type: EventType.RUN_FINISHED,
          threadId: "thread-normal",
          runId: "run-normal",
        } as unknown as BaseEvent,
      ]),
    );

    const app = new Hono();
    const handler = createSSEHandler({ registry, threadManager, defaultAgentId: "default" });
    app.post("/api/copilotkit", handler);

    const res = await app.request("/api/copilotkit", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer test-token",
      },
      body: JSON.stringify({ threadId: "thread-normal", runId: "run-normal", replay: false }),
    });

    assert.equal(res.status, 200);
    const events = await readSSEBody(res);
    // Should have RUN_STARTED + 2 agent events = 3
    assert.ok(events.length >= 3, `Expected at least 3 events, got ${events.length}`);
    assert.equal(events[0].event, EventType.RUN_STARTED);
    assert.equal(events[1].event, EventType.TEXT_MESSAGE_CONTENT);
    assert.equal(events[2].event, EventType.RUN_FINISHED);
  } finally {
    await db.close();
  }
});

// ── Context forwarding tests ──────────────────────────────────────────────

test("handler parses context from request body and passes to agent", async () => {
  const registry = new AgentRegistry();
  let capturedContext: unknown[] | undefined;

  registry.register({
    agentId: "default",
    run(input: RunAgentInput): Observable<BaseEvent> {
      capturedContext = input.context;
      return new Observable((subscriber) => {
        subscriber.next({
          type: EventType.RUN_FINISHED,
          threadId: input.threadId,
          runId: input.runId,
        } as unknown as BaseEvent);
        subscriber.complete();
      });
    },
  });

  const app = testApp(registry);

  const res = await app.request("/api/copilotkit", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      threadId: "thread-ctx",
      runId: "run-ctx",
      context: [
        { description: "Current page", value: "/dashboard" },
        { description: "Selected item", value: "Project Alpha" },
      ],
    }),
  });

  const events = await readSSEBody(res);
  assert.ok(events.length >= 1);

  // Verify context was captured
  assert.ok(capturedContext, "Context should have been captured");
  assert.equal(capturedContext.length, 2);
  assert.deepStrictEqual(capturedContext, [
    { description: "Current page", value: "/dashboard" },
    { description: "Selected item", value: "Project Alpha" },
  ]);
});

// ── B2 Regression: owner consistency between handler and thread list ──────
// The handler must use the same owner identity as the auth middleware so that
// threads persisted by the handler are visible in the thread list queries.
// This was broken when extractOwner() returned the raw Bearer token while
// auth.owner() resolved it to session.owner ("local-user").

test("B2 regression: thread visible in list after handler persists it", async () => {
  const db = await createStore();
  try {
    const threadManager = new ThreadManager(db);
    const owner = "local-user";

    // Simulate the full auth middleware flow: auth.owner() resolves the
    // token to session.owner, which is "local-user" in sample mode.
    const registry = new AgentRegistry();
    registry.register(
      eventAgent("default", [
        {
          type: EventType.RUN_FINISHED,
          threadId: "thread-b2-1",
          runId: "run-b2-1",
        } as unknown as BaseEvent,
      ]),
    );

    const app = new Hono();
    // Auth middleware that resolves token → owner identity
    app.use("*", async (c, next) => {
      const auth = c.req.header("authorization");
      if (auth) {
        const token = auth.startsWith("Bearer ") ? auth.slice(7) : auth;
        // Simulate auth.owner() → resolves to session.owner
        (c as any).set("owner", token ? owner : undefined);
      }
      await next();
    });
    const handler = createSSEHandler({
      registry,
      threadManager,
      defaultAgentId: "default",
    });
    app.post("/api/copilotkit", handler);

    // Run agent — this creates + persists the thread
    const runRes = await app.request("/api/copilotkit", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer some-session-token",
      },
      body: JSON.stringify({
        threadId: "thread-b2-1",
        runId: "run-b2-1",
        messages: [{ id: "u1", role: "user", content: "ping" }],
      }),
    });
    assert.equal(runRes.status, 200);
    // Consume the SSE stream so the batch persist fires
    await runRes.text();

    // Verify the thread is visible in the list for the resolved owner
    const threads = await threadManager.listThreads(owner, {});
    const found = threads.find((t) => t.threadId === "thread-b2-1");
    assert.ok(found, `Thread thread-b2-1 should be visible for owner "${owner}"`);
  } finally {
    await db.close();
  }
});

test("B2 regression: thread not visible to other owner", async () => {
  const db = await createStore();
  try {
    const threadManager = new ThreadManager(db);
    const ownerA = "local-user";
    const ownerB = "other-user";

    const registry = new AgentRegistry();
    registry.register(
      eventAgent("default", [
        {
          type: EventType.RUN_FINISHED,
          threadId: "thread-b2-priv",
          runId: "run-b2-priv",
        } as unknown as BaseEvent,
      ]),
    );

    const appA = new Hono();
    appA.use("*", async (c, next) => {
      const auth = c.req.header("authorization");
      if (auth) {
        const token = auth.startsWith("Bearer ") ? auth.slice(7) : auth;
        (c as any).set("owner", token ? ownerA : ownerB);
      }
      await next();
    });
    const handlerA = createSSEHandler({
      registry,
      threadManager,
      defaultAgentId: "default",
    });
    appA.post("/api/copilotkit", handlerA);

    // Owner A creates + persists a thread
    const runRes = await appA.request("/api/copilotkit", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer token-for-ownerA",
      },
      body: JSON.stringify({
        threadId: "thread-b2-priv",
        runId: "run-b2-priv",
        messages: [{ id: "u1", role: "user", content: "secret" }],
      }),
    });
    assert.equal(runRes.status, 200);
    await runRes.text();

    // Owner A can see it
    const threadsA = await threadManager.listThreads(ownerA, {});
    assert.ok(
      threadsA.find((t) => t.threadId === "thread-b2-priv"),
      `Owner A should see their thread`,
    );

    // Owner B cannot see it
    const threadsB = await threadManager.listThreads(ownerB, {});
    const leakedB = threadsB.find((t) => t.threadId === "thread-b2-priv");
    assert.equal(
      leakedB,
      undefined,
      `Owner B should NOT see owner A's thread, but found "${leakedB?.threadId}"`,
    );
  } finally {
    await db.close();
  }
});

// ── Integration: full round-trip (create thread → write events → replay) ──

test("integration: create thread, run agent, replay events", async () => {
  const db = await createStore();
  try {
    const threadManager = new ThreadManager(db);
    const owner = "integrator";

    // Step 1: Create a thread and run an agent to persist events
    const registry1 = new AgentRegistry();
    registry1.register(
      eventAgent("default", [
        {
          type: EventType.TEXT_MESSAGE_START,
          messageId: "ig-msg-1",
          role: "assistant",
        } as unknown as BaseEvent,
        {
          type: EventType.TEXT_MESSAGE_CONTENT,
          messageId: "ig-msg-1",
          delta: "Integration test message",
        } as unknown as BaseEvent,
        {
          type: EventType.TEXT_MESSAGE_END,
          messageId: "ig-msg-1",
        } as unknown as BaseEvent,
        {
          type: EventType.RUN_FINISHED,
          threadId: "thread-integ",
          runId: "run-integ",
        } as unknown as BaseEvent,
      ]),
    );

    const app1 = new Hono();
    app1.use("*", async (c, next) => {
      const auth = c.req.header("authorization");
      if (auth) {
        const token = auth.startsWith("Bearer ") ? auth.slice(7) : auth;
        (c as any).set("owner", token || undefined);
      }
      await next();
    });
    const handler1 = createSSEHandler({
      registry: registry1,
      threadManager,
      defaultAgentId: "default",
    });
    app1.post("/api/copilotkit", handler1);

    // Step 2: Run the agent (normal mode)
    const runRes = await app1.request("/api/copilotkit", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer integrator",
      },
      body: JSON.stringify({
        threadId: "thread-integ",
        runId: "run-integ",
        messages: [{ id: "u1", role: "user", content: "Hello" }],
      }),
    });

    assert.equal(runRes.status, 200);
    const runEvents = await readSSEBody(runRes);
    // RUN_STARTED + 4 agent events = 5
    assert.ok(
      runEvents.length >= 5,
      `Expected at least 5 events from run, got ${runEvents.length}`,
    );

    // Step 3: Verify events are persisted (batch flush happens on stream close)
    const storedEvents = await threadManager.getEvents(owner, "thread-integ");
    assert.ok(
      storedEvents.length >= 4,
      `Expected at least 4 stored events, got ${storedEvents.length}`,
    );

    // Step 4: Replay the events (reconnect scenario)
    const app2 = new Hono();
    app2.use("*", async (c, next) => {
      const auth = c.req.header("authorization");
      if (auth) {
        const token = auth.startsWith("Bearer ") ? auth.slice(7) : auth;
        (c as any).set("owner", token || undefined);
      }
      await next();
    });
    const handler2 = createSSEHandler({
      registry: registry1,
      threadManager,
      defaultAgentId: "default",
    });
    app2.post("/api/copilotkit", handler2);

    const replayRes = await app2.request("/api/copilotkit", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer integrator",
      },
      body: JSON.stringify({ threadId: "thread-integ", replay: true }),
    });

    assert.equal(replayRes.status, 200);
    const replayEvents = await readSSEBody(replayRes);

    // Should have the same number of events as stored
    assert.equal(
      replayEvents.length,
      storedEvents.length,
      `Replay events (${replayEvents.length}) should match stored events (${storedEvents.length})`,
    );

    // Verify the first replay event is RUN_STARTED
    assert.equal(replayEvents[0].event, EventType.RUN_STARTED);

    // Verify content matches
    const textEvent = replayEvents.find((e) => e.data.delta === "Integration test message");
    assert.ok(textEvent, "Replay should contain the integration test message");
  } finally {
    await db.close();
  }
});
