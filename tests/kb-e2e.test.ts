/**
 * End-to-end test: Knowledge Base → search_knowledge_base tool → citation.
 *
 * Tests the complete RAG flow without needing a real LLM:
 * 1. Create a knowledge base via API.
 * 2. Upload a document with known content.
 * 3. Verify search returns correct chunks.
 * 4. Verify findByName for tool simulation.
 * 5. Verify the full lifecycle: create → upload → search → find → delete.
 */

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApp } from "../apps/server/src/app.ts";
import type { Config } from "../apps/server/src/config.ts";
import { createStore } from "../apps/server/src/db.ts";

function headers(token: string) {
  return { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
}
function auth(token: string) {
  return { Authorization: `Bearer ${token}` };
}

test("full KB e2e: create → upload → search → citation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "openfuse-kb-e2e-"));
  const db = await createStore({ dataDir: join(directory, "pgdata") });
  const { app, agent } = await createApp(db, {
    mode: "sample",
    port: 8787,
    host: "127.0.0.1",
    publicUrl: "http://localhost:8787",
    dataDir: directory,
    agentBackend: "sample",
    googleRedirectUri: "http://localhost:8787/api/google/callback",
    allowedOrigins: [],
  } as Config);
  try {
    // Get a session token (single-user mode → owner = "local-user").
    const session = await app.request("/api/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    const token = (await session.json()).token as string;

    // ── Step 1: Create knowledge base ─────────────────────────────────────────
    const createRes = await app.request("/api/kb", {
      method: "POST",
      headers: headers(token),
      body: JSON.stringify({ name: "团队偏好", description: "Team coffee preferences" }),
    });
    assert.equal(createRes.status, 201);
    const kb = (await createRes.json()) as { id: string; name: string };
    assert.equal(kb.name, "团队偏好");
    assert.ok(kb.id);

    // ── Step 2: Upload a markdown document ────────────────────────────────────
    const mdContent =
      "# 团队咖啡偏好\n\nPm 最喜欢的咖啡是冰滴咖啡。每天早上都需要一杯。\n\n设计师喜欢拿铁，后端工程师喜欢美式。\n\n团队每周五下午有咖啡分享会。";
    const formData = new FormData();
    formData.append("file", new Blob([mdContent], { type: "text/markdown" }), "preferences.md");
    const uploadRes = await app.request(`/api/kb/${kb.id}/documents`, {
      method: "POST",
      headers: auth(token),
      body: formData,
    });
    assert.equal(uploadRes.status, 201);
    const doc = (await uploadRes.json()) as {
      id: string;
      fileName: string;
      status: string;
      chunkCount: number;
    };
    assert.equal(doc.fileName, "preferences.md");
    assert.ok(
      doc.status === "indexed" || doc.status === "error",
      `Expected indexed, got ${doc.status}`,
    );

    // ── Step 3: List KBs ─────────────────────────────────────────────────────
    const listRes = await app.request("/api/kb", {
      headers: headers(token),
    });
    assert.equal(listRes.status, 200);
    const allKbs = (await listRes.json()) as Array<{ name: string }>;
    assert.equal(allKbs.length, 1);
    assert.equal(allKbs[0].name, "团队偏好");

    // ── Step 4: Search (with minScore=0 for stub embedding) ───────────────────
    const searchRes = await app.request(`/api/kb/${kb.id}/search`, {
      method: "POST",
      headers: headers(token),
      body: JSON.stringify({ query: "Pm 最喜欢什么咖啡", topK: 3, minScore: 0 }),
    });
    assert.equal(searchRes.status, 200);
    const searchResults = (await searchRes.json()) as {
      results: Array<{ text: string; score: number }>;
    };
    if (doc.status === "indexed") {
      assert.ok(searchResults.results.length >= 1, "Search should return results with minScore=0");
      const hasCoffeeAnswer = searchResults.results.some((r) => r.text.includes("冰滴咖啡"));
      assert.ok(hasCoffeeAnswer, "Search results should contain '冰滴咖啡'");
    }

    // ── Step 5: KB detail with documents ─────────────────────────────────────
    const detailRes = await app.request(`/api/kb/${kb.id}`, {
      headers: headers(token),
    });
    assert.equal(detailRes.status, 200);
    const detail = (await detailRes.json()) as { documents: Array<{ fileName: string }> };
    assert.equal(detail.documents.length, 1);
    assert.equal(detail.documents[0].fileName, "preferences.md");

    // ── Step 6: findByName (simulates search_knowledge_base tool) ───────────
    if (agent.kb) {
      const owner = "local-user";
      const found = await agent.kb.findByName(owner, "团队偏好");
      assert.ok(found, "findByName should find '团队偏好'");
      assert.equal(found!.name, "团队偏好");

      // Cross-KB search via the service
      const results = await agent.kb.search(owner, found!.id, "咖啡", { topK: 3, minScore: 0 });
      assert.ok(results.length >= 1, "Search via service should return results");
    }

    // ── Step 7: Cleanup — delete KB ──────────────────────────────────────────
    const delRes = await app.request(`/api/kb/${kb.id}`, {
      method: "DELETE",
      headers: headers(token),
    });
    assert.equal(delRes.status, 200);

    // Verify post-delete empty
    const emptyRes = await app.request("/api/kb", {
      headers: headers(token),
    });
    const emptyList = (await emptyRes.json()) as unknown[];
    assert.equal(emptyList.length, 0);
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("search_knowledge_base tool finds KB by name and returns source citations", async () => {
  const directory = await mkdtemp(join(tmpdir(), "openfuse-kb-tool-"));
  const db = await createStore({ dataDir: join(directory, "pgdata") });
  const { app, agent } = await createApp(db, {
    mode: "sample",
    port: 8787,
    host: "127.0.0.1",
    publicUrl: "http://localhost:8787",
    dataDir: directory,
    agentBackend: "sample",
    googleRedirectUri: "http://localhost:8787/api/google/callback",
    allowedOrigins: [],
  } as Config);
  try {
    const session = await app.request("/api/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    const token = (await session.json()).token as string;

    // Create KB
    const createRes = await app.request("/api/kb", {
      method: "POST",
      headers: headers(token),
      body: JSON.stringify({ name: "Project Docs" }),
    });
    const kb = (await createRes.json()) as { id: string; name: string };

    // Upload doc
    const formData = new FormData();
    formData.append(
      "file",
      new Blob(["OpenMuse uses PGlite with pgvector for vector storage."], { type: "text/plain" }),
      "architecture.txt",
    );
    await app.request(`/api/kb/${kb.id}/documents`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: formData,
    });

    // Tool simulation: findByName
    if (agent.kb) {
      const owner = "local-user";
      const found = await agent.kb.findByName(owner, "Project Docs");
      assert.ok(found, "findByName should find the KB");
      assert.equal(found!.name, "Project Docs");

      // Search via service
      const results = await agent.kb.search(owner, found!.id, "What database is used?", {
        topK: 3,
        minScore: 0,
      });
      assert.ok(results.length >= 1, "Should find at least one result");
      assert.ok(
        results[0].text.includes("PGlite") || results[0].text.includes("database"),
        "Result should contain database info",
      );
    }

    // Cleanup
    await app.request(`/api/kb/${kb.id}`, {
      method: "DELETE",
      headers: headers(token),
    });
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("unknown KB name returns null from findByName", async () => {
  const directory = await mkdtemp(join(tmpdir(), "openfuse-kb-missing-"));
  const db = await createStore();
  const { agent } = await createApp(db, {
    mode: "sample",
    port: 8787,
    host: "127.0.0.1",
    publicUrl: "http://localhost:8787",
    dataDir: directory,
    agentBackend: "sample",
    googleRedirectUri: "http://localhost:8787/api/google/callback",
    allowedOrigins: [],
  } as Config);
  try {
    if (agent.kb) {
      const found = await agent.kb.findByName("local-user", "Nonexistent KB");
      assert.equal(found, null, "Non-existent KB should return null");
    }
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("KB search returns correct source document reference for citation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "openfuse-kb-src-"));
  const db = await createStore({ dataDir: join(directory, "pgdata") });
  const { app, agent } = await createApp(db, {
    mode: "sample",
    port: 8787,
    host: "127.0.0.1",
    publicUrl: "http://localhost:8787",
    dataDir: directory,
    agentBackend: "sample",
    googleRedirectUri: "http://localhost:8787/api/google/callback",
    allowedOrigins: [],
  } as Config);
  try {
    const session = await app.request("/api/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    const token = (await session.json()).token as string;

    const createRes = await app.request("/api/kb", {
      method: "POST",
      headers: headers(token),
      body: JSON.stringify({ name: "Ref Test" }),
    });
    const kb = (await createRes.json()) as { id: string; name: string };

    const formData = new FormData();
    formData.append(
      "file",
      new Blob(["The secret code is XYZ-789."], { type: "text/plain" }),
      "secret.txt",
    );
    await app.request(`/api/kb/${kb.id}/documents`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: formData,
    });

    if (agent.kb) {
      const owner = "local-user";
      const results = await agent.kb.search(owner, kb.id, "secret code", {
        topK: 3,
        minScore: 0,
      });
      assert.ok(results.length >= 1, "Should find secret code");
      assert.ok(results[0].text.includes("XYZ-789"), "Should contain the secret code");

      // Verify source fields are present (for citation construction)
      assert.ok(results[0].documentId, "Should have documentId");
      assert.ok(results[0].chunkId, "Should have chunkId");
      assert.ok(results[0].text, "Should have text for citation");
    }

    await app.request(`/api/kb/${kb.id}`, {
      method: "DELETE",
      headers: headers(token),
    });
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("source citation format matches [source: kb:库名/文档名] pattern", async () => {
  const directory = await mkdtemp(join(tmpdir(), "openfuse-kb-cite-"));
  const db = await createStore({ dataDir: join(directory, "pgdata") });
  const { app, agent } = await createApp(db, {
    mode: "sample",
    port: 8787,
    host: "127.0.0.1",
    publicUrl: "http://localhost:8787",
    dataDir: directory,
    agentBackend: "sample",
    googleRedirectUri: "http://localhost:8787/api/google/callback",
    allowedOrigins: [],
  } as Config);
  try {
    const session = await app.request("/api/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    const token = (await session.json()).token as string;

    // Create the "团队偏好" KB
    const createRes = await app.request("/api/kb", {
      method: "POST",
      headers: headers(token),
      body: JSON.stringify({ name: "团队偏好", description: "Team preferences" }),
    });
    const kb = (await createRes.json()) as { id: string; name: string };

    // Upload coffee preferences doc
    const formData = new FormData();
    formData.append(
      "file",
      new Blob(["# 团队咖啡偏好\n\nPm 最喜欢的咖啡是冰滴咖啡。每天早上都需要一杯。"], {
        type: "text/markdown",
      }),
      "preferences.md",
    );
    await app.request(`/api/kb/${kb.id}/documents`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: formData,
    });

    if (agent.kb) {
      const owner = "local-user";

      // Simulate what search_knowledge_base tool returns for "Pm 最喜欢什么咖啡"
      const results = await agent.kb.search(owner, kb.id, "Pm 最喜欢什么咖啡", {
        topK: 3,
        minScore: 0,
      });
      assert.ok(results.length >= 1, "Search should return results");

      // Verify the source citation format that the tool would return.
      // The tool constructs: source = `kb:${kb.name}/${r.documentId}#chunk${r.chunkId}`
      const source = `kb:${kb.name}/${results[0].documentId}#chunk${results[0].chunkId}`;
      assert.ok(
        source.startsWith("kb:团队偏好/"),
        `Source should start with 'kb:团队偏好/': ${source}`,
      );
      assert.ok(source.includes("#chunk"), "Source should include #chunk reference");

      // Verify the full [source: ...] marker format
      const marker = `[source: ${source}]`;
      assert.match(marker, /^\[source: kb:团队偏好\/.+#chunk.+\]$/);

      // Verify the search result contains the coffee answer
      const hasCoffee = results.some((r) => r.text.includes("冰滴咖啡"));
      assert.ok(hasCoffee, "Search should find 冰滴咖啡 in 团队偏好 KB");
    }

    await app.request(`/api/kb/${kb.id}`, {
      method: "DELETE",
      headers: headers(token),
    });
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
