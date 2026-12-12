import type { FinishReason, ModelEvent } from "./types.ts";

/**
 * Convert an OpenAI Responses API stream into unified ModelEvent stream.
 * Uses the Responses protocol (default for OpenAI native models).
 *
 * The stream input is typed loosely because SDK stream types vary across
 * versions; the runtime switch block handles the actual event shapes.
 */
export async function* openAIResponsesToModelEvents(
  // biome-ignore lint/suspicious/noExplicitAny: SDK stream types vary across versions
  stream: AsyncIterable<any>,
): AsyncIterable<ModelEvent> {
  let currentToolId: string | undefined;
  let hadToolCall = false;

  try {
    for await (const event of stream) {
      switch (event.type) {
        case "response.output_text.delta": {
          yield { type: "text-delta", delta: event.delta as string };
          break;
        }
        case "response.output_item.added": {
          const item = event.item as { type: string; id: string; name: string } | undefined;
          if (item?.type === "function_call") {
            currentToolId = item.id;
            hadToolCall = true;
            yield { type: "tool-call-start", id: item.id, name: item.name };
          }
          break;
        }
        case "response.function_call_arguments.delta": {
          if (currentToolId && event.delta) {
            yield { type: "tool-call-args", id: currentToolId, delta: event.delta as string };
          }
          break;
        }
        case "response.output_item.done": {
          const item = event.item as { type: string } | undefined;
          if (item?.type === "function_call" && currentToolId) {
            yield { type: "tool-call-end", id: currentToolId };
            currentToolId = undefined;
          }
          break;
        }
        case "response.completed": {
          yield {
            type: "finish",
            finishReason: hadToolCall ? "tool_calls" : "stop",
          };
          break;
        }
        case "error": {
          yield {
            type: "error",
            message: (event as { message?: string }).message ?? "OpenAI API error",
          };
          break;
        }
        // response.created, response.in_progress, etc. are ignored
      }
    }
  } catch (error) {
    if (error instanceof Error) {
      yield { type: "error", message: error.message };
    } else {
      yield { type: "error", message: "Unknown streaming error" };
    }
  }
}

/**
 * Convert an OpenAI Chat Completions SSE stream into unified ModelEvent stream.
 * Used for OpenAI-compatible gateways (DeepSeek, Ollama, local vLLM) and Grok (xAI).
 */
// biome-ignore lint/suspicious/noExplicitAny: SDK stream types vary across versions; runtime switch handles actual shapes
export async function* openAIChatCompletionsToModelEvents(
  // biome-ignore lint/suspicious/noExplicitAny: SDK stream types vary across versions
  stream: AsyncIterable<any>,
): AsyncIterable<ModelEvent> {
  let currentToolId: string | undefined;
  let currentToolName: string | undefined;

  try {
    for await (const chunk of stream) {
      const choice = chunk.choices?.[0] as
        | {
            delta?: {
              content?: string | null;
              tool_calls?: Array<{
                index: number;
                id?: string;
                type?: string;
                function?: { name?: string; arguments?: string };
              }>;
            };
            finish_reason?: string | null;
          }
        | undefined;

      if (!choice) continue;

      // Text content delta
      const content = choice.delta?.content;
      if (content) {
        yield { type: "text-delta", delta: content };
      }

      // Tool call delta
      const toolCalls = choice.delta?.tool_calls;
      if (toolCalls?.length) {
        const tc = toolCalls[0];
        if (tc.id && !currentToolId) {
          currentToolId = tc.id;
          currentToolName = tc.function?.name ?? "";
          yield { type: "tool-call-start", id: tc.id, name: currentToolName };
        }
        if (tc.function?.arguments) {
          yield {
            type: "tool-call-args",
            id: currentToolId ?? tc.id ?? "unknown",
            delta: tc.function.arguments,
          };
        }
      }

      // Finish reason
      const finishReason = choice.finish_reason;
      if (finishReason) {
        if (currentToolId) {
          yield { type: "tool-call-end", id: currentToolId };
        }
        const mapped: FinishReason =
          finishReason === "tool_calls"
            ? "tool_calls"
            : finishReason === "stop"
              ? "stop"
              : finishReason === "length"
                ? "length"
                : "stop";
        yield { type: "finish", finishReason: mapped };
      }
    }
  } catch (error) {
    if (error instanceof Error) {
      yield { type: "error", message: error.message };
    } else {
      yield { type: "error", message: "Unknown streaming error" };
    }
  }
}

/**
 * Convert an Anthropic Messages stream into unified ModelEvent stream.
 * Anthropic uses SSE with structured events.
 */
export async function* anthropicToModelEvents(
  // biome-ignore lint/suspicious/noExplicitAny: SDK stream types vary across versions
  stream: AsyncIterable<any>,
): AsyncIterable<ModelEvent> {
  let currentToolId: string | undefined;
  let currentToolName: string | undefined;

  try {
    for await (const event of stream) {
      switch (event.type) {
        case "content_block_start": {
          const block = event.content_block as
            | { type: string; id?: string; name?: string }
            | undefined;
          if (block?.type === "tool_use" && block.id) {
            currentToolId = block.id;
            currentToolName = block.name ?? "";
            yield { type: "tool-call-start", id: block.id, name: block.name ?? "" };
          }
          break;
        }
        case "content_block_delta": {
          const delta = event.delta as
            | { type: string; text?: string; partial_json?: string }
            | undefined;
          if (delta?.type === "text_delta" && delta.text) {
            yield { type: "text-delta", delta: delta.text };
          } else if (delta?.type === "input_json_delta" && currentToolId && delta.partial_json) {
            yield {
              type: "tool-call-args",
              id: currentToolId,
              delta: delta.partial_json,
            };
          }
          break;
        }
        case "content_block_stop": {
          if (currentToolId) {
            yield { type: "tool-call-end", id: currentToolId };
            currentToolId = undefined;
            currentToolName = undefined;
          }
          break;
        }
        case "message_delta": {
          const stopReason = (event.delta as { stop_reason?: string } | undefined)?.stop_reason;
          if (stopReason) {
            const mapped: FinishReason =
              stopReason === "tool_use"
                ? "tool_calls"
                : stopReason === "end_turn"
                  ? "stop"
                  : stopReason === "max_tokens"
                    ? "length"
                    : "stop";
            yield { type: "finish", finishReason: mapped };
          }
          break;
        }
        case "message_stop": {
          // Handled by message_delta or content_block_stop
          break;
        }
        case "error": {
          yield {
            type: "error",
            message:
              (event as { error?: { message?: string } }).error?.message ?? "Anthropic API error",
          };
          break;
        }
        // message_start is ignored
      }
    }
  } catch (error) {
    if (error instanceof Error) {
      yield { type: "error", message: error.message };
    } else {
      yield { type: "error", message: "Unknown streaming error" };
    }
  }
}

/**
 * Convert a Google Gemini JSONL stream into unified ModelEvent stream.
 * Google sends complete tool calls atomically (not as deltas), so
 * a functionCall part emits tool-call-start + tool-call-args + tool-call-end together.
 */
// biome-ignore lint/suspicious/noExplicitAny: SDK stream types vary across versions
export async function* googleToModelEvents(stream: AsyncIterable<any>): AsyncIterable<ModelEvent> {
  try {
    for await (const chunk of stream) {
      const candidate = chunk.candidates?.[0] as
        | {
            content?: {
              parts?: Array<{
                text?: string;
                thought?: string | boolean;
                functionCall?: {
                  id?: string;
                  name?: string;
                  args?: Record<string, unknown>;
                };
              }>;
            };
            finishReason?: string;
          }
        | undefined;

      if (!candidate?.content?.parts) continue;

      for (const part of candidate.content.parts) {
        if (part.text) {
          yield { type: "text-delta", delta: part.text };
        }
        if (part.functionCall) {
          const fc = part.functionCall;
          const id = fc.id ?? fc.name ?? "unknown";
          yield { type: "tool-call-start", id, name: fc.name ?? "" };
          yield {
            type: "tool-call-args",
            id,
            delta: JSON.stringify(fc.args ?? {}),
          };
          yield { type: "tool-call-end", id };
        }
        if (part.thought && typeof part.thought === "string") {
          yield { type: "text-delta", delta: part.thought };
        }
      }

      const finishReason = candidate.finishReason;
      if (finishReason) {
        const mapped: FinishReason =
          finishReason === "STOP"
            ? "stop"
            : finishReason === "MAX_TOKENS"
              ? "length"
              : finishReason === "SAFETY" || finishReason === "RECITATION"
                ? "error"
                : "stop";
        yield { type: "finish", finishReason: mapped };
      }
    }
  } catch (error) {
    if (error instanceof Error) {
      yield { type: "error", message: error.message };
    } else {
      yield { type: "error", message: "Unknown streaming error" };
    }
  }
}
