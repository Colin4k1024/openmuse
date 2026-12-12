/**
 * ContentPart helpers — no React Native dependencies so they work in Node tests.
 *
 * Builds message content from text and optional images for multimodal chat.
 */

import type { ContentPart } from "./stores/ag-ui-types";

/**
 * Build a ContentPart[] from text and optional images.
 * Returns a plain string when there are no images (backward compatible).
 */
export function buildContentParts(
  text: string,
  images?: Array<{ dataUrl: string }>,
): string | ContentPart[] {
  const parts: ContentPart[] = [];
  if (text.trim()) {
    parts.push({ type: "text", text: text.trim() });
  }
  if (images?.length) {
    for (const img of images) {
      parts.push({
        type: "image_url",
        image_url: { url: img.dataUrl },
      });
    }
  }
  // If no images, return plain string for backward compatibility
  if (!images?.length) return text.trim();
  // If there are images but no text, still use ContentPart[] (just images)
  return parts;
}

/**
 * Extract image data URLs from a message's content.
 * Returns an empty array for string content or non-image parts.
 */
export function extractImageUrls(content: unknown): string[] {
  if (typeof content === "string") return [];
  if (!Array.isArray(content)) return [];
  return content
    .filter(
      (part: unknown) =>
        typeof part === "object" &&
        part !== null &&
        (part as Record<string, unknown>).type === "image_url",
    )
    .map((part: unknown) => (part as Record<string, unknown>).image_url as Record<string, unknown>)
    .filter((iu): iu is Record<string, unknown> => iu !== null && typeof iu === "object")
    .map((iu) => String(iu.url ?? ""));
}