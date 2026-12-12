import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { Hono } from "hono";
import { z } from "zod";
import type {
  AgentIdentity,
  AgentMemory,
  AgentNotification,
} from "../../../../packages/domain/src/agent.ts";
import { createTaskSchema } from "../../../../packages/domain/src/agent.ts";
import { type AgentModelSettings, agentSettingsFileFor, environmentOverrides } from "../config.ts";
import { AppError } from "../errors.ts";
import { createEmbeddingProvider } from "./embedding.ts";
import { buildExport } from "./export.ts";
import { deleteMemoryEmbedding, indexMemory } from "./memory-vector.ts";
import type { AgentService } from "./service.ts";

const text = z.string().trim().min(1).max(4000);

/** A plain http(s) URL without credentials, query or fragment. Empty means "clear". */
const plainHttpUrl = (label: string) =>
  z
    .string()
    .trim()
    .max(2048)
    .refine(
      (value) => {
        if (value === "") return true;
        try {
          const url = new URL(value);
          return (
            (url.protocol === "http:" || url.protocol === "https:") &&
            url.hostname.length > 0 &&
            !url.username &&
            !url.password &&
            !url.search &&
            !url.hash
          );
        } catch {
          return false;
        }
      },
      { message: `${label} must be a plain http(s) URL without credentials` },
    );

// User-configured MCP tool sources (issue #37). Header values are credentials
// and follow the API-key convention: masked on read, a resubmitted mask keeps
// the stored value.
const mcpServerSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(40)
    .regex(/^[a-z0-9][a-z0-9-]*$/, "name must be a lowercase slug (a-z, 0-9, -)"),
  url: plainHttpUrl("url").refine((value) => value !== "", "url is required"),
  headers: z.record(z.string().trim().min(1).max(100), z.string().max(4096)).optional(),
});

const modelSettingsSchema = z.object({
  // Matches Config.agentBackend; dropping "agui" here would silently
  // erase the backend choice of an agui install on the next save.
  agentBackend: z.enum(["sample", "model", "agui"]).optional(),
  model: z
    .string()
    .trim()
    .max(200)
    .refine((value) => value === "" || /^[A-Za-z0-9/._:-]+$/.test(value), {
      message: "model contains unsupported characters",
    })
    .optional(),
  openaiBaseUrl: plainHttpUrl("openaiBaseUrl").optional(),
  // An empty or omitted key KEEPS the stored one (the UI never sees the real
  // value, so it cannot echo it back); clearOpenaiApiKey removes it.
  openaiApiKey: z.string().trim().max(4096).optional(),
  clearOpenaiApiKey: z.boolean().optional(),
  // The full server list replaces the stored one when present; omit to keep.
  mcpServers: z.array(mcpServerSchema).max(20).optional(),
});

function maskSecret(value: string | undefined): string | undefined {
  if (!value) return undefined;
  return value.length <= 8 ? "•".repeat(value.length) : `${value.slice(0, 4)}…${value.slice(-4)}`;
}

/** The settings file content on disk, with the API key and MCP header credentials masked for display. */
function maskSettings(settings: AgentModelSettings) {
  return {
    ...settings,
    openaiApiKey: maskSecret(settings.openaiApiKey),
    mcpServers: settings.mcpServers?.map((server) => ({
      ...server,
      headers: server.headers
        ? Object.fromEntries(
            Object.entries(server.headers).map(([key, value]) => [key, maskSecret(value) ?? ""]),
          )
        : undefined,
    })),
  };
}

/** Atomic 0600 write: a crash can never leave a truncated settings file. */
function persistSettings(settings: AgentModelSettings, dataDir: string) {
  const target = agentSettingsFileFor(dataDir);
  mkdirSync(dataDir, { recursive: true });
  const temporary = `${target}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
  chmodSync(temporary, 0o600);
  renameSync(temporary, target);
}

function readSettings(dataDir: string): AgentModelSettings {
  try {
    const parsed = JSON.parse(readFileSync(agentSettingsFileFor(dataDir), "utf8"));
    return parsed && typeof parsed === "object" ? (parsed as AgentModelSettings) : {};
  } catch (error) {
    // Consistent with the config loader: a corrupt file is loud, a missing
    // one is normal.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      console.warn("[OpenFuse] agent-settings.json could not be read; using defaults");
    return {};
  }
}

/** Whether the disk settings differ from what this process booted with. */
function restartRequired(service: AgentService, settings: AgentModelSettings): boolean {
  // Keys that the environment overrides can never be applied by a restart,
  // so a pending difference on those must not nag forever.
  const overridden = new Set(environmentOverrides());
  const differs = (fileValue: unknown, envValue: string | undefined, envKey: string) =>
    overridden.has(envKey) ? false : fileValue !== (envValue || undefined);
  return (
    differs(settings.agentBackend, process.env.AGENT_BACKEND, "AGENT_BACKEND") ||
    differs(settings.model, process.env.MODEL, "MODEL") ||
    differs(settings.openaiBaseUrl, process.env.OPENAI_BASE_URL, "OPENAI_BASE_URL") ||
    // Compare the value, not just presence: a rotated key must report a
    // pending restart while the old one is still live.
    differs(settings.openaiApiKey, process.env.OPENAI_API_KEY, "OPENAI_API_KEY")
  );
}
const memorySchema = z.object({ text, source: z.string().trim().min(1).max(200).optional() });
const goalPatchSchema = z.object({
  status: z.enum(["active", "paused", "completed"]).optional(),
  milestones: z
    .array(
      z.object({
        id: z.string().min(1).max(200),
        title: z.string().trim().min(1).max(200),
        done: z.boolean(),
      }),
    )
    .max(100)
    .optional(),
});

export function agentRoutes(service: AgentService): Hono<{ Variables: { owner: string } }> {
  const app = new Hono<{ Variables: { owner: string } }>();
  app.get("/", async (c) => c.json(await service.snapshot(c.get("owner"))));
  app.post("/tasks", async (c) => {
    const { requestId, ...input } = createTaskSchema
      .extend({ requestId: z.string().min(1).max(200).optional() })
      .parse(await c.req.json());
    return c.json(await service.createTask(c.get("owner"), input, requestId), 201);
  });
  app.get("/tasks/:id", async (c) =>
    c.json(await service.detail(c.get("owner"), c.req.param("id"))),
  );
  app.post("/tasks/:id/control", async (c) => {
    const { action } = z
      .object({ action: z.enum(["pause", "resume", "cancel", "retry"]) })
      .parse(await c.req.json());
    return c.json(await service.control(c.get("owner"), c.req.param("id"), action));
  });
  app.post("/tasks/:id/input", async (c) => {
    const body = z
      .object({
        answer: z.string().trim().min(1).max(12000),
        fields: z
          .record(z.string().min(1).max(300), z.union([z.string().max(12000), z.boolean()]))
          .optional(),
      })
      .parse(await c.req.json());
    return c.json(
      await service.answer(c.get("owner"), c.req.param("id"), body.answer, body.fields),
    );
  });
  app.post("/goals", async (c) =>
    c.json(await service.createGoal(c.get("owner"), await c.req.json()), 201),
  );
  app.post("/goals/:id", async (c) => {
    const body = goalPatchSchema.parse(await c.req.json());
    return c.json(await service.updateGoal(c.get("owner"), c.req.param("id"), body));
  });
  app.post("/goals/:id/milestones/:milestoneId", async (c) => {
    const { done } = z.object({ done: z.boolean() }).parse(await c.req.json());
    return c.json(
      await service.setMilestoneDone(
        c.get("owner"),
        c.req.param("id"),
        c.req.param("milestoneId"),
        done,
      ),
    );
  });
  app.post("/monitors", async (c) =>
    c.json(await service.createMonitor(c.get("owner"), await c.req.json()), 201),
  );
  app.post("/monitors/:id/control", async (c) => {
    const { action } = z
      .object({ action: z.enum(["pause", "resume", "stop", "check"]) })
      .parse(await c.req.json());
    return c.json(await service.controlMonitor(c.get("owner"), c.req.param("id"), action));
  });
  // Routines (issue #34): natural-language recurring tasks.
  app.post("/routines", async (c) =>
    c.json(await service.createRoutine(c.get("owner"), await c.req.json()), 201),
  );
  app.post("/routines/:id/control", async (c) => {
    const { action } = z
      .object({ action: z.enum(["pause", "resume", "delete"]) })
      .parse(await c.req.json());
    return c.json(await service.controlRoutine(c.get("owner"), c.req.param("id"), action));
  });
  app.get("/digests", async (c) => c.json(await service.digests(c.get("owner"))));
  app.post("/digests", async (c) =>
    c.json(await service.createDigest(c.get("owner"), await c.req.json()), 201),
  );
  app.post("/digests/:id/control", async (c) => {
    const { action } = z
      .object({ action: z.enum(["pause", "resume", "stop", "check"]) })
      .parse(await c.req.json());
    return c.json(await service.controlDigest(c.get("owner"), c.req.param("id"), action));
  });
  app.post("/ideas/refresh", async (c) => c.json(await service.refreshIdeas(c.get("owner"))));
  app.post("/ideas/:id", async (c) => {
    const body = z
      .object({
        action: z.enum(["accept", "dismiss"]),
        prompt: z.string().trim().min(1).max(12000).optional(),
      })
      .parse(await c.req.json());
    return c.json(
      await service.decideIdea(c.get("owner"), c.req.param("id"), body.action, body.prompt),
    );
  });
  app.post("/memories", async (c) => {
    const body = memorySchema.parse(await c.req.json());
    const memory: AgentMemory = {
      id: randomUUID(),
      text: body.text,
      source: body.source ?? "You",
      createdAt: new Date().toISOString(),
    };
    const result = await service.db.put(c.get("owner"), "memories", memory);
    // Index the embedding asynchronously — don't block the response.
    if (service.db.pg)
      indexMemory(service.db.pg, createEmbeddingProvider(), c.get("owner"), memory.id, memory.text);
    return c.json(result, 201);
  });
  app.post("/memories/:id", async (c) => {
    const body = memorySchema.parse(await c.req.json());
    const memory = await service.db.compareAndSwap<AgentMemory>(
      c.get("owner"),
      "memories",
      c.req.param("id"),
      {},
      body,
    );
    if (!memory) throw new AppError("Memory not found", 404);
    return c.json(memory);
  });
  app.post("/memories/:id/forget", async (c) => {
    const owner = c.get("owner");
    const id = c.req.param("id");
    if (!(await service.db.take(owner, "memories", id)))
      throw new AppError("Memory not found", 404);
    if (service.db.pg) deleteMemoryEmbedding(service.db.pg, owner, id);
    return c.json({ ok: true });
  });
  // Review an automatically suggested memory candidate (issue #35):
  // accept activates it for prompt injection, dismiss deletes it.
  app.post("/memories/:id/review", async (c) => {
    const { action } = z
      .object({ action: z.enum(["accept", "dismiss"]) })
      .parse(await c.req.json());
    const owner = c.get("owner");
    const id = c.req.param("id");
    if (action === "dismiss") {
      if (!(await service.db.take(owner, "memories", id)))
        throw new AppError("Memory not found", 404);
      if (service.db.pg) deleteMemoryEmbedding(service.db.pg, owner, id);
      return c.json({ ok: true });
    }
    const memory = await service.db.compareAndSwap<AgentMemory>(
      owner,
      "memories",
      id,
      { status: "pending" },
      { status: "active" },
    );
    if (!memory) throw new AppError("Memory candidate not found or already reviewed", 404);
    // Index the newly-accepted memory for vector search.
    if (service.db.pg)
      indexMemory(service.db.pg, createEmbeddingProvider(), owner, memory.id, memory.text);
    return c.json(memory);
  });
  app.post("/identity", async (c) => {
    const body = z
      .object({
        name: z.string().trim().min(1).max(80),
        tone: z.enum(["warm", "concise", "thoughtful"]),
        avatar: z.enum(["sky", "sand", "lilac"]).optional(),
        showChatUpdates: z.boolean().optional(),
        language: z.enum(["auto", "zh", "en", "ja", "ko", "de", "fr", "es"]).optional(),
      })
      .parse(await c.req.json());
    const owner = c.get("owner");
    await service.ensure(owner);
    const identity = await service.db.compareAndSwap<AgentIdentity>(
      owner,
      "agent-settings",
      "identity",
      {},
      body,
    );
    if (!identity) throw new AppError("Agent identity changed; refresh and try again", 409);
    return c.json(identity);
  });
  // Model configuration for installs without shell access (the desktop app).
  // Reads come from the file (masked); a write persists and takes effect on
  // the next server start — the desktop shell restarts it automatically.
  // The settings are install-global, so writes are limited to single-user
  // deployments (sample mode, or an explicitly loopback host); a remote
  // multi-owner server must not let one owner repoint everyone's model.
  const settingsFile = () => agentSettingsFileFor(service.config.dataDir);
  const writableDeployment =
    service.config.mode === "sample" ||
    ["127.0.0.1", "localhost", "::1"].includes(service.config.host);
  app.get("/model-settings", async (c) => {
    const settings = readSettings(service.config.dataDir);
    // First-run signal for the onboarding wizard (issue #32): no settings
    // file and the identity is still the untouched default. (ensure()
    // creates a default identity eagerly, so "record exists" cannot
    // distinguish a fresh install.)
    const identity = await service.db.get<AgentIdentity>(
      c.get("owner"),
      "agent-settings",
      "identity",
    );
    const untouchedDefault =
      identity &&
      identity.name === "OpenFuse" &&
      identity.tone === "warm" &&
      !identity.language &&
      !identity.avatar &&
      identity.showChatUpdates === undefined;
    const firstRun = !existsSync(settingsFile()) && (!identity || untouchedDefault);
    return c.json({
      ...maskSettings(settings),
      hasApiKey: Boolean(settings.openaiApiKey),
      restartRequired: restartRequired(service, settings),
      envOverrides: environmentOverrides(),
      firstRun,
    });
  });
  app.put("/model-settings", async (c) => {
    if (!writableDeployment)
      throw new AppError(
        "Model settings are install-global and can only be changed on a local, single-user deployment",
        403,
      );
    const body = modelSettingsSchema.parse(await c.req.json());
    const previous = readSettings(service.config.dataDir);
    // Blank/omitted fields CLEAR model and endpoint; the API key is kept
    // unless a new value arrives. A value equal to the current MASK also
    // means "unchanged" — a client that echoes the masked read-back (the
    // UI shows it as a placeholder) must never overwrite the real key.
    const submittedKey = body.openaiApiKey?.trim();
    const currentMask = maskSettings(previous).openaiApiKey;
    let apiKey = previous.openaiApiKey;
    if (body.clearOpenaiApiKey) apiKey = undefined;
    else if (submittedKey && submittedKey !== currentMask) apiKey = submittedKey;
    // A PUT that changes nothing must not wipe the saved configuration:
    // with every field omitted the current settings are echoed back.
    // MCP server headers follow the API-key convention: a resubmitted mask
    // keeps the stored credential, anything else replaces it.
    const mcpServers = body.mcpServers?.map((server) => {
      const stored = previous.mcpServers?.find((entry) => entry.name === server.name);
      if (!server.headers || !stored?.headers) return server;
      return {
        ...server,
        headers: Object.fromEntries(
          Object.entries(server.headers).map(([key, value]) => [
            key,
            stored.headers?.[key] && value === maskSecret(stored.headers[key])
              ? stored.headers[key]
              : value,
          ]),
        ),
      };
    });
    const emptyRequest =
      body.agentBackend === undefined &&
      body.model === undefined &&
      body.openaiBaseUrl === undefined &&
      body.openaiApiKey === undefined &&
      body.mcpServers === undefined &&
      !body.clearOpenaiApiKey;
    const clean: AgentModelSettings = emptyRequest
      ? previous
      : {
          ...(body.agentBackend ? { agentBackend: body.agentBackend } : {}),
          ...(body.model ? { model: body.model } : {}),
          ...(body.openaiBaseUrl ? { openaiBaseUrl: body.openaiBaseUrl } : {}),
          ...(apiKey ? { openaiApiKey: apiKey } : {}),
          // MCP servers are a separate concern from the model card: omitted
          // keeps the stored list, an explicit [] clears it.
          ...(mcpServers
            ? { mcpServers }
            : previous.mcpServers
              ? { mcpServers: previous.mcpServers }
              : {}),
        };
    // A model backend without a model id would boot an unconfigured
    // assistant; reject before persisting.
    if (clean.agentBackend === "model" && !clean.model)
      throw new AppError("The model backend requires a model id", 422);
    try {
      if (!emptyRequest) persistSettings(clean, service.config.dataDir);
    } catch (error) {
      console.error("[OpenFuse] model settings write failed", error);
      throw new AppError("Model settings could not be saved", 500);
    }
    return c.json({
      ...maskSettings(clean),
      hasApiKey: Boolean(clean.openaiApiKey),
      restartRequired: restartRequired(service, clean),
      envOverrides: environmentOverrides(),
    });
  });
  app.get("/notifications", async (c) =>
    c.json(await service.db.list<AgentNotification>(c.get("owner"), "notifications")),
  );
  // Reachability of the configured MCP tool sources, for the settings page:
  // a failing server is visible here instead of silently missing tools.
  app.get("/mcp-status", async (c) =>
    c.json({ servers: service.mcp ? await service.mcp.statuses() : [] }),
  );
  // Personal data export (issue #36): same single-user gate as model
  // settings — the archive contains the owner's entire local footprint, so
  // a remote multi-owner deployment must not hand it to one owner.
  app.get("/export", async (c) => {
    if (!writableDeployment)
      throw new AppError("Data export is only available on a local, single-user deployment", 403);
    const archive = await buildExport(
      service.db,
      c.get("owner"),
      readSettings(service.config.dataDir),
    );
    c.header(
      "content-disposition",
      `attachment; filename="openfuse-export-${archive.exportedAt.slice(0, 10)}.json"`,
    );
    return c.json(archive);
  });
  app.post("/notifications/:id/read", async (c) => {
    const notification = await service.db.compareAndSwap<AgentNotification>(
      c.get("owner"),
      "notifications",
      c.req.param("id"),
      {},
      { read: true },
    );
    if (!notification) throw new AppError("Notification not found", 404);
    return c.json(notification);
  });
  app.post("/sample-page", async (c) => {
    if (service.config.mode !== "sample") throw new AppError("Not found", 404);
    const body = z.object({ text: z.string().max(100000) }).parse(await c.req.json());
    await service.db.put(c.get("owner"), "sample-pages", { id: "availability", text: body.text });
    return c.json({ ok: true });
  });
  return app;
}
