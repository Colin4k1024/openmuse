/** Content part for multimodal messages (future use). */
export interface ContentPart {
  type: "text" | "image_url";
  text?: string;
  image_url?: { url: string; detail?: "auto" | "low" | "high" };
}

/** Unified message structure across all providers. */
export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | ContentPart[];
  toolCallId?: string;
  toolCalls?: ToolCall[];
  name?: string;
}

/** Tool call within an assistant message. */
export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

/** Tool definition passed to the model. */
export interface ToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>; // JSON Schema
}

/** Finish reason for a model response. */
export type FinishReason = "stop" | "tool_calls" | "length" | "error";

/**
 * Unified streaming event from any model provider.
 * Directly maps to AG-UI event semantics so the orchestrator layer
 * can emit SSE events without an intermediate transform.
 */
export type ModelEvent =
  | { type: "text-delta"; delta: string }
  | { type: "tool-call-start"; id: string; name: string }
  | { type: "tool-call-args"; id: string; delta: string }
  | { type: "tool-call-end"; id: string }
  | { type: "finish"; finishReason: FinishReason }
  | { type: "error"; message: string };

/** Options for a model chat call. */
export interface ModelOptions {
  maxTokens?: number;
  temperature?: number;
  abortController?: AbortController;
  maxRetries?: number;
}

/** Capabilities advertised by a model provider. */
export interface ModelCapabilities {
  maxContextTokens: number;
  supportsVision: boolean;
  supportsToolCalling: boolean;
  supportsStreaming: boolean;
  supportsImageGeneration?: boolean; // 🆕 v2: whether this provider can generate images
  imageGenerationModels?: string[]; // 🆕 v2: supported generation model names
}

/** 🆕 v2: Request to generate an image from a text prompt. */
export interface ImageGenerationRequest {
  prompt: string;
  size?: string; // "1024x1024", "1792x1024" etc
  quality?: "standard" | "hd";
  n?: number;
  style?: string; // provider-specific
  negativePrompt?: string; // Wanxiang supports negative prompts
}

/** 🆕 v2: Result of a successful image generation. */
export interface ImageGenerationResult {
  id: string;
  images: Array<{
    url?: string; // temporary download URL
    b64Json?: string; // base64-encoded image data
    revisedPrompt?: string; // DALL-E rewritten prompt
  }>;
  created: number;
}

/** 🆕 v2: Async task status (DashScope Wanxiang polling model). */
export type ImageGenerationStatus =
  | { status: "pending"; taskId: string }
  | { status: "succeeded"; result: ImageGenerationResult }
  | { status: "failed"; error: string };

/**
 * Core interface every model provider must implement.
 * Each provider converts its native API stream into a unified ModelEvent stream.
 */
export interface ModelProvider {
  readonly modelId: string;
  readonly providerName: string;

  chat(
    messages: ChatMessage[],
    tools: ToolDef[],
    systemPrompt: string,
    options?: ModelOptions,
  ): AsyncIterable<ModelEvent>;

  capabilities(): ModelCapabilities;

  /** 🆕 v2: Synchronous image generation. Returns null/throws if unsupported. */
  generateImage?(request: ImageGenerationRequest): Promise<ImageGenerationResult>;

  /** 🆕 v2: Submit an async image generation task (DashScope model). Returns taskId. */
  submitImageGenerationTask?(request: ImageGenerationRequest): Promise<{ taskId: string }>;

  /** 🆕 v2: Poll an async image generation task. */
  getImageGenerationTask?(taskId: string): Promise<ImageGenerationStatus>;
}
