/**
 * AG-UI Parser unit tests.
 *
 * Tests for SSE line parsing, event parsing, and the message accumulator
 * state machine that replaces CopilotKit's internal message management.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  applyEvent,
  createMessageAccumulator,
  parseSSELines,
  parseSSEEvent,
} from "../src/stores/ag-ui-parser.ts";
import type { AgUiEvent, Message } from "../src/stores/ag-ui-types.ts";

// ── SSE Line Parser ──────────────────────────────────────────────────────

test("parseSSELines handles a complete SSE event with event type", () => {
  const input = "event: RUN_STARTED\ndata: {\"threadId\":\"t1\",\"runId\":\"r1\"}\n\n";
  const results = [...parseSSELines(input)];
  assert.equal(results.length, 1);
  assert.equal(results[0].event, "RUN_STARTED");
  assert.ok(results[0].data?.includes("t1"));
});

test("parseSSELines handles multiple events in one chunk", () => {
  const input =
    "event: RUN_STARTED\ndata: {\"threadId\":\"t1\"}\n\n" +
    "event: RUN_FINISHED\ndata: {\"threadId\":\"t1\"}\n\n";
  const results = [...parseSSELines(input)];
  assert.equal(results.length, 2);
  assert.equal(results[0].event, "RUN_STARTED");
  assert.equal(results[1].event, "RUN_FINISHED");
});

test("parseSSELines handles events without explicit event type (inline in JSON)", () => {
  const input = "data: {\"type\":\"TEXT_MESSAGE_CONTENT\",\"messageId\":\"m1\",\"delta\":\"Hello\"}\n\n";
  const results = [...parseSSELines(input)];
  assert.equal(results.length, 1);
  assert.equal(results[0].event, undefined); // no explicit event: line
  assert.ok(results[0].data?.includes("TEXT_MESSAGE_CONTENT"));
});

test("parseSSELines handles incremental chunks (no trailing blank line)", () => {
  // Simulates receiving a partial chunk before the final \n\n
  const input = "event: TEXT_MESSAGE_CONTENT\ndata: {\"messageId\":\"m1\",\"delta\":\"Hi\"}";
  const results = [...parseSSELines(input)];
  assert.equal(results.length, 1);
  assert.equal(results[0].event, "TEXT_MESSAGE_CONTENT");
});

test("parseSSELines returns empty for empty input", () => {
  const results = [...parseSSELines("")];
  assert.equal(results.length, 0);
});

test("parseSSELines ignores lines without event: or data: prefix", () => {
  const input = "id: 1\ndata: {\"type\":\"RUN_STARTED\"}\n\n";
  const results = [...parseSSELines(input)];
  assert.equal(results.length, 1);
  assert.equal(results[0].event, undefined);
});

// ── SSE Event Parser ─────────────────────────────────────────────────────

test("parseSSEEvent parses a valid event with explicit event type", () => {
  const event = parseSSEEvent({
    event: "RUN_STARTED",
    data: '{"threadId":"t1","runId":"r1"}',
  });
  assert.ok(event);
  assert.equal(event.type, "RUN_STARTED");
  assert.equal(event.threadId, "t1");
  assert.equal(event.runId, "r1");
});

test("parseSSEEvent uses inline type when no event: header", () => {
  const event = parseSSEEvent({
    data: '{"type":"TEXT_MESSAGE_CONTENT","messageId":"m1","delta":"Hi"}',
  });
  assert.ok(event);
  assert.equal(event.type, "TEXT_MESSAGE_CONTENT");
  assert.equal(event.messageId, "m1");
  assert.equal(event.delta, "Hi");
});

test("parseSSEEvent returns null for unparseable data", () => {
  const event = parseSSEEvent({ data: "not json" });
  assert.equal(event, null);
});

test("parseSSEEvent returns null for empty data", () => {
  const event = parseSSEEvent({});
  assert.equal(event, null);
});

test("parseSSEEvent returns null for event with no type", () => {
  const event = parseSSEEvent({ data: '{"threadId":"t1"}' });
  assert.equal(event, null);
});

// ── Message Accumulator State Machine ────────────────────────────────────

test("createMessageAccumulator starts with empty state", () => {
  const acc = createMessageAccumulator();
  assert.deepEqual(acc.messages, []);
  assert.equal(acc.activeRunId, null);
  assert.equal(acc.threadId, null);
  assert.equal(acc.buildingMessages.size, 0);
  assert.equal(acc.buildingToolCalls.size, 0);
  assert.deepEqual(acc.errors, []);
});

test("RUN_STARTED seeds messages from input", () => {
  const acc = createMessageAccumulator();
  const event: AgUiEvent = {
    type: "RUN_STARTED",
    threadId: "t1",
    runId: "r1",
    input: {
      threadId: "t1",
      runId: "r1",
      messages: [
        { id: "m0", role: "user", content: "Hello" },
      ],
      tools: [],
      state: {},
      context: [],
      forwardedProps: {},
    },
  };
  const next = applyEvent(acc, event);
  assert.equal(next.activeRunId, "r1");
  assert.equal(next.threadId, "t1");
  assert.equal(next.messages.length, 1);
  assert.equal(next.messages[0].content, "Hello");
});

test("TEXT_MESSAGE_START + CONTENT + END builds a complete message", () => {
  let acc = createMessageAccumulator();

  acc = applyEvent(acc, {
    type: "TEXT_MESSAGE_START",
    messageId: "msg-1",
    role: "assistant",
  });

  acc = applyEvent(acc, {
    type: "TEXT_MESSAGE_CONTENT",
    messageId: "msg-1",
    delta: "Hello ",
  });

  acc = applyEvent(acc, {
    type: "TEXT_MESSAGE_CONTENT",
    messageId: "msg-1",
    delta: "World",
  });

  assert.equal(acc.messages.length, 0); // Not yet ended
  assert.equal(acc.buildingMessages.get("msg-1")?.content, "Hello World");

  acc = applyEvent(acc, {
    type: "TEXT_MESSAGE_END",
    messageId: "msg-1",
  });

  assert.equal(acc.messages.length, 1);
  assert.equal(acc.messages[0].id, "msg-1");
  assert.equal(acc.messages[0].role, "assistant");
  assert.equal(acc.messages[0].content, "Hello World");
  assert.equal(acc.buildingMessages.size, 0);
});

test("tool call lifecycle: START → ARGS → END → RESULT", () => {
  let acc = createMessageAccumulator();

  // Start assistant message
  acc = applyEvent(acc, {
    type: "TEXT_MESSAGE_START",
    messageId: "msg-2",
    role: "assistant",
  });

  // Tool call starts
  acc = applyEvent(acc, {
    type: "TOOL_CALL_START",
    toolCallId: "tc-1",
    toolCallName: "search_web",
    parentMessageId: "msg-2",
  });

  assert.equal(acc.buildingToolCalls.size, 1);
  assert.equal(acc.buildingToolCalls.get("tc-1")?.name, "search_web");

  // Tool call args stream in
  acc = applyEvent(acc, {
    type: "TOOL_CALL_ARGS",
    toolCallId: "tc-1",
    delta: '{"query":"',
  });
  acc = applyEvent(acc, {
    type: "TOOL_CALL_ARGS",
    toolCallId: "tc-1",
    delta: 'test"}',
  });

  assert.equal(acc.buildingToolCalls.get("tc-1")?.arguments, '{"query":"test"}');

  // Tool call ends
  acc = applyEvent(acc, { type: "TOOL_CALL_END", toolCallId: "tc-1" });

  // Assistant message ends (attaches tool calls)
  acc = applyEvent(acc, { type: "TEXT_MESSAGE_END", messageId: "msg-2" });

  assert.equal(acc.messages.length, 1);
  const msg = acc.messages[0];
  assert.equal(msg.role, "assistant");
  assert.equal(msg.toolCalls?.length, 1);
  assert.equal(msg.toolCalls?.[0].function.name, "search_web");
  assert.equal(msg.toolCalls?.[0].function.arguments, '{"query":"test"}');

  // Tool call result
  acc = applyEvent(acc, {
    type: "TOOL_CALL_RESULT",
    toolCallId: "tc-1",
    messageId: "msg-3",
    role: "tool",
    content: '[{"title":"Result"}]',
  });

  assert.equal(acc.messages.length, 2);
  assert.equal(acc.messages[1].role, "tool");
  assert.equal(acc.messages[1].toolCallId, "tc-1");
  assert.equal(acc.messages[1].content, '[{"title":"Result"}]');
});

test("RUN_ERROR records error messages", () => {
  let acc = createMessageAccumulator();

  acc = applyEvent(acc, {
    type: "RUN_ERROR",
    message: "Model API key invalid",
    threadId: "t1",
    runId: "r1",
  });

  assert.equal(acc.errors.length, 1);
  assert.ok(acc.errors[0].includes("API key"));
  assert.equal(acc.activeRunId, null);
});

test("RUN_FINISHED flushes remaining building state", () => {
  let acc = createMessageAccumulator();

  acc = applyEvent(acc, {
    type: "TEXT_MESSAGE_START",
    messageId: "unfinished",
    role: "assistant",
  });
  acc = applyEvent(acc, {
    type: "TEXT_MESSAGE_CONTENT",
    messageId: "unfinished",
    delta: "Partial response",
  });

  // Run finishes without TEXT_MESSAGE_END
  acc = applyEvent(acc, {
    type: "RUN_FINISHED",
    threadId: "t1",
    runId: "r1",
  });

  assert.equal(acc.messages.length, 1);
  assert.equal(acc.messages[0].content, "Partial response");
  assert.equal(acc.activeRunId, null);
  assert.equal(acc.buildingMessages.size, 0);
});

test("MESSAGES_SNAPSHOT replaces all messages", () => {
  let acc = createMessageAccumulator();
  acc.messages = [
    { id: "old-1", role: "user", content: "Old" },
  ];

  acc = applyEvent(acc, {
    type: "MESSAGES_SNAPSHOT",
    messages: [
      { id: "new-1", role: "user", content: "New 1" },
      { id: "new-2", role: "assistant", content: "New 2" },
    ],
  });

  assert.equal(acc.messages.length, 2);
  assert.equal(acc.messages[0].content, "New 1");
  assert.equal(acc.messages[1].content, "New 2");
});

test("immutability: original accumulator is never mutated", () => {
  const acc = createMessageAccumulator();

  const next1 = applyEvent(acc, {
    type: "TEXT_MESSAGE_START",
    messageId: "m1",
    role: "assistant",
  });

  // Original should be unchanged
  assert.equal(acc.buildingMessages.size, 0);
  assert.equal(next1.buildingMessages.size, 1);

  const next2 = applyEvent(next1, {
    type: "TEXT_MESSAGE_CONTENT",
    messageId: "m1",
    delta: "Hi",
  });

  // next1 should be unchanged
  assert.equal(next1.buildingMessages.get("m1")?.content, "");
  assert.equal(next2.buildingMessages.get("m1")?.content, "Hi");
});

test("full conversation replay: user → assistant with tool → result → assistant follow-up", () => {
  let acc = createMessageAccumulator();

  // Seed with user message via RUN_STARTED
  acc = applyEvent(acc, {
    type: "RUN_STARTED",
    threadId: "t1",
    runId: "r1",
    input: {
      threadId: "t1",
      runId: "r1",
      messages: [{ id: "u1", role: "user", content: "Search for cats" }],
      tools: [],
      state: {},
      context: [],
      forwardedProps: {},
    },
  });

  // Assistant responds with tool call
  acc = applyEvent(acc, { type: "TEXT_MESSAGE_START", messageId: "a1", role: "assistant" });
  acc = applyEvent(acc, { type: "TEXT_MESSAGE_CONTENT", messageId: "a1", delta: "Let me search." });
  acc = applyEvent(acc, { type: "TOOL_CALL_START", toolCallId: "tc1", toolCallName: "search_web", parentMessageId: "a1" });
  acc = applyEvent(acc, { type: "TOOL_CALL_ARGS", toolCallId: "tc1", delta: '{"query":"cats"}' });
  acc = applyEvent(acc, { type: "TOOL_CALL_END", toolCallId: "tc1" });
  acc = applyEvent(acc, { type: "TEXT_MESSAGE_END", messageId: "a1" });

  // Tool result
  acc = applyEvent(acc, {
    type: "TOOL_CALL_RESULT",
    toolCallId: "tc1",
    messageId: "t1",
    role: "tool",
    content: "[Cats are great]",
  });

  // Assistant follow-up
  acc = applyEvent(acc, { type: "TEXT_MESSAGE_START", messageId: "a2", role: "assistant" });
  acc = applyEvent(acc, { type: "TEXT_MESSAGE_CONTENT", messageId: "a2", delta: "I found results!" });
  acc = applyEvent(acc, { type: "TEXT_MESSAGE_END", messageId: "a2" });

  // Run finishes
  acc = applyEvent(acc, { type: "RUN_FINISHED", threadId: "t1", runId: "r1" });

  // Verify the full conversation
  assert.equal(acc.messages.length, 4);

  assert.equal(acc.messages[0].role, "user");
  assert.equal(acc.messages[0].content, "Search for cats");

  assert.equal(acc.messages[1].role, "assistant");
  assert.equal(acc.messages[1].content, "Let me search.");
  assert.equal(acc.messages[1].toolCalls?.length, 1);

  assert.equal(acc.messages[2].role, "tool");
  assert.equal(acc.messages[2].content, "[Cats are great]");

  assert.equal(acc.messages[3].role, "assistant");
  assert.equal(acc.messages[3].content, "I found results!");
});

test("empty string deltas do not corrupt message building", () => {
  let acc = createMessageAccumulator();

  acc = applyEvent(acc, { type: "TEXT_MESSAGE_START", messageId: "m1", role: "assistant" });
  acc = applyEvent(acc, { type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: "" });
  acc = applyEvent(acc, { type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: "real content" });
  acc = applyEvent(acc, { type: "TEXT_MESSAGE_END", messageId: "m1" });

  assert.equal(acc.messages[0].content, "real content");
});

test("concurrent tool calls on the same assistant message", () => {
  let acc = createMessageAccumulator();

  acc = applyEvent(acc, { type: "TEXT_MESSAGE_START", messageId: "m1", role: "assistant" });
  acc = applyEvent(acc, { type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: "Let me check two things." });

  // First tool call
  acc = applyEvent(acc, { type: "TOOL_CALL_START", toolCallId: "tc1", toolCallName: "search_web", parentMessageId: "m1" });
  acc = applyEvent(acc, { type: "TOOL_CALL_ARGS", toolCallId: "tc1", delta: '{"q":"a"}' });
  acc = applyEvent(acc, { type: "TOOL_CALL_END", toolCallId: "tc1" });

  // Second tool call
  acc = applyEvent(acc, { type: "TOOL_CALL_START", toolCallId: "tc2", toolCallName: "search_mail", parentMessageId: "m1" });
  acc = applyEvent(acc, { type: "TOOL_CALL_ARGS", toolCallId: "tc2", delta: '{"q":"b"}' });
  acc = applyEvent(acc, { type: "TOOL_CALL_END", toolCallId: "tc2" });

  acc = applyEvent(acc, { type: "TEXT_MESSAGE_END", messageId: "m1" });

  assert.equal(acc.messages[0].toolCalls?.length, 2);
  assert.equal(acc.messages[0].toolCalls?.[0].function.name, "search_web");
  assert.equal(acc.messages[0].toolCalls?.[1].function.name, "search_mail");
});