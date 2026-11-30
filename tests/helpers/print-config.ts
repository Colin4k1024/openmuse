// Prints the effective model config after a fresh config load, as JSON.
// Used by tests/onboarding.test.ts to prove a settings file saved before a
// (re)start is picked up without any environment variables.
import { readConfig } from "../../apps/server/src/config.ts";

const config = readConfig();
process.stdout.write(
  JSON.stringify({
    backend: config.agentBackend,
    model: config.model ?? null,
    baseUrl: process.env.OPENAI_BASE_URL ?? null,
    hasKey: Boolean(process.env.OPENAI_API_KEY),
  }),
);
