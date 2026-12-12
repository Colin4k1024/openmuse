import assert from "node:assert/strict";
import { test } from "node:test";
import type { BaseEvent } from "@ag-ui/core";
import { EventType, type RunAgentInput } from "@ag-ui/core";
import { Observable } from "rxjs";
import { type AgentInstance, AgentRegistry } from "../apps/server/src/orchestrator/registry.ts";

/** Stub agent that emits a single TEXT_MESSAGE_CONTENT event and completes. */
function stubAgent(agentId: string, reply?: string): AgentInstance {
  return {
    agentId,
    run(input: RunAgentInput): Observable<BaseEvent> {
      return new Observable((subscriber) => {
        if (reply) {
          subscriber.next({
            type: EventType.TEXT_MESSAGE_CONTENT,
            messageId: "msg-1",
            delta: reply,
          } as unknown as BaseEvent);
        }
        subscriber.next({
          type: EventType.RUN_FINISHED,
          threadId: input.threadId,
          runId: input.runId,
        } as unknown as BaseEvent);
        subscriber.complete();
      });
    },
  };
}

test("registers an agent and resolves it by id", () => {
  const registry = new AgentRegistry();
  const agent = stubAgent("default");
  registry.register(agent);
  const resolved = registry.resolve("default");
  assert.ok(resolved);
  assert.equal(resolved.agentId, "default");
});

test("resolves undefined for unknown agent ids", () => {
  const registry = new AgentRegistry();
  assert.equal(registry.resolve("missing"), undefined);
});

test("lists all registered agent ids", () => {
  const registry = new AgentRegistry();
  registry.register(stubAgent("default"));
  registry.register(stubAgent("reviewer"));
  registry.register(stubAgent("writer"));
  const ids = registry.list();
  assert.equal(ids.length, 3);
  assert.ok(ids.includes("default"));
  assert.ok(ids.includes("reviewer"));
  assert.ok(ids.includes("writer"));
});

test("overwrites existing agent on re-register", () => {
  const registry = new AgentRegistry();
  const first = stubAgent("default", "first");
  const second = stubAgent("default", "second");
  registry.register(first);
  registry.register(second);
  const resolved = registry.resolve("default");
  assert.equal(resolved, second);
});

test("agent run produces AG-UI events via Observable", async () => {
  const registry = new AgentRegistry();
  const agent = stubAgent("default", "Hello!");
  registry.register(agent);

  const resolved = registry.resolve("default");
  assert.ok(resolved);

  const events: BaseEvent[] = [];
  const input: RunAgentInput = {
    threadId: "thread-1",
    runId: "run-1",
    messages: [],
    tools: [],
    state: {},
    context: [],
    forwardedProps: {},
  };

  await new Promise<void>((resolve) => {
    resolved.run(input).subscribe({
      next: (event) => events.push(event),
      complete: () => resolve(),
      error: () => resolve(),
    });
  });

  assert.ok(events.length >= 1);
  const finishEvent = events[events.length - 1];
  assert.equal(finishEvent.type, EventType.RUN_FINISHED);
});

test("empty registry resolves nothing", () => {
  const registry = new AgentRegistry();
  assert.equal(registry.resolve("default"), undefined);
  assert.deepEqual(registry.list(), []);
});
