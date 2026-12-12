// biome-ignore lint/suspicious/noExplicitAny: AG-UI BaseEvent only exposes `type`; test assertions access specific event fields via casting
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { EventType } from "@ag-ui/core";
import {
  runError,
  runFinished,
  runStarted,
  textMessageContent,
  textMessageEnd,
  textMessageStart,
  toolCallArgs,
  toolCallEnd,
  toolCallResult,
  toolCallStart,
} from "../apps/server/src/orchestrator/events.ts";

test("runStarted emits RUN_STARTED with threadId, runId, and optional input", () => {
  const event = runStarted("thread-1", "run-1");
  assert.equal(event.type, EventType.RUN_STARTED);
  assert.equal((event as any).threadId, "thread-1");
  assert.equal((event as any).runId, "run-1");
});

test("runStarted carries the run input when provided", () => {
  const input = {
    threadId: "thread-1",
    runId: "run-1",
    messages: [{ id: "msg-1", role: "user" as const, content: "Hi" }],
    tools: [],
    state: {},
    context: [],
    forwardedProps: {},
  };
  const event = runStarted("thread-1", "run-1", input);
  assert.equal(event.type, EventType.RUN_STARTED);
  assert.deepEqual((event as any).input, input);
});

test("textMessageStart emits TEXT_MESSAGE_START with messageId and role", () => {
  const event = textMessageStart("msg-1", "assistant");
  assert.equal(event.type, EventType.TEXT_MESSAGE_START);
  assert.equal((event as any).messageId, "msg-1");
  assert.equal((event as any).role, "assistant");
});

test("textMessageStart defaults role to assistant", () => {
  const event = textMessageStart("msg-1");
  assert.equal((event as any).role, "assistant");
});

test("textMessageContent emits TEXT_MESSAGE_CONTENT with messageId and delta", () => {
  const event = textMessageContent("msg-1", "Hello ");
  assert.equal(event.type, EventType.TEXT_MESSAGE_CONTENT);
  assert.equal((event as any).messageId, "msg-1");
  assert.equal((event as any).delta, "Hello ");
});

test("textMessageEnd emits TEXT_MESSAGE_END with messageId", () => {
  const event = textMessageEnd("msg-1");
  assert.equal(event.type, EventType.TEXT_MESSAGE_END);
  assert.equal((event as any).messageId, "msg-1");
});

test("toolCallStart emits TOOL_CALL_START with id, name, and optional parentMessageId", () => {
  const event = toolCallStart("call-1", "search", "msg-1");
  assert.equal(event.type, EventType.TOOL_CALL_START);
  assert.equal((event as any).toolCallId, "call-1");
  assert.equal((event as any).toolCallName, "search");
  assert.equal((event as any).parentMessageId, "msg-1");
});

test("toolCallStart omits parentMessageId when not provided", () => {
  const event = toolCallStart("call-1", "search");
  assert.equal((event as any).parentMessageId, undefined);
});

test("toolCallArgs emits TOOL_CALL_ARGS with toolCallId and delta", () => {
  const event = toolCallArgs("call-1", '{"query":"test"}');
  assert.equal(event.type, EventType.TOOL_CALL_ARGS);
  assert.equal((event as any).toolCallId, "call-1");
  assert.equal((event as any).delta, '{"query":"test"}');
});

test("toolCallEnd emits TOOL_CALL_END with toolCallId", () => {
  const event = toolCallEnd("call-1");
  assert.equal(event.type, EventType.TOOL_CALL_END);
  assert.equal((event as any).toolCallId, "call-1");
});

test("toolCallResult emits TOOL_CALL_RESULT with toolCallId and content", () => {
  const event = toolCallResult("call-1", "Found 3 results");
  assert.equal(event.type, EventType.TOOL_CALL_RESULT);
  assert.equal((event as any).toolCallId, "call-1");
  assert.equal((event as any).content, "Found 3 results");
  assert.equal((event as any).role, "tool");
  assert.ok(typeof (event as any).messageId === "string");
});

test("toolCallResult accepts custom messageId and role", () => {
  const event = toolCallResult("call-1", "ok", "custom-msg", "user");
  assert.equal((event as any).messageId, "custom-msg");
  assert.equal((event as any).role, "user");
});

test("runFinished emits RUN_FINISHED with threadId and runId", () => {
  const event = runFinished("thread-1", "run-1");
  assert.equal(event.type, EventType.RUN_FINISHED);
  assert.equal((event as any).threadId, "thread-1");
  assert.equal((event as any).runId, "run-1");
});

test("runError emits RUN_ERROR with message and optional threadId/runId", () => {
  const event = runError("Something went wrong", "thread-1", "run-1");
  assert.equal(event.type, EventType.RUN_ERROR);
  assert.equal((event as any).message, "Something went wrong");
  assert.equal((event as any).threadId, "thread-1");
  assert.equal((event as any).runId, "run-1");
});

test("runError omits optional fields when not provided", () => {
  const event = runError("Boom");
  assert.equal((event as any).message, "Boom");
  assert.equal((event as any).threadId, undefined);
  assert.equal((event as any).runId, undefined);
});
