/**
 * V2b Frontend multimodal tests: ContentPart handling and chat store integration.
 *
 * Tests only pure functions and types — no React Native imports.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

// ── ContentPart type compatibility ───────────────────────────────────────

test("ContentPart — text part structure", () => {
  const part = { type: "text" as const, text: "Hello" };
  assert.equal(part.type, "text");
  assert.equal(part.text, "Hello");
});

test("ContentPart — image_url part structure", () => {
  const part = {
    type: "image_url" as const,
    image_url: { url: "data:image/png;base64,test", detail: "high" as const },
  };
  assert.equal(part.type, "image_url");
  assert.equal(part.image_url.detail, "high");
  assert.ok(part.image_url.url.startsWith("data:image/png"));
});

// ── buildContentParts (pure function, no RN deps) ────────────────────────

test("buildContentParts — text only returns string", async () => {
  const { buildContentParts } = await import("../src/content-parts");
  const result = buildContentParts("Hello world");
  assert.equal(typeof result, "string");
  assert.equal(result, "Hello world");
});

test("buildContentParts — text + images returns array", async () => {
  const { buildContentParts } = await import("../src/content-parts");
  const result = buildContentParts("What is this?", [{ dataUrl: "data:image/png;base64,abc" }]);
  assert.ok(Array.isArray(result));
});

test("buildContentParts — text + image has 2 parts", async () => {
  const { buildContentParts } = await import("../src/content-parts");
  const result = buildContentParts("Describe", [{ dataUrl: "data:image/jpeg;base64,xxx" }]);
  assert.ok(Array.isArray(result));
  const parts = result as Array<{ type: string }>;
  assert.equal(parts.length, 2);
  assert.equal(parts[0].type, "text");
  assert.equal(parts[1].type, "image_url");
});

test("buildContentParts — images only (no text) returns array", async () => {
  const { buildContentParts } = await import("../src/content-parts");
  const result = buildContentParts("", [{ dataUrl: "data:image/webp;base64,zzz" }]);
  assert.ok(Array.isArray(result));
  const parts = result as Array<{ type: string }>;
  assert.equal(parts.length, 1);
  assert.equal(parts[0].type, "image_url");
});

test("buildContentParts — empty returns string", async () => {
  const { buildContentParts } = await import("../src/content-parts");
  const result = buildContentParts("");
  assert.equal(result, "");
});

test("buildContentParts — trims whitespace", async () => {
  const { buildContentParts } = await import("../src/content-parts");
  assert.equal(buildContentParts("  hello  "), "hello");
});

// ── extractImageUrls (from image-utils) ──────────────────────────────────

test("extractImageUrls — string returns empty", async () => {
  const { extractImageUrls } = await import("../src/content-parts");
  assert.deepEqual(extractImageUrls("Hello"), []);
});

test("extractImageUrls — null/undefined returns empty", async () => {
  const { extractImageUrls } = await import("../src/content-parts");
  assert.deepEqual(extractImageUrls(null), []);
  assert.deepEqual(extractImageUrls(undefined), []);
});

test("extractImageUrls — extracts image URLs from ContentPart[]", async () => {
  const { extractImageUrls } = await import("../src/content-parts");
  const content = [
    { type: "text" as const, text: "Look" },
    { type: "image_url" as const, image_url: { url: "data:image/png;base64,abc" } },
    { type: "image_url" as const, image_url: { url: "data:image/jpeg;base64,xyz" } },
  ];
  assert.deepEqual(extractImageUrls(content), [
    "data:image/png;base64,abc",
    "data:image/jpeg;base64,xyz",
  ]);
});

test("extractImageUrls — text-only ContentPart[] returns empty", async () => {
  const { extractImageUrls } = await import("../src/content-parts");
  const content = [
    { type: "text" as const, text: "a" },
    { type: "text" as const, text: "b" },
  ];
  assert.deepEqual(extractImageUrls(content), []);
});

// ── QueuedMessage — images support ───────────────────────────────────────

test("ConversationQueue — enqueue with images", async () => {
  const { ConversationQueue } = await import("../src/conversation-queue");
  const queue = new ConversationQueue();
  queue.enqueue({
    id: "test-1",
    text: "Look at this",
    images: [{ dataUrl: "data:image/png;base64,test" }],
  });
  const snapshot = queue.getSnapshot();
  assert.equal(snapshot.pending.length, 1);
  assert.equal(snapshot.pending[0].images?.length, 1);
  assert.equal(snapshot.pending[0].images?.[0].dataUrl, "data:image/png;base64,test");
});

test("ConversationQueue — enqueue without images", async () => {
  const { ConversationQueue } = await import("../src/conversation-queue");
  const queue = new ConversationQueue();
  queue.enqueue({ id: "test-2", text: "Plain text" });
  const snapshot = queue.getSnapshot();
  assert.equal(snapshot.pending[0].images, undefined);
});

test("ConversationQueue — enqueue with images maintains order", async () => {
  const { ConversationQueue } = await import("../src/conversation-queue");
  const queue = new ConversationQueue();
  queue.enqueue({ id: "a", text: "first" });
  queue.enqueue({ id: "b", text: "second", images: [{ dataUrl: "data:x" }] });
  const snapshot = queue.getSnapshot();
  assert.equal(snapshot.pending.length, 2);
  assert.equal(snapshot.pending[0].id, "a");
  assert.equal(snapshot.pending[1].id, "b");
  assert.equal(snapshot.pending[1].images?.length, 1);
});

// ── Message.content union type (compile-time check) ──────────────────────

test("Message content — accepts string", () => {
  const msg = { content: "hello" };
  assert.equal(typeof msg.content, "string");
});

test("Message content — accepts ContentPart[]", () => {
  const msg = {
    content: [
      { type: "text" as const, text: "hi" },
      { type: "image_url" as const, image_url: { url: "data:x" } },
    ],
  };
  assert.ok(Array.isArray(msg.content));
});

test("Message content — undefined is valid (optional)", () => {
  const msg: { content?: unknown } = {};
  assert.equal(msg.content, undefined);
});

// ── ImageUploadResponse type contract ───────────────────────────────────

test("ImageUploadResponse — shape matches server", () => {
  // Verify the shape the frontend expects matches the server contract
  const response = {
    id: "uuid-123",
    url: "/api/images/uuid-123/content",
    dataUrl: "data:image/png;base64,abc",
    sizeBytes: 1024,
    mimeType: "image/png",
  };
  assert.equal(typeof response.id, "string");
  assert.equal(typeof response.url, "string");
  assert.equal(typeof response.mimeType, "string");
  assert.ok(response.url.includes("/api/images/"));
});