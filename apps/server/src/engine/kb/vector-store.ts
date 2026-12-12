/**
 * Vector storage for document chunks — doc_vectors pgvector table.
 *
 * Follows the memory_vectors pattern (memory-vector.ts). Each row stores one
 * chunk embedding. The table is independent of memory_vectors — the two serve
 * different retrieval paths (user-uploaded docs vs agent-extracted memories).
 */

import type { PGlite } from "@electric-sql/pglite";

export const DOC_VECTORS_TABLE = "doc_vectors";
export const VECTOR_DIMS = 1536;

/** Create the doc_vectors table if it doesn't exist. Idempotent. */
export async function ensureDocVectorsTable(db: PGlite): Promise<void> {
  await db.exec(
    `CREATE TABLE IF NOT EXISTS ${DOC_VECTORS_TABLE} (
      owner TEXT NOT NULL,
      knowledge_base_id TEXT NOT NULL,
      document_id TEXT NOT NULL,
      chunk_id TEXT NOT NULL,
      chunk_index INTEGER NOT NULL,
      chunk_text TEXT NOT NULL,
      embedding vector(${VECTOR_DIMS}),
      metadata JSONB DEFAULT '{}',
      PRIMARY KEY (knowledge_base_id, chunk_id)
    )`,
  );
}

/** Store a single chunk embedding. Upserts on conflict. */
export async function storeDocVector(
  db: PGlite,
  entry: {
    owner: string;
    knowledgeBaseId: string;
    documentId: string;
    chunkId: string;
    chunkIndex: number;
    chunkText: string;
    embedding: Float32Array;
    metadata?: Record<string, unknown>;
  },
): Promise<void> {
  const formatted = `[${Array.from(entry.embedding).join(",")}]`;
  await db.query(
    `INSERT INTO ${DOC_VECTORS_TABLE}
       (owner, knowledge_base_id, document_id, chunk_id, chunk_index, chunk_text, embedding, metadata)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (knowledge_base_id, chunk_id)
     DO UPDATE SET embedding = EXCLUDED.embedding,
                   chunk_text = EXCLUDED.chunk_text,
                   chunk_index = EXCLUDED.chunk_index,
                   metadata = EXCLUDED.metadata`,
    [
      entry.owner,
      entry.knowledgeBaseId,
      entry.documentId,
      entry.chunkId,
      entry.chunkIndex,
      entry.chunkText,
      formatted,
      JSON.stringify(entry.metadata ?? {}),
    ],
  );
}

/** Get all chunk embeddings for a document. */
export async function getDocVectors(
  db: PGlite,
  knowledgeBaseId: string,
  documentId: string,
): Promise<
  Array<{
    chunkId: string;
    chunkIndex: number;
    chunkText: string;
    metadata: Record<string, unknown>;
  }>
> {
  const result = await db.query<{
    chunk_id: string;
    chunk_index: number;
    chunk_text: string;
    metadata: Record<string, unknown>;
  }>(
    `SELECT chunk_id, chunk_index, chunk_text, metadata
     FROM ${DOC_VECTORS_TABLE}
     WHERE knowledge_base_id = $1 AND document_id = $2
     ORDER BY chunk_index`,
    [knowledgeBaseId, documentId],
  );
  return result.rows.map((row) => ({
    chunkId: row.chunk_id,
    chunkIndex: Number(row.chunk_index),
    chunkText: row.chunk_text,
    metadata: row.metadata ?? {},
  }));
}

/** Delete all vectors for a document (cascade on document delete). */
export async function deleteDocVectors(
  db: PGlite,
  knowledgeBaseId: string,
  documentId?: string,
): Promise<void> {
  if (documentId) {
    await db.query(
      `DELETE FROM ${DOC_VECTORS_TABLE} WHERE knowledge_base_id = $1 AND document_id = $2`,
      [knowledgeBaseId, documentId],
    );
  } else {
    // Delete all vectors for a knowledge base (cascade on KB delete).
    await db.query(`DELETE FROM ${DOC_VECTORS_TABLE} WHERE knowledge_base_id = $1`, [
      knowledgeBaseId,
    ]);
  }
}

/** Count chunks for a knowledge base. */
export async function countDocVectors(db: PGlite, knowledgeBaseId: string): Promise<number> {
  const result = await db.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM ${DOC_VECTORS_TABLE} WHERE knowledge_base_id = $1`,
    [knowledgeBaseId],
  );
  return Number(result.rows[0]?.count ?? "0");
}
