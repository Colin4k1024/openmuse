import { randomUUID } from "node:crypto";
import type { BaseEvent } from "@ag-ui/core";
import { EventType, type RunAgentInput } from "@ag-ui/core";

/**
 * AG-UI event construction helpers.
 *
 * Each function returns a plain object matching the AG-UI event shape.
 * These directly replace the event construction that was previously done
 * inside CopilotKit's runtime internals.
 */

/** Emitted when an agent run starts. Carries the run input for replay. */
export function runStarted(threadId: string, runId: string, input?: RunAgentInput): BaseEvent {
  return {
    type: EventType.RUN_STARTED,
    threadId,
    runId,
    ...(input ? { input } : {}),
  } as unknown as BaseEvent;
}

/** Emitted when the model begins a new text message. */
export function textMessageStart(
  messageId: string,
  role: "assistant" | "user" | "system" | "developer" = "assistant",
): BaseEvent {
  return {
    type: EventType.TEXT_MESSAGE_START,
    messageId,
    role,
  } as unknown as BaseEvent;
}

/** Emitted for each token/chunk of text from the model. */
export function textMessageContent(messageId: string, delta: string): BaseEvent {
  return {
    type: EventType.TEXT_MESSAGE_CONTENT,
    messageId,
    delta,
  } as unknown as BaseEvent;
}

/** Emitted when the model finishes a text message. */
export function textMessageEnd(messageId: string): BaseEvent {
  return {
    type: EventType.TEXT_MESSAGE_END,
    messageId,
  } as unknown as BaseEvent;
}

/** Emitted when the model decides to call a tool. */
export function toolCallStart(
  toolCallId: string,
  toolCallName: string,
  parentMessageId?: string,
): BaseEvent {
  return {
    type: EventType.TOOL_CALL_START,
    toolCallId,
    toolCallName,
    ...(parentMessageId ? { parentMessageId } : {}),
  } as unknown as BaseEvent;
}

/** Emitted as the model streams tool call arguments. */
export function toolCallArgs(toolCallId: string, delta: string): BaseEvent {
  return {
    type: EventType.TOOL_CALL_ARGS,
    toolCallId,
    delta,
  } as unknown as BaseEvent;
}

/** Emitted when the model finishes a tool call. */
export function toolCallEnd(toolCallId: string): BaseEvent {
  return {
    type: EventType.TOOL_CALL_END,
    toolCallId,
  } as unknown as BaseEvent;
}

/** Emitted with the result of a tool execution. */
export function toolCallResult(
  toolCallId: string,
  content: string,
  messageId?: string,
  role = "tool",
): BaseEvent {
  return {
    type: EventType.TOOL_CALL_RESULT,
    toolCallId,
    messageId: messageId ?? randomUUID(),
    role,
    content,
  } as unknown as BaseEvent;
}

/** Emitted when an agent run completes successfully. */
export function runFinished(threadId: string, runId: string): BaseEvent {
  return {
    type: EventType.RUN_FINISHED,
    threadId,
    runId,
  } as unknown as BaseEvent;
}

/** Emitted when an agent run fails with an error. */
export function runError(message: string, threadId?: string, runId?: string): BaseEvent {
  return {
    type: EventType.RUN_ERROR,
    message,
    ...(threadId ? { threadId } : {}),
    ...(runId ? { runId } : {}),
  } as unknown as BaseEvent;
}
