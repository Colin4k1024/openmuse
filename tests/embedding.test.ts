import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createEmbeddingProvider,
  createGeminiEmbeddingProvider,
  createOpenAIEmbeddingProvider,
  createStubEmbeddingProvider,
  type EmbeddingProvider,
} from "../apps/server/src/engine/embedding.ts";

// ── Stub provider ─────────────────────────────────────────────────────────

test("stub embedding is deterministic", async () => {
  const provider = createStubEmbeddingProvider(16);
  const a1 = await provider.embed(["hello world"]);
  const a2 = await provider.embed(["hello world"]);
  assert.equal(a1.length, 1);
  assert.equal(a1[0].length, 16);
  assert.deepStrictEqual(Array.from(a1[0]), Array.from(a2[0]));
});

test("stub embedding produces similar vectors for similar texts", async () => {
  const provider = createStubEmbeddingProvider(128);
  const [v1] = await provider.embed(["peanut allergy school snacks"]);
  const [v2] = await provider.embed(["peanut allergy"]);
  const [v3] = await provider.embed(["favorite color blue"]);

  // Cosine similarity between v1 and v2 (both about peanuts) should be higher
  // than between v1 and v3 (different topics).
  const dot12 = dotProduct(v1, v2);
  const dot13 = dotProduct(v1, v3);
  assert.ok(
    dot12 > dot13,
    `Expected similar texts to be closer: dot12=${dot12.toFixed(4)} dot13=${dot13.toFixed(4)}`,
  );
});

test("stub embedding handles empty and CJK text", async () => {
  const provider = createStubEmbeddingProvider(8);
  const results = await provider.embed(["", "你好世界", "hello"]);
  assert.equal(results.length, 3);
  // Empty text → zero vector
  for (const v of results[0]) assert.equal(v, 0);
  // Non-empty texts produce non-zero vectors
  assert.ok(results[1].some((v) => v !== 0));
  assert.ok(results[2].some((v) => v !== 0));
});

test("stub provider reports correct modelId and dimensions", () => {
  const provider = createStubEmbeddingProvider(256);
  assert.equal(provider.modelId, "stub/deterministic");
  assert.equal(provider.dimensions, 256);
});

// ── Factory auto-detect ───────────────────────────────────────────────────

test("createEmbeddingProvider returns stub when no API keys set", () => {
  // Unset env vars to ensure stub path.
  const prevOpenai = process.env.OPENAI_API_KEY;
  const prevGoogle = process.env.GOOGLE_API_KEY;
  delete process.env.OPENAI_API_KEY;
  delete process.env.GOOGLE_API_KEY;
  try {
    const provider = createEmbeddingProvider();
    assert.match(provider.modelId, /stub/);
  } finally {
    if (prevOpenai) process.env.OPENAI_API_KEY = prevOpenai;
    if (prevGoogle) process.env.GOOGLE_API_KEY = prevGoogle;
  }
});

test("createEmbeddingProvider prefers OpenAI over Gemini", () => {
  const prevOpenai = process.env.OPENAI_API_KEY;
  const prevGoogle = process.env.GOOGLE_API_KEY;
  delete process.env.OPENAI_API_KEY;
  delete process.env.GOOGLE_API_KEY;
  try {
    process.env.OPENAI_API_KEY = "sk-test";
    process.env.GOOGLE_API_KEY = "g-test";
    const provider = createEmbeddingProvider();
    assert.match(provider.modelId, /openai/);
  } finally {
    if (prevOpenai) process.env.OPENAI_API_KEY = prevOpenai;
    else delete process.env.OPENAI_API_KEY;
    if (prevGoogle) process.env.GOOGLE_API_KEY = prevGoogle;
    else delete process.env.GOOGLE_API_KEY;
  }
});

// ── OpenAI provider (constructor only — no network calls) ──────────────────

test("OpenAI embedding provider requires API key", () => {
  const prevKey = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  try {
    assert.throws(() => createOpenAIEmbeddingProvider(), {
      message: /OPENAI_API_KEY/,
    });
  } finally {
    if (prevKey) process.env.OPENAI_API_KEY = prevKey;
  }
});

test("OpenAI embedding provider reports correct modelId", () => {
  const prevKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "sk-test";
  try {
    const provider = createOpenAIEmbeddingProvider();
    assert.match(provider.modelId, /openai/);
    assert.equal(provider.dimensions, 1536);
  } finally {
    if (prevKey) process.env.OPENAI_API_KEY = prevKey;
    else delete process.env.OPENAI_API_KEY;
  }
});

// ── Gemini provider (constructor only — no network calls) ──────────────────

test("Gemini embedding provider requires API key", () => {
  const prevKey = process.env.GOOGLE_API_KEY;
  delete process.env.GOOGLE_API_KEY;
  try {
    assert.throws(() => createGeminiEmbeddingProvider(), {
      message: /GOOGLE_API_KEY/,
    });
  } finally {
    if (prevKey) process.env.GOOGLE_API_KEY = prevKey;
  }
});

test("Gemini embedding provider reports correct modelId", () => {
  const prevKey = process.env.GOOGLE_API_KEY;
  process.env.GOOGLE_API_KEY = "g-test";
  try {
    const provider = createGeminiEmbeddingProvider();
    assert.match(provider.modelId, /google/);
  } finally {
    if (prevKey) process.env.GOOGLE_API_KEY = prevKey;
    else delete process.env.GOOGLE_API_KEY;
  }
});

// ── Helpers ───────────────────────────────────────────────────────────────

function dotProduct(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
}
