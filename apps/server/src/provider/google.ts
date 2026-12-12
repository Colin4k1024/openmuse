import {
  type ContentListUnion,
  type FunctionDeclaration,
  GoogleGenAI,
  type Tool,
} from "@google/genai";
import { googleToModelEvents } from "./stream.ts";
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
 * Google provider config passed at construction time.
 */
export interface GoogleProviderConfig {
  apiKey: string;
  baseURL?: string;
  maxRetries?: number;
}

/** Default model capabilities for Google Gemini. */
const GOOGLE_CAPABILITIES: ModelCapabilities = {
  maxContextTokens: 1_048_576,
  supportsVision: true,
  supportsToolCalling: true,
  supportsStreaming: true,
};

/**
 * Google Gemini model provider via the Generative AI API.
 */
export class GoogleProvider implements ModelProvider {
  readonly modelId: string;
  readonly providerName = "google";
  readonly #client: GoogleGenAI;

  constructor(modelId: string, config: GoogleProviderConfig) {
    this.modelId = modelId;
    this.#client = new GoogleGenAI({
      apiKey: config.apiKey,
      httpOptions: config.baseURL ? { baseUrl: config.baseURL } : undefined,
    });
  }

  async *chat(
    messages: ChatMessage[],
    tools: ToolDef[],
    systemPrompt: string,
    options?: ModelOptions,
  ): AsyncIterable<ModelEvent> {
    const contents = buildGoogleContents(messages);

    // Google requires a non-empty contents array
    const finalContents: ContentListUnion =
      contents.length > 0 ? contents : [{ role: "user", parts: [{ text: "" }] }];

    const googleTools: Tool[] | undefined = tools.length
      ? [{ functionDeclarations: tools.map(toFunctionDeclaration) }]
      : undefined;

    const systemInstruction = systemPrompt ? { parts: [{ text: systemPrompt }] } : undefined;

    try {
      const stream = await this.#client.models.generateContentStream({
        model: this.modelId,
        contents: finalContents,
        config: {
          systemInstruction,
          tools: googleTools,
          maxOutputTokens: options?.maxTokens,
          temperature: options?.temperature,
          abortSignal: options?.abortController?.signal,
        },
      });

      // biome-ignore lint/suspicious/noExplicitAny: SDK stream type; runtime handles actual shapes
      yield* googleToModelEvents(stream as AsyncIterable<any>);
    } catch (error) {
      if (error instanceof Error) {
        yield { type: "error", message: error.message };
      } else {
        yield { type: "error", message: "Unknown Google API error" };
      }
    }
  }

  capabilities(): ModelCapabilities {
    return { ...GOOGLE_CAPABILITIES };
  }
}

// ── Message and tool format helpers ──────────────────────────────────────

/** Build the contents array for Google's generateContent. */
function buildGoogleContents(
  messages: ChatMessage[],
): Array<{ role: "user" | "model"; parts: Array<Record<string, unknown>> }> {
  const result: Array<{
    role: "user" | "model";
    parts: Array<Record<string, unknown>>;
  }> = [];

  for (const msg of messages) {
    switch (msg.role) {
      case "user": {
        // v2: Preserve ContentPart[] for vision
        if (Array.isArray(msg.content)) {
          const parts = mapContentParts(msg.content, "google") as Array<Record<string, unknown>>;
          result.push({ role: "user", parts: parts.length ? parts : [{ text: "" }] });
        } else {
          result.push({
            role: "user",
            parts: msg.content ? [{ text: msg.content }] : [{ text: "" }],
          });
        }
        break;
      }
      case "assistant": {
        const parts: Array<Record<string, unknown>> = [];
        const text = typeof msg.content === "string" ? msg.content : "";
        if (text) {
          parts.push({ text });
        }
        if (msg.toolCalls?.length) {
          for (const tc of msg.toolCalls) {
            let args: Record<string, unknown> = {};
            try {
              args = JSON.parse(tc.function.arguments);
            } catch {
              args = { _raw: tc.function.arguments };
            }
            parts.push({
              functionCall: {
                id: tc.id,
                name: tc.function.name,
                args,
              },
            });
          }
        }
        if (parts.length) {
          result.push({ role: "model", parts });
        }
        break;
      }
      case "tool": {
        const toolContent = typeof msg.content === "string" ? msg.content : "";
        const response: Record<string, unknown> = {};
        try {
          const parsed = JSON.parse(toolContent);
          Object.assign(response, parsed);
        } catch {
          response.content = toolContent;
        }
        result.push({
          role: "user",
          parts: [
            {
              functionResponse: {
                id: msg.toolCallId ?? "",
                name: msg.name ?? "",
                response,
              },
            },
          ],
        });
        break;
      }
      // system is passed as systemInstruction, not in contents
    }
  }
  return result;
}

function toFunctionDeclaration(tool: ToolDef): FunctionDeclaration {
  return {
    name: tool.name,
    description: tool.description,
    parametersJsonSchema: tool.parameters,
  };
}
