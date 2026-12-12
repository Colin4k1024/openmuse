/**
 * Document indexing pipeline: parse → chunk → embed → store.
 *
 * Orchestrates the full feed from a raw document buffer to vector-indexed chunks
 * in doc_vectors. Each step reports progress via an optional onProgress callback
 * so the caller can surface status to the user.
 */

import { randomUUID } from "node:crypto";
import type { PGlite } from "@electric-sql/pglite";
import type { EmbeddingProvider } from "../embedding.ts";
import { type ChunkOptions, chunkText } from "./chunker.ts";
import { parseDocument } from "./parser.ts";
import { deleteDocVectors, storeDocVector } from "./vector-store.ts";

export interface IndexProgress {
  stage: "parsing" | "chunking" | "embedding" | "storing" | "done" | "error";
  message?: string;
  /** Number of chunks produced so far. */
  chunkCount?: number;
}

export interface IndexResult {
  /** Number of chunks indexed. */
  chunkCount: number;
  /** Document metadata extracted during parsing. */
  metadata: Record<string, unknown>;
}

/**
 * Run the full indexing pipeline for a document.
 *
 * Steps:
 * 1. Parse the document buffer into plain text.
 * 2. Split text into overlapping chunks.
 * 3. Embed all chunks via the provider.
 * 4. Store chunk vectors in doc_vectors.
 *
 * @param db - PGlite instance (pgvector must be enabled).
 * @param embedder - Embedding provider (real or stub).
 * @param owner - Owner for owner isolation.
 * @param kbId - Knowledge base this document belongs to.
 * @param docId - Document record id.
 * @param buffer - Raw file bytes.
 * @param mimeType - MIME type (application/pdf, text/markdown, text/plain).
 * @param fileName - Original file name (used in metadata).
 * @param chunkOpts - Optional chunking parameter overrides.
 * @param onProgress - Optional progress callback.
 */
export async function indexDocument(
  db: PGlite,
  embedder: EmbeddingProvider,
  owner: string,
  kbId: string,
  docId: string,
  buffer: Buffer,
  mimeType: string,
  fileName: string,
  chunkOpts?: ChunkOptions,
  onProgress?: (p: IndexProgress) => void,
): Promise<IndexResult> {
  // 1. Parse
  onProgress?.({ stage: "parsing" });
  const parsed = await parseDocument(buffer, mimeType, fileName);

  // 2. Chunk
  onProgress?.({ stage: "chunking" });
  const sourceMeta = {
    documentId: docId,
    fileName,
    mimeType,
    ...parsed.metadata,
  };
  const chunks = chunkText(parsed.text, sourceMeta, chunkOpts);

  if (chunks.length === 0) {
    throw new Error("Document produced zero chunks after parsing. Check the file content.");
  }

  // 3. Embed
  onProgress?.({ stage: "embedding", chunkCount: chunks.length });
  const texts = chunks.map((c) => c.text);
  const vectors = await embedder.embed(texts);

  // 4. Store
  onProgress?.({ stage: "storing", chunkCount: chunks.length });
  for (let i = 0; i < chunks.length; i++) {
    await storeDocVector(db, {
      owner,
      knowledgeBaseId: kbId,
      documentId: docId,
      chunkId: randomUUID(),
      chunkIndex: chunks[i].index,
      chunkText: chunks[i].text,
      embedding: vectors[i],
      metadata: chunks[i].metadata,
    });
  }

  onProgress?.({ stage: "done", chunkCount: chunks.length });
  return { chunkCount: chunks.length, metadata: parsed.metadata };
}

/**
 * Re-index a document: delete all existing vectors, then run the full pipeline.
 */
export async function reindexDocument(
  db: PGlite,
  embedder: EmbeddingProvider,
  owner: string,
  kbId: string,
  docId: string,
  buffer: Buffer,
  mimeType: string,
  fileName: string,
  chunkOpts?: ChunkOptions,
  onProgress?: (p: IndexProgress) => void,
): Promise<IndexResult> {
  await deleteDocVectors(db, kbId, docId);
  return indexDocument(
    db,
    embedder,
    owner,
    kbId,
    docId,
    buffer,
    mimeType,
    fileName,
    chunkOpts,
    onProgress,
  );
}
