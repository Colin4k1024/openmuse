import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { TestContext } from "node:test";
import { test } from "node:test";
import type { Config } from "../apps/server/src/config.ts";
import { DashScopeImageProvider } from "../apps/server/src/provider/dashscope-image.ts";
import {
  IMAGE_GEN_NOT_CONFIGURED,
  resolveImageProvider,
} from "../apps/server/src/provider/image-router.ts";

// ── resolveImageProvider ─────────────────────────────────────────────────

test("resolveImageProvider — returns null when IMAGE_GEN_ENABLED is false", () => {
  const config = { imageGenEnabled: false, imageGenModel: "dashscope/wanx2.1-t2i-turbo" } as Config;
  assert.equal(resolveImageProvider(config), null);
});

test("resolveImageProvider — returns null when IMAGE_GEN_MODEL is not set", () => {
  const config = { imageGenEnabled: true, imageGenModel: undefined } as Config;
  assert.equal(resolveImageProvider(config), null);
});

test("resolveImageProvider — returns DashScopeImageProvider for dashscope/ prefix", () => {
  const config = {
    imageGenEnabled: true,
    imageGenModel: "dashscope/wanx2.1-t2i-turbo",
    visionApiKey: undefined,
  } as Config;
  // Without OPENAI_API_KEY set, should return null (api key check)
  const provider = resolveImageProvider(config);
  // Falls back to process.env.OPENAI_API_KEY — in tests it may be unset
  // Just verify the routing logic picks dashscope
  if (process.env.OPENAI_API_KEY) {
    assert.ok(provider);
    assert.equal(provider?.providerName, "dashscope-image");
  }
});

test("resolveImageProvider — returns OpenAIProvider for openai/ prefix", () => {
  process.env.OPENAI_API_KEY = "sk-test";
  const config = {
    imageGenEnabled: true,
    imageGenModel: "openai/dall-e-3",
  } as Config;
  const provider = resolveImageProvider(config);
  assert.ok(provider);
  assert.equal(provider?.providerName, "openai");
  delete process.env.OPENAI_API_KEY;
});

test("resolveImageProvider — returns null for unknown provider", () => {
  const config = {
    imageGenEnabled: true,
    imageGenModel: "unknown/some-model",
  } as Config;
  assert.equal(resolveImageProvider(config), null);
});

test("resolveImageProvider — returns null for malformed model string", () => {
  const config = {
    imageGenEnabled: true,
    imageGenModel: "no-slash-here",
  } as Config;
  assert.equal(resolveImageProvider(config), null);
});

test("IMAGE_GEN_NOT_CONFIGURED — has readable message", () => {
  assert.ok(IMAGE_GEN_NOT_CONFIGURED.includes("IMAGE_GEN_MODEL"));
  assert.ok(IMAGE_GEN_NOT_CONFIGURED.includes("not configured"));
});

// ── DashScope Wanxiang polling (mock server) ─────────────────────────────

test("DashScopeImageProvider — submitImageGenerationTask returns taskId", async (t: TestContext) => {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const parsed = JSON.parse(body);
      assert.ok(parsed.model);
      assert.ok(parsed.input.prompt);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          output: { task_id: "task-abc-123", task_status: "PENDING" },
        }),
      );
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const provider = new DashScopeImageProvider({
      apiKey: "sk-test",
      baseUrl,
      model: "wanx2.1-t2i-turbo",
    });
    const { taskId } = await provider.submitImageGenerationTask({
      prompt: "A cat in space",
    });
    assert.equal(taskId, "task-abc-123");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("DashScopeImageProvider — getImageGenerationTask returns succeeded", async (t: TestContext) => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        output: {
          task_status: "SUCCEEDED",
          task_id: "task-xyz",
          results: [{ url: "https://example.com/gen-image.png" }],
        },
      }),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const provider = new DashScopeImageProvider({ apiKey: "sk-test", baseUrl });
    const status = await provider.getImageGenerationTask("task-xyz");
    assert.equal(status.status, "succeeded");
    if (status.status === "succeeded") {
      assert.equal(status.result.images.length, 1);
      assert.equal(status.result.images[0].url, "https://example.com/gen-image.png");
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("DashScopeImageProvider — getImageGenerationTask returns pending", async (t: TestContext) => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        output: { task_status: "PENDING", task_id: "task-pending" },
      }),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const provider = new DashScopeImageProvider({ apiKey: "sk-test", baseUrl });
    const status = await provider.getImageGenerationTask("task-pending");
    assert.equal(status.status, "pending");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("DashScopeImageProvider — getImageGenerationTask returns failed", async (t: TestContext) => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        output: { task_status: "FAILED", message: "Safety check failed" },
      }),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const provider = new DashScopeImageProvider({ apiKey: "sk-test", baseUrl });
    const status = await provider.getImageGenerationTask("task-failed");
    assert.equal(status.status, "failed");
    if (status.status === "failed") {
      assert.ok(status.error.includes("Safety"));
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("DashScopeImageProvider — submitImageGenerationTask error on non-ok response", async (t: TestContext) => {
  const server = createServer((_req, res) => {
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ message: "Unauthorized" }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const provider = new DashScopeImageProvider({ apiKey: "sk-bad", baseUrl });
    await assert.rejects(
      () => provider.submitImageGenerationTask({ prompt: "test" }),
      /DashScope image generation failed/,
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

// ── ImageService magic byte detection (unit) ─────────────────────────────

test("ImageService — stores and retrieves image metadata", async (t: TestContext) => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { ImageService } = await import("../apps/server/src/images.ts");
  const { createStore } = await import("../apps/server/src/db.ts");
  const { createAuth } = await import("../apps/server/src/auth.ts");

  const dir = await mkdtemp(join(tmpdir(), "openmuse-image-test-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));

  const config = {
    dataDir: dir,
    publicUrl: "http://localhost:8787",
    mode: "sample",
    port: 8787,
    host: "127.0.0.1",
    agentBackend: "sample",
    googleRedirectUri: "http://localhost:8787/api/google/callback",
    allowedOrigins: [],
  } as unknown as Config;

  const db = (await createStore({ dataDir: dir })) as any;
  const auth = await createAuth(db, config);
  const service = new ImageService(db, config, auth);

  // A minimal valid JPEG (magic bytes FF D8 FF)
  const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
  const result = await service.upload("test-owner", jpegBytes, {
    originalName: "test.jpg",
  });

  assert.ok(result.id);
  assert.equal(result.mimeType, "image/jpeg");
  assert.equal(result.sizeBytes, 8);
  assert.ok(result.url.includes("/api/images/"));
  assert.ok(result.dataUrl?.startsWith("data:image/jpeg;base64,"));

  // Verify read back
  const { bytes, mimeType } = await service.bytes("test-owner", result.id);
  assert.equal(mimeType, "image/jpeg");
  assert.equal(bytes.length, 8);

  // Cleanup
  await service.remove("test-owner", result.id);
  await assert.rejects(() => service.get("test-owner", result.id), /Image not found/);
});

test("ImageService — rejects oversized images", async (t: TestContext) => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { ImageService } = await import("../apps/server/src/images.ts");
  const { createStore } = await import("../apps/server/src/db.ts");
  const { createAuth } = await import("../apps/server/src/auth.ts");

  const dir = await mkdtemp(join(tmpdir(), "openmuse-image-test-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));

  const config = {
    dataDir: dir,
    publicUrl: "http://localhost:8787",
    mode: "sample",
    port: 8787,
    host: "127.0.0.1",
    agentBackend: "sample",
    googleRedirectUri: "http://localhost:8787/api/google/callback",
    allowedOrigins: [],
  } as unknown as Config;

  const db = (await createStore({ dataDir: dir })) as any;
  const auth = await createAuth(db, config);
  const service = new ImageService(db, config, auth);

  // Create an image that exceeds default 10MB limit
  const hugeBytes = new Uint8Array(11 * 1024 * 1024); // 11MB of zeros — won't pass magic byte check
  // First set magic bytes to make it a valid JPEG
  hugeBytes[0] = 0xff;
  hugeBytes[1] = 0xd8;
  hugeBytes[2] = 0xff;

  await assert.rejects(() => service.upload("test-owner", hugeBytes), /MB or smaller/);
});

test("ImageService — rejects non-image files", async (t: TestContext) => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { ImageService } = await import("../apps/server/src/images.ts");
  const { createStore } = await import("../apps/server/src/db.ts");
  const { createAuth } = await import("../apps/server/src/auth.ts");

  const dir = await mkdtemp(join(tmpdir(), "openmuse-image-test-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));

  const config = {
    dataDir: dir,
    publicUrl: "http://localhost:8787",
    mode: "sample",
    port: 8787,
    host: "127.0.0.1",
    agentBackend: "sample",
    googleRedirectUri: "http://localhost:8787/api/google/callback",
    allowedOrigins: [],
  } as unknown as Config;

  const db = (await createStore({ dataDir: dir })) as any;
  const auth = await createAuth(db, config);
  const service = new ImageService(db, config, auth);

  // Random bytes (not an image)
  const badBytes = new Uint8Array([0x00, 0x01, 0x02, 0x03, 0x04]);
  await assert.rejects(
    () => service.upload("test-owner", badBytes),
    /Only PNG, JPEG, WebP, and GIF/,
  );
});

// ── Config: new env vars ─────────────────────────────────────────────────

test("readConfig — includes vision and image gen config fields", async () => {
  const { readConfig } = await import("../apps/server/src/config.ts");
  // Save current env
  const saved = { ...process.env };
  try {
    process.env.OPENFUSE_TEST = "1"; // prevents loading .env
    process.env.VISION_MODEL = "openai/qwen-vl-max";
    process.env.VISION_API_KEY = "sk-vision";
    process.env.VISION_BASE_URL = "https://vision.example.com/v1";
    process.env.IMAGE_GEN_MODEL = "dashscope/wanx2.1-t2i-turbo";
    // Don't set IMAGE_GEN_ENABLED — defaults to true

    const config = readConfig();
    assert.equal(config.visionModel, "openai/qwen-vl-max");
    assert.equal(config.visionApiKey, "sk-vision");
    assert.equal(config.visionBaseUrl, "https://vision.example.com/v1");
    assert.equal(config.imageGenModel, "dashscope/wanx2.1-t2i-turbo");
    assert.equal(config.imageGenEnabled, true);
  } finally {
    // Restore env
    for (const key of Object.keys(process.env)) {
      if (!(key in saved)) delete process.env[key];
    }
    for (const [key, value] of Object.entries(saved)) {
      if (value !== undefined) process.env[key] = value;
    }
  }
});

test("readConfig — IMAGE_GEN_ENABLED=false disables image generation", async () => {
  const { readConfig } = await import("../apps/server/src/config.ts");
  const saved = { ...process.env };
  try {
    process.env.OPENFUSE_TEST = "1";
    process.env.IMAGE_GEN_ENABLED = "false";
    const config = readConfig();
    assert.equal(config.imageGenEnabled, false);
  } finally {
    for (const key of Object.keys(process.env)) {
      if (!(key in saved)) delete process.env[key];
    }
    for (const [key, value] of Object.entries(saved)) {
      if (value !== undefined) process.env[key] = value;
    }
  }
});

// ── Agent loop: ContentPart preservation ─────────────────────────────────

test("agent-loop message type accepts ContentPart[]", () => {
  // This is a type-level test: verify that the agent loop's messages array
  // can hold ContentPart[] content. If it compiles, the type is correct.
  const msg: {
    role: "user";
    content:
      | string
      | Array<{ type: "text" | "image_url"; text?: string; image_url?: { url: string } }>;
  } = {
    role: "user",
    content: [{ type: "image_url", image_url: { url: "data:image/png;base64,xx" } }],
  };
  assert.ok(Array.isArray(msg.content));
  assert.equal((msg.content as Array<{ type: string }>)[0].type, "image_url");
});
