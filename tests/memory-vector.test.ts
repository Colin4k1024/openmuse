import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createStore, type Store } from "../apps/server/src/db.ts";
import { createStubEmbeddingProvider } from "../apps/server/src/engine/embedding.ts";
import {
  countVectorMemories,
  deleteMemoryEmbedding,
  ensureVectorTable,
  searchSimilarMemories,
  storeMemoryEmbedding,
} from "../apps/server/src/engine/memory-vector.ts";
import type { AgentMemory } from "../packages/domain/src/agent.ts";

let db: Store;
let directory: string;
const owner = "test-owner";
const provider = createStubEmbeddingProvider(); // 1536-dim default

before(async () => {
  directory = await mkdtemp(join(tmpdir(), "openfuse-vec-"));
  db = await createStore({ dataDir: join(directory, "pgdata") });
});

after(async () => {
  await db?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});

test("pgvector extension is loaded and memory_vectors table exists", async () => {
  assert.ok(db.pg, "PGlite instance must be available for vector tests");

  // Verify extension is available
  const extResult = await db.pg.query("SELECT extname FROM pg_extension WHERE extname = 'vector'");
  assert.equal(extResult.rows.length, 1, "vector extension must be installed");

  // Verify memory_vectors table exists
  const tableResult = await db.pg.query(
    "SELECT tablename FROM pg_catalog.pg_tables WHERE tablename = 'memory_vectors'",
  );
  assert.equal(tableResult.rows.length, 1, "memory_vectors table must exist");
});

test("ensureVectorTable is idempotent", async () => {
  assert.ok(db.pg);
  await ensureVectorTable(db.pg);
  await ensureVectorTable(db.pg); // second call should not error
});

test("store and search memory embeddings by cosine distance", async () => {
  assert.ok(db.pg);

  // Create some test memories first
  const memories: AgentMemory[] = [
    {
      id: "m1",
      text: "peanut allergy — no nuts in snacks",
      source: "test",
      createdAt: new Date().toISOString(),
    },
    {
      id: "m2",
      text: "favorite color is blue",
      source: "test",
      createdAt: new Date().toISOString(),
    },
    {
      id: "m3",
      text: "school lunch needs nut-free options",
      source: "test",
      createdAt: new Date().toISOString(),
    },
  ];
  for (const m of memories) await db.put(owner, "memories", m);

  // Generate and store embeddings
  const vecs = await provider.embed(memories.map((m) => m.text));
  for (let i = 0; i < memories.length; i++)
    await storeMemoryEmbedding(db.pg, owner, memories[i].id, vecs[i]);

  assert.equal(await countVectorMemories(db.pg, owner), 3);

  // Search with a peanut-allergy query
  const [queryVec] = await provider.embed(["pack nut-free snacks for school lunch"]);
  const results = await searchSimilarMemories(db.pg, owner, queryVec, 3);

  assert.equal(results.length, 3);
  // m1 and m3 should be closer to the query than m2 (favorite color).
  // The closest should be one of the peanut/snack memories.
  const topId = results[0].memoryId;
  assert.ok(
    topId === "m1" || topId === "m3",
    `Expected peanut-related memory closest, got id=${topId}`,
  );
  // m2 (favorite color) should be the farthest.
  assert.equal(results[2].memoryId, "m2");
});

test("searchSimilarMemories respects limit", async () => {
  assert.ok(db.pg);
  const [queryVec] = await provider.embed(["anything"]);
  const results = await searchSimilarMemories(db.pg, owner, queryVec, 2);
  assert.equal(results.length, 2);
});

test("deleteMemoryEmbedding removes the vector", async () => {
  assert.ok(db.pg);

  // Add a temp memory with embedding
  const mem: AgentMemory = {
    id: "temp",
    text: "temporary note",
    source: "test",
    createdAt: new Date().toISOString(),
  };
  await db.put(owner, "memories", mem);
  const [vec] = await provider.embed([mem.text]);
  await storeMemoryEmbedding(db.pg, owner, mem.id, vec);
  assert.equal(await countVectorMemories(db.pg, owner), 4);

  await deleteMemoryEmbedding(db.pg, owner, mem.id);
  assert.equal(await countVectorMemories(db.pg, owner), 3);

  // Clean up the memory record too
  await db.take(owner, "memories", mem.id);
});

test("stub embedding + vector search pipeline works end-to-end", async () => {
  assert.ok(db.pg);

  // Simulate the full W4 pipeline: create memories → embed → store → search → select
  const { selectMemoriesByVector } = await import("../apps/server/src/memories.ts");
  const memories = await db.list<AgentMemory>(owner, "memories");

  const query = "what snacks are safe at school";
  const [queryVec] = await provider.embed([query]);
  const matches = await searchSimilarMemories(db.pg, owner, queryVec, 3);
  const selected = await selectMemoriesByVector(memories, matches, { maxCount: 3, maxChars: 1000 });

  assert.ok(selected.length >= 1, "Vector search must return at least one memory");
  // The top match should be peanut/snack related
  const topText = selected[0].text.toLowerCase();
  assert.ok(
    topText.includes("peanut") || topText.includes("snack") || topText.includes("nut"),
    `Top match should be about peanuts/snacks, got: "${selected[0].text}"`,
  );
  // All returned memories must be active (not pending)
  assert.ok(selected.every((m) => m.status !== "pending"));
});

test("search on empty vector store returns empty results", async () => {
  assert.ok(db.pg);
  const [queryVec] = await provider.embed(["some query"]);
  const results = await searchSimilarMemories(db.pg, "no-such-owner", queryVec);
  assert.equal(results.length, 0);
});
