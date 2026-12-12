/**
 * SSE client for the AG-UI endpoint at /api/copilotkit.
 *
 * Sends a POST with messages, reads the SSE event stream, and invokes
 * callbacks for each parsed AG-UI event. Replaces the CopilotKit SDK's
 * internal SSE transport.
 */

import type { AgUiEvent, Message } from "./ag-ui-types";
import { parseSSELines, parseSSEEvent } from "./ag-ui-parser";

// ── Types ────────────────────────────────────────────────────────────────

export interface SSERequest {
  threadId: string;
  messages: Message[];
  agentId?: string;
  tools?: unknown[];
  state?: Record<string, unknown>;
}

export interface SSECallbacks {
  onEvent: (event: AgUiEvent) => void;
  onError: (error: Error) => void;
  onComplete: () => void;
}

export interface SSEClient {
  /** Abort the current connection. */
  abort: () => void;
}

// ── Fetch-based SSE reader (web) ─────────────────────────────────────────

async function readSSEWithFetch(
  url: string,
  body: unknown,
  headers: Record<string, string>,
  callbacks: SSECallbacks,
  signal: AbortSignal,
): Promise<void> {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
      ...headers,
    },
    body: JSON.stringify(body),
    signal,
  });

  if (!response.ok) {
    let detail = `Server error (${response.status})`;
    try {
      const err = await response.json() as { error?: string };
      if (err.error) detail = err.error;
    } catch { /* use status code */ }
    throw new Error(detail);
  }

  const reader = response.body?.getReader();
  if (!reader) {
    // Fallback: read entire response as text and parse at once
    const text = await response.text();
    for (const line of parseSSELines(text)) {
      const event = parseSSEEvent(line);
      if (event) callbacks.onEvent(event);
    }
    callbacks.onComplete();
    return;
  }

  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      // Process complete SSE events (separated by double newline)
      const parts = buffer.split("\n\n");
      // The last part may be incomplete; keep it in the buffer
      buffer = parts.pop() ?? "";

      for (const part of parts) {
        for (const line of parseSSELines(part)) {
          const event = parseSSEEvent(line);
          if (event) callbacks.onEvent(event);
        }
      }
    }

    // Process any remaining data
    decoder.decode(); // flush
    if (buffer.trim()) {
      for (const line of parseSSELines(buffer)) {
        const event = parseSSEEvent(line);
        if (event) callbacks.onEvent(event);
      }
    }
  } catch (err) {
    if ((err as Error).name === "AbortError") {
      // Client-initiated abort — not an error
    } else {
      throw err;
    }
  }

  callbacks.onComplete();
}

// ── XHR-based SSE reader (React Native) ──────────────────────────────────

function readSSEWithXHR(
  url: string,
  body: unknown,
  headers: Record<string, string>,
  callbacks: SSECallbacks,
  signal: AbortSignal,
): void {
  const xhr = new XMLHttpRequest();
  let lastIndex = 0;
  let eventBuffer = "";
  let completed = false;

  xhr.open("POST", url);
  xhr.setRequestHeader("Content-Type", "application/json");
  xhr.setRequestHeader("Accept", "text/event-stream");
  for (const [key, value] of Object.entries(headers)) {
    xhr.setRequestHeader(key, value);
  }

  xhr.onprogress = () => {
    const newText = xhr.responseText.slice(lastIndex);
    lastIndex = xhr.responseText.length;

    eventBuffer += newText;
    const parts = eventBuffer.split("\n\n");
    eventBuffer = parts.pop() ?? "";

    for (const part of parts) {
      for (const line of parseSSELines(part)) {
        const event = parseSSEEvent(line);
        if (event) callbacks.onEvent(event);
      }
    }
  };

  xhr.onerror = () => {
    if (!completed) {
      completed = true;
      callbacks.onError(new Error("SSE connection failed"));
    }
  };

  xhr.onloadend = () => {
    // Process remaining buffer
    if (eventBuffer.trim()) {
      for (const line of parseSSELines(eventBuffer)) {
        const event = parseSSEEvent(line);
        if (event) callbacks.onEvent(event);
      }
    }
    if (!completed) {
      completed = true;
      callbacks.onComplete();
    }
  };

  xhr.onabort = () => {
    completed = true;
    // Abort is intentional — don't report as error
  };

  const abortHandler = () => {
    try { xhr.abort(); } catch { /* already closed */ }
  };
  signal.addEventListener("abort", abortHandler, { once: true });

  xhr.send(JSON.stringify(body));
}

// ── Public API ───────────────────────────────────────────────────────────

/**
 * Open an SSE connection to the AG-UI endpoint.
 *
 * Detects the platform and uses the appropriate transport:
 * - Web: fetch with ReadableStream
 * - React Native: XMLHttpRequest with onprogress
 *
 * Returns an SSEClient that can be used to abort the connection.
 */
export function connectSSE(
  runtimeUrl: string,
  request: SSERequest,
  headers: Record<string, string>,
  callbacks: SSECallbacks,
): SSEClient {
  const controller = new AbortController();
  const signal = controller.signal;

  const body = {
    threadId: request.threadId,
    runId: `run-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    messages: request.messages,
    agentId: request.agentId ?? "default",
    tools: request.tools ?? [],
    state: request.state ?? {},
    context: [],
    forwardedProps: {},
  };

  // Detect if ReadableStream is available (web) or fall back to XHR (native)
  if (typeof ReadableStream !== "undefined" && typeof fetch === "function") {
    readSSEWithFetch(runtimeUrl, body, headers, callbacks, signal).catch((err) => {
      if (err.name !== "AbortError") {
        callbacks.onError(err instanceof Error ? err : new Error(String(err)));
      }
    });
  } else {
    readSSEWithXHR(runtimeUrl, body, headers, callbacks, signal);
  }

  return {
    abort: () => controller.abort(),
  };
}