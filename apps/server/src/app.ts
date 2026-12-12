import "./config.ts";
import { randomUUID } from "node:crypto";
import { MessageSchema } from "@ag-ui/core";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { z } from "zod";
import {
  calendarRangeSchema,
  emailDraftSchema,
  isGitHubProposal,
  proposalSchema,
} from "../../../packages/domain/src/index.ts";
import { ActionService } from "./actions.ts";
import { agentConfigured, makeRuntime } from "./agent.ts";
import { createAuth } from "./auth.ts";
import { BrowserService } from "./browser.ts";
import { ComputerService, type DockerRunner, resolveComputerDeployment } from "./computer.ts";
import { computerRoutes } from "./computer-routes.ts";
import { assertApiDeploymentConfig, type Config, resolveThreadsBackend } from "./config.ts";
import type { Store } from "./db.ts";
import { createEmbeddingProvider } from "./engine/embedding.ts";
import { KnowledgeBaseService } from "./engine/kb/service.ts";
import { agentRoutes } from "./engine/routes.ts";
import { AgentService } from "./engine/service.ts";
import { AppError } from "./errors.ts";
import { Files } from "./files.ts";
import { GitHubAuth } from "./github-auth.ts";
import { GitHubExecutor } from "./github-executor.ts";
import { GoogleAuth } from "./google-auth.ts";
import { ImageService } from "./images.ts";
import { McpManager } from "./mcp.ts";
import { rateLimit } from "./rate-limit.ts";
import { UserService } from "./users.ts";
import { WorkspaceService } from "./workspace.ts";

export async function createApp(
  db: Store,
  config: Config,
  options: { docker?: DockerRunner; github?: GitHubAuth } = {},
) {
  assertApiDeploymentConfig(config);
  await resolveComputerDeployment(config);
  const users = new UserService(db);
  // Bootstrap initial admin in multi-user mode (arch-design-v2 §8.2).
  if (config.multiUser) {
    if (config.adminKey) {
      await users.bootstrapAdmin(config.adminKey);
    } else {
      // ADMIN_KEY not set — check if an admin already exists from a previous boot.
      const existing = await users.listUsers();
      if (!existing.some((u) => u.role === "admin" && u.status === "active"))
        throw new Error(
          "MULTI_USER=true requires ADMIN_KEY for the initial admin user. " +
            "Set ADMIN_KEY=<your-key> in .env and restart.",
        );
    }
  }
  const auth = await createAuth(db, config, users),
    files = new Files(db, config, auth),
    images = new ImageService(db, config, auth),
    google = new GoogleAuth(db, config);
  const github = options.github ?? new GitHubAuth(db, config);
  const workspace = new WorkspaceService(db, config, files, google, github);
  const githubExecutor = new GitHubExecutor(github);
  const mcp = new McpManager(config.mcpServers ?? []);
  const isGitHubKind = (kind?: string) => kind?.startsWith("github.") === true;
  const isMcpKind = (kind?: string) => kind === "mcp.call";
  const actions = new ActionService(db, {
    execute: (owner, input, connectionId, targetVersion) => {
      if (isGitHubProposal(input)) return githubExecutor.execute(owner, input);
      if (input.kind === "mcp.call")
        return mcp.callTool(input.data.server, input.data.tool, input.data.arguments);
      return workspace.execute(owner, input, connectionId, targetVersion);
    },
    prepare: (owner, input, connectionId) => {
      if (isGitHubProposal(input) || input.kind === "mcp.call") return Promise.resolve({ input });
      return workspace.prepare(owner, input, connectionId);
    },
    connected: (owner, kind) =>
      isGitHubKind(kind)
        ? github.connected(owner)
        : isMcpKind(kind)
          ? Promise.resolve(true)
          : workspace.connected(owner),
    connection: async (owner, kind) =>
      isGitHubKind(kind)
        ? github.connection(owner)
        : isMcpKind(kind)
          ? { id: "mcp", account: "Configured MCP servers" }
          : workspace.connection(owner),
    label: (kind) => (isGitHubKind(kind) ? "GitHub" : isMcpKind(kind) ? "MCP" : "Google"),
  });
  const browser = new BrowserService(db, config, auth, files);
  const computer = new ComputerService(db, config, options.docker);
  const agent = new AgentService(
    db,
    config,
    workspace,
    files,
    actions,
    browser,
    computer,
    github,
    mcp,
  );
  // 🆕 v3: Knowledge base service backed by the embedding provider.
  // Wrapped in try/catch: KB requires pgvector extension which may be
  // unavailable on some PGlite instances (in-memory, certain WASM builds).
  // Without vector support, KB endpoints return readable errors.
  const embedder = createEmbeddingProvider();
  const kb = new KnowledgeBaseService(db, embedder, config.dataDir);
  try {
    if (db.pg) await kb.ensure(db.pg);
  } catch {
    // Vector extension unavailable — KB operations will surface clear
    // errors rather than crashing the server.
  }
  agent.kb = kb;
  const threadsBackend = resolveThreadsBackend(config);
  // Create runtime handler — the orchestrator-served handler replaces CopilotKit's.
  const runtime = makeRuntime(config, agent, auth);
  const app = new Hono<{ Variables: { owner: string } }>();
  const origins = new Set([...config.allowedOrigins, new URL(config.publicUrl).origin]);
  app.use("*", async (c, next) => {
    const origin = c.req.header("origin");
    if (origin && !origins.has(origin)) return c.json({ error: "Origin is not allowed" }, 403);
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "no-referrer");
    c.header("Cache-Control", "no-store");
    await next();
  });
  app.use(
    "*",
    cors({
      origin: (origin) => (origins.has(origin) ? origin : undefined),
      allowHeaders: ["Content-Type", "Authorization"],
      allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      credentials: true,
    }),
  );
  app.use(
    "*",
    bodyLimit({
      maxSize: 12 * 1024 * 1024,
      onError: (c) => c.json({ error: "Request is too large; PDFs must be 10 MB or smaller" }, 413),
    }),
  );
  app.use("/api/*", rateLimit(Boolean(config.trustProxy)));
  app.onError((error, c) => {
    if (error instanceof z.ZodError)
      return c.json({ error: error.issues.map((i) => i.message).join("; ") }, 422);
    if (error instanceof AppError) return c.json({ error: error.message }, error.status);
    if (error.name === "PdfError" || error.name === "RecurringEventError")
      return c.json({ error: error.message }, 422);
    if (error instanceof SyntaxError) return c.json({ error: "Invalid request data" }, 400);
    console.error(`[OpenFuse] ${error.name}`);
    return c.json(
      {
        error:
          error.name === "PdfError" || error.name === "GoogleApiError"
            ? error.message
            : "Request failed. Check the server setup and try again.",
      },
      502,
    );
  });
  app.get("/api/health", (c) =>
    c.json({
      ok: true,
      mode: config.mode,
      agentConfigured: agentConfigured(config),
      browserConfigured: Boolean(config.workerUrl && config.workerToken),
      threadsBackend,
    }),
  );
  let loginWindow = 0,
    loginAttempts = 0;
  app.post("/api/session", async (c) => {
    if (Date.now() - loginWindow > 60000) {
      loginWindow = Date.now();
      loginAttempts = 0;
    }
    if (++loginAttempts > 30)
      throw new AppError("Too many sign-in attempts. Try again in a minute.", 429);
    const body = z.object({ accessKey: z.string().optional() }).parse(await c.req.json());
    const session = await auth.session(body.accessKey);
    const owner = session.owner;
    await workspace.ensureSample(owner, actions);
    await agent.ensure(owner);
    if (config.mode === "sample") await agent.refreshIdeas(owner);
    return c.json(session);
  });
  app.get("/api/google/callback", async (c) => {
    if (c.req.query("error"))
      return c.html("<h1>Google connection cancelled</h1><p>You can return to OpenFuse.</p>", 400);
    const state = c.req.query("state"),
      code = c.req.query("code");
    if (!state || !code) throw new AppError("Google callback is incomplete");
    await google.callback(state, code);
    return c.html(
      "<h1>Google is connected</h1><p>Return to OpenFuse and refresh your workspace.</p>",
    );
  });
  app.use("/api/*", async (c, next) => {
    const method = c.req.method === "HEAD" ? "GET" : c.req.method;
    const signedRoute =
      (method === "GET" &&
        /^\/api\/files\/[^/]+\/content$|^\/api\/images\/[^/]+\/content$|^\/api\/browsers\/[^/]+\/(?:preview|console)$/.test(
          c.req.path,
        )) ||
      (method === "POST" && /^\/api\/browsers\/[^/]+\/console$/.test(c.req.path));
    const owner =
      signedRoute && c.req.query("signature")
        ? auth.verify(new URL(c.req.url))
        : await auth.owner(c.req.header("authorization"));
    c.set("owner", owner);
    await next();
  });
  app.delete("/api/session", async (c) => {
    await auth.revoke(c.req.header("authorization"));
    return c.json({ ok: true });
  });

  // ── Admin API (multi-user mode, arch-design-v2 §8.2) ─────────────────────

  /** Middleware: only admin users may call admin endpoints. */
  const adminOnly = async (c: { get: (key: string) => unknown }, next: () => Promise<void>) => {
    if (!config.multiUser) throw new AppError("Multi-user mode is disabled", 403);
    const owner = c.get("owner") as string;
    const user = owner === "local-user" ? null : await users.getByOwnerId(owner);
    if (!user || user.role !== "admin" || user.status !== "active")
      throw new AppError("Admin access required", 403);
    await next();
  };

  /** POST /api/admin/users — create a user (access key returned once). */
  app.post("/api/admin/users", adminOnly, async (c) => {
    const body = z
      .object({
        label: z.string().min(1).max(200),
        role: z.enum(["admin", "user"]).default("user"),
      })
      .parse(await c.req.json());
    const result = await users.createUser(body.label, body.role);
    return c.json(
      {
        id: result.user.id,
        label: result.user.label,
        role: result.user.role,
        status: result.user.status,
        createdAt: result.user.createdAt,
        accessKey: result.plainKey,
      },
      201,
    );
  });

  /** GET /api/admin/users — list all users (access key hashes never exposed). */
  app.get("/api/admin/users", adminOnly, async (c) => {
    const all = await users.listUsers();
    return c.json({
      users: all.map((u) => ({
        id: u.id,
        label: u.label,
        role: u.role,
        status: u.status,
        createdAt: u.createdAt,
      })),
    });
  });

  /** DELETE /api/admin/users/:id — disable a user. */
  app.delete("/api/admin/users/:id", adminOnly, async (c) => {
    const userId = c.req.param("id");
    const ok = await users.disableUser(userId);
    if (!ok) throw new AppError("User not found", 404);
    return c.json({ ok: true });
  });

  /** POST /api/admin/users/:id/rotate — rotate access key (new key returned once). */
  app.post("/api/admin/users/:id/rotate", adminOnly, async (c) => {
    const userId = c.req.param("id");
    const result = await users.rotateKey(userId);
    if (!result) throw new AppError("User not found", 404);
    return c.json({ accessKey: result.plainKey });
  });

  // ── Workspace & integrations ──────────────────────────────────────────────
  app.get("/api/workspace", async (c) => {
    const [snapshot, reachable] = await Promise.all([
      workspace.snapshot(c.get("owner"), c.req.query("q")),
      browser.reachable(),
    ]);
    snapshot.browsers = snapshot.browsers.map((s) => browser.decorate(c.get("owner"), s));
    snapshot.connections = snapshot.connections.map((connection) =>
      connection.id === "browser" && connection.status === "connected" && !reachable
        ? { ...connection, status: "unavailable" }
        : connection,
    );
    return c.json(snapshot);
  });
  app.route("/api/agent", agentRoutes(agent));
  app.route("/api/computer", computerRoutes(computer, files));

  // ── Knowledge Base API (v3 RAG) ────────────────────────────────────────────

  /** POST /api/kb — create a knowledge base. */
  app.post("/api/kb", async (c) => {
    const body = z
      .object({ name: z.string().min(1).max(200), description: z.string().max(2000).optional() })
      .parse(await c.req.json());
    return c.json(await kb.create(c.get("owner"), body), 201);
  });

  /** GET /api/kb — list my knowledge bases. */
  app.get("/api/kb", async (c) => c.json(await kb.listByOwner(c.get("owner"))));

  /** GET /api/kb/:id — knowledge base detail with document list. */
  app.get("/api/kb/:id", async (c) => {
    const kbDetail = await kb.get(c.get("owner"), c.req.param("id"));
    if (!kbDetail) throw new AppError("Knowledge base not found", 404);
    const docs = await kb.listDocuments(c.get("owner"), kbDetail.id);
    return c.json({ ...kbDetail, documents: docs });
  });

  /** DELETE /api/kb/:id — delete knowledge base and all documents/vectors. */
  app.delete("/api/kb/:id", async (c) => {
    await kb.delete(c.get("owner"), c.req.param("id"));
    return c.json({ ok: true });
  });

  /** PUT /api/kb/:id/reindex — rebuild all vector indices for a knowledge base. */
  app.put("/api/kb/:id/reindex", async (c) => {
    const result = await kb.reindex(c.get("owner"), c.req.param("id"));
    return c.json(result);
  });

  /** POST /api/kb/:id/search — hybrid search within a knowledge base. */
  app.post("/api/kb/:id/search", async (c) => {
    const body = z
      .object({
        query: z.string().min(1).max(2000),
        topK: z.number().int().min(1).max(20).optional(),
        minScore: z.number().min(0).max(1).optional(),
      })
      .parse(await c.req.json());
    const results = await kb.search(c.get("owner"), c.req.param("id"), body.query, {
      topK: body.topK,
      minScore: body.minScore,
    });
    return c.json({ results });
  });

  /** POST /api/kb/:id/documents — upload a document to a knowledge base. */
  app.post("/api/kb/:id/documents", async (c) => {
    const data = await c.req.parseBody();
    const file = data.file;
    if (!(file instanceof File)) throw new AppError("Choose a file to upload");
    const doc = await kb.addDocument(c.get("owner"), c.req.param("id"), {
      name: file.name,
      mimeType: file.type,
      buffer: Buffer.from(await file.arrayBuffer()),
    });
    return c.json(doc, 201);
  });

  /** GET /api/kb/:id/documents — list documents in a knowledge base. */
  app.get("/api/kb/:id/documents", async (c) =>
    c.json(await kb.listDocuments(c.get("owner"), c.req.param("id"))),
  );

  /** GET /api/kb/:id/documents/:docId — document detail. */
  app.get("/api/kb/:id/documents/:docId", async (c) => {
    const doc = await kb.getDocument(c.get("owner"), c.req.param("id"), c.req.param("docId"));
    if (!doc) throw new AppError("Document not found", 404);
    return c.json(doc);
  });

  /** DELETE /api/kb/:id/documents/:docId — delete document and its vectors. */
  app.delete("/api/kb/:id/documents/:docId", async (c) => {
    await kb.deleteDocument(c.get("owner"), c.req.param("id"), c.req.param("docId"));
    return c.json({ ok: true });
  });

  // ── Workspace & integrations ──────────────────────────────────────────────
  app.get("/api/calendars", async (c) => c.json(await workspace.calendars(c.get("owner"))));
  app.get("/api/calendar/events", async (c) => {
    const query = z
      .object({
        calendarId: z.string().min(1).max(1024).optional(),
        timeMin: z.iso.datetime({ offset: true }).optional(),
        timeMax: z.iso.datetime({ offset: true }).optional(),
      })
      .parse(c.req.query());
    if (query.timeMin && query.timeMax) calendarRangeSchema.parse(query);
    return c.json(await workspace.events(c.get("owner"), query));
  });
  app.get("/api/mail/threads/:id", async (c) =>
    c.json(await workspace.thread(c.get("owner"), c.req.param("id"))),
  );
  app.post("/api/actions", async (c) => {
    const input = proposalSchema.parse(await c.req.json());
    if (input.kind === "email.send")
      for (const id of input.data.attachmentIds) await files.get(c.get("owner"), id);
    return c.json(await actions.propose(c.get("owner"), input), 201);
  });
  app.post("/api/actions/:id/decide", async (c) => {
    const body = z
      .object({ hash: z.string(), decision: z.enum(["approve", "deny"]) })
      .parse(await c.req.json());
    return c.json(
      await actions.decide(c.get("owner"), c.req.param("id"), body.hash, body.decision),
    );
  });
  app.get("/api/drafts", async (c) => c.json(await db.list(c.get("owner"), "drafts")));
  app.post("/api/drafts", async (c) => {
    const body = emailDraftSchema
      .extend({ id: z.string().uuid().optional() })
      .parse(await c.req.json());
    const existing = body.id
      ? await db.get<{ createdAt: string }>(c.get("owner"), "drafts", body.id)
      : null;
    if (body.id && !existing) throw new AppError("Draft not found", 404);
    return c.json(
      await db.put(c.get("owner"), "drafts", {
        ...body,
        id: body.id ?? randomUUID(),
        createdAt: existing?.createdAt ?? new Date().toISOString(),
      }),
      201,
    );
  });
  app.get("/api/main-thread", async (c) => {
    const owner = c.get("owner");
    await db.insertIfAbsent(owner, "conversation-settings", {
      id: "main",
      threadId: randomUUID(),
      existing: false,
    });
    const main = await db.get<{ threadId: string }>(owner, "conversation-settings", "main");
    if (!main) throw new AppError("Main conversation could not be loaded", 503);
    // Thread persistence is now handled by the orchestrator's ThreadManager.
    // The thread row exists in the local store; the orchestrator creates it on first use.
    await db.put(owner, "threads", {
      id: main.threadId,
      name: null,
      archived: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      agentId: "default",
    });
    return c.json({ threadId: main.threadId, existing: true });
  });
  app.get("/api/conversation", async (c) =>
    c.json((await db.get(c.get("owner"), "conversations", "default")) ?? { messages: [] }),
  );
  app.put("/api/conversation", async (c) => {
    const body = await c.req.json();
    const messages = z.array(z.unknown()).max(1000).parse(body.messages);
    for (const message of messages) MessageSchema.parse(message);
    await db.put(c.get("owner"), "conversations", { id: "default", messages });
    return c.json({ ok: true });
  });
  app.post("/api/files", async (c) => {
    const data = await c.req.parseBody();
    const file = data.file;
    if (!(file instanceof File)) throw new AppError("Choose a PDF file");
    return c.json(
      await files.import(
        c.get("owner"),
        file.name,
        new Uint8Array(await file.arrayBuffer()),
        "Uploaded by you",
      ),
      201,
    );
  });
  app.get("/api/files/:id/content", async (c) => {
    const file = await files.get(c.get("owner"), c.req.param("id"));
    c.header("Content-Type", "application/pdf");
    c.header("Content-Disposition", `inline; filename*=UTF-8''${encodeURIComponent(file.name)}`);
    return c.body(await files.bytes(c.get("owner"), file.id));
  });
  app.post("/api/files/:id/fill", async (c) => {
    const body = z
      .object({ fields: z.record(z.string(), z.union([z.string(), z.boolean()])) })
      .parse(await c.req.json());
    return c.json(await files.fill(c.get("owner"), c.req.param("id"), body.fields), 201);
  });

  // ── Image upload and serving (v2 multimodal) ─────────────────────────────

  /** POST /api/images/upload — upload an image (PNG/JPEG/WebP/GIF, max 10MB). */
  app.post("/api/images/upload", async (c) => {
    const data = await c.req.parseBody();
    const file = data.file;
    if (!(file instanceof File)) throw new AppError("Choose an image file");
    return c.json(
      await images.upload(c.get("owner"), new Uint8Array(await file.arrayBuffer()), {
        originalName: file.name,
      }),
      201,
    );
  });

  /** GET /api/images/:id/content — serve image bytes (signed URL). */
  app.get("/api/images/:id/content", async (c) => {
    const { bytes, mimeType } = await images.bytes(c.get("owner"), c.req.param("id"));
    c.header("Content-Type", mimeType);
    c.header("Cache-Control", "private, max-age=300");
    return c.body(Buffer.from(bytes));
  });
  app.post("/api/mail/import-attachment", async (c) => {
    const body = z.object({ reference: z.string() }).parse(await c.req.json());
    return c.json(await workspace.importAttachment(c.get("owner"), body.reference), 201);
  });
  app.post("/api/google/connect", async (c) => {
    const body = z.object({ capability: z.enum(["read", "write"]) }).parse(await c.req.json());
    if (config.mode === "sample") {
      await db.put(c.get("owner"), "settings", {
        id: "google",
        enabled: true,
        connectionId: randomUUID(),
      });
      return c.json({ url: null, connected: true });
    }
    return c.json(await google.connect(c.get("owner"), body.capability === "write"));
  });
  app.post("/api/google/disconnect", async (c) => {
    if (config.mode === "sample")
      await db.put(c.get("owner"), "settings", { id: "google", enabled: false });
    else await google.disconnect(c.get("owner"));
    return c.json({ ok: true });
  });
  app.get("/api/github/status", async (c) => {
    const owner = c.get("owner");
    const probe = await github.probe(owner);
    return c.json({
      enabled: github.configured(),
      mode: config.githubAuthMode ?? "gh-cli",
      writeEnabled: config.githubWriteEnabled === true,
      allowedRepos: config.githubAllowedRepos ?? [],
      state: probe.state,
      detail: probe.state === "unavailable" ? probe.detail : null,
      account: probe.state === "connected" ? probe.connection.account : null,
    });
  });
  app.post("/api/github/connect", async (c) => {
    const owner = c.get("owner");
    if (!github.configured())
      throw new AppError("GitHub integration is disabled (GITHUB_ENABLED=false)", 409);
    if ((config.githubAuthMode ?? "gh-cli") === "pat") {
      const body = z.object({ token: z.string().min(1).max(4096) }).parse(await c.req.json());
      return c.json(await github.connectWithToken(owner, body.token), 201);
    }
    const connection = await github.connection(owner);
    if (!connection)
      throw new AppError("gh CLI is not authenticated. Run gh auth login on the server.", 409);
    return c.json(connection, 201);
  });
  app.post("/api/github/disconnect", async (c) => {
    await github.disconnect(c.get("owner"));
    return c.json({ ok: true });
  });
  app.post("/api/browsers", async (c) => {
    const body = z.object({ url: z.url().max(4096) }).parse(await c.req.json());
    return c.json(await browser.create(c.get("owner"), body.url), 201);
  });
  app.get("/api/browsers/:id", async (c) => {
    const owner = c.get("owner");
    return c.json(browser.decorate(owner, await browser.get(owner, c.req.param("id"))));
  });
  app.post("/api/browsers/:id/navigate", async (c) => {
    const body = z.object({ url: z.url().max(4096) }).parse(await c.req.json());
    return c.json(await browser.navigate(c.get("owner"), c.req.param("id"), body.url));
  });
  app.post("/api/browsers/:id/close", async (c) =>
    c.json(await browser.close(c.get("owner"), c.req.param("id"))),
  );
  app.get("/api/browsers/:id/read", async (c) =>
    c.json(await browser.read(c.get("owner"), c.req.param("id"))),
  );
  app.post("/api/browsers/:id/reopen", async (c) => {
    const raw = await c.req.text();
    const body = z.object({ url: z.url().max(4096).optional() }).parse(raw ? JSON.parse(raw) : {});
    return c.json(await browser.reopen(c.get("owner"), c.req.param("id"), body.url));
  });
  app.post("/api/browsers/:id/import-downloads", async (c) =>
    c.json(await browser.imports(c.get("owner"), c.req.param("id"))),
  );
  app.get("/api/browsers/:id/preview", async (c) => {
    const response = await browser.preview(c.get("owner"), c.req.param("id"));
    c.header("Content-Type", "image/png");
    return c.body(await response.arrayBuffer());
  });
  app.get("/api/browsers/:id/console", async (c) => {
    await browser.get(c.get("owner"), c.req.param("id"));
    c.header(
      "Content-Security-Policy",
      "default-src 'self'; img-src 'self' blob:; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'",
    );
    return c.html(browser.console(c.get("owner"), c.req.param("id")));
  });
  app.post("/api/browsers/:id/console", async (c) => {
    await browser.input(c.get("owner"), c.req.param("id"), await c.req.json());
    return c.json({ ok: true });
  });

  // ── Thread CRUD (orchestrator-backed) ────────────────────────────────────
  // Replaces CopilotKit's built-in thread management. The frontend threads
  // store (apps/mobile/src/stores/threads-store.tsx) calls these endpoints.

  /** GET /api/threads — list threads for the authenticated owner. */
  app.get("/api/threads", async (c) => {
    const owner = c.get("owner");
    const agentId = c.req.query("agentId");
    const includeArchived = c.req.query("includeArchived") === "true";
    const limit = Math.max(1, Math.min(Number(c.req.query("limit")) || 50, 100));
    const threads = await runtime.threadManager.listThreads(owner, {
      agentId: agentId || undefined,
      includeArchived,
      limit,
    });
    return c.json({
      threads: threads.map((t) => ({
        id: t.threadId,
        name: t.title ?? null,
        archived: t.status === "archived",
        createdAt: t.createdAt,
        updatedAt: t.updatedAt,
        lastRunAt: t.lastRunAt,
      })),
      nextCursor: null,
    });
  });

  /** PATCH /api/threads/:id — rename, archive, or restore a thread. */
  app.patch("/api/threads/:id", async (c) => {
    const owner = c.get("owner");
    const threadId = c.req.param("id");
    if (!threadId) return c.json({ error: "Thread ID is required" }, 400);

    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: "Invalid request body" }, 400);
    }

    if (typeof body.name === "string") {
      const updated = await runtime.threadManager.updateThread(owner, threadId, {
        title: body.name,
      });
      if (!updated) return c.json({ error: "Thread not found" }, 404);
      return c.json({
        id: updated.threadId,
        name: updated.title ?? null,
        archived: updated.status === "archived",
        createdAt: updated.createdAt,
        updatedAt: updated.updatedAt,
      });
    }

    if (typeof body.archived === "boolean") {
      const updated = await runtime.threadManager.updateThread(owner, threadId, {
        status: body.archived ? "archived" : "active",
      });
      if (!updated) return c.json({ error: "Thread not found" }, 404);
      return c.json({
        id: updated.threadId,
        name: updated.title ?? null,
        archived: updated.status === "archived",
        createdAt: updated.createdAt,
        updatedAt: updated.updatedAt,
      });
    }

    return c.json({ error: "Provide name (string) or archived (boolean)" }, 400);
  });

  /** DELETE /api/threads/:id — permanently remove a thread and its events. */
  app.delete("/api/threads/:id", async (c) => {
    const owner = c.get("owner");
    const threadId = c.req.param("id");
    const removed = await runtime.threadManager.remove(owner, threadId);
    if (!removed) return c.json({ error: "Thread not found" }, 404);
    return c.json({ ok: true });
  });

  // Core SSE endpoint — replaced CopilotKit SSE handler with own orchestrator.
  // The /api/copilotkit path is preserved for client contract compatibility.
  app.post("/api/copilotkit", async (c) => {
    if (!agentConfigured(config))
      return c.json(
        {
          error: "Configure a model and provider API key, or a valid AG-UI endpoint, to start chat",
        },
        503,
      );
    const owner = c.get("owner");
    runtime.registerAgent(owner);
    return runtime.handler(c);
  });

  // GET /api/copilotkit/info returns metadata about the copilotkit endpoint.
  app.get("/api/copilotkit/info", (c) =>
    c.json({
      agents: [{ name: "default", description: "OpenFuse Chat Agent" }],
    }),
  );

  app.get("/", (c) =>
    c.json({ name: "OpenFuse", app: "http://localhost:8081", health: "/api/health" }),
  );
  return { app, auth, files, actions, workspace, agent, computer, github, mcp };
}
