import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { createApp } from "../apps/server/src/app.ts";
import type { Config } from "../apps/server/src/config.ts";
import { createStore, type Store } from "../apps/server/src/db.ts";
import { McpManager, mcpToolDefinitions } from "../apps/server/src/mcp.ts";

/**
 * Contract tests for user-configured MCP tool sources (issue #37): a fixture
 * MCP server with one read-only and one write tool, exercised through the
 * manager, the agent-tool wrappers, and the real propose → approve → execute
 * HTTP flow.
 */

const writeCalls: Record<string, unknown>[] = [];
let fixture: Server;
let fixtureUrl: string;
let directory: string;

function buildFixtureServer() {
  const server = new McpServer({ name: "fixture", version: "0.0.1" });
  server.registerTool(
    "get_time",
    {
      description: "Read the fixture clock",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => ({ content: [{ type: "text", text: "fixture-time:12:00" }] }),
  );
  server.registerTool(
    "write_note",
    {
      description: "Write a note into the fixture",
      inputSchema: { text: z.string() },
    },
    async ({ text }) => {
      writeCalls.push({ text });
      return { content: [{ type: "text", text: `fixture-wrote:${text}` }] };
    },
  );
  return server;
}

before(async () => {
  directory = await mkdtemp(join(tmpdir(), "openfuse-mcp-"));
  // Stateless MCP-over-HTTP fixture: one server+transport per request.
  fixture = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      const server = buildFixtureServer();
      res.on("close", () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    })().catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  await new Promise<void>((resolve) => fixture.listen(0, "127.0.0.1", resolve));
  fixtureUrl = `http://127.0.0.1:${(fixture.address() as AddressInfo).port}/mcp`;
});
after(async () => {
  // Keep-alive sockets from MCP clients would otherwise hold the event loop.
  fixture.closeAllConnections();
  await new Promise((resolve) => fixture.close(resolve));
  if (directory) await rm(directory, { recursive: true, force: true });
});

test("manager lists namespaced tools; unreachable servers degrade to a status entry", async () => {
  const manager = new McpManager([
    { name: "fixture", url: fixtureUrl },
    { name: "down", url: "http://127.0.0.1:1/mcp" },
  ]);
  try {
    const tools = await manager.listTools();
    const names = tools.map((tool) => tool.name).sort();
    assert.deepEqual(names, ["mcp_fixture_get_time", "mcp_fixture_write_note"]);
    assert.equal(tools.find((tool) => tool.name === "mcp_fixture_get_time")?.readOnly, true);
    assert.equal(tools.find((tool) => tool.name === "mcp_fixture_write_note")?.readOnly, false);
    const statuses = await manager.statuses();
    const down = statuses.find((entry) => entry.name === "down");
    assert.equal(down?.status, "error");
    assert.ok(down?.error);
    const ok = statuses.find((entry) => entry.name === "fixture");
    assert.equal(ok?.status, "ok");
    assert.equal(ok?.toolCount, 2);
  } finally {
    await manager.close();
  }
});

test("read-only tools run inline; write tools propose a review and never execute", async () => {
  const manager = new McpManager([{ name: "fixture", url: fixtureUrl }]);
  const proposals: { kind: string; data: unknown }[] = [];
  try {
    const tools = await mcpToolDefinitions(manager, {
      propose: async (descriptor, args) => {
        proposals.push({
          kind: "mcp.call",
          data: { server: descriptor.server, tool: descriptor.tool, arguments: args },
        });
        return { id: "action-1", status: "awaiting_review" };
      },
    });
    const readOnly = tools.find((tool) => tool.name === "mcp_fixture_get_time");
    const write = tools.find((tool) => tool.name === "mcp_fixture_write_note");
    assert.ok(readOnly?.execute && write?.execute);
    const read = (await readOnly.execute({})) as { result: string };
    assert.equal(read.result, "fixture-time:12:00");
    const beforeCount = writeCalls.length;
    const staged = (await write.execute({ text: "hello" })) as {
      status: string;
      actionId: string;
    };
    assert.equal(staged.status, "awaiting_review");
    assert.equal(staged.actionId, "action-1");
    assert.equal(writeCalls.length, beforeCount, "write tool executed without approval");
    assert.equal(proposals.length, 1);
    assert.deepEqual(proposals[0].data, {
      server: "fixture",
      tool: "write_note",
      arguments: { text: "hello" },
    });
  } finally {
    await manager.close();
  }
});

test("the full HTTP flow: propose an mcp.call, approve it, only then the tool runs", async () => {
  const db: Store = await createStore({ dataDir: join(directory, "db-http") });
  const config: Config = {
    mode: "sample",
    port: 8787,
    host: "127.0.0.1",
    publicUrl: "http://localhost:8787",
    dataDir: directory,
    agentBackend: "sample",
    googleRedirectUri: "http://localhost:8787/api/google/callback",
    allowedOrigins: ["http://localhost:8081"],
    mcpServers: [{ name: "fixture", url: fixtureUrl }],
  };
  const server = await createApp(db, config);
  try {
    const session = await server.app.request("/api/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    const token = (await session.json()).token;
    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

    // Status endpoint exposes the reachable fixture with its tool count.
    const status = await server.app.request("/api/agent/mcp-status", { headers });
    const { servers } = await status.json();
    assert.equal(servers[0].status, "ok");
    assert.equal(servers[0].toolCount, 2);

    // Propose the write tool: it must NOT execute before approval.
    const beforeCount = writeCalls.length;
    const proposed = await server.app.request("/api/actions", {
      method: "POST",
      headers,
      body: JSON.stringify({
        kind: "mcp.call",
        data: { server: "fixture", tool: "write_note", arguments: { text: "via-http" } },
      }),
    });
    assert.equal(proposed.status, 201, await proposed.clone().text());
    const action = await proposed.json();
    assert.equal(action.status, "awaiting_review");
    assert.equal(writeCalls.length, beforeCount, "write tool ran before approval");

    const decided = await server.app.request(`/api/actions/${action.id}/decide`, {
      method: "POST",
      headers,
      body: JSON.stringify({ hash: action.hash, decision: "approve" }),
    });
    assert.equal(decided.status, 200, await decided.clone().text());
    const decided_action = await decided.json();
    assert.equal(decided_action.status, "succeeded");
    assert.match(decided_action.result, /fixture-wrote:via-http/);
    assert.equal(writeCalls.length, beforeCount + 1);
    assert.deepEqual(writeCalls.at(-1), { text: "via-http" });
  } finally {
    await server.mcp.close();
    await db.close();
  }
});
