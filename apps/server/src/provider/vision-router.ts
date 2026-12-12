import type { ChatMessage } from "./types.ts";
import { hasImageContent } from "./vision.ts";

/**
 * Vision model routing configuration.
 */
export interface VisionRouterConfig {
  /** The default text model (e.g., "openai/deepseek-v4-pro"). */
  textModel: string;
  /** Optional vision-capable model (e.g., "openai/qwen-vl-max"). */
  visionModel?: string;
  /** Optional vision API key override (falls back to text model key). */
  visionApiKey?: string;
  /** Optional vision base URL override (falls back to text model base URL). */
  visionBaseUrl?: string;
}

/**
 * Result of vision-aware model selection.
 */
export interface VisionRouteResult {
  /** The model string to use for this request. */
  model: string;
  /** Whether the request needs vision capability. */
  needsVision: boolean;
}

/**
 * Select the appropriate model based on message content.
 *
 * If any user message contains an image_url content part AND a visionModel
 * is configured, route to the vision model. Otherwise use the text model.
 */
export function selectVisionModel(
  messages: ChatMessage[],
  config: VisionRouterConfig,
): VisionRouteResult {
  if (config.visionModel && hasImageContent(messages)) {
    return { model: config.visionModel, needsVision: true };
  }
  return { model: config.textModel, needsVision: false };
}

/**
 * Q1 decision: return a user-readable prompt when an image message is sent
 * but no vision model is configured. Callers should check this BEFORE
 * calling the model to avoid a silent image drop.
 */
export function visionDegradationMessage(
  messages: ChatMessage[],
  config: VisionRouterConfig,
): string | null {
  if (!config.visionModel && hasImageContent(messages)) {
    return (
      "You sent an image, but no vision-capable model is configured. " +
      "Set VISION_MODEL in your environment (e.g., VISION_MODEL=openai/qwen-vl-max) " +
      "to enable image understanding, or use a model that natively supports vision."
    );
  }
  return null;
}
