import { randomUUID } from "node:crypto";
import type { BaseEvent, RunAgentInput } from "@ag-ui/core";
import type { Context, HonoRequest } from "hono";
import { runError, runStarted } from "./events.ts";
import type { AgentRegistry } from "./registry.ts";
import type { ThreadManager } from "./thread-manager.ts";

/**
 * Configuration for the SSE handler.
 */
export interface SSEHandlerConfig {
  registry: AgentRegistry;
  threadManager?: ThreadManager;
  /** Default agent to use when the request doesn't specify one. */
  defaultAgentId?: string;
}

/**
 * Read the request body as JSON, returning undefined on any failure.
 * The handler must not crash on a malformed body.
 */
async function readJsonBody(req: HonoRequest): Promise<Record<string, unknown> | undefined> {
  try {
    const body = await req.json();
    return body && typeof body === "object" ? (body as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Validate and normalise a RunAgentInput from a raw request body.
 * Returns the parsed input or a string error message.
 */
function parseRunInput(body: Record<string, unknown>): RunAgentInput | string {
  const threadId = body.threadId;
  const runId = body.runId;

  if (typeof threadId !== "string" || !threadId.trim()) {
    return "Missing or invalid threadId";
  }

  return {
    threadId: threadId.trim(),
    runId: typeof runId === "string" && runId.trim() ? runId.trim() : randomUUID(),
    messages: Array.isArray(body.messages) ? (body.messages as RunAgentInput["messages"]) : [],
    tools: Array.isArray(body.tools) ? (body.tools as RunAgentInput["tools"]) : [],
    state: (body.state as RunAgentInput["state"]) ?? {},
    context: Array.isArray(body.context) ? (body.context as RunAgentInput["context"]) : [],
    forwardedProps: (body.forwardedProps as RunAgentInput["forwardedProps"]) ?? {},
  };
}

/**
 * Write an SSE-formatted event line to the response stream.
 */
function writeSSE(
  stream: {
    write: (chunk: Uint8Array) => void;
  },
  event: BaseEvent,
): void {
  const data = JSON.stringify(event);
  const line = `event: ${event.type}\ndata: ${data}\n\n`;
  stream.write(new TextEncoder().encode(line));
}

/**
 * Create a Hono-compatible handler for the AG-UI SSE endpoint.
 *
 * This handler replaces `createCopilotHonoHandler` from CopilotKit.
 * It receives POST requests, resolves the target agent, runs it, and
 * streams AG-UI events back to the client via SSE.
 *
 * The handler maps Observable<BaseEvent> events to SSE without an
 * intermediate protocol translation — since ModelEvent already maps
 * to AG-UI semantics, the orchestrator (slice 3) will wire provider
 * events directly into this handler's output.
 */
export function createSSEHandler(config: SSEHandlerConfig) {
  const defaultAgentId = config.defaultAgentId ?? "default";

  return async (c: Context): Promise<Response> => {
    const request = c.req;
    const body = await readJsonBody(request);
    if (!body) {
      return c.json({ error: "Invalid request body" }, 400);
    }

    const inputOrError = parseRunInput(body);
    if (typeof inputOrError === "string") {
      return c.json({ error: inputOrError }, 400);
    }
    const input = inputOrError;

    const owner = c.get("owner") as string | undefined;

    // ── Replay mode: stream stored events without starting a new agent run ──
    // Triggered when body.replay is true and a valid threadId is provided.
    // Replays the thread's historical AG-UI events so reconnecting clients
    // can recover the full transcript without triggering a new model call.
    if (body.replay === true && config.threadManager && owner) {
      const events = await config.threadManager.getEvents(owner, input.threadId);
      // Ensure the thread exists; create it if this is the first touch.
      await config.threadManager.getOrCreate(owner, input.threadId, defaultAgentId);

      let streamController!: ReadableStreamDefaultController<Uint8Array>;
      const stream = new ReadableStream({
        start(controller) {
          streamController = controller;
        },
      });

      c.header("Content-Type", "text/event-stream");
      c.header("Cache-Control", "no-cache");
      c.header("Connection", "keep-alive");
      c.header("X-Accel-Buffering", "no");

      void (async () => {
        try {
          for (const event of events) {
            writeSSE({ write: (c) => streamController.enqueue(c) }, event as unknown as BaseEvent);
          }
          streamController.close();
        } catch (err) {
          try {
            writeSSE(
              { write: (c) => streamController.enqueue(c) },
              runError("Replay stream failed", input.threadId, input.runId),
            );
          } catch {
            /* stream already closed */
          }
          streamController.close();
        }
      })();

      return new Response(stream, { headers: c.res.headers, status: 200 });
    }

    // ── Normal (non-replay) agent run ──────────────────────────────────────

    // Resolve the target agent.
    const agentId =
      (typeof body.agentId === "string" && body.agentId.trim()) ||
      (typeof input.forwardedProps?.agentId === "string" &&
        (input.forwardedProps.agentId as string).trim()) ||
      defaultAgentId;

    const agent = config.registry.resolve(agentId);
    if (!agent) {
      return c.json({ error: `Agent "${agentId}" not found` }, 404);
    }

    // Ensure thread exists in the durable store
    if (config.threadManager && owner) {
      await config.threadManager.getOrCreate(owner, input.threadId, agentId);
    }

    // Set up SSE response
    let streamController!: ReadableStreamDefaultController<Uint8Array>;

    const stream = new ReadableStream({
      start(controller) {
        streamController = controller;
      },
    });

    // Write headers and start the response immediately
    c.header("Content-Type", "text/event-stream");
    c.header("Cache-Control", "no-cache");
    c.header("Connection", "keep-alive");
    c.header("X-Accel-Buffering", "no");

    // Emit RUN_STARTED as the first event
    const runId = input.runId ?? randomUUID();
    const threadId = input.threadId;

    // Start the agent run in the background; errors are caught inside the
    // IIFE and written to the SSE stream before the controller closes.
    void (async () => {
      try {
        // Run the agent and subscribe to its event stream.
        // Events are collected and batch-persisted after the agent completes
        // to avoid concurrent-write races on the event journal.
        const agentStream = agent.run(input);
        const runEvents: Array<Record<string, unknown>> = [];

        // Emit RUN_STARTED and collect it for batch persistence
        const startedEvent = runStarted(threadId, runId, input);
        runEvents.push(startedEvent as unknown as Record<string, unknown>);
        writeSSE({ write: (c) => streamController.enqueue(c) }, startedEvent);

        await new Promise<void>((resolve, reject) => {
          const subscription = agentStream.subscribe({
            next: (event: BaseEvent) => {
              try {
                runEvents.push(event as unknown as Record<string, unknown>);
                writeSSE({ write: (c) => streamController.enqueue(c) }, event);
              } catch (err) {
                // If the stream is already closed, stop the subscription
                reject(err as Error);
              }
            },
            error: async (err: unknown) => {
              const message = err instanceof Error ? err.message : "Agent run failed";
              try {
                const errorEvent = runError(message, threadId, runId);
                runEvents.push(errorEvent as unknown as Record<string, unknown>);
                writeSSE({ write: (c) => streamController.enqueue(c) }, errorEvent);
              } catch {
                // Stream already closed
              }
              // Persist collected events before closing
              try {
                if (config.threadManager && owner && runEvents.length > 0) {
                  await config.threadManager.appendEvents(owner, threadId, runEvents);
                }
              } catch {
                /* persistence failure is non-fatal */
              }
              streamController.close();
              resolve();
            },
            complete: async () => {
              // Batch-persist all events before closing the stream
              try {
                if (config.threadManager && owner && runEvents.length > 0) {
                  await config.threadManager.appendEvents(owner, threadId, runEvents);
                }
              } catch {
                /* persistence failure is non-fatal */
              }
              streamController.close();
              resolve();
            },
          });

          // Handle client disconnect
          const abortHandler = () => {
            // Persist partial events on disconnect
            if (config.threadManager && owner && runEvents.length > 0) {
              config.threadManager.appendEvents(owner, threadId, runEvents).catch(() => {});
            }
            subscription.unsubscribe();
            resolve();
          };
          c.req.raw.signal.addEventListener("abort", abortHandler, { once: true });
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : "Handler error";
        try {
          writeSSE(
            { write: (c) => streamController.enqueue(c) },
            runError(message, threadId, runId),
          );
        } catch {
          // Stream already closed
        }
        streamController.close();
      }
    })();

    // Don't await the run — return the stream immediately
    return new Response(stream, {
      headers: c.res.headers,
      status: 200,
    });
  };
}
