/**
 * AG-UI SSE event stream parser.
 *
 * Consumes a raw SSE text stream and yields parsed AgUiEvent objects.
 * Also provides a message accumulator that reconstructs the conversation
 * state from the event stream — this is the core logic that replaces
 * CopilotKit's internal message state management.
 */

import type { AgUiEvent, Message, ToolCall } from "./ag-ui-types";

// ── SSE Line Parser ──────────────────────────────────────────────────────

export interface SSELineEvent {
  event?: string;
  data?: string;
}

/**
 * Parse raw SSE text into structured line events.
 * Handles the standard SSE format:
 *   event: EVENT_TYPE\n
 *   data: JSON_PAYLOAD\n
 *   \n
 */
export function* parseSSELines(chunk: string): Generator<SSELineEvent> {
  const lines = chunk.split("\n");
  let current: SSELineEvent = {};

  for (const raw of lines) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;

    if (line.startsWith("event: ")) {
      current.event = line.slice(7).trim();
    } else if (line.startsWith("data: ")) {
      current.data = line.slice(6);
    } else if (line === "" || line === "\r") {
      if (current.data !== undefined) {
        yield current;
      }
      current = {};
    }
  }

  // Emit trailing partial (incremental parsing may not have a final blank line)
  if (current.data !== undefined) {
    yield current;
  }
}

/**
 * Parse a single SSE line event into an AgUiEvent or null.
 */
export function parseSSEEvent(line: SSELineEvent): AgUiEvent | null {
  if (!line.data) return null;
  try {
    const raw = JSON.parse(line.data) as Record<string, unknown>;
    const type = (line.event || raw.type) as string;
    if (!type) return null;
    return { ...raw, type } as AgUiEvent;
  } catch {
    return null;
  }
}

// ── Message Accumulator ──────────────────────────────────────────────────

export interface MessageAccumulatorState {
  messages: Message[];
  /** The runId of the active run, if one is in progress. */
  activeRunId: string | null;
  /** The threadId from the last RUN_STARTED event. */
  threadId: string | null;
  /** Text messages being built (keyed by messageId). */
  buildingMessages: Map<string, { role: string; content: string }>;
  /** Tool calls being built (keyed by toolCallId). */
  buildingToolCalls: Map<string, { name: string; arguments: string; parentMessageId?: string }>;
  /** Accumulated errors from the SSE stream. */
  errors: string[];
}

export function createMessageAccumulator(): MessageAccumulatorState {
  return {
    messages: [],
    activeRunId: null,
    threadId: null,
    buildingMessages: new Map(),
    buildingToolCalls: new Map(),
    errors: [],
  };
}

/**
 * Apply a single AG-UI event to the message accumulator.
 * Returns a new state (immutable update).
 * This replaces CopilotKit's internal event→message mapping.
 */
export function applyEvent(
  state: MessageAccumulatorState,
  event: AgUiEvent,
): MessageAccumulatorState {
  const next = cloneState(state);

  switch (event.type) {
    case "RUN_STARTED": {
      next.activeRunId = event.runId;
      next.threadId = event.threadId;
      next.buildingMessages = new Map();
      next.buildingToolCalls = new Map();
      // Seed messages from the run input if available
      if (event.input?.messages?.length) {
        next.messages = event.input.messages.map((m) => ({ ...m }));
      }
      break;
    }

    case "MESSAGES_SNAPSHOT": {
      next.messages = event.messages.map((m) => ({ ...m }));
      next.buildingMessages = new Map();
      next.buildingToolCalls = new Map();
      break;
    }

    case "TEXT_MESSAGE_START": {
      next.buildingMessages.set(event.messageId, { role: event.role, content: "" });
      break;
    }

    case "TEXT_MESSAGE_CONTENT": {
      const building = next.buildingMessages.get(event.messageId);
      if (building) {
        next.buildingMessages = new Map(next.buildingMessages);
        next.buildingMessages.set(event.messageId, {
          ...building,
          content: building.content + event.delta,
        });
      }
      break;
    }

    case "TEXT_MESSAGE_END": {
      const building = next.buildingMessages.get(event.messageId);
      if (building) {
        next.buildingMessages = new Map(next.buildingMessages);
        next.buildingMessages.delete(event.messageId);
        // Collect tool calls attached to this message
        const toolCalls: ToolCall[] = [];
        for (const [tcId, tc] of next.buildingToolCalls) {
          if (tc.parentMessageId === event.messageId) {
            toolCalls.push({
              id: tcId,
              type: "function" as const,
              function: { name: tc.name, arguments: tc.arguments },
            });
          }
        }
        // Remove consumed tool calls
        const remaining = new Map(next.buildingToolCalls);
        for (const tcId of toolCalls.map((tc) => tc.id)) remaining.delete(tcId);
        next.buildingToolCalls = remaining;

        next.messages = [
          ...next.messages,
          {
            id: event.messageId,
            role: building.role as Message["role"],
            content: building.content,
            ...(toolCalls.length ? { toolCalls } : {}),
          },
        ];
      }
      break;
    }

    case "TOOL_CALL_START": {
      next.buildingToolCalls = new Map(next.buildingToolCalls);
      next.buildingToolCalls.set(event.toolCallId, {
        name: event.toolCallName,
        arguments: "",
        parentMessageId: event.parentMessageId,
      });
      break;
    }

    case "TOOL_CALL_ARGS": {
      const building = next.buildingToolCalls.get(event.toolCallId);
      if (building) {
        next.buildingToolCalls = new Map(next.buildingToolCalls);
        next.buildingToolCalls.set(event.toolCallId, {
          ...building,
          arguments: building.arguments + event.delta,
        });
      }
      break;
    }

    case "TOOL_CALL_END": {
      // Tool call is complete; it will be attached when TEXT_MESSAGE_END fires
      break;
    }

    case "TOOL_CALL_RESULT": {
      next.messages = [
        ...next.messages,
        {
          id: event.messageId,
          role: "tool",
          content: event.content,
          toolCallId: event.toolCallId,
        },
      ];
      break;
    }

    case "RUN_FINISHED": {
      next.activeRunId = null;
      // Flush any remaining building state (defensive)
      for (const [msgId, building] of next.buildingMessages) {
        if (building.content) {
          next.messages = [
            ...next.messages,
            {
              id: msgId,
              role: building.role as Message["role"],
              content: building.content,
            },
          ];
        }
      }
      next.buildingMessages = new Map();
      next.buildingToolCalls = new Map();
      break;
    }

    case "RUN_ERROR": {
      next.errors = [...next.errors, event.message];
      next.activeRunId = null;
      break;
    }
  }

  return next;
}

function cloneState(state: MessageAccumulatorState): MessageAccumulatorState {
  return {
    ...state,
    messages: [...state.messages],
    errors: [...state.errors],
    buildingMessages: new Map(state.buildingMessages),
    buildingToolCalls: new Map(state.buildingToolCalls),
  };
}