import assert from "node:assert/strict";
import { test } from "node:test";
import { invalidModelString, unknownProvider } from "../apps/server/src/provider/router.ts";

const spec = "deepseek/deepseek-v4.1-flash";

test("unknown provider returns an error with the provider name", () => {
  const err = unknownProvider("deepseek", spec);
  assert.match(err.message, /Unknown provider "deepseek"/);
  assert.match(err.message, /deepseek\/deepseek-v4.1-flash/);
});

test("unknown provider lists supported providers", () => {
  const err = unknownProvider("foobar", "foobar/model");
  assert.match(err.message, /openai/);
  assert.match(err.message, /anthropic/);
  assert.match(err.message, /grok/);
});

test("invalid model string explains the provider/model form", () => {
  for (const bad of ["bare-model", "", "  "]) {
    assert.throws(
      () => {
        throw invalidModelString(bad);
      },
      {
        message: /Invalid model string/,
      },
    );
  }
});
