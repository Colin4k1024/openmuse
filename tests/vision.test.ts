import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChatMessage } from "../apps/server/src/provider/types.ts";
import { hasImageContent, mapContentParts } from "../apps/server/src/provider/vision.ts";
import {
  selectVisionModel,
  visionDegradationMessage,
} from "../apps/server/src/provider/vision-router.ts";

// ── mapContentParts ─────────────────────────────────────────────────────

test("mapContentParts — text-only parts for OpenAI", () => {
  const parts = [{ type: "text" as const, text: "Hello" }];
  const result = mapContentParts(parts, "openai") as Array<{ type: string; text?: string }>;
  assert.equal(result.length, 1);
  assert.equal(result[0].type, "text");
  assert.equal(result[0].text, "Hello");
});

test("mapContentParts — image_url for OpenAI (data URI)", () => {
  const parts = [
    { type: "text" as const, text: "What is this?" },
    {
      type: "image_url" as const,
      image_url: { url: "data:image/png;base64,iVBORw0KGgo=", detail: "high" as const },
    },
  ];
  const result = mapContentParts(parts, "openai") as Array<Record<string, unknown>>;
  assert.equal(result.length, 2);
  assert.equal(result[0].type, "text");
  const img = result[1] as { type: string; image_url: { url: string; detail: string } };
  assert.equal(img.type, "image_url");
  assert.ok(img.image_url.url.startsWith("data:image/png"));
  assert.equal(img.image_url.detail, "high");
});

test("mapContentParts — Anthropic base64 image", () => {
  const parts = [
    {
      type: "image_url" as const,
      image_url: { url: "data:image/jpeg;base64,/9j/4AAQ" },
    },
  ];
  const result = mapContentParts(parts, "anthropic") as Array<Record<string, unknown>>;
  assert.equal(result.length, 1);
  const img = result[0] as {
    type: string;
    source: { type: string; media_type: string; data: string };
  };
  assert.equal(img.type, "image");
  assert.equal(img.source.type, "base64");
  assert.equal(img.source.media_type, "image/jpeg");
  assert.equal(img.source.data, "/9j/4AAQ");
});

test("mapContentParts — Anthropic URL image", () => {
  const parts = [
    {
      type: "image_url" as const,
      image_url: { url: "https://example.com/cat.jpg" },
    },
  ];
  const result = mapContentParts(parts, "anthropic") as Array<Record<string, unknown>>;
  const img = result[0] as { type: string; source: { type: string; url: string } };
  assert.equal(img.type, "image");
  assert.equal(img.source.type, "url");
  assert.equal(img.source.url, "https://example.com/cat.jpg");
});

test("mapContentParts — Google inlineData image", () => {
  const parts = [
    {
      type: "image_url" as const,
      image_url: { url: "data:image/png;base64,abc123" },
    },
  ];
  const result = mapContentParts(parts, "google") as Array<Record<string, unknown>>;
  const img = result[0] as { inlineData: { mimeType: string; data: string } };
  assert.equal(img.inlineData.mimeType, "image/png");
  assert.equal(img.inlineData.data, "abc123");
});

test("mapContentParts — Grok (OpenAI-compatible format)", () => {
  const parts = [
    { type: "text" as const, text: "Describe" },
    {
      type: "image_url" as const,
      image_url: { url: "data:image/webp;base64,UklGRg==" },
    },
  ];
  const result = mapContentParts(parts, "grok") as Array<Record<string, unknown>>;
  assert.equal(result.length, 2);
  assert.equal((result[0] as { type: string }).type, "text");
  assert.equal((result[1] as { type: string }).type, "image_url");
});

// ── hasImageContent ──────────────────────────────────────────────────────

test("hasImageContent — detects image in user message", () => {
  const msgs = [
    {
      role: "user",
      content: [
        { type: "text", text: "Hi" },
        { type: "image_url", image_url: { url: "data:x" } },
      ],
    },
  ];
  assert.equal(hasImageContent(msgs), true);
});

test("hasImageContent — no image in text-only message", () => {
  const msgs = [{ role: "user", content: "Hello" }];
  assert.equal(hasImageContent(msgs), false);
});

test("hasImageContent — image in assistant message is ignored", () => {
  const msgs = [
    { role: "assistant", content: [{ type: "image_url", image_url: { url: "data:x" } }] },
  ];
  assert.equal(hasImageContent(msgs), false);
});

// ── selectVisionModel ────────────────────────────────────────────────────

test("selectVisionModel — routes to vision model when image present", () => {
  const msgs: ChatMessage[] = [
    {
      role: "user",
      content: [
        { type: "text", text: "What is this?" },
        { type: "image_url", image_url: { url: "data:image/png;base64,xx" } },
      ],
    },
  ];
  const result = selectVisionModel(msgs, {
    textModel: "openai/deepseek-v4-pro",
    visionModel: "openai/qwen-vl-max",
  });
  assert.equal(result.model, "openai/qwen-vl-max");
  assert.equal(result.needsVision, true);
});

test("selectVisionModel — uses text model when no image", () => {
  const msgs: ChatMessage[] = [{ role: "user", content: "Hello" }];
  const result = selectVisionModel(msgs, {
    textModel: "openai/deepseek-v4-pro",
    visionModel: "openai/qwen-vl-max",
  });
  assert.equal(result.model, "openai/deepseek-v4-pro");
  assert.equal(result.needsVision, false);
});

test("selectVisionModel — uses text model when visionModel not configured", () => {
  const msgs: ChatMessage[] = [
    { role: "user", content: [{ type: "image_url", image_url: { url: "data:x" } }] },
  ];
  const result = selectVisionModel(msgs, {
    textModel: "openai/deepseek-v4-pro",
    // no visionModel
  });
  assert.equal(result.model, "openai/deepseek-v4-pro");
  assert.equal(result.needsVision, false);
});

// ── visionDegradationMessage (Q1) ────────────────────────────────────────

test("visionDegradationMessage — returns prompt when image present but no vision model", () => {
  const msgs: ChatMessage[] = [
    { role: "user", content: [{ type: "image_url", image_url: { url: "data:x" } }] },
  ];
  const msg = visionDegradationMessage(msgs, {
    textModel: "openai/deepseek-v4-pro",
    // no visionModel
  });
  assert.ok(msg);
  assert.ok(msg!.includes("VISION_MODEL"));
  assert.ok(msg!.includes("no vision-capable model"));
});

test("visionDegradationMessage — returns null when vision model is configured", () => {
  const msgs: ChatMessage[] = [
    { role: "user", content: [{ type: "image_url", image_url: { url: "data:x" } }] },
  ];
  const msg = visionDegradationMessage(msgs, {
    textModel: "openai/deepseek-v4-pro",
    visionModel: "openai/qwen-vl-max",
  });
  assert.equal(msg, null);
});

test("visionDegradationMessage — returns null for text-only messages", () => {
  const msgs: ChatMessage[] = [{ role: "user", content: "Hello" }];
  const msg = visionDegradationMessage(msgs, {
    textModel: "openai/deepseek-v4-pro",
  });
  assert.equal(msg, null);
});

// ── ModelCapabilities: vision model detection ────────────────────────────

test("OpenAI capabilities — vision model detected", async () => {
  const { OpenAIProvider } = await import("../apps/server/src/provider/openai.ts");
  // qwen-vl-max should be detected as vision-capable
  const provider = new OpenAIProvider("qwen-vl-max", {
    apiKey: "sk-test",
    chatCompletions: true,
  });
  assert.equal(provider.capabilities().supportsVision, true);
});

test("OpenAI capabilities — non-vision model returns false", async () => {
  const { OpenAIProvider } = await import("../apps/server/src/provider/openai.ts");
  // deepseek-v4-pro is not in the known vision list
  const provider = new OpenAIProvider("deepseek-v4-pro", {
    apiKey: "sk-test",
    chatCompletions: true,
  });
  assert.equal(provider.capabilities().supportsVision, false);
});

test("OpenAI capabilities — DALL-E has image generation support", async () => {
  const { OpenAIProvider } = await import("../apps/server/src/provider/openai.ts");
  const provider = new OpenAIProvider("dall-e-3", {
    apiKey: "sk-test",
    chatCompletions: true,
  });
  const caps = provider.capabilities();
  assert.equal(caps.supportsImageGeneration, true);
  assert.ok(caps.imageGenerationModels?.includes("dall-e-3"));
});

test("Grok capabilities — grok-3-vision model returns vision true", async () => {
  const { GrokProvider } = await import("../apps/server/src/provider/grok.ts");
  const provider = new GrokProvider("grok-3-vision", { apiKey: "sk-test" });
  assert.equal(provider.capabilities().supportsVision, true);
});

test("Grok capabilities — grok base model returns vision false", async () => {
  const { GrokProvider } = await import("../apps/server/src/provider/grok.ts");
  const provider = new GrokProvider("grok-2", { apiKey: "sk-test" });
  assert.equal(provider.capabilities().supportsVision, false);
});

// ── DashScope image provider construction ────────────────────────────────

test("DashScopeImageProvider — reports image generation capabilities", async () => {
  const { DashScopeImageProvider } = await import("../apps/server/src/provider/dashscope-image.ts");
  const provider = new DashScopeImageProvider({ apiKey: "sk-test", model: "wanx2.1-t2i-turbo" });
  const caps = provider.capabilities();
  assert.equal(caps.supportsImageGeneration, true);
  assert.ok(caps.imageGenerationModels?.includes("wanx2.1-t2i-turbo"));
  assert.equal(caps.supportsVision, false);
  assert.equal(caps.supportsToolCalling, false);
});
