import Anthropic from "@anthropic-ai/sdk";
import { anthropicToModelEvents } from "./stream.ts";
import type {
  ChatMessage,
  ModelCapabilities,
  ModelEvent,
  ModelOptions,
  ModelProvider,
  ToolDef,
} from "./types.ts";
import { mapContentParts } from "./vision.ts";

/**
 * Anthropic provider config passed at construction time.
 */
export interface AnthropicProviderConfig {
  apiKey: string;
  baseURL?: string;
  maxRetries?: number;
}

/** Default model capabilities for Anthropic Claude. */
const ANTHROPIC_CAPABILITIES: ModelCapabilities = {
  maxContextTokens: 200_000,
  supportsVision: true,
  supportsToolCalling: true,
  supportsStreaming: true,
};

/**
 * Anthropic Claude model provider via the Messages API.
 */
export class AnthropicProvider implements ModelProvider {
  readonly modelId: string;
  readonly providerName = "anthropic";
  readonly #client: Anthropic;

  constructor(modelId: string, config: AnthropicProviderConfig) {
    this.modelId = modelId;
    this.#client = new Anthropic({
      apiKey: config.apiKey,
      baseURL: config.baseURL,
      maxRetries: config.maxRetries ?? 2,
    });
  }

  async *chat(
    messages: ChatMessage[],
    tools: ToolDef[],
    systemPrompt: string,
    options?: ModelOptions,
  ): AsyncIterable<ModelEvent> {
    const signal = options?.abortController?.signal;

    const formattedMessages = buildAnthropicMessages(messages);
    const formattedTools = tools.length ? tools.map(toAnthropicTool) : undefined;

    // Anthropic requires max_tokens for streaming
    const maxTokens = options?.maxTokens ?? 4096;

    try {
      const stream = this.#client.messages.stream(
        {
          model: this.modelId,
          messages: formattedMessages,
          system: systemPrompt || undefined,
          tools: formattedTools,
          max_tokens: maxTokens,
          temperature: options?.temperature,
        },
        {
          signal,
        },
      );

      // biome-ignore lint/suspicious/noExplicitAny: SDK stream type; runtime handles actual shapes
      yield* anthropicToModelEvents(stream as AsyncIterable<any>);
    } catch (error) {
      if (error instanceof Error) {
        yield { type: "error", message: error.message };
      } else {
        yield { type: "error", message: "Unknown Anthropic API error" };
      }
    }
  }

  capabilities(): ModelCapabilities {
    return { ...ANTHROPIC_CAPABILITIES };
  }
}

// ── Message and tool format helpers ──────────────────────────────────────

function buildAnthropicMessages(messages: ChatMessage[]): Anthropic.MessageParam[] {
  const result: Anthropic.MessageParam[] = [];

  for (const msg of messages) {
    switch (msg.role) {
      case "user": {
        // v2: Preserve ContentPart[] for vision
        if (Array.isArray(msg.content)) {
          const blocks = mapContentParts(msg.content, "anthropic") as Anthropic.ContentBlockParam[];
          result.push({ role: "user", content: blocks });
        } else {
          result.push({ role: "user", content: msg.content });
        }
        break;
      }
      case "assistant": {
        // Build content blocks: text + tool_use blocks
        const blocks: Anthropic.ContentBlockParam[] = [];
        const text = typeof msg.content === "string" ? msg.content : "";
        if (text) {
          blocks.push({ type: "text", text });
        }
        if (msg.toolCalls?.length) {
          for (const tc of msg.toolCalls) {
            let input: Record<string, unknown> = {};
            try {
              input = JSON.parse(tc.function.arguments);
            } catch {
              input = { _raw: tc.function.arguments };
            }
            blocks.push({
              type: "tool_use",
              id: tc.id,
              name: tc.function.name,
              input,
            });
          }
        }
        if (blocks.length) {
          result.push({ role: "assistant", content: blocks });
        }
        break;
      }
      case "tool": {
        const content = typeof msg.content === "string" ? msg.content : "";
        result.push({
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: msg.toolCallId ?? "",
              content,
            },
          ],
        });
        break;
      }
      // system is passed separately, not in messages
    }
  }
  return result;
}

function toAnthropicTool(tool: ToolDef): Anthropic.Tool {
  return {
    name: tool.name,
    description: tool.description,
    input_schema: tool.parameters as Anthropic.Tool.InputSchema,
  };
}
