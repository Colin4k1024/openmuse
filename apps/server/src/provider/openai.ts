import OpenAI from "openai";
import { openAIChatCompletionsToModelEvents, openAIResponsesToModelEvents } from "./stream.ts";
import type {
  ChatMessage,
  ContentPart,
  ImageGenerationRequest,
  ImageGenerationResult,
  ModelCapabilities,
  ModelEvent,
  ModelOptions,
  ModelProvider,
  ToolDef,
} from "./types.ts";
import { mapContentParts } from "./vision.ts";

/**
 * OpenAI provider config passed at construction time.
 * baseURL defaults to https://api.openai.com/v1.
 */
export interface OpenAIProviderConfig {
  apiKey: string;
  baseURL?: string;
  /** Use Chat Completions instead of Responses API (for gateways without Responses support). */
  chatCompletions?: boolean;
  maxRetries?: number;
}

/** Known vision-capable model IDs (case-insensitive prefix match). */
const VISION_MODEL_IDS = new Set([
  "gpt-4o",
  "gpt-4o-mini",
  "gpt-5",
  "gpt-5-mini",
  "gpt-5-nano",
  "qwen3-vl", // qwen3-vl-plus, qwen3-vl-max etc
  "qwen-vl-ocr", // DashScope OCR-specific vision model
  "qwen-vl-max", // legacy (may be unavailable on some DashScope accounts)
  "qwen-vl-plus", // legacy
  "qwen2.5-vl",
  "grok-3",
  "grok-3-vision",
  "gemini-2.5",
  "gemini-2.0",
  "claude",
]);

/** Known image-generation model IDs. */
const IMAGE_GEN_MODEL_IDS = new Set(["dall-e-2", "dall-e-3"]);

function modelSupportsVision(modelId: string): boolean {
  const lower = modelId.toLowerCase();
  return [...VISION_MODEL_IDS].some((id) => lower.includes(id));
}

function modelSupportsImageGen(modelId: string): boolean {
  return [...IMAGE_GEN_MODEL_IDS].some((id) => modelId.includes(id));
}

/**
 * OpenAI model provider.
 *
 * Two API modes, selected via `chatCompletions` config flag:
 * - **Responses API** (default): native tool calling, better for agent loops
 * - **Chat Completions API** (fallback): for OpenAI-compatible gateways (DeepSeek, Ollama, vLLM)
 */
export class OpenAIProvider implements ModelProvider {
  readonly modelId: string;
  readonly providerName = "openai";
  readonly #client: OpenAI;
  readonly #chatCompletions: boolean;

  constructor(modelId: string, config: OpenAIProviderConfig) {
    this.modelId = modelId;
    this.#chatCompletions = config.chatCompletions ?? false;
    this.#client = new OpenAI({
      apiKey: config.apiKey,
      baseURL: config.baseURL ?? "https://api.openai.com/v1",
      maxRetries: config.maxRetries ?? 2,
      timeout: process.env.OPENFUSE_TEST ? 5000 : 30000,
    });
  }

  async *chat(
    messages: ChatMessage[],
    tools: ToolDef[],
    systemPrompt: string,
    options?: ModelOptions,
  ): AsyncIterable<ModelEvent> {
    const signal = options?.abortController?.signal;

    if (this.#chatCompletions) {
      yield* this.#chatViaCompletions(messages, tools, systemPrompt, options, signal);
    } else {
      yield* this.#chatViaResponses(messages, tools, systemPrompt, options, signal);
    }
  }

  capabilities(): ModelCapabilities {
    return {
      maxContextTokens: this.modelId.includes("gpt-5") ? 128_000 : 128_000,
      supportsVision: modelSupportsVision(this.modelId),
      supportsToolCalling: true,
      supportsStreaming: true,
      supportsImageGeneration: modelSupportsImageGen(this.modelId),
      imageGenerationModels: modelSupportsImageGen(this.modelId) ? [this.modelId] : undefined,
    };
  }

  /** 🆕 v2: DALL-E image generation. */
  async generateImage(request: ImageGenerationRequest): Promise<ImageGenerationResult> {
    return generateDalleImage(this.#client, this.modelId, request);
  }

  /** Use the Responses API (native tool calling loop). */
  async *#chatViaResponses(
    messages: ChatMessage[],
    tools: ToolDef[],
    systemPrompt: string,
    options?: ModelOptions,
    signal?: AbortSignal,
  ): AsyncIterable<ModelEvent> {
    const input = buildResponsesInput(messages);
    try {
      const stream = await this.#client.responses.create(
        {
          model: this.modelId,
          input,
          tools: tools.length ? tools.map(toResponsesTool) : undefined,
          instructions: systemPrompt || undefined,
          max_output_tokens: options?.maxTokens,
          temperature: options?.temperature,
          stream: true,
        },
        { signal },
      );
      // biome-ignore lint/suspicious/noExplicitAny: SDK stream type; runtime handles actual shapes
      yield* openAIResponsesToModelEvents(stream as AsyncIterable<any>);
    } catch (error) {
      yield {
        type: "error",
        message: error instanceof Error ? error.message : "OpenAI API error",
      };
    }
  }

  /** Use the Chat Completions API (OpenAI-compatible gateway fallback). */
  async *#chatViaCompletions(
    messages: ChatMessage[],
    tools: ToolDef[],
    systemPrompt: string,
    options?: ModelOptions,
    signal?: AbortSignal,
  ): AsyncIterable<ModelEvent> {
    const formatted = buildChatCompletionsMessages(messages, systemPrompt);
    try {
      const stream = await this.#client.chat.completions.create(
        {
          model: this.modelId,
          messages: formatted,
          tools: tools.length ? tools.map(toChatCompletionsTool) : undefined,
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
      yield {
        type: "error",
        message: error instanceof Error ? error.message : "OpenAI Chat Completions error",
      };
    }
  }
}

// ── Message and tool format helpers ──────────────────────────────────────

/** Build the input array for the Responses API. */
function buildResponsesInput(messages: ChatMessage[]): OpenAI.Responses.ResponseInput {
  const input: OpenAI.Responses.ResponseInput = [];
  for (const msg of messages) {
    switch (msg.role) {
      case "user": {
        const content = resolveUserContent(msg.content, "responses");
        input.push({ role: "user", content } as OpenAI.Responses.ResponseInputItem);
        break;
      }
      case "assistant": {
        const text = typeof msg.content === "string" ? msg.content : "";
        input.push({
          role: "assistant",
          content: text,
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
          // biome-ignore lint/suspicious/noExplicitAny: OpenAI SDK v7 Responses API input types are overly strict
        } as any);
        break;
      }
      case "tool":
        input.push({
          role: "tool",
          tool_call_id: msg.toolCallId ?? "",
          content: typeof msg.content === "string" ? msg.content : "",
          // biome-ignore lint/suspicious/noExplicitAny: OpenAI SDK v7 Responses API input types are overly strict
        } as any);
        break;
      // system messages go to instructions, not input
    }
  }
  return input;
}

/** Build the messages array for the Chat Completions API. */
function buildChatCompletionsMessages(
  messages: ChatMessage[],
  systemPrompt: string,
): OpenAI.Chat.Completions.ChatCompletionMessageParam[] {
  const result: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [];

  // System prompt goes as the first message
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
        // v2: Preserve ContentPart[] for vision — maps image_url parts to OpenAI format
        const content = resolveUserContent(msg.content, "completions");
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

function toResponsesTool(tool: ToolDef): OpenAI.Responses.Tool {
  return {
    type: "function",
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters as Record<string, unknown>,
    strict: true,
  } as OpenAI.Responses.Tool;
}

function toChatCompletionsTool(tool: ToolDef): OpenAI.Chat.Completions.ChatCompletionTool {
  return {
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters as Record<string, unknown>,
    },
  };
}

// ── Vision content resolution ───────────────────────────────────────────

/**
 * Resolve user message content for the target API mode.
 *
 * - **completions**: Returns string or ContentPart[] in Chat Completions format
 *   (`{ type: "text", text }` / `{ type: "image_url", image_url: { url } }`).
 * - **responses**: Returns string or content array in Responses format
 *   (`{ type: "input_text", text }` / `{ type: "input_image", image_url }`).
 */
function resolveUserContent(
  content: string | ContentPart[],
  mode: "completions" | "responses",
): string | unknown[] {
  if (typeof content === "string") return content;

  // Filter out image_url parts if there are no text parts — keep the parts as-is
  const hasImage = content.some((p) => p.type === "image_url");

  if (mode === "completions") {
    // Chat Completions: map directly to OpenAI-native content array format
    if (!hasImage) {
      // No images — join text parts for simplicity
      return content.map((p) => (p.type === "text" ? (p.text ?? "") : "")).join("");
    }
    return content
      .map((p) => {
        if (p.type === "text") return { type: "text", text: p.text ?? "" };
        if (p.type === "image_url" && p.image_url) {
          return {
            type: "image_url",
            image_url: { url: p.image_url.url, detail: p.image_url.detail ?? "auto" },
          };
        }
        return null;
      })
      .filter(Boolean);
  }

  // Responses API: convert to input_text / input_image format
  if (!hasImage) {
    return content.map((p) => (p.type === "text" ? (p.text ?? "") : "")).join("");
  }
  return content
    .map((p) => {
      if (p.type === "text") return { type: "input_text", text: p.text ?? "" };
      if (p.type === "image_url" && p.image_url)
        return { type: "input_image", image_url: p.image_url.url };
      return null;
    })
    .filter(Boolean);
}

// ── Image generation (DALL-E) ─────────────────────────────────────────

/**
 * Generate an image using DALL-E (synchronous API).
 * Only available when the modelId is a DALL-E variant.
 */
export async function generateDalleImage(
  client: OpenAI,
  modelId: string,
  request: ImageGenerationRequest,
): Promise<ImageGenerationResult> {
  const response = await client.images.generate({
    model: modelId as "dall-e-2" | "dall-e-3",
    prompt: request.prompt,
    n: request.n ?? 1,
    size: (request.size as "1024x1024" | "1792x1024" | "1024x1792") ?? "1024x1024",
    quality: (request.quality as "standard" | "hd") ?? "standard",
    response_format: "b64_json",
  });
  return {
    id: `dalle-${Date.now()}`,
    images: (response.data ?? []).map((img) => ({
      b64Json: img.b64_json ?? undefined,
      revisedPrompt: img.revised_prompt ?? undefined,
    })),
    created: response.created,
  };
}
