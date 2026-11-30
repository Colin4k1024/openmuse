import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createApp } from "../apps/server/src/app.ts";
import type { Config } from "../apps/server/src/config.ts";
import { type AgentModelSettings, agentSettingsFileFor } from "../apps/server/src/config.ts";
import { createStore, type Store } from "../apps/server/src/db.ts";
import { replyLanguageInstruction } from "../apps/server/src/engine/conversation.ts";
import type { AgentIdentity } from "../packages/domain/src/agent.ts";

let db: Store, directory: string, token: string;
let server: Awaited<ReturnType<typeof createApp>>;
let config: Config;
const headers = () => ({ Authorization: `Bearer ${token}`, "Content-Type": "application/json" });
// A fake key built at runtime; never a real credential.
const fixtureKey = ["sk-fake", "key", "never", "sent"].join("-");

before(async () => {
  directory = await mkdtemp(join(tmpdir(), "openfuse-model-settings-"));
  db = await createStore({ dataDir: join(directory, "db") });
  config = {
    mode: "sample",
    port: 8787,
    host: "127.0.0.1",
    publicUrl: "http://localhost:8787",
    dataDir: directory,
    agentBackend: "sample",
    googleRedirectUri: "http://localhost:8787/api/google/callback",
    allowedOrigins: ["http://localhost:8081"],
  };
  server = await createApp(db, config);
  const session = await server.app.request("/api/session", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  token = (await session.json()).token;
});
after(async () => {
  await db?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});

test("model settings persist, validate and mask the API key", async () => {
  const saved = await server.app.request("/api/agent/model-settings", {
    method: "PUT",
    headers: headers(),
    body: JSON.stringify({
      agentBackend: "model",
      model: "openai/gpt-4o-mini",
      openaiBaseUrl: "http://127.0.0.1:11434/v1",
      openaiApiKey: fixtureKey,
    }),
  });
  assert.equal(saved.status, 200, await saved.clone().text());
  const body = (await saved.json()) as Record<string, unknown>;
  assert.equal(body.restartRequired, true);
  assert.equal(body.openaiApiKey, "sk-f…sent");
  // The file exists under the data dir and parses back.
  const loaded = JSON.parse(
    readFileSync(join(directory, "agent-settings.json"), "utf8"),
  ) as AgentModelSettings;
  assert.equal(loaded.agentBackend, "model");
  assert.equal(loaded.model, "openai/gpt-4o-mini");
  assert.equal(agentSettingsFileFor(directory), join(directory, "agent-settings.json"));

  const read = await (
    await server.app.request("/api/agent/model-settings", { headers: headers() })
  ).json();
  assert.equal(read.model, "openai/gpt-4o-mini");
  assert.equal(read.openaiApiKey, "sk-f…sent");

  assert.equal(
    (
      await server.app.request("/api/agent/model-settings", {
        method: "PUT",
        headers: headers(),
        body: JSON.stringify({ openaiBaseUrl: "ftp://insecure" }),
      })
    ).status,
    422,
  );
  assert.equal((await server.app.request("/api/agent/model-settings")).status, 401);
});

test("identity language persists and drives the reply-language instruction", async () => {
  const identity = await (
    await server.app.request("/api/agent/identity", {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ name: "Ava", tone: "warm", language: "zh" }),
    })
  ).json();
  assert.equal(identity.language, "zh");
  const stored = await db.get<AgentIdentity>("local-user", "agent-settings", "identity");
  assert.equal(stored?.language, "zh");
  const instruction = await replyLanguageInstruction(db, "local-user");
  assert.match(instruction, /Simplified Chinese/);
  // No identity yet → no instruction; "auto" → no instruction.
  assert.equal(await replyLanguageInstruction(db, "other-user"), "");
  await db.put("other-user", "agent-settings", {
    id: "identity",
    name: "B",
    tone: "concise",
    language: "auto",
  } as AgentIdentity & { id: string });
  assert.equal(await replyLanguageInstruction(db, "other-user"), "");
});

test("a masked round trip keeps the stored key; omission and reset are explicit", async () => {
  // The critical regression: GET returns a mask, and a PUT that echoes it
  // back must NOT overwrite the real key with the mask string.
  await server.app.request("/api/agent/model-settings", {
    method: "PUT",
    headers: headers(),
    body: JSON.stringify({
      agentBackend: "model",
      model: "openai/gpt-4o-mini",
      openaiApiKey: fixtureKey,
    }),
  });
  const read = (await (
    await server.app.request("/api/agent/model-settings", { headers: headers() })
  ).json()) as Record<string, unknown>;
  assert.equal(read.hasApiKey, true);
  // A save with the mask pasted back (and everything else blank) keeps the key.
  const echo = await server.app.request("/api/agent/model-settings", {
    method: "PUT",
    headers: headers(),
    body: JSON.stringify({ openaiApiKey: String(read.openaiApiKey) }),
  });
  assert.equal(echo.status, 200, await echo.clone().text());
  const kept = JSON.parse(
    readFileSync(join(directory, "agent-settings.json"), "utf8"),
  ) as AgentModelSettings;
  assert.equal(kept.openaiApiKey, fixtureKey, "the stored key must survive a mask round trip");
  // Omitting the key entirely also keeps it.
  await server.app.request("/api/agent/model-settings", {
    method: "PUT",
    headers: headers(),
    body: JSON.stringify({ model: "openai/another-model" }),
  });
  const afterOmit = JSON.parse(
    readFileSync(join(directory, "agent-settings.json"), "utf8"),
  ) as AgentModelSettings;
  assert.equal(afterOmit.openaiApiKey, fixtureKey);
  assert.equal(afterOmit.model, "openai/another-model");
  // Clearing is explicit only.
  await server.app.request("/api/agent/model-settings", {
    method: "PUT",
    headers: headers(),
    body: JSON.stringify({ clearOpenaiApiKey: true }),
  });
  const cleared = JSON.parse(
    readFileSync(join(directory, "agent-settings.json"), "utf8"),
  ) as AgentModelSettings;
  assert.equal(cleared.openaiApiKey, undefined);
  const readBack = (await (
    await server.app.request("/api/agent/model-settings", { headers: headers() })
  ).json()) as Record<string, unknown>;
  assert.equal(readBack.hasApiKey, false);
});

test("MCP server settings persist with masked header credentials (issue #37)", async () => {
  const put = (body: unknown) =>
    server.app.request("/api/agent/model-settings", {
      method: "PUT",
      headers: headers(),
      body: JSON.stringify(body),
    });
  const readSettingsFile = () =>
    JSON.parse(readFileSync(join(directory, "agent-settings.json"), "utf8")) as AgentModelSettings;

  // Invalid entries are rejected before anything persists.
  for (const bad of [
    { name: "Not A Slug", url: "http://127.0.0.1:9/mcp" },
    { name: "fixture", url: "not-a-url" },
    { name: "fixture", url: "http://user:pass@127.0.0.1:9/mcp" },
  ]) {
    const response = await put({ mcpServers: [bad] });
    assert.equal(response.status, 422, JSON.stringify(bad));
  }

  const saved = await put({
    mcpServers: [
      { name: "fixture", url: "http://127.0.0.1:9/mcp", headers: { authorization: fixtureKey } },
    ],
  });
  assert.equal(saved.status, 200, await saved.clone().text());
  const body = (await saved.json()) as {
    mcpServers: { name: string; url: string; headers: Record<string, string> }[];
  };
  // The read model never contains the real header value.
  assert.notEqual(body.mcpServers[0].headers.authorization, fixtureKey);
  assert.match(body.mcpServers[0].headers.authorization, /^sk-f…sent$/);
  // The stored file keeps the real value.
  assert.equal(readSettingsFile().mcpServers?.[0].headers?.authorization, fixtureKey);

  // Echoing the mask back keeps the stored credential.
  await put({ mcpServers: body.mcpServers });
  assert.equal(
    readSettingsFile().mcpServers?.[0].headers?.authorization,
    fixtureKey,
    "a mask echo must not overwrite the stored header",
  );

  // Saving unrelated model settings keeps the stored MCP list.
  await put({ model: "openai/gpt-4o-mini" });
  assert.equal(readSettingsFile().mcpServers?.length, 1);

  // An explicit empty array clears the list.
  await put({ mcpServers: [] });
  assert.equal(readSettingsFile().mcpServers?.length, 0);
});

test("URL validation rejects malformed and credentialed endpoints", async () => {
  for (const bad of ["http://", "https://exa mple", "http://user:pass@host", "http://h/?q=1"]) {
    const response = await server.app.request("/api/agent/model-settings", {
      method: "PUT",
      headers: headers(),
      body: JSON.stringify({ openaiBaseUrl: bad }),
    });
    assert.equal(response.status, 422, bad);
  }
  const badModel = await server.app.request("/api/agent/model-settings", {
    method: "PUT",
    headers: headers(),
    body: JSON.stringify({ model: "openai/gpt; drop" }),
  });
  assert.equal(badModel.status, 422);
});

test("a store failure degrades the language instruction instead of failing the run", async () => {
  const failing = {
    get() {
      return Promise.reject(new Error("store unavailable"));
    },
  } as never as { get<T>(): Promise<T | null> };
  assert.equal(await replyLanguageInstruction(failing, "local-user"), "");
});

test("write gate, pending-restart reporting and empty-model rejection", async () => {
  // A remote multi-owner deployment refuses install-global writes.
  const remoteAccessKey = ["test", "access", "key", "24", "chars", "long"].join("-");
  const remote = await createApp(db, {
    ...config,
    mode: "live",
    host: "0.0.0.0",
    accessKey: remoteAccessKey,
    encryptionKey: Buffer.alloc(32, 7).toString("base64"),
    intelligenceApiKey: process.env.OPENFUSE_TEST_INTELLIGENCE_KEY ?? "fixture-key",
    threadsBackend: "intelligence",
  });
  const remoteSession = await remote.app.request("/api/session", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ accessKey: remoteAccessKey }),
  });
  const remoteToken = (await remoteSession.json()).token;
  assert.equal(
    (
      await remote.app.request("/api/agent/model-settings", {
        method: "PUT",
        headers: { Authorization: `Bearer ${remoteToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "openai/x" }),
      })
    ).status,
    403,
  );
  // Reads stay available everywhere.
  assert.equal(
    (
      await remote.app.request("/api/agent/model-settings", {
        headers: { Authorization: `Bearer ${remoteToken}` },
      })
    ).status,
    200,
  );

  // A model backend without a model id or key is rejected before persisting.
  assert.equal(
    (
      await server.app.request("/api/agent/model-settings", {
        method: "PUT",
        headers: headers(),
        body: JSON.stringify({ agentBackend: "model", model: "", clearOpenaiApiKey: true }),
      })
    ).status,
    422,
  );

  // Saved-but-not-applied settings report a pending restart.
  await server.app.request("/api/agent/model-settings", {
    method: "PUT",
    headers: headers(),
    body: JSON.stringify({ model: "openai/pending-model" }),
  });
  const pending = (await (
    await server.app.request("/api/agent/model-settings", { headers: headers() })
  ).json()) as Record<string, unknown>;
  assert.equal(pending.restartRequired, true);
  assert.ok(Array.isArray(pending.envOverrides));
});
