import assert from "node:assert/strict";
import { test } from "node:test";
import {
  anthropicToModelEvents,
  googleToModelEvents,
  openAIChatCompletionsToModelEvents,
  openAIResponsesToModelEvents,
} from "../apps/server/src/provider/stream.ts";
import type { ModelEvent } from "../apps/server/src/provider/types.ts";

/** Collect all events from an async iterable into an array. */
async function collect(iter: AsyncIterable<ModelEvent>): Promise<ModelEvent[]> {
  const events: ModelEvent[] = [];
  for await (const event of iter) events.push(event);
  return events;
}

/** Create a mock async iterable from an array of events. */
async function* fromArray<T>(items: T[]): AsyncIterable<T> {
  for (const item of items) yield item;
}

// ── OpenAI Responses API ─────────────────────────────────────────────────

test("OpenAI Responses: text delta → text-delta events", async () => {
  const events = await collect(
    openAIResponsesToModelEvents(
      fromArray([
        { type: "response.created" },
        { type: "response.output_text.delta", delta: "Hello " },
        { type: "response.output_text.delta", delta: "world" },
        { type: "response.completed" },
      ]),
    ),
  );
  assert.equal(events.length, 3);
  assert.deepEqual(events[0], { type: "text-delta", delta: "Hello " });
  assert.deepEqual(events[1], { type: "text-delta", delta: "world" });
  assert.deepEqual(events[2], { type: "finish", finishReason: "stop" });
});

test("OpenAI Responses: tool calls → tool-call-* events", async () => {
  const events = await collect(
    openAIResponsesToModelEvents(
      fromArray([
        { type: "response.created" },
        {
          type: "response.output_item.added",
          item: { type: "function_call", id: "call_1", name: "search" },
        },
        {
          type: "response.function_call_arguments.delta",
          item_id: "call_1",
          delta: '{"query":"test"}',
        },
        {
          type: "response.output_item.done",
          item: { type: "function_call", id: "call_1", status: "completed" },
        },
        { type: "response.completed" },
      ]),
    ),
  );
  assert.equal(events.length, 4);
  assert.deepEqual(events[0], { type: "tool-call-start", id: "call_1", name: "search" });
  assert.deepEqual(events[1], { type: "tool-call-args", id: "call_1", delta: '{"query":"test"}' });
  assert.deepEqual(events[2], { type: "tool-call-end", id: "call_1" });
  assert.deepEqual(events[3], { type: "finish", finishReason: "tool_calls" });
});

test("OpenAI Responses: error event → error ModelEvent", async () => {
  const events = await collect(
    openAIResponsesToModelEvents(
      fromArray([{ type: "response.created" }, { type: "error", message: "Server overloaded" }]),
    ),
  );
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], { type: "error", message: "Server overloaded" });
});

test("OpenAI Responses: catches thrown errors in stream iteration", async () => {
  async function* throwingStream() {
    yield { type: "response.created" };
    throw new Error("Connection reset");
  }
  const events = await collect(openAIResponsesToModelEvents(throwingStream()));
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], { type: "error", message: "Connection reset" });
});

// ── OpenAI Chat Completions ──────────────────────────────────────────────

test("OpenAI Chat Completions: text content → text-delta events", async () => {
  const events = await collect(
    openAIChatCompletionsToModelEvents(
      fromArray([
        {
          choices: [{ index: 0, delta: { content: "Hi " } }],
        },
        {
          choices: [{ index: 0, delta: { content: "there" } }],
        },
        {
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        },
      ]),
    ),
  );
  assert.equal(events.length, 3);
  assert.deepEqual(events[0], { type: "text-delta", delta: "Hi " });
  assert.deepEqual(events[1], { type: "text-delta", delta: "there" });
  assert.deepEqual(events[2], { type: "finish", finishReason: "stop" });
});

test("OpenAI Chat Completions: tool calls → tool-call-* events", async () => {
  const events = await collect(
    openAIChatCompletionsToModelEvents(
      fromArray([
        {
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_abc",
                    type: "function",
                    function: { name: "get_weather", arguments: "" },
                  },
                ],
              },
            },
          ],
        },
        {
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    function: { arguments: '{"city":"NYC"}' },
                  },
                ],
              },
            },
          ],
        },
        {
          choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
        },
      ]),
    ),
  );
  assert.equal(events.length, 4);
  assert.deepEqual(events[0], {
    type: "tool-call-start",
    id: "call_abc",
    name: "get_weather",
  });
  assert.deepEqual(events[1], {
    type: "tool-call-args",
    id: "call_abc",
    delta: '{"city":"NYC"}',
  });
  assert.deepEqual(events[2], { type: "tool-call-end", id: "call_abc" });
  assert.deepEqual(events[3], { type: "finish", finishReason: "tool_calls" });
});

test("OpenAI Chat Completions: finish_reason=length → length finish", async () => {
  const events = await collect(
    openAIChatCompletionsToModelEvents(
      fromArray([
        {
          choices: [{ index: 0, delta: { content: "..." }, finish_reason: "length" }],
        },
      ]),
    ),
  );
  assert.equal(events.length, 2);
  assert.deepEqual(events[1], { type: "finish", finishReason: "length" });
});

// ── Anthropic ────────────────────────────────────────────────────────────

test("Anthropic: text delta → text-delta events", async () => {
  const events = await collect(
    anthropicToModelEvents(
      fromArray([
        { type: "message_start" },
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "Hello " },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "world" },
        },
        { type: "content_block_stop", index: 0 },
        {
          type: "message_delta",
          delta: { stop_reason: "end_turn" },
        },
        { type: "message_stop" },
      ]),
    ),
  );
  assert.equal(events.length, 3);
  assert.deepEqual(events[0], { type: "text-delta", delta: "Hello " });
  assert.deepEqual(events[1], { type: "text-delta", delta: "world" });
  assert.deepEqual(events[2], { type: "finish", finishReason: "stop" });
});

test("Anthropic: tool use → tool-call-* events", async () => {
  const events = await collect(
    anthropicToModelEvents(
      fromArray([
        { type: "message_start" },
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "tool_use", id: "toolu_01", name: "search" },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json: '{"query":' },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json: '"test"}' },
        },
        { type: "content_block_stop", index: 0 },
        {
          type: "message_delta",
          delta: { stop_reason: "tool_use" },
        },
        { type: "message_stop" },
      ]),
    ),
  );
  assert.equal(events.length, 5);
  assert.deepEqual(events[0], {
    type: "tool-call-start",
    id: "toolu_01",
    name: "search",
  });
  assert.deepEqual(events[1], {
    type: "tool-call-args",
    id: "toolu_01",
    delta: '{"query":',
  });
  assert.deepEqual(events[2], {
    type: "tool-call-args",
    id: "toolu_01",
    delta: '"test"}',
  });
  assert.deepEqual(events[3], { type: "tool-call-end", id: "toolu_01" });
  assert.deepEqual(events[4], { type: "finish", finishReason: "tool_calls" });
});

test("Anthropic: stop_reason=max_tokens → length finish", async () => {
  const events = await collect(
    anthropicToModelEvents(
      fromArray([
        { type: "message_start" },
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "x" },
        },
        { type: "content_block_stop", index: 0 },
        {
          type: "message_delta",
          delta: { stop_reason: "max_tokens" },
        },
      ]),
    ),
  );
  assert.equal(events.length, 2);
  assert.deepEqual(events[1], { type: "finish", finishReason: "length" });
});

test("Anthropic: error event → error ModelEvent", async () => {
  const events = await collect(
    anthropicToModelEvents(
      fromArray([
        {
          type: "error",
          error: { message: "Overloaded" },
        },
      ]),
    ),
  );
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], { type: "error", message: "Overloaded" });
});

// ── Google Gemini ────────────────────────────────────────────────────────

test("Google Gemini: text part → text-delta events", async () => {
  const events = await collect(
    googleToModelEvents(
      fromArray([
        {
          candidates: [
            {
              content: { parts: [{ text: "Hello " }, { text: "world" }] },
              finishReason: "STOP",
            },
          ],
        },
      ]),
    ),
  );
  assert.equal(events.length, 3);
  assert.deepEqual(events[0], { type: "text-delta", delta: "Hello " });
  assert.deepEqual(events[1], { type: "text-delta", delta: "world" });
  assert.deepEqual(events[2], { type: "finish", finishReason: "stop" });
});

test("Google Gemini: function call part → atomic tool-call events", async () => {
  const events = await collect(
    googleToModelEvents(
      fromArray([
        {
          candidates: [
            {
              content: {
                parts: [
                  {
                    functionCall: {
                      id: "fc_1",
                      name: "get_weather",
                      args: { city: "NYC" },
                    },
                  },
                ],
              },
              finishReason: "STOP",
            },
          ],
        },
      ]),
    ),
  );
  assert.equal(events.length, 4);
  assert.deepEqual(events[0], { type: "tool-call-start", id: "fc_1", name: "get_weather" });
  assert.deepEqual(events[1], {
    type: "tool-call-args",
    id: "fc_1",
    delta: '{"city":"NYC"}',
  });
  assert.deepEqual(events[2], { type: "tool-call-end", id: "fc_1" });
  assert.deepEqual(events[3], { type: "finish", finishReason: "stop" });
});

test("Google Gemini: finishReason=MAX_TOKENS → length", async () => {
  const events = await collect(
    googleToModelEvents(
      fromArray([
        {
          candidates: [{ content: { parts: [{ text: "partial" }] }, finishReason: "MAX_TOKENS" }],
        },
      ]),
    ),
  );
  assert.equal(events.length, 2);
  assert.deepEqual(events[1], { type: "finish", finishReason: "length" });
});

test("Google Gemini: finishReason=SAFETY → error", async () => {
  const events = await collect(
    googleToModelEvents(
      fromArray([
        {
          candidates: [{ content: { parts: [] }, finishReason: "SAFETY" }],
        },
      ]),
    ),
  );
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], { type: "finish", finishReason: "error" });
});

test("Google Gemini: empty candidates are skipped", async () => {
  const events = await collect(
    googleToModelEvents(
      fromArray([
        { candidates: [] },
        {
          candidates: [{ content: { parts: [{ text: "output" }] } }],
        },
      ]),
    ),
  );
  // Only the text-delta from the second chunk; no finish since no finishReason
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], { type: "text-delta", delta: "output" });
});

test("Google Gemini: catches thrown errors in stream iteration", async () => {
  async function* throwingStream() {
    yield {
      candidates: [{ content: { parts: [{ text: "before" }] } }],
    };
    throw new Error("Network error");
  }
  const events = await collect(googleToModelEvents(throwingStream()));
  assert.equal(events.length, 2);
  assert.deepEqual(events[0], { type: "text-delta", delta: "before" });
  assert.deepEqual(events[1], { type: "error", message: "Network error" });
});
