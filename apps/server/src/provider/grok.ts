import OpenAI from "openai";
import { openAIChatCompletionsToModelEvents } from "./stream.ts";
import type {
  ChatMessage,
  ContentPart,
  ModelCapabilities,
  ModelEvent,
  ModelOptions,
  ModelProvider,
  ToolDef,
} from "./types.ts";

/**
 * Grok (xAI) provider config passed at construction time.
 * Grok uses the OpenAI-compatible Chat Completions protocol.
 */
export interface GrokProviderConfig {
  apiKey: string;
  baseURL?: string;
  maxRetries?: number;
}

/** Default xAI Grok API base URL. */
const GROK_BASE_URL = "https://api.x.ai/v1";

/** Default model capabilities for Grok. */
const GROK_CAPABILITIES: ModelCapabilities = {
  maxContextTokens: 128_000,
  supportsVision: false, // Grok base; vision models (grok-3-vision) override via capability check
  supportsToolCalling: true,
  supportsStreaming: true,
};

/**
 * xAI Grok model provider.
 *
 * Grok's API is OpenAI-compatible (Chat Completions only — no Responses API),
 * so we reuse the OpenAI SDK pointed at `https://api.x.ai/v1`.
 */
export class GrokProvider implements ModelProvider {
  readonly modelId: string;
  readonly providerName = "grok";
  readonly #client: OpenAI;

  constructor(modelId: string, config: GrokProviderConfig) {
    this.modelId = modelId;
    this.#client = new OpenAI({
      apiKey: config.apiKey,
      baseURL: config.baseURL ?? GROK_BASE_URL,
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

    const formatted = buildGrokMessages(messages, systemPrompt);

    try {
      const stream = await this.#client.chat.completions.create(
        {
          model: this.modelId,
          messages: formatted,
          tools: tools.length ? tools.map(toGrokTool) : undefined,
          max_tokens: options?.maxTokens,
          temperature: options?.temperature,
          stream: true,
          stream_options: { include_usage: false },
        },
        { signal },
      );

      // biome-ignore lint/suspicious/noExplicitAny: SDK stream type; runtime handles actual shapes
      yield* openAIChatCompletionsToModelEvents(stream as AsyncIterable<any>);
    } catch (error) {
      if (error instanceof Error) {
        yield { type: "error", message: error.message };
      } else {
        yield { type: "error", message: "Unknown Grok API error" };
      }
    }
  }

  capabilities(): ModelCapabilities {
    const visionModels = ["grok-3-vision", "grok-3"];
    return {
      ...GROK_CAPABILITIES,
      supportsVision: visionModels.some((m) => this.modelId.includes(m)),
    };
  }
}

// ── Message and tool format helpers ──────────────────────────────────────

/**
 * Resolve user message content for Grok (OpenAI-compatible Chat Completions format).
 * Preserves ContentPart[] for vision models.
 */
function resolveGrokContent(
  content: string | ContentPart[],
):
  | string
  | Array<
      | { type: "text"; text: string }
      | { type: "image_url"; image_url: { url: string; detail?: string } }
    > {
  if (typeof content === "string") return content;
  const hasImage = content.some((p) => p.type === "image_url");
  if (!hasImage) {
    return content.map((p) => (p.type === "text" ? (p.text ?? "") : "")).join("");
  }
  return content
    .map((p) => {
      if (p.type === "text") return { type: "text" as const, text: p.text ?? "" };
      if (p.type === "image_url" && p.image_url)
        return {
          type: "image_url" as const,
          image_url: { url: p.image_url.url, detail: p.image_url.detail ?? "auto" },
        };
      return null;
    })
    .filter(Boolean) as Array<
    | { type: "text"; text: string }
    | { type: "image_url"; image_url: { url: string; detail?: string } }
  >;
}

function buildGrokMessages(
  messages: ChatMessage[],
  systemPrompt: string,
): OpenAI.Chat.Completions.ChatCompletionMessageParam[] {
  const result: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [];

  if (systemPrompt) {
    result.push({ role: "system", content: systemPrompt });
  }

  for (const msg of messages) {
    switch (msg.role) {
      case "system":
        result.push({
          role: "system",
          content: typeof msg.content === "string" ? msg.content : "",
        });
        break;
      case "user": {
        // v2: Preserve ContentPart[] for vision (Grok uses OpenAI-compatible format)
        const content = resolveGrokContent(msg.content);
        result.push({
          role: "user",
          content,
        } as OpenAI.Chat.Completions.ChatCompletionUserMessageParam);
        break;
      }
      case "assistant": {
        const text = typeof msg.content === "string" ? msg.content : "";
        result.push({
          role: "assistant",
          content: text || null,
          ...(msg.toolCalls?.length
            ? {
                tool_calls: msg.toolCalls.map((tc) => ({
                  id: tc.id,
                  type: "function" as const,
                  function: {
                    name: tc.function.name,
                    arguments: tc.function.arguments,
                  },
                })),
              }
            : {}),
        } as OpenAI.Chat.Completions.ChatCompletionAssistantMessageParam);
        break;
      }
      case "tool":
        result.push({
          role: "tool",
          tool_call_id: msg.toolCallId ?? "",
          content: typeof msg.content === "string" ? msg.content : "",
        } as OpenAI.Chat.Completions.ChatCompletionToolMessageParam);
        break;
    }
  }
  return result;
}

function toGrokTool(tool: ToolDef): OpenAI.Chat.Completions.ChatCompletionTool {
  return {
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters as Record<string, unknown>,
    },
  };
}
