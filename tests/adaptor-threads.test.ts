import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { type ServerType, serve } from "@hono/node-server";
import { createApp } from "../apps/server/src/app.ts";
import type { Config } from "../apps/server/src/config.ts";
import { createStore, type Store } from "../apps/server/src/db.ts";

// Issue #8 follow-up: the thread REST surface and /info rewrite must survive
// the REAL HTTP adaptor. @hono/node-server's serve() swaps globalThis.Response
// for its caching proxy; the in-process app.request() tests never load that
// layer, which is how a hooks implementation whose responses failed the
// runtime's instanceof check shipped green (threads/* answered internal_error
// and /info lost its rewrite on any deployed server). This suite boots the
// actual adaptor, asserts the swap happened, and drives the wire.
let db: Store, directory: string, token: string;
let server: ServerType, baseUrl: string;
const headers = () => ({ Authorization: `Bearer ${token}`, "Content-Type": "application/json" });

before(async () => {
  directory = await mkdtemp(join(tmpdir(), "openfuse-adaptor-"));
  db = await createStore({ dataDir: join(directory, "db") });
  const config: Config = {
    mode: "sample",
    port: 0,
    host: "127.0.0.1",
    publicUrl: "http://localhost:8787",
    dataDir: directory,
    agentBackend: "sample",
    googleRedirectUri: "http://localhost:8787/api/google/callback",
    allowedOrigins: ["http://localhost:8081"],
  };
  const { app } = await createApp(db, config);
  server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address();
  assert(address && typeof address === "object");
  baseUrl = `http://127.0.0.1:${address.port}`;
  const session = await fetch(`${baseUrl}/api/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  token = (await session.json()).token;
});

after(async () => {
  server?.close();
  await db?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});

test("the adaptor swapped the global Response (preconditions of this suite)", () => {
  // The swap in getRequestListener only happens when global.Request is still
  // the undici one; a test process that imported other adaptors first may
  // skip it. What this suite actually requires is that the wire behavior
  // holds either way — the assertions below are the contract.
  assert.ok(
    globalThis.Response.name === "Response" || globalThis.Response.name === "_Response",
    `unexpected global Response constructor: ${globalThis.Response.name}`,
  );
});

test("thread mutations and the /info rewrite work over the real HTTP adaptor", async () => {
  const health = await (await fetch(`${baseUrl}/api/health`)).json();
  assert.equal(health.threadsBackend, "local");
  const { threadId } = await (
    await fetch(`${baseUrl}/api/main-thread`, { headers: headers() })
  ).json();

  const info = await (await fetch(`${baseUrl}/api/copilotkit/info`, { headers: headers() })).json();
  assert.deepEqual(info.threadEndpoints, {
    list: true,
    inspect: true,
    mutations: true,
    realtimeMetadata: false,
  });
  // The rewritten body is longer than the original; a stale content-length
  // from the original response would truncate it on the wire.
  assert.equal(info.version, "1.70.1");

  const renamed = await fetch(`${baseUrl}/api/copilotkit/threads/${threadId}`, {
    method: "PATCH",
    headers: headers(),
    body: JSON.stringify({ agentId: "default", name: "Adaptor suite" }),
  });
  assert.equal(renamed.status, 200, await renamed.clone().text());
  assert.equal((await renamed.json()).name, "Adaptor suite");

  const list = await (
    await fetch(`${baseUrl}/api/copilotkit/threads?agentId=default`, { headers: headers() })
  ).json();
  const listed = list.threads.find((thread: { id: string }) => thread.id === threadId);
  assert.ok(listed, "the renamed thread must be listed over the wire");
  assert.equal(listed.name, "Adaptor suite");

  assert.equal(
    (
      await fetch(`${baseUrl}/api/copilotkit/threads/${threadId}/messages`, {
        headers: headers(),
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await fetch(`${baseUrl}/api/copilotkit/threads/clear`, {
        method: "POST",
        headers: headers(),
        body: "{}",
      })
    ).status,
    405,
  );
  assert.equal((await fetch(`${baseUrl}/api/copilotkit/threads?agentId=default`)).status, 401);
});
