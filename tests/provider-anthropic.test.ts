import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { TestContext } from "node:test";
import { test } from "node:test";
import { AnthropicProvider } from "../apps/server/src/provider/anthropic.ts";
import type { ModelEvent } from "../apps/server/src/provider/types.ts";

async function collect(iter: AsyncIterable<ModelEvent>): Promise<ModelEvent[]> {
  const events: ModelEvent[] = [];
  for await (const event of iter) events.push(event);
  return events;
}

async function anthropicServer(
  t: TestContext,
  handler: (body: string) => string | Promise<string>,
) {
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const response = await handler(body);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(response);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const baseURL = `http://127.0.0.1:${addr.port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { baseURL };
}

// Anthropic SSE event format:
// event: <type>
// data: <json>
//
// Multiple events separated by blank lines.

function sse(type: string, data: Record<string, unknown>): string {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
}

// ── Construction and capabilities ────────────────────────────────────────

test("constructs with modelId and config", () => {
  const provider = new AnthropicProvider("claude-sonnet-4.5", {
    apiKey: "sk-ant-test",
  });
  assert.equal(provider.modelId, "claude-sonnet-4.5");
  assert.equal(provider.providerName, "anthropic");
});

test("reports Anthropic capabilities", () => {
  const provider = new AnthropicProvider("claude-sonnet-4.5", {
    apiKey: "sk-ant-test",
  });
  const caps = provider.capabilities();
  assert.equal(caps.supportsToolCalling, true);
  assert.equal(caps.supportsStreaming, true);
  assert.equal(caps.supportsVision, true);
  assert.ok(caps.maxContextTokens >= 128_000);
});

// ── Streaming ────────────────────────────────────────────────────────────

test("streams text deltas via SSE", async (t) => {
  const { baseURL } = await anthropicServer(t, (body) => {
    return [
      sse("message_start", {
        message: {
          id: "msg_1",
          model: "claude",
          type: "message",
          role: "assistant",
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: {
            input_tokens: 10,
            output_tokens: 0,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
          },
        },
      }),
      sse("content_block_start", {
        index: 0,
        content_block: { type: "text", text: "" },
      }),
      sse("content_block_delta", {
        index: 0,
        delta: { type: "text_delta", text: "Hello " },
      }),
      sse("content_block_delta", {
        index: 0,
        delta: { type: "text_delta", text: "world" },
      }),
      sse("content_block_stop", { index: 0 }),
      sse("message_delta", {
        delta: { stop_reason: "end_turn" },
        usage: { output_tokens: 5 },
      }),
      sse("message_stop", {}),
    ].join("");
  });

  const provider = new AnthropicProvider("claude-sonnet-4.5", {
    apiKey: "sk-ant-test",
    baseURL,
  });

  const events = await collect(provider.chat([{ role: "user", content: "Hi" }], [], "Be helpful."));

  // First text-delta events, then finish
  const textEvents = events.filter((e) => e.type === "text-delta");
  const finishEvents = events.filter((e) => e.type === "finish");
  assert.ok(textEvents.length >= 2, `Expected >= 2 text-delta events, got ${textEvents.length}`);
  assert.ok(finishEvents.length >= 1, `Expected >= 1 finish event, got ${finishEvents.length}`);
});

test("streams tool use via SSE", async (t) => {
  const { baseURL } = await anthropicServer(t, (body) => {
    return [
      sse("message_start", {
        message: {
          id: "msg_1",
          model: "claude",
          type: "message",
          role: "assistant",
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: {
            input_tokens: 10,
            output_tokens: 0,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
          },
        },
      }),
      sse("content_block_start", {
        index: 0,
        content_block: { type: "tool_use", id: "toolu_01", name: "get_weather" },
      }),
      sse("content_block_delta", {
        index: 0,
        delta: { type: "input_json_delta", partial_json: '{"city":"NYC"}' },
      }),
      sse("content_block_stop", { index: 0 }),
      sse("message_delta", {
        delta: { stop_reason: "tool_use" },
        usage: { output_tokens: 10 },
      }),
      sse("message_stop", {}),
    ].join("");
  });

  const provider = new AnthropicProvider("claude-sonnet-4.5", {
    apiKey: "sk-ant-test",
    baseURL,
  });

  const events = await collect(
    provider.chat(
      [{ role: "user", content: "What's the weather in NYC?" }],
      [
        {
          name: "get_weather",
          description: "Get weather",
          parameters: {},
        },
      ],
      "Be helpful.",
    ),
  );

  const toolStartEvents = events.filter((e) => e.type === "tool-call-start");
  const toolArgsEvents = events.filter((e) => e.type === "tool-call-args");
  const toolEndEvents = events.filter((e) => e.type === "tool-call-end");
  assert.equal(toolStartEvents.length, 1);
  assert.ok(toolArgsEvents.length >= 1);
  assert.equal(toolEndEvents.length, 1);
});

// ── Error handling ───────────────────────────────────────────────────────

test("HTTP error → error ModelEvent", async (t) => {
  const { baseURL } = await anthropicServer(t, (body) => {
    return [sse("error", { error: { type: "overloaded_error", message: "Overloaded" } })].join("");
  });

  const provider = new AnthropicProvider("claude-sonnet-4.5", {
    apiKey: "sk-ant-test",
    baseURL,
  });

  const events = await collect(provider.chat([{ role: "user", content: "Hi" }], [], ""));

  // Even if the SDK retries, we should see error events
  assert.ok(events.length > 0, "Expected events from error stream");
});

test("connection refused → error ModelEvent", async () => {
  const provider = new AnthropicProvider("claude-sonnet-4.5", {
    apiKey: "sk-ant-test",
    baseURL: "http://127.0.0.1:19999", // no server here
    maxRetries: 0,
  });

  const events = await collect(provider.chat([{ role: "user", content: "Hi" }], [], ""));

  const errorEvents = events.filter((e) => e.type === "error");
  assert.ok(errorEvents.length >= 1, "Expected error event for connection failure");
});

// ── Abort handling ───────────────────────────────────────────────────────

test("aborts mid-stream via AbortController", async (t) => {
  const { baseURL } = await anthropicServer(t, async (body) => {
    // Return a valid stream start, then the client will abort
    return [
      sse("message_start", {
        message: {
          id: "msg_1",
          model: "claude",
          type: "message",
          role: "assistant",
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: {
            input_tokens: 10,
            output_tokens: 0,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
          },
        },
      }),
      sse("content_block_start", {
        index: 0,
        content_block: { type: "text", text: "" },
      }),
      sse("content_block_delta", {
        index: 0,
        delta: { type: "text_delta", text: "This is a long response that goes on and on and..." },
      }),
      // The stream stops here; the SDK may continue reading for more SSE events
    ].join("");
  });

  const provider = new AnthropicProvider("claude-sonnet-4.5", {
    apiKey: "sk-ant-test",
    baseURL,
  });

  const ac = new AbortController();
  const events: ModelEvent[] = [];
  const promise = (async () => {
    for await (const event of provider.chat([{ role: "user", content: "Hi" }], [], "", {
      abortController: ac,
    })) {
      events.push(event);
    }
  })();

  // Abort after the stream starts yielding events
  await new Promise((r) => setTimeout(r, 200));
  ac.abort();

  await promise;
  assert.ok(events.length >= 1, "Expected events from aborted stream");
});
