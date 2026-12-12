import { randomUUID } from "node:crypto";
import { type BaseEvent, EventType, type RunAgentInput } from "@ag-ui/core";
import { Observable } from "rxjs";
import {
  textMessageContent,
  textMessageEnd,
  textMessageStart,
  toolCallArgs,
  toolCallEnd,
  toolCallResult,
  toolCallStart,
} from "../orchestrator/events.ts";
import type { ContentPart, FinishReason, ModelProvider } from "../provider/types.ts";
import type { ToolDefinition } from "./tool-def.ts";
import { zodToJsonSchema } from "./tool-def.ts";

/**
 * Configuration for the agent loop.
 */
export interface AgentLoopConfig {
  /** Model provider from slice 1. */
  provider: ModelProvider;
  /** Max model-turn steps before the loop is cut off. */
  maxSteps: number;
  /** Tools available to the model. */
  tools: ToolDefinition[];
  /** System prompt. */
  systemPrompt: string;
  /** Optional abort controller for cancellation. */
  signal?: AbortSignal;
  /** Timeout in ms. Defaults to 5 minutes. */
  timeoutMs?: number;
  /** Note appended when the step limit ends the run prematurely. */
  stepLimitNote?: string;
  /** Checked between model turns; false stops the loop. */
  shouldContinue?: () => boolean;
}

/**
 * Self-contained agent loop.
 *
 * Replaces CopilotKit's `BuiltInAgent` + TanStack AI bridge. The loop:
 * 1. Calls the model provider (yields ModelEvent)
 * 2. Accumulates text → emits TEXT_MESSAGE_START/CONTENT/END
 * 3. Collects complete tool calls → executes them → emits TOOL_CALL_*
 * 4. Feeds tool results back to the model → repeats
 * 5. Stops at maxSteps, timeout, abort, or model finish
 *
 * Returns an Observable<BaseEvent> for direct consumption by the
 * orchestrator's SSE handler.
 */
export function runAgentLoop(input: RunAgentInput, config: AgentLoopConfig): Observable<BaseEvent> {
  const maxSteps = config.maxSteps;
  const timeoutMs = config.timeoutMs ?? 300_000; // 5 minutes
  const signal = config.signal;

  return new Observable((subscriber) => {
    let cancelled = false;
    let stepCount = 0;

    const toolMap = new Map(config.tools.map((t) => [t.name, t]));

    // Build messages array from RunAgentInput
    const messages: Array<{
      role: "user" | "assistant" | "tool";
      content: string | ContentPart[]; // v2: support multimodal ContentPart[]
      toolCallId?: string;
      toolCalls?: Array<{
        id: string;
        type: "function";
        function: { name: string; arguments: string };
      }>;
      name?: string;
    }> = [];

    for (const msg of input.messages) {
      // v2: preserve ContentPart[] for vision — no longer string-ify
      const content =
        typeof msg.content === "string" ? msg.content : (msg.content as ContentPart[]);
      messages.push({
        role: msg.role as "user" | "assistant" | "tool",
        content,
      });
    }

    const providerTools = config.tools.map((t) => ({
      name: t.name,
      description: t.description,
      parameters: zodToJsonSchema(t.parameters),
    }));

    // Timeout guard — only when explicitly configured
    let timeout: ReturnType<typeof setTimeout> | undefined;
    if (config.timeoutMs && config.timeoutMs > 0) {
      timeout = setTimeout(() => {
        if (cancelled) return;
        cancelled = true;
        subscriber.next({
          type: EventType.RUN_ERROR,
          message: "Agent run timed out after five minutes",
        } as unknown as BaseEvent);
        subscriber.complete();
      }, config.timeoutMs);
    }

    // Abort signal guard
    const onAbort = () => {
      if (cancelled) return;
      cancelled = true;
      if (timeout) clearTimeout(timeout);
      subscriber.next({
        type: EventType.RUN_ERROR,
        message: "Agent run was interrupted",
      } as unknown as BaseEvent);
      subscriber.complete();
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    // Main loop
    void (async () => {
      try {
        while (stepCount < maxSteps && !cancelled) {
          stepCount++;

          // shouldContinue hook — checked before each model turn
          if (config.shouldContinue && !config.shouldContinue()) {
            subscriber.next({
              type: EventType.RUN_FINISHED,
              threadId: input.threadId,
              runId: input.runId,
            } as unknown as BaseEvent);
            break;
          }

          // Call the model
          const messageId = randomUUID();
          subscriber.next(textMessageStart(messageId));

          let textContent = "";
          const pendingToolCalls = new Map<string, { name: string; args: string }>();

          try {
            for await (const event of config.provider.chat(
              messages,
              providerTools,
              config.systemPrompt,
              { abortController: signal ? ({ signal } as unknown as AbortController) : undefined },
            )) {
              if (cancelled) break;

              switch (event.type) {
                case "text-delta":
                  textContent += event.delta;
                  subscriber.next(textMessageContent(messageId, event.delta));
                  break;

                case "tool-call-start":
                  pendingToolCalls.set(event.id, {
                    name: event.name,
                    args: "",
                  });
                  subscriber.next(toolCallStart(event.id, event.name, messageId));
                  break;

                case "tool-call-args":
                  if (pendingToolCalls.has(event.id)) {
                    const tc = pendingToolCalls.get(event.id)!;
                    tc.args += event.delta;
                    subscriber.next(toolCallArgs(event.id, event.delta));
                  }
                  break;

                case "tool-call-end":
                  if (pendingToolCalls.has(event.id)) {
                    subscriber.next(toolCallEnd(event.id));
                  }
                  break;

                case "finish":
                  // Finish event handled after the loop exits
                  break;

                case "error":
                  subscriber.next({
                    type: EventType.RUN_ERROR,
                    message: event.message,
                  } as unknown as BaseEvent);
                  cancelled = true;
                  break;
              }
            }
          } catch (err) {
            if (!cancelled) {
              subscriber.next({
                type: EventType.RUN_ERROR,
                message: err instanceof Error ? err.message : "Model call failed",
              } as unknown as BaseEvent);
            }
            cancelled = true;
            break;
          }

          if (cancelled) break;

          // End the text message
          subscriber.next(textMessageEnd(messageId));

          if (textContent) {
            messages.push({
              role: "assistant",
              content: textContent,
              ...(pendingToolCalls.size > 0
                ? {
                    toolCalls: [...pendingToolCalls].map(([id, tc]) => ({
                      id,
                      type: "function" as const,
                      function: { name: tc.name, arguments: tc.args },
                    })),
                  }
                : {}),
            });
          }

          // Execute any pending tool calls
          if (pendingToolCalls.size === 0) {
            // No tool calls — model finished
            subscriber.next({
              type: EventType.RUN_FINISHED,
              threadId: input.threadId,
              runId: input.runId,
            } as unknown as BaseEvent);
            break;
          }

          // Execute tools and collect results
          for (const [toolCallId, tc] of pendingToolCalls) {
            if (cancelled) break;

            let result: unknown;
            const tool = toolMap.get(tc.name);
            if (tool) {
              try {
                let args: unknown;
                try {
                  args = JSON.parse(tc.args);
                } catch {
                  args = tc.args;
                }
                result = await tool.execute(args);
              } catch (err) {
                result = {
                  error: err instanceof Error ? err.message : "Tool execution failed",
                };
              }
            } else {
              result = { error: `Unknown tool: ${tc.name}` };
            }

            const resultContent = typeof result === "string" ? result : JSON.stringify(result);
            const resultMessageId = randomUUID();
            subscriber.next(toolCallResult(toolCallId, resultContent, resultMessageId, "tool"));

            messages.push({
              role: "tool",
              content: resultContent,
              toolCallId,
              name: tc.name,
            });
          }
        }

        // Step limit reached
        if (stepCount >= maxSteps && !cancelled) {
          if (config.stepLimitNote) {
            const noteId = randomUUID();
            subscriber.next(textMessageStart(noteId));
            subscriber.next(textMessageContent(noteId, config.stepLimitNote));
            subscriber.next(textMessageEnd(noteId));
          }
          subscriber.next({
            type: EventType.RUN_FINISHED,
            threadId: input.threadId,
            runId: input.runId,
          } as unknown as BaseEvent);
        }
      } catch (err) {
        if (!cancelled) {
          subscriber.next({
            type: EventType.RUN_ERROR,
            message: err instanceof Error ? err.message : "Agent loop failed",
          } as unknown as BaseEvent);
        }
      } finally {
        if (timeout) clearTimeout(timeout);
        signal?.removeEventListener("abort", onAbort);
        subscriber.complete();
      }
    })();

    return () => {
      cancelled = true;
      if (timeout) clearTimeout(timeout);
      signal?.removeEventListener("abort", onAbort);
    };
  });
}
