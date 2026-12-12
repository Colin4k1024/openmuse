import assert from "node:assert/strict";
import { test } from "node:test";
import {
  invalidModelString,
  ModelRouter,
  unknownProvider,
} from "../apps/server/src/provider/router.ts";
import type {
  ModelCapabilities,
  ModelEvent,
  ModelProvider,
} from "../apps/server/src/provider/types.ts";

/** Stub provider that records the modelId passed to it. */
function stubProvider(modelId: string): ModelProvider {
  return {
    modelId,
    providerName: "stub",
    async *chat(): AsyncIterable<ModelEvent> {
      yield { type: "finish", finishReason: "stop" };
    },
    capabilities(): ModelCapabilities {
      return {
        maxContextTokens: 1000,
        supportsVision: false,
        supportsToolCalling: false,
        supportsStreaming: true,
      };
    },
  };
}

test("resolves openai/gpt-5 to the OpenAI factory", () => {
  const router = new ModelRouter({
    openai: stubProvider,
  });
  const provider = router.resolve("openai/gpt-5");
  assert.equal(provider.modelId, "gpt-5");
  assert.equal(provider.providerName, "stub");
});

test("resolves anthropic/claude-sonnet-4.5 to the Anthropic factory", () => {
  const router = new ModelRouter({
    anthropic: stubProvider,
  });
  const provider = router.resolve("anthropic/claude-sonnet-4.5");
  assert.equal(provider.modelId, "claude-sonnet-4.5");
});

test("resolves google/gemini-2.5-pro to the Google factory", () => {
  const router = new ModelRouter({
    google: stubProvider,
  });
  const provider = router.resolve("google/gemini-2.5-pro");
  assert.equal(provider.modelId, "gemini-2.5-pro");
});

test("resolves grok/grok-3 to the Grok factory", () => {
  const router = new ModelRouter({
    grok: stubProvider,
  });
  const provider = router.resolve("grok/grok-3");
  assert.equal(provider.modelId, "grok-3");
});

test("xai prefix is a separate alias that must be registered explicitly", () => {
  const router = new ModelRouter({
    xai: stubProvider,
  });
  const provider = router.resolve("xai/grok-3");
  assert.equal(provider.modelId, "grok-3");
});

test("provider name matching is case-insensitive", () => {
  const router = new ModelRouter({
    openai: stubProvider,
  });
  assert.equal(router.resolve("OpenAI/gpt-5").modelId, "gpt-5");
  assert.equal(router.resolve("OPENAI/gpt-5").modelId, "gpt-5");
  assert.equal(router.resolve("openai/gpt-5").modelId, "gpt-5");
});

test("factory receives only the model portion, trimmed", () => {
  let received = "";
  const router = new ModelRouter({
    openai: (id) => {
      received = id;
      return stubProvider(id);
    },
  });
  router.resolve("openai/ gpt-5 ");
  assert.equal(received, "gpt-5");
});

test("rejects malformed model strings", () => {
  const router = new ModelRouter({ openai: stubProvider });
  for (const spec of ["", " ", "openai", "openai/", "openai/  "]) {
    assert.throws(() => router.resolve(spec), { name: "Error", message: /Invalid model string/ });
  }
});

test("rejects unknown provider prefixes", () => {
  const router = new ModelRouter({ openai: stubProvider });
  assert.throws(() => router.resolve("unknown/model"), {
    name: "Error",
    message: /Unknown provider/,
  });
});

test("rejects provider not registered even if valid-looking", () => {
  const router = new ModelRouter({});
  assert.throws(() => router.resolve("openai/gpt-5"), {
    name: "Error",
    message: /Unknown provider.*openai/,
  });
});

test("availableProviders lists registered prefixes", () => {
  const router = new ModelRouter({
    openai: stubProvider,
    anthropic: stubProvider,
    google: stubProvider,
  });
  const providers = router.availableProviders();
  assert.deepEqual(providers.sort(), ["anthropic", "google", "openai"]);
});

test("invalidModelString includes the malformed spec in the error", () => {
  const err = invalidModelString("bogus");
  assert.match(err.message, /bogus/);
  assert.match(err.message, /Invalid model string/);
});

test("unknownProvider names the provider and spec in the error", () => {
  const err = unknownProvider("foo", "foo/bar");
  assert.match(err.message, /foo/);
  assert.match(err.message, /foo\/bar/);
  assert.match(err.message, /Unknown provider/);
});

test("resolve with a colon separator instead of slash", () => {
  // The existing codebase uses both / and : as separators
  const router = new ModelRouter({ openai: stubProvider });
  const provider = router.resolve("openai:gpt-5");
  assert.equal(provider.modelId, "gpt-5");
});
