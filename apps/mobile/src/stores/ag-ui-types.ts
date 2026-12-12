/**
 * AG-UI event type definitions.
 *
 * These mirror the event types emitted by the server's Orchestrator SSE handler
 * at /api/copilotkit. The protocol is AG-UI compatible (arch-design §4.1).
 */

// ── AG-UI Event Envelope ─────────────────────────────────────────────────

export const AG_UI_EVENT_TYPES = [
  "RUN_STARTED",
  "RUN_FINISHED",
  "RUN_ERROR",
  "TEXT_MESSAGE_START",
  "TEXT_MESSAGE_CONTENT",
  "TEXT_MESSAGE_END",
  "TOOL_CALL_START",
  "TOOL_CALL_ARGS",
  "TOOL_CALL_END",
  "TOOL_CALL_RESULT",
  "MESSAGES_SNAPSHOT",
] as const;

export type AgUiEventType = (typeof AG_UI_EVENT_TYPES)[number];

export interface RunStartedEvent {
  type: "RUN_STARTED";
  threadId: string;
  runId: string;
  input?: RunAgentInput;
}

export interface RunFinishedEvent {
  type: "RUN_FINISHED";
  threadId: string;
  runId: string;
}

export interface RunErrorEvent {
  type: "RUN_ERROR";
  message: string;
  threadId?: string;
  runId?: string;
}

export interface TextMessageStartEvent {
  type: "TEXT_MESSAGE_START";
  messageId: string;
  role: "assistant" | "user" | "system" | "developer";
}

export interface TextMessageContentEvent {
  type: "TEXT_MESSAGE_CONTENT";
  messageId: string;
  delta: string;
}

export interface TextMessageEndEvent {
  type: "TEXT_MESSAGE_END";
  messageId: string;
}

export interface ToolCallStartEvent {
  type: "TOOL_CALL_START";
  toolCallId: string;
  toolCallName: string;
  parentMessageId?: string;
}

export interface ToolCallArgsEvent {
  type: "TOOL_CALL_ARGS";
  toolCallId: string;
  delta: string;
}

export interface ToolCallEndEvent {
  type: "TOOL_CALL_END";
  toolCallId: string;
}

export interface ToolCallResultEvent {
  type: "TOOL_CALL_RESULT";
  toolCallId: string;
  messageId: string;
  role: "tool";
  content: string;
}

export interface MessagesSnapshotEvent {
  type: "MESSAGES_SNAPSHOT";
  messages: Message[];
}

export type AgUiEvent =
  | RunStartedEvent
  | RunFinishedEvent
  | RunErrorEvent
  | TextMessageStartEvent
  | TextMessageContentEvent
  | TextMessageEndEvent
  | ToolCallStartEvent
  | ToolCallArgsEvent
  | ToolCallEndEvent
  | ToolCallResultEvent
  | MessagesSnapshotEvent;

// ── Run Agent Input (matching server's RunAgentInput) ────────────────────

export interface RunAgentInput {
  threadId: string;
  runId: string;
  messages: Message[];
  tools: unknown[];
  state: Record<string, unknown>;
  context: unknown[];
  forwardedProps: Record<string, unknown>;
}

// ── Message Types ────────────────────────────────────────────────────────

/** Content part for multimodal messages (matches server ContentPart). */
export interface ContentPart {
  type: "text" | "image_url";
  text?: string;
  image_url?: { url: string; detail?: "auto" | "low" | "high" };
}

export interface ToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

export interface Message {
  id: string;
  role: "user" | "assistant" | "system" | "tool" | "developer";
  content?: string | ContentPart[]; // v2: multimodal support
  toolCalls?: ToolCall[];
  toolCallId?: string;
}

/** Type guard for messages that carry tool calls (assistant messages). */
export function hasToolCalls(
  message: Message,
): message is Message & { toolCalls: ToolCall[] } {
  return message.role === "assistant" && Array.isArray(message.toolCalls) && message.toolCalls.length > 0;
}

/** Message with role "tool" — carries the result of a tool call. */
export type ToolMessage = Message & { role: "tool"; toolCallId: string };

/** Type guard for tool result messages. */
export function isToolMessage(message: Message): message is ToolMessage {
  return message.role === "tool" && typeof message.toolCallId === "string";
}

// ── Thread Types ─────────────────────────────────────────────────────────

export interface ThreadSummary {
  id: string;
  name: string | null;
  archived: boolean;
  createdAt: string;
  updatedAt: string;
  lastRunAt?: string;
  agentId: string;
}