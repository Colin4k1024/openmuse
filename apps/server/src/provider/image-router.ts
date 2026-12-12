import type { Config } from "../config.ts";
import { MODEL_MAX_RETRIES } from "../config.ts";
import { DashScopeImageProvider } from "./dashscope-image.ts";
import { OpenAIProvider } from "./openai.ts";
import type { ModelProvider } from "./types.ts";

/**
 * Resolve an image generation provider from config.
 *
 * Priority:
 * 1. Explicit IMAGE_GEN_MODEL (e.g., "dashscope/wanx2.1-t2i-turbo" or "openai/dall-e-3")
 * 2. Returns null if IMAGE_GEN_ENABLED is false or no model is configured
 */
export function resolveImageProvider(config: Config): ModelProvider | null {
  if (config.imageGenEnabled === false) return null;

  const spec = config.imageGenModel?.trim();
  if (!spec) return null;

  const [, provider = "", model = ""] = spec.match(/^([^/:]*)[/:](.*)$/) ?? [];
  if (!provider || !model.trim()) {
    console.warn(`[OpenFuse] Invalid IMAGE_GEN_MODEL "${spec}". Use provider/model format.`);
    return null;
  }

  switch (provider.toLowerCase()) {
    case "openai": {
      const apiKey = config.visionApiKey ?? process.env.OPENAI_API_KEY ?? "";
      if (!apiKey) {
        console.warn("[OpenFuse] IMAGE_GEN_MODEL=openai/... but no API key configured");
        return null;
      }
      return new OpenAIProvider(model.trim(), {
        apiKey,
        baseURL: config.visionBaseUrl ?? process.env.OPENAI_BASE_URL,
        chatCompletions: true,
        maxRetries: MODEL_MAX_RETRIES,
      });
    }
    case "dashscope": {
      // DashScope reuses OPENAI_API_KEY (same key for both Chat Completions and Wanxiang API)
      const apiKey = config.visionApiKey ?? process.env.OPENAI_API_KEY ?? "";
      if (!apiKey) {
        console.warn("[OpenFuse] IMAGE_GEN_MODEL=dashscope/... but no API key configured");
        return null;
      }
      return new DashScopeImageProvider({
        apiKey,
        model: model.trim(),
      });
    }
    default:
      console.warn(`[OpenFuse] Unknown image generation provider "${provider}"`);
      return null;
  }
}

/**
 * Degradation message when image generation is requested but not configured.
 */
export const IMAGE_GEN_NOT_CONFIGURED =
  "Image generation is not configured. Set IMAGE_GEN_MODEL (e.g., IMAGE_GEN_MODEL=dashscope/wanx2.1-t2i-turbo or IMAGE_GEN_MODEL=openai/dall-e-3) and ensure the corresponding API key is available.";
