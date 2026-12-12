/**
 * Vector-backed memory storage on PGlite pgvector.
 *
 * Adds a `memory_vectors` table for embedding-backed semantic retrieval.
 * The vector table lives alongside the generic `records` table — memory
 * metadata stays in records; only the embedding vector lives here.
 *
 * Column is `vector(1536)` — OpenAI text-embedding-3-small native dimension.
 * Gemini 768-dim embeddings are zero-padded; cosine distance is preserved
 * (trailing zeros cancel out in dot product and L2 norm).
 */

import type { PGlite } from "@electric-sql/pglite";
import type { EmbeddingProvider } from "./embedding.ts";

const VECTOR_TABLE = "memory_vectors";
const VECTOR_DIMS = 1536;

/** Create the vector table if it doesn't exist. Idempotent. */
export async function ensureVectorTable(db: PGlite): Promise<void> {
  await db.exec(
    `CREATE TABLE IF NOT EXISTS ${VECTOR_TABLE} (
      owner TEXT NOT NULL,
      memory_id TEXT NOT NULL,
      embedding vector(${VECTOR_DIMS}),
      PRIMARY KEY (owner, memory_id)
    )`,
  );
}

/** Store or update an embedding for a memory. */
export async function storeMemoryEmbedding(
  db: PGlite,
  owner: string,
  memoryId: string,
  embedding: Float32Array,
): Promise<void> {
  const formatted = `[${Array.from(embedding).join(",")}]`;
  await db.query(
    `INSERT INTO ${VECTOR_TABLE} (owner, memory_id, embedding)
     VALUES ($1, $2, $3)
     ON CONFLICT (owner, memory_id) DO UPDATE SET embedding = EXCLUDED.embedding`,
    [owner, memoryId, formatted],
  );
}

/** Batch-store embeddings for multiple memories. */
export async function storeMemoryEmbeddings(
  db: PGlite,
  entries: Array<{ owner: string; memoryId: string; embedding: Float32Array }>,
): Promise<void> {
  for (const entry of entries)
    await storeMemoryEmbedding(db, entry.owner, entry.memoryId, entry.embedding);
}

/** Cosine-distance search: returns memory_ids ordered by similarity (closest first). */
export async function searchSimilarMemories(
  db: PGlite,
  owner: string,
  queryEmbedding: Float32Array,
  limit = 12,
): Promise<Array<{ memoryId: string; distance: number }>> {
  const formatted = `[${Array.from(queryEmbedding).join(",")}]`;
  const result = await db.query<{ memory_id: string; distance: number }>(
    `SELECT memory_id, embedding <=> $1::vector AS distance
     FROM ${VECTOR_TABLE}
     WHERE owner = $2
     ORDER BY distance
     LIMIT $3`,
    [formatted, owner, limit],
  );
  return result.rows.map((row) => ({
    memoryId: row.memory_id,
    distance: Number(row.distance),
  }));
}

/** Remove the embedding for a deleted/dismissed memory. */
export async function deleteMemoryEmbedding(
  db: PGlite,
  owner: string,
  memoryId: string,
): Promise<void> {
  await db.query(`DELETE FROM ${VECTOR_TABLE} WHERE owner = $1 AND memory_id = $2`, [
    owner,
    memoryId,
  ]);
}

/** Count vector-indexed memories for an owner. */
export async function countVectorMemories(db: PGlite, owner: string): Promise<number> {
  const result = await db.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM ${VECTOR_TABLE} WHERE owner = $1`,
    [owner],
  );
  return Number(result.rows[0]?.count ?? "0");
}

// ── Indexing helpers ──────────────────────────────────────────────────────

/**
 * Embed and store a single memory's vector. Fire-and-forget safe — callers
 * should not block a response on this.
 */
export async function indexMemory(
  db: PGlite,
  embedder: EmbeddingProvider,
  owner: string,
  memoryId: string,
  text: string,
): Promise<void> {
  try {
    const [vec] = await embedder.embed([text]);
    await storeMemoryEmbedding(db, owner, memoryId, vec);
  } catch {
    // Silently skip — IDF fallback handles the missing vector.
  }
}

/**
 * Lazily index all active memories that don't yet have embeddings.
 * Called before vector search to ensure new/reviewed memories are vectorized.
 */
export async function lazyIndexMemories(
  db: PGlite,
  embedder: EmbeddingProvider,
  owner: string,
  memories: Array<{ id: string; text: string }>,
): Promise<void> {
  const indexed = new Set(
    (
      await db.query<{ memory_id: string }>(
        `SELECT memory_id FROM ${VECTOR_TABLE} WHERE owner = $1`,
        [owner],
      )
    ).rows.map((r) => r.memory_id),
  );
  const unindexed = memories.filter((m) => !indexed.has(m.id));
  if (!unindexed.length) return;

  try {
    const vecs = await embedder.embed(unindexed.map((m) => m.text));
    for (let i = 0; i < unindexed.length; i++)
      await storeMemoryEmbedding(db, owner, unindexed[i].id, vecs[i]);
  } catch {
    // Silently skip — IDF fallback handles the gap.
  }
}
