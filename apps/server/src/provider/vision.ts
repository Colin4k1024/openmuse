import type { ContentPart } from "./types.ts";

/**
 * Map unified ContentPart[] to provider-native vision message formats.
 *
 * Each provider has a different wire format for multimodal content:
 * - OpenAI/Grok: `{ type: "image_url", image_url: { url } }` in a content array
 * - Anthropic: `{ type: "image", source: { type: "base64", media_type, data } }`
 * - Google: `{ inlineData: { mimeType, data } }`
 */
export function mapContentParts(
  parts: ContentPart[],
  provider: "openai" | "anthropic" | "google" | "grok",
): unknown[] {
  return parts.map((part) => {
    if (part.type === "text") {
      // OpenAI/Grok text part
      if (provider === "openai" || provider === "grok") {
        return { type: "text", text: part.text ?? "" };
      }
      // Anthropic text part
      if (provider === "anthropic") {
        return { type: "text", text: part.text ?? "" };
      }
      // Google text part
      if (provider === "google") {
        return { text: part.text ?? "" };
      }
      return { text: part.text ?? "" };
    }

    if (part.type === "image_url" && part.image_url) {
      const url = part.image_url.url;

      // OpenAI / Grok: pass through image_url as-is (supports data: URIs and https: URLs)
      if (provider === "openai" || provider === "grok") {
        return {
          type: "image_url",
          image_url: {
            url,
            detail: part.image_url.detail ?? "auto",
          },
        };
      }

      // Anthropic: convert to { type: "image", source: { type: "base64", media_type, data } }
      if (provider === "anthropic") {
        const match = url.match(/^data:([^;]*);base64,(.+)$/);
        if (!match) {
          // External URL — Anthropic supports image_url as well for some models
          return {
            type: "image",
            source: { type: "url", url },
          };
        }
        return {
          type: "image",
          source: { type: "base64", media_type: match[1], data: match[2] },
        };
      }

      // Google: convert to { inlineData: { mimeType, data } }
      if (provider === "google") {
        const match = url.match(/^data:([^;]*);base64,(.+)$/);
        if (!match) {
          // External URL — Google supports fileData for URLs
          return {
            fileData: { mimeType: "image/*", fileUri: url },
          };
        }
        return {
          inlineData: { mimeType: match[1], data: match[2] },
        };
      }
    }

    // Unknown part type — skip silently
    return { text: "" };
  });
}

/**
 * Check whether any message in the array contains an image content part.
 */
export function hasImageContent(
  messages: Array<{ role: string; content: string | unknown[] }>,
): boolean {
  return messages.some(
    (m) =>
      m.role === "user" &&
      Array.isArray(m.content) &&
      m.content.some(
        (p: unknown) =>
          typeof p === "object" &&
          p !== null &&
          (p as Record<string, unknown>).type === "image_url",
      ),
  );
}
