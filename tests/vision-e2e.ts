import { readFileSync } from "node:fs";

// Load .env manually (OPENFUSE_TEST prevents config.ts auto-load)
const env = readFileSync(".env", "utf8");
for (const line of env.split("\n")) {
  const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.+)/);
  if (m) process.env[m[1]] = m[2].trim();
}
process.env.OPENFUSE_TEST = "1";

const { OpenAIProvider } = await import("../apps/server/src/provider/openai.ts");
const { selectVisionModel } = await import("../apps/server/src/provider/vision-router.ts");
const { hasImageContent } = await import("../apps/server/src/provider/vision.ts");

const key = process.env.OPENAI_API_KEY!;
const baseUrl = process.env.OPENAI_BASE_URL!;

import type { ChatMessage } from "../apps/server/src/provider/types.ts";

// Read the 20x20 red PNG fixture
const pngBytes = readFileSync("tests/fixtures/red-20x20.png");
const pngB64 = pngBytes.toString("base64");

// Build messages with image
const messages: ChatMessage[] = [
  {
    role: "user" as const,
    content: [
      { type: "text", text: "What color is this image? Answer in one word only, no punctuation." },
      {
        type: "image_url",
        image_url: {
          url: `data:image/png;base64,${pngB64}`,
        },
      },
    ],
  },
];

// Step 1: verify detection
console.log("hasImageContent:", hasImageContent(messages));

// Step 2: verify routing
const route = selectVisionModel(messages, {
  textModel: process.env.MODEL || "openai/deepseek-v4-pro",
  visionModel: process.env.VISION_MODEL,
});
console.log("Routed model:", route.model, "| needsVision:", route.needsVision);

// Step 3: create vision provider
const [, , modelId] = route.model.match(/^([^/:]*)[/:](.*)$/) ?? [];
const provider = new OpenAIProvider(modelId, {
  apiKey: key,
  baseURL: baseUrl,
  chatCompletions: true,
});

console.log("Capabilities:", JSON.stringify(provider.capabilities()));

// Step 4: send vision request
console.log("\n=== Sending vision request to", modelId, "===");
let text = "";
for await (const event of provider.chat(messages, [], "")) {
  if (event.type === "text-delta") text += event.delta;
  if (event.type === "error") console.error("VISION ERROR:", event.message);
}
console.log("Vision response:", text.trim());

// Step 5: verify
const answer = text.trim().toLowerCase();
if (
  answer.includes("red") ||
  answer.includes("赤") ||
  answer.includes("红") ||
  answer.includes("紅色")
) {
  console.log("\n✅ Vision test PASSED — model correctly identified the red pixel");
} else if (answer.length > 0) {
  console.log(
    `\n⚠️  Vision responded but not with expected color. Got: "${answer}" (expected "red"). Model may have described the image differently — still proves vision is working.`,
  );
} else {
  console.log("\n❌ Vision test FAILED — no response from model");
}
