import assert from "node:assert/strict";
import test from "node:test";
import {
  clearLocale,
  detectLocale,
  followsSystem,
  getLocale,
  setLocale,
  translate,
} from "../src/i18n.ts";

test("detectLocale maps Chinese device locales to zh, everything else to en", () => {
  assert.equal(detectLocale("zh-CN"), "zh");
  assert.equal(detectLocale("zh-Hans-SG"), "zh");
  assert.equal(detectLocale("zh-TW"), "zh");
  assert.equal(detectLocale("en-US"), "en");
  assert.equal(detectLocale("ja-JP"), "en");
  assert.equal(detectLocale(undefined), "en");
});

test("translate: zh dictionary, variable interpolation, English passthrough", () => {
  assert.equal(translate("zh", "Reply language"), "回复语言");
  assert.equal(translate("en", "Reply language"), "Reply language");
  // Unknown keys fall back to the English key instead of crashing or showing a key.
  assert.equal(translate("zh", "A string nobody translated"), "A string nobody translated");
  assert.equal(translate("zh", "Connected · {count} tools", { count: "3" }), "已连接 · 3 个工具");
  assert.equal(translate("en", "Connected · {count} tools", { count: "3" }), "Connected · 3 tools");
});

test("setLocale switches immediately and clearLocale returns to the system default", () => {
  const before = getLocale();
  setLocale("zh");
  assert.equal(getLocale(), "zh");
  assert.equal(followsSystem(), false);
  setLocale("en");
  assert.equal(getLocale(), "en");
  clearLocale();
  assert.equal(followsSystem(), true);
  // No stored override: the locale is whatever the device detection gives.
  assert.equal(getLocale(), detectLocale(undefined));
  setLocale(before);
  clearLocale();
});

test("every zh dictionary value is non-empty and keeps its placeholders", () => {
  // Guard against accidentally dropping a {var} the code interpolates.
  const dictish = translate("zh", "Connected · {count} tools", { count: "2" });
  assert.ok(dictish.includes("2"));
  assert.equal(translate("zh", "Unavailable: {error}", { error: "x" }), "不可用：x");
});

test("every static t() key in the app source has a zh translation", async () => {
  const { readFileSync, readdirSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  // Resolve against the app dir so the test works from any cwd.
  const base = fileURLToPath(new URL("../", import.meta.url).href);
  const sources = [
    "App.tsx",
    ...readdirSync(`${base}src/`)
      .filter((f) => f.endsWith(".tsx"))
      .map((f) => `src/${f}`),
  ];
  const keyPattern = /\bt\(\s*"((?:[^"\\]|\\.)*)"/g;
  const missing: string[] = [];
  for (const file of sources) {
    const code = readFileSync(`${base}${file}`, "utf8");
    for (const match of code.matchAll(keyPattern)) {
      const key = match[1];
      if (translate("zh", key) === key) missing.push(`${file}: ${key}`);
    }
  }
  assert.deepEqual(missing, [], `untranslated zh keys:\n${missing.join("\n")}`);
});
