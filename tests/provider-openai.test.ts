import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { TestContext } from "node:test";
import { test } from "node:test";
import { OpenAIProvider } from "../apps/server/src/provider/openai.ts";
import type { ModelEvent } from "../apps/server/src/provider/types.ts";

/** Collect all events from an async iterable. */
async function collect(iter: AsyncIterable<ModelEvent>): Promise<ModelEvent[]> {
  const events: ModelEvent[] = [];
  for await (const event of iter) events.push(event);
  return events;
}

/** Start a server that serves the OpenAI Responses SSE protocol. */
async function responsesServer(
  t: TestContext,
  handler: (req: IncomingMessage, res: ServerResponse, body: string) => void | Promise<void>,
) {
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    await handler(req, res, body);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const baseURL = `http://127.0.0.1:${addr.port}/v1`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { baseURL };
}

// ── Construction and capabilities ────────────────────────────────────────

test("constructs with modelId and config", () => {
  const provider = new OpenAIProvider("gpt-5", { apiKey: "sk-test" });
  assert.equal(provider.modelId, "gpt-5");
  assert.equal(provider.providerName, "openai");
});

test("reports OpenAI capabilities", () => {
  const provider = new OpenAIProvider("gpt-5", { apiKey: "sk-test" });
  const caps = provider.capabilities();
  assert.equal(caps.supportsToolCalling, true);
  assert.equal(caps.supportsStreaming, true);
  assert.equal(caps.supportsVision, true);
  assert.ok(caps.maxContextTokens > 0);
});

test("uses custom baseURL", () => {
  const provider = new OpenAIProvider("gpt-5", {
    apiKey: "sk-test",
    baseURL: "https://custom.openai.com/v1",
  });
  assert.equal(provider.modelId, "gpt-5");
});

test("chatCompletions mode is configurable", () => {
  const provider = new OpenAIProvider("gpt-5", {
    apiKey: "sk-test",
    chatCompletions: true,
  });
  assert.equal(provider.modelId, "gpt-5");
});

// ── Responses API streaming ──────────────────────────────────────────────

test("Responses API: streams text deltas", async (t) => {
  const { baseURL } = await responsesServer(t, (_req, res, body) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ type: "response.created" })}\n\n`);
    res.write(
      `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Hello " })}\n\n`,
    );
    res.write(
      `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "world" })}\n\n`,
    );
    res.write(`data: ${JSON.stringify({ type: "response.completed" })}\n\n`);
    res.end("data: [DONE]\n\n");
  });

  const provider = new OpenAIProvider("gpt-5", {
    apiKey: "sk-test",
    baseURL,
  });
  const events = await collect(
    provider.chat([{ role: "user", content: "Hi" }], [], "You are helpful."),
  );

  assert.equal(events.length, 3);
  assert.deepEqual(events[0], { type: "text-delta", delta: "Hello " });
  assert.deepEqual(events[1], { type: "text-delta", delta: "world" });
  assert.deepEqual(events[2], { type: "finish", finishReason: "stop" });
});

test("Responses API: streams tool calls", async (t) => {
  const { baseURL } = await responsesServer(t, (_req, res, body) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ type: "response.created" })}\n\n`);
    res.write(
      `data: ${JSON.stringify({
        type: "response.output_item.added",
        output_index: 0,
        item: { id: "fc_1", type: "function_call", name: "search" },
      })}\n\n`,
    );
    res.write(
      `data: ${JSON.stringify({
        type: "response.function_call_arguments.delta",
        item_id: "fc_1",
        delta: '{"query":"test"}',
      })}\n\n`,
    );
    res.write(
      `data: ${JSON.stringify({
        type: "response.output_item.done",
        output_index: 0,
        item: { id: "fc_1", type: "function_call", status: "completed" },
      })}\n\n`,
    );
    res.write(`data: ${JSON.stringify({ type: "response.completed" })}\n\n`);
    res.end("data: [DONE]\n\n");
  });

  const provider = new OpenAIProvider("gpt-5", {
    apiKey: "sk-test",
    baseURL,
  });

  const events = await collect(
    provider.chat(
      [{ role: "user", content: "Search for test" }],
      [{ name: "search", description: "Search the web", parameters: {} }],
      "You are helpful.",
    ),
  );

  assert.equal(events.length, 4);
  assert.deepEqual(events[0], { type: "tool-call-start", id: "fc_1", name: "search" });
  assert.deepEqual(events[1], {
    type: "tool-call-args",
    id: "fc_1",
    delta: '{"query":"test"}',
  });
  assert.deepEqual(events[2], { type: "tool-call-end", id: "fc_1" });
  assert.deepEqual(events[3], { type: "finish", finishReason: "tool_calls" });
});

test("Responses API: HTTP error → error ModelEvent", async (t) => {
  const { baseURL } = await responsesServer(t, (_req, res, body) => {
    res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: "Server error" } }));
  });

  const provider = new OpenAIProvider("gpt-5", {
    apiKey: "sk-test",
    baseURL,
  });

  const events = await collect(provider.chat([{ role: "user", content: "Hi" }], [], ""));

  // The OpenAI SDK raises an error which gets caught as an error event
  const errorEvents = events.filter((e) => e.type === "error");
  assert.ok(errorEvents.length >= 1, "Expected at least one error event");
});

test("Responses API: 401 → error ModelEvent", async (t) => {
  const { baseURL } = await responsesServer(t, (_req, res, body) => {
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: "Unauthorized" } }));
  });

  const provider = new OpenAIProvider("gpt-5", {
    apiKey: "sk-test",
    baseURL,
  });

  const events = await collect(provider.chat([{ role: "user", content: "Hi" }], [], ""));

  const errorEvents = events.filter((e) => e.type === "error");
  assert.ok(errorEvents.length >= 1, "Expected at least one error event");
});

// ── Abort handling ───────────────────────────────────────────────────────

test("aborts mid-stream via AbortController", async (t) => {
  const { baseURL } = await responsesServer(t, (req, res, body) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ type: "response.created" })}\n\n`);
    res.write(
      `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "start..." })}\n\n`,
    );
    // Never end — client aborts
  });

  const provider = new OpenAIProvider("gpt-5", {
    apiKey: "sk-test",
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

  // Abort after a short delay to let the stream start
  await new Promise((r) => setTimeout(r, 200));
  ac.abort();

  await promise;
  const errorEvents = events.filter((e) => e.type === "error");
  assert.ok(errorEvents.length >= 1 || events.length >= 1, "Expected events from aborted stream");
});

// ── Chat Completions fallback ────────────────────────────────────────────

test("Chat Completions: streams text via /v1/chat/completions", async (t) => {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      assert.ok(
        req.url?.includes("/chat/completions"),
        `Expected /chat/completions, got ${req.url}`,
      );
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({
          id: "chatcmpl-1",
          object: "chat.completion.chunk",
          choices: [{ index: 0, delta: { content: "Hello" } }],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          id: "chatcmpl-1",
          object: "chat.completion.chunk",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        })}\n\n`,
      );
      res.end("data: [DONE]\n\n");
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const baseURL = `http://127.0.0.1:${addr.port}/v1`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const provider = new OpenAIProvider("gpt-5", {
    apiKey: "sk-test",
    baseURL,
    chatCompletions: true,
  });

  const events = await collect(provider.chat([{ role: "user", content: "Hi" }], [], "Be helpful."));

  assert.equal(events.length, 2);
  assert.deepEqual(events[0], { type: "text-delta", delta: "Hello" });
  assert.deepEqual(events[1], { type: "finish", finishReason: "stop" });
});
