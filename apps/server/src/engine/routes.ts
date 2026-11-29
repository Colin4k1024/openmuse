import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { Hono } from "hono";
import { z } from "zod";
import type {
  AgentIdentity,
  AgentMemory,
  AgentNotification,
} from "../../../../packages/domain/src/agent.ts";
import { createTaskSchema } from "../../../../packages/domain/src/agent.ts";
import { type AgentModelSettings, agentSettingsFileFor } from "../config.ts";
import { AppError } from "../errors.ts";
import type { AgentService } from "./service.ts";

const text = z.string().trim().min(1).max(4000);

const modelSettingsSchema = z.object({
  agentBackend: z.enum(["sample", "model"]).optional(),
  model: z.string().trim().max(200).optional(),
  openaiBaseUrl: z
    .string()
    .trim()
    .max(2048)
    .refine((value) => value === "" || /^https?:\/\//.test(value), {
      message: "openaiBaseUrl must be an http(s) URL",
    })
    .optional(),
  openaiApiKey: z.string().trim().max(4096).optional(),
});

/** The settings file content on disk, with the API key masked for display. */
function maskSettings(settings: AgentModelSettings) {
  const key = settings.openaiApiKey;
  const masked = key
    ? key.length <= 8
      ? "•".repeat(key.length)
      : `${key.slice(0, 4)}…${key.slice(-4)}`
    : undefined;
  return { ...settings, openaiApiKey: masked };
}

function persistSettings(settings: AgentModelSettings, dataDir: string) {
  writeFileSync(agentSettingsFileFor(dataDir), `${JSON.stringify(settings, null, 2)}\n`, {
    mode: 0o600,
  });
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
    return c.json(await service.db.put(c.get("owner"), "memories", memory), 201);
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
    if (!(await service.db.take(c.get("owner"), "memories", c.req.param("id"))))
      throw new AppError("Memory not found", 404);
    return c.json({ ok: true });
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
  const settingsFile = () => agentSettingsFileFor(service.config.dataDir);
  app.get("/model-settings", (c) => {
    let settings: AgentModelSettings;
    try {
      settings = JSON.parse(readFileSync(settingsFile(), "utf8")) as AgentModelSettings;
    } catch {
      settings = {};
    }
    return c.json({ ...maskSettings(settings), restartRequired: false });
  });
  app.put("/model-settings", async (c) => {
    const body = modelSettingsSchema.parse(await c.req.json());
    const clean: AgentModelSettings = {
      ...(body.agentBackend ? { agentBackend: body.agentBackend } : {}),
      ...(body.model ? { model: body.model } : {}),
      ...(body.openaiBaseUrl ? { openaiBaseUrl: body.openaiBaseUrl } : {}),
      ...(body.openaiApiKey ? { openaiApiKey: body.openaiApiKey } : {}),
    };
    try {
      persistSettings(clean, service.config.dataDir);
    } catch (error) {
      console.error("[OpenFuse] model settings write failed", error);
      throw new AppError("Model settings could not be saved", 500);
    }
    return c.json({ ...maskSettings(clean), restartRequired: true });
  });
  app.get("/notifications", async (c) =>
    c.json(await service.db.list<AgentNotification>(c.get("owner"), "notifications")),
  );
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
