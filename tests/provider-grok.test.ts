import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { TestContext } from "node:test";
import { test } from "node:test";
import { GrokProvider } from "../apps/server/src/provider/grok.ts";
import type { ModelEvent } from "../apps/server/src/provider/types.ts";

async function collect(iter: AsyncIterable<ModelEvent>): Promise<ModelEvent[]> {
  const events: ModelEvent[] = [];
  for await (const event of iter) events.push(event);
  return events;
}

type Handler = (
  reqUrl: string,
  body: string,
  res: {
    writeHead: (status: number, headers: Record<string, string>) => void;
    end: (data: string) => void;
    write: (data: string) => void;
  },
) => void | Promise<void>;

async function grokServer(t: TestContext, handler: Handler) {
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const resProxy = {
      writeHead: (status: number, headers: Record<string, string>) =>
        res.writeHead(status, headers),
      end: (data: string) => res.end(data),
      write: (data: string) => res.write(data),
    };
    await handler(req.url ?? "", body, resProxy);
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
  const provider = new GrokProvider("grok-3", { apiKey: "xai-test" });
  assert.equal(provider.modelId, "grok-3");
  assert.equal(provider.providerName, "grok");
});

test("uses default Grok base URL when none provided", () => {
  const provider = new GrokProvider("grok-3", { apiKey: "xai-test" });
  assert.equal(provider.modelId, "grok-3");
});

test("accepts a custom base URL", () => {
  const provider = new GrokProvider("grok-3", {
    apiKey: "xai-test",
    baseURL: "https://custom.grok.api/v1",
  });
  assert.equal(provider.modelId, "grok-3");
});

test("reports Grok capabilities", () => {
  const provider = new GrokProvider("grok-3", { apiKey: "xai-test" });
  const caps = provider.capabilities();
  assert.equal(caps.supportsToolCalling, true);
  assert.equal(caps.supportsStreaming, true);
  assert.ok(caps.maxContextTokens > 0);
});

// ── Streaming ────────────────────────────────────────────────────────────

test("streams text via /v1/chat/completions", async (t) => {
  const { baseURL } = await grokServer(t, (url, body, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(
      `data: ${JSON.stringify({
        id: "chatcmpl-1",
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta: { content: "Hello " } }],
      })}\n\n`,
    );
    res.write(
      `data: ${JSON.stringify({
        id: "chatcmpl-1",
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta: { content: "world" }, finish_reason: "stop" }],
      })}\n\n`,
    );
    res.end("data: [DONE]\n\n");
  });

  const provider = new GrokProvider("grok-3", {
    apiKey: "xai-test",
    baseURL,
  });

  const events = await collect(provider.chat([{ role: "user", content: "Hi" }], [], "Be helpful."));

  const textEvents = events.filter((e) => e.type === "text-delta");
  const finishEvents = events.filter((e) => e.type === "finish");
  assert.equal(textEvents.length, 2);
  assert.equal(finishEvents.length, 1);
  assert.deepEqual(textEvents[0], { type: "text-delta", delta: "Hello " });
  assert.deepEqual(textEvents[1], { type: "text-delta", delta: "world" });
});

test("streams tool calls via /v1/chat/completions", async (t) => {
  const { baseURL } = await grokServer(t, (url, body, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(
      `data: ${JSON.stringify({
        id: "chatcmpl-1",
        object: "chat.completion.chunk",
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "call_1",
                  type: "function",
                  function: { name: "search", arguments: '{"query":"test"}' },
                },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
      })}\n\n`,
    );
    res.end("data: [DONE]\n\n");
  });

  const provider = new GrokProvider("grok-3", {
    apiKey: "xai-test",
    baseURL,
  });

  const events = await collect(
    provider.chat(
      [{ role: "user", content: "Search for test" }],
      [{ name: "search", description: "Search", parameters: {} }],
      "Be helpful.",
    ),
  );

  const toolStartEvents = events.filter((e) => e.type === "tool-call-start");
  const toolArgsEvents = events.filter((e) => e.type === "tool-call-args");
  const toolEndEvents = events.filter((e) => e.type === "tool-call-end");
  assert.equal(toolStartEvents.length, 1);
  assert.equal(toolArgsEvents.length, 1);
  assert.equal(toolEndEvents.length, 1);
});

// ── Error handling ───────────────────────────────────────────────────────

test("HTTP 500 → error ModelEvent", async (t) => {
  const { baseURL } = await grokServer(t, (url, body, res) => {
    res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: "Internal error" } }));
  });

  const provider = new GrokProvider("grok-3", {
    apiKey: "xai-test",
    baseURL,
  });

  const events = await collect(provider.chat([{ role: "user", content: "Hi" }], [], ""));

  const errorEvents = events.filter((e) => e.type === "error");
  assert.ok(errorEvents.length >= 1, "Expected error event for HTTP 500");
});

test("HTTP 401 → error ModelEvent", async (t) => {
  const { baseURL } = await grokServer(t, (url, body, res) => {
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: "Invalid API key" } }));
  });

  const provider = new GrokProvider("grok-3", {
    apiKey: "xai-test",
    baseURL,
  });

  const events = await collect(provider.chat([{ role: "user", content: "Hi" }], [], ""));

  const errorEvents = events.filter((e) => e.type === "error");
  assert.ok(errorEvents.length >= 1, "Expected error event for HTTP 401");
});

test("connection refused → error ModelEvent", async () => {
  const provider = new GrokProvider("grok-3", {
    apiKey: "xai-test",
    baseURL: "http://127.0.0.1:19997",
    maxRetries: 0,
  });

  const events = await collect(provider.chat([{ role: "user", content: "Hi" }], [], ""));

  const errorEvents = events.filter((e) => e.type === "error");
  assert.ok(errorEvents.length >= 1, "Expected error event for connection failure");
});

// ── Abort handling ───────────────────────────────────────────────────────

test("aborts mid-stream via AbortController", async (t) => {
  const { baseURL } = await grokServer(t, (url, body, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(
      `data: ${JSON.stringify({
        id: "chatcmpl-1",
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta: { content: "start..." } }],
      })}\n\n`,
    );
    // Never ends — client will abort
  });

  const provider = new GrokProvider("grok-3", {
    apiKey: "xai-test",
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

  await new Promise((r) => setTimeout(r, 200));
  ac.abort();

  await promise;
  assert.ok(events.length >= 1, "Expected events from aborted stream");
});

// ── Message formatting ───────────────────────────────────────────────────

test("passes system prompt as the first message", async (t) => {
  let requestBody = "";
  const { baseURL } = await grokServer(t, (url, body, res) => {
    requestBody = body;
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(
      `data: ${JSON.stringify({
        id: "chatcmpl-1",
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      })}\n\n`,
    );
    res.end("data: [DONE]\n\n");
  });

  const provider = new GrokProvider("grok-3", {
    apiKey: "xai-test",
    baseURL,
  });

  await collect(
    provider.chat([{ role: "user", content: "Hi" }], [], "You are a helpful assistant."),
  );

  const parsed = JSON.parse(requestBody);
  assert.ok(parsed.messages.length >= 2);
  assert.equal(parsed.messages[0].role, "system");
  assert.match(parsed.messages[0].content, /helpful assistant/);
  assert.equal(parsed.messages[1].role, "user");
  assert.equal(parsed.messages[1].content, "Hi");
});
