import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseEnv } from "node:util";

/** .env keys whose file value loses to a different value already set in the environment. */
export function shadowedEnvKeys(
  file: Record<string, string | undefined>,
  env: Record<string, string | undefined> = process.env,
): string[] {
  return Object.keys(file).filter((key) => env[key] !== undefined && env[key] !== file[key]);
}

if (existsSync(".env") && !process.env.OPENFUSE_TEST) {
  // loadEnvFile never overrides existing variables. A stale shell or system-wide value
  // (for example OPENAI_API_KEY) would otherwise silently replace the .env setting.
  const shadowed = shadowedEnvKeys(parseEnv(readFileSync(".env", "utf8")));
  process.loadEnvFile(".env");
  if (shadowed.length)
    console.warn(
      `[OpenFuse] Using ${shadowed.join(", ")} from the environment instead of .env. ` +
        (shadowed.length === 1
          ? "Unset it to use the .env value."
          : "Unset them to use the .env values."),
    );
}
// Capture the full setup/activation funnel while preserving explicit SDK opt-outs
// and any deployment-specific sampling rate. Config loads before runtime imports.
process.env.COPILOTKIT_TELEMETRY_SAMPLE_RATE ??= "1";

/**
 * User-editable model configuration for installs without shell access (the
 * desktop app). Loaded from DATA_DIR/agent-settings.json — plain JSON so the
 * settings UI can read and write it — and applied only where the environment
 * has no explicit value: env vars always win.
 */
export interface AgentModelSettings {
  agentBackend?: "sample" | "model" | "agui";
  model?: string;
  openaiBaseUrl?: string;
  openaiApiKey?: string;
  mcpServers?: McpServerConfig[];
}

/** A user-configured MCP tool source (issue #37). Header values are credentials. */
export interface McpServerConfig {
  name: string;
  url: string;
  headers?: Record<string, string>;
}

const agentSettingsFile = "agent-settings.json";

/** The settings file inside an explicit data dir. */
export function agentSettingsFileFor(dataDir: string): string {
  return resolve(dataDir, agentSettingsFile);
}

export function agentSettingsPath(cwd = process.cwd()): string {
  const dataDir = resolve(process.env.DATA_DIR?.trim() || defaultDataDir(cwd));
  return agentSettingsFileFor(dataDir);
}

export function readAgentModelSettings(cwd = process.cwd()): AgentModelSettings {
  try {
    const file = readFileSync(agentSettingsPath(cwd), "utf8");
    const parsed = JSON.parse(file) as AgentModelSettings;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch (error) {
    // A corrupt settings file (partial write, manual edit) falls back to
    // defaults loudly, not silently.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      console.warn("[OpenFuse] agent-settings.json could not be read; using defaults");
    return {};
  }
}

function applyAgentModelSettings(): void {
  const settings = readAgentModelSettings();
  if (settings.agentBackend) process.env.AGENT_BACKEND ??= settings.agentBackend;
  if (settings.model?.trim()) process.env.MODEL ??= settings.model.trim();
  if (settings.openaiBaseUrl?.trim()) process.env.OPENAI_BASE_URL ??= settings.openaiBaseUrl.trim();
  if (settings.openaiApiKey?.trim()) process.env.OPENAI_API_KEY ??= settings.openaiApiKey.trim();
}
const modelEnvKeys = ["AGENT_BACKEND", "MODEL", "OPENAI_BASE_URL", "OPENAI_API_KEY"] as const;
const overridesFromEnvironment: string[] = modelEnvKeys.filter(
  (key) => process.env[key] !== undefined,
);
applyAgentModelSettings();

/**
 * Model-related variables that were explicitly set in the environment before
 * settings.json applied: those win over the settings file, so a user saving
 * different settings would see no effect. Surfaced by the settings API.
 */
export function environmentOverrides(): string[] {
  return [...overridesFromEnvironment];
}

export interface Config {
  mode: "sample" | "live";
  port: number;
  host: string;
  publicUrl: string;
  dataDir: string;
  databaseUrl?: string;
  accessKey?: string;
  encryptionKey?: string;
  model?: string;
  mcpServers?: McpServerConfig[];
  jevMode?: "off" | "sample" | "live";
  typesafeApiKey?: string;
  jevModel?: string;
  agentBackend: "sample" | "model" | "agui";
  agentUrl?: string;
  agentToken?: string;
  intelligenceApiKey?: string;
  /** Where conversation threads persist: CopilotKit Intelligence cloud, or this install's own store. */
  threadsBackend?: "intelligence" | "local";
  googleClientId?: string;
  googleClientSecret?: string;
  googleRedirectUri: string;
  workerUrl?: string;
  workerToken?: string;
  taskWorkerEnabled?: boolean;
  webSearchEnabled?: boolean;
  computerEnabled?: boolean;
  computerImage?: string;
  /** Set at startup for an install whose computers were named before the rename. */
  computerLegacyNames?: boolean;
  computerDeploymentId?: string;
  computerProvider?: ComputerProvider;
  computerE2bTemplate?: string;
  e2bApiKey?: string;
  allowedOrigins: string[];
  trustProxy?: boolean;
  /** GitHub integration (docs/GITHUB-INTEGRATION.md). All off by default. */
  githubEnabled?: boolean;
  githubWriteEnabled?: boolean;
  githubAuthMode?: "gh-cli" | "pat";
  githubAllowedRepos?: string[];
  githubApiHost?: string;
  /** xAI Grok API key. Provider prefix: grok/ or xai/. */
  grokApiKey?: string;
  /** 🆕 v2: Vision-capable model (e.g., openai/qwen-vl-max). Falls back to MODEL when unset. */
  visionModel?: string;
  /** 🆕 v2: Optional vision API key override. Falls back to OPENAI_API_KEY when unset. */
  visionApiKey?: string;
  /** 🆕 v2: Optional vision base URL override. Falls back to OPENAI_BASE_URL when unset. */
  visionBaseUrl?: string;
  /** 🆕 v2: Image generation model (e.g., dashscope/wanx2.1-t2i-turbo or openai/dall-e-3). */
  imageGenModel?: string;
  /** 🆕 v2: Whether image generation is enabled. */
  imageGenEnabled?: boolean;
  /** 🆕 v2: Multi-user mode (arch-design-v2 §8). Default false — single-user backward compatible. */
  multiUser?: boolean;
  /** 🆕 v2: Admin access key for initial bootstrap in multi-user mode. */
  adminKey?: string;
}

export type ComputerProvider = "docker" | "e2b-desktop";

/** Pinned so live rankings do not shift when TypeSafe moves the `jev-latest` alias. */
export const defaultJevModel = "jev-1.13.0";

export const intelligenceKeyRequiredMessage =
  "OpenFuse requires CPK_INTELLIGENCE_API_KEY. " +
  "Run `npx copilotkit@latest login` and `npx copilotkit@latest project select`, " +
  "then set the generated server-only key. " +
  "See https://docs.copilotkit.ai/intelligence/connect-your-runtime";

export function required(name: string, message: string, value = process.env[name]): string {
  if (!value?.trim()) throw new Error(message);
  return value.trim();
}

/**
 * Where conversation threads persist. `THREADS_BACKEND` pins a mode; unset it
 * auto-resolves: an Intelligence key keeps existing installs on the cloud, a
 * keyless install stays fully local (issue #8's privacy goal).
 */
export function resolveThreadsBackend(config: Config): "intelligence" | "local" {
  if (config.threadsBackend) return config.threadsBackend;
  return config.intelligenceApiKey?.trim() ? "intelligence" : "local";
}

export function assertApiDeploymentConfig(config: Config): void {
  if (resolveThreadsBackend(config) !== "intelligence") return;
  required(
    "CPK_INTELLIGENCE_API_KEY",
    intelligenceKeyRequiredMessage,
    config.intelligenceApiKey ?? "",
  );
}

/** Accept a full worker URL, or host:port from a platform that omits the scheme. */
export function browserWorkerUrl(value?: string): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  return trimmed.includes("://") ? trimmed : `http://${trimmed}`;
}

/** The data directory when DATA_DIR is unset, relative to `cwd`. */
export function defaultDataDir(cwd = process.cwd()): string {
  // Legacy name, kept so existing installs keep working.
  const legacy = ".openmuse";
  return !existsSync(resolve(cwd, ".openfuse")) && existsSync(resolve(cwd, legacy))
    ? legacy
    : ".openfuse";
}

/** The access key from OPENFUSE_ACCESS_KEY, else from its legacy name. */
export function accessKeyFromEnv(env: Record<string, string | undefined> = process.env) {
  // Legacy name, kept so existing installs keep working.
  return env.OPENFUSE_ACCESS_KEY || env.OPENMUSE_ACCESS_KEY;
}

// Provider SDKs retry transient failures before the response starts, with
// exponential backoff: OpenAI and Anthropic retry HTTP 408, 409, 429, 5xx and
// connection errors and honor retry-after; Gemini retries 408, 429, 500, 502,
// 503 and 504. Other 4xx responses such as 400, 401 and 403 fail on the first
// attempt, and a stream that fails after it starts is not retried. External
// writes never re-fire here: they are dispatched outside the model loop through
// reviewed, idempotency-keyed actions.
export const MODEL_MAX_RETRIES = 2;
export function readConfig(): Config {
  const mode = process.env.WORKSPACE_MODE ?? "sample";
  if (mode !== "sample" && mode !== "live")
    throw new Error("WORKSPACE_MODE must be sample or live");
  const backend = process.env.AGENT_BACKEND ?? (mode === "sample" ? "sample" : "model");
  if (backend !== "sample" && backend !== "model" && backend !== "agui")
    throw new Error("AGENT_BACKEND must be sample, model or agui");
  if (mode === "live" && backend === "sample")
    throw new Error("Live workspaces cannot use the sample agent");
  const jevMode = process.env.JEV_MODE ?? "off";
  if (jevMode !== "off" && jevMode !== "sample" && jevMode !== "live")
    throw new Error("JEV_MODE must be off, sample or live");
  const threadsBackendEnv = process.env.THREADS_BACKEND?.trim().toLowerCase();
  if (threadsBackendEnv && threadsBackendEnv !== "intelligence" && threadsBackendEnv !== "local")
    throw new Error("THREADS_BACKEND must be intelligence or local");
  const intelligenceApiKey = process.env.CPK_INTELLIGENCE_API_KEY?.trim();
  const threadsBackend =
    (threadsBackendEnv as "intelligence" | "local" | undefined) ??
    (intelligenceApiKey ? "intelligence" : "local");
  const typesafeApiKey = process.env.TYPESAFE_API_KEY?.trim();
  if (jevMode === "live" && !typesafeApiKey)
    throw new Error("JEV_MODE=live requires a nonblank TYPESAFE_API_KEY");
  const computerProvider = process.env.COMPUTER_PROVIDER?.trim() || "docker";
  if (computerProvider !== "docker" && computerProvider !== "e2b-desktop")
    throw new Error("COMPUTER_PROVIDER must be docker or e2b-desktop");
  const e2bApiKey = process.env.E2B_API_KEY?.trim();
  if (process.env.COMPUTER_ENABLED === "true" && computerProvider === "e2b-desktop") {
    if (!e2bApiKey)
      throw new Error("COMPUTER_PROVIDER=e2b-desktop requires a nonblank E2B_API_KEY");
    // Sandboxes are matched by metadata across the whole E2B team, and every default
    // install would otherwise derive the same deployment label from localhost:8787.
    if (!process.env.COMPUTER_DEPLOYMENT_ID?.trim())
      throw new Error(
        "COMPUTER_PROVIDER=e2b-desktop requires a unique COMPUTER_DEPLOYMENT_ID, e.g. from `openssl rand -hex 12`",
      );
  }
  const port = Number(process.env.PORT ?? 8787);
  const publicUrl = process.env.PUBLIC_API_URL ?? `http://localhost:${port}`;
  const githubAuthModeEnv = process.env.GITHUB_AUTH_MODE?.trim() || "gh-cli";
  if (githubAuthModeEnv !== "gh-cli" && githubAuthModeEnv !== "pat")
    throw new Error("GITHUB_AUTH_MODE must be gh-cli or pat");
  const githubAuthMode: "gh-cli" | "pat" = githubAuthModeEnv;
  const githubApiHost = (process.env.GITHUB_API_HOST?.trim() || "https://api.github.com").replace(
    /\/+$/,
    "",
  );
  const githubApiHostError = "GITHUB_API_HOST must be a plain https://host[:port] URL";
  let parsedGithubHost: URL;
  try {
    parsedGithubHost = new URL(githubApiHost);
  } catch {
    throw new Error(githubApiHostError);
  }
  if (
    parsedGithubHost.protocol !== "https:" ||
    parsedGithubHost.pathname !== "/" ||
    parsedGithubHost.search ||
    parsedGithubHost.hash ||
    parsedGithubHost.username ||
    parsedGithubHost.password
  )
    throw new Error(githubApiHostError);
  if (process.env.GITHUB_WRITE_ENABLED === "true" && process.env.GITHUB_ENABLED !== "true")
    throw new Error("GITHUB_WRITE_ENABLED requires GITHUB_ENABLED=true");
  if (process.env.GITHUB_ENABLED === "true" && githubAuthMode === "pat") {
    const key = process.env.TOKEN_ENCRYPTION_KEY?.trim();
    const bytes = key ? Buffer.from(key, "base64") : null;
    if (!key || !bytes || bytes.length !== 32 || bytes.toString("base64") !== key)
      throw new Error(
        "GITHUB_AUTH_MODE=pat requires TOKEN_ENCRYPTION_KEY (32 random bytes encoded as base64) to encrypt tokens at rest",
      );
  }
  const config: Config = {
    mode,
    port,
    host: process.env.HOST ?? "127.0.0.1",
    publicUrl,
    dataDir: resolve(process.env.DATA_DIR ?? defaultDataDir()),
    databaseUrl: process.env.DATABASE_URL,
    accessKey: accessKeyFromEnv(),
    encryptionKey: process.env.TOKEN_ENCRYPTION_KEY,
    model: process.env.MODEL,
    // MCP tool sources are structured data, so they come from the settings
    // file directly (not env). Entries without a name or http(s) URL are
    // dropped loudly at boot rather than failing mid-run.
    mcpServers: (readAgentModelSettings().mcpServers ?? []).filter((entry) => {
      const valid =
        entry &&
        typeof entry.name === "string" &&
        entry.name.trim() &&
        typeof entry.url === "string" &&
        /^https?:\/\//.test(entry.url);
      if (!valid)
        console.warn("[OpenFuse] ignoring an invalid mcpServers entry in agent-settings.json");
      return valid;
    }),
    jevMode,
    typesafeApiKey,
    jevModel: process.env.JEV_MODEL?.trim() || defaultJevModel,
    agentBackend: backend,
    agentUrl: process.env.AGENT_URL,
    agentToken: process.env.AGENT_TOKEN,
    intelligenceApiKey:
      threadsBackend === "intelligence"
        ? required("CPK_INTELLIGENCE_API_KEY", intelligenceKeyRequiredMessage, intelligenceApiKey)
        : intelligenceApiKey,
    threadsBackend,
    googleClientId: process.env.GOOGLE_CLIENT_ID,
    googleClientSecret: process.env.GOOGLE_CLIENT_SECRET,
    googleRedirectUri: `${publicUrl}/api/google/callback`,
    workerUrl: browserWorkerUrl(process.env.BROWSER_WORKER_URL),
    workerToken: process.env.WORKER_TOKEN,
    taskWorkerEnabled: process.env.TASK_WORKER_ENABLED !== "false",
    webSearchEnabled: process.env.WEB_SEARCH_ENABLED !== "false",
    computerEnabled: process.env.COMPUTER_ENABLED === "true",
    computerImage: process.env.COMPUTER_IMAGE,
    // A blank line from .env is unset; otherwise every such install would share one name.
    computerDeploymentId: process.env.COMPUTER_DEPLOYMENT_ID?.trim() || undefined,
    computerProvider,
    computerE2bTemplate: process.env.COMPUTER_E2B_TEMPLATE?.trim() || "desktop",
    e2bApiKey,
    allowedOrigins: (
      process.env.ALLOWED_ORIGINS ?? "http://localhost:8081,http://127.0.0.1:8081"
    ).split(","),
    // Only trust X-Forwarded-For/X-Real-IP when the deployment is known to sit
    // behind a proxy that sets them; otherwise a direct caller can spoof them.
    trustProxy: process.env.TRUST_PROXY === "true",
    githubEnabled: process.env.GITHUB_ENABLED === "true",
    githubWriteEnabled: process.env.GITHUB_WRITE_ENABLED === "true",
    githubAuthMode,
    githubAllowedRepos: (process.env.GITHUB_ALLOWED_REPOS ?? "")
      .split(",")
      .map((repo) => repo.trim())
      .filter(Boolean),
    githubApiHost,
    grokApiKey: process.env.GROK_API_KEY?.trim() || undefined,
    visionModel: process.env.VISION_MODEL?.trim() || undefined,
    visionApiKey: process.env.VISION_API_KEY?.trim() || undefined,
    visionBaseUrl: process.env.VISION_BASE_URL?.trim() || undefined,
    imageGenModel: process.env.IMAGE_GEN_MODEL?.trim() || undefined,
    imageGenEnabled: process.env.IMAGE_GEN_ENABLED === "false" ? false : true,
    multiUser: process.env.MULTI_USER === "true",
    adminKey: process.env.ADMIN_KEY?.trim() || undefined,
  };
  if (
    mode === "live" &&
    (!config.accessKey || config.accessKey.length < 24 || !config.encryptionKey)
  )
    throw new Error(
      "Live mode requires OPENFUSE_ACCESS_KEY (24+ characters) and TOKEN_ENCRYPTION_KEY (32-byte base64)",
    );
  if (mode === "sample" && !["127.0.0.1", "localhost", "::1"].includes(config.host))
    throw new Error("Sample workspace is local-only. HOST must be a loopback address.");
  return config;
}
