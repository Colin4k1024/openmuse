/**
 * KnowledgeBaseService — CRUD for knowledge bases, documents, and search.
 *
 * Data model:
 *   - Knowledge bases: stored in records (kind='knowledge_bases').
 *   - Documents: stored in records (kind='kb_documents').
 *   - Doc vectors: stored in doc_vectors pgvector table.
 *
 * All operations are owner-isolated (v2 scheme A). Cascade delete:
 *   kb → all kb_documents → all doc_vectors.
 *   document → its doc_vectors.
 */

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PGlite } from "@electric-sql/pglite";
import type { Store } from "../../db.ts";
import type { EmbeddingProvider } from "../embedding.ts";
import { indexDocument } from "./indexer.ts";
import { hybridSearch, type RetrievalResult, type SearchOptions } from "./retriever.ts";
import { countDocVectors, deleteDocVectors, ensureDocVectorsTable } from "./vector-store.ts";

// ── Types ────────────────────────────────────────────────────────────────────

export interface KnowledgeBase {
  id: string;
  owner: string;
  name: string;
  description?: string;
  documentCount: number;
  chunkCount: number;
  totalSizeBytes: number;
  embeddingModel: string;
  createdAt: string;
  updatedAt: string;
}

export type DocumentStatus =
  | "uploading"
  | "parsing"
  | "chunking"
  | "embedding"
  | "storing"
  | "indexed"
  | "error";

export interface KbDocument {
  id: string;
  kbId: string;
  owner: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  status: DocumentStatus;
  chunkCount: number;
  errorMessage?: string;
  filePath: string; // relative path in DATA_DIR/kb/{kbId}/{docId}
  createdAt: string;
  updatedAt: string;
}

// ── Service ──────────────────────────────────────────────────────────────────

export class KnowledgeBaseService {
  private kbDir: string;

  constructor(
    private readonly store: Store,
    private readonly embedder: EmbeddingProvider,
    dataDir: string,
  ) {
    this.kbDir = join(dataDir, "kb");
    mkdirSync(this.kbDir, { recursive: true });
  }

  /** Ensure pgvector tables exist. Call once at startup. */
  async ensure(db: PGlite): Promise<void> {
    if (!db) throw new Error("PGlite instance required for KB vector operations");
    await ensureDocVectorsTable(db);
  }

  // ── Knowledge Base CRUD ────────────────────────────────────────────────────

  async create(
    owner: string,
    input: { name: string; description?: string },
  ): Promise<KnowledgeBase> {
    if (!input.name?.trim()) throw new Error("Knowledge base name is required");

    const id = randomUUID();
    const now = new Date().toISOString();
    const kb: KnowledgeBase = {
      id,
      owner,
      name: input.name.trim(),
      description: input.description?.trim(),
      documentCount: 0,
      chunkCount: 0,
      totalSizeBytes: 0,
      embeddingModel: this.embedder.modelId,
      createdAt: now,
      updatedAt: now,
    };
    await this.store.put(owner, "knowledge_bases", kb);
    // Create the file-system directory for documents.
    mkdirSync(join(this.kbDir, id), { recursive: true });
    return kb;
  }

  async listByOwner(owner: string): Promise<KnowledgeBase[]> {
    return this.store.list<KnowledgeBase>(owner, "knowledge_bases");
  }

  async get(owner: string, kbId: string): Promise<KnowledgeBase | null> {
    return this.store.get<KnowledgeBase>(owner, "knowledge_bases", kbId);
  }

  /** Delete a knowledge base and all its documents + vectors. */
  async delete(owner: string, kbId: string): Promise<void> {
    const kb = await this.get(owner, kbId);
    if (!kb) throw new Error("Knowledge base not found");

    // Delete all documents (which cascades to vectors).
    const docs = await this.listDocuments(owner, kbId);
    for (const doc of docs) {
      await this.deleteDocument(owner, kbId, doc.id);
    }

    await this.store.remove(owner, "knowledge_bases", kbId);

    // Remove the file-system directory.
    try {
      rmSync(join(this.kbDir, kbId), { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  }

  /** Rebuild all vector indices for a knowledge base. */
  async reindex(owner: string, kbId: string): Promise<{ indexed: number }> {
    if (!this.store.pg) throw new Error("PGlite required for reindex");

    const docs = await this.listDocuments(owner, kbId);
    let indexed = 0;

    for (const doc of docs) {
      try {
        const buffer = readFileSync(join(this.kbDir, kbId, doc.id, "file"));
        await indexDocument(
          this.store.pg,
          this.embedder,
          owner,
          kbId,
          doc.id,
          buffer,
          doc.mimeType,
          doc.fileName,
        );
        await this.updateDocStatus(owner, kbId, doc.id, "indexed", 0);
        indexed++;
      } catch (err) {
        await this.updateDocStatus(
          owner,
          kbId,
          doc.id,
          "error",
          doc.chunkCount,
          err instanceof Error ? err.message : "Reindex failed",
        );
      }
    }

    // Refresh KB stats.
    await this.refreshStats(owner, kbId);

    return { indexed };
  }

  // ── Document CRUD ──────────────────────────────────────────────────────────

  async addDocument(
    owner: string,
    kbId: string,
    file: { name: string; mimeType: string; buffer: Buffer },
  ): Promise<KbDocument> {
    const kb = await this.get(owner, kbId);
    if (!kb) throw new Error("Knowledge base not found");
    if (!this.store.pg) throw new Error("PGlite required for document indexing");

    const docId = randomUUID();
    const now = new Date().toISOString();

    // Determine mime type.
    const mime = file.mimeType || detectMimeType(file.name);

    // Save file to disk.
    const docDir = join(this.kbDir, kbId, docId);
    mkdirSync(docDir, { recursive: true });
    const filePath = join(docDir, "file");
    writeFileSync(filePath, file.buffer);

    const doc: KbDocument = {
      id: docId,
      kbId,
      owner,
      fileName: file.name,
      mimeType: mime,
      sizeBytes: file.buffer.length,
      status: "uploading",
      chunkCount: 0,
      filePath: `kb/${kbId}/${docId}`,
      createdAt: now,
      updatedAt: now,
    };

    await this.store.put(owner, "kb_documents", doc);

    // Run the indexing pipeline.
    try {
      await this.updateDocStatus(owner, kbId, docId, "parsing", 0);
      const result = await indexDocument(
        this.store.pg,
        this.embedder,
        owner,
        kbId,
        docId,
        file.buffer,
        mime,
        file.name,
        undefined,
        (progress) => {
          // Map indexer stages to document statuses.
          const statusMap: Record<string, DocumentStatus> = {
            parsing: "parsing",
            chunking: "chunking",
            embedding: "embedding",
            storing: "storing",
            done: "indexed",
          };
          const status = statusMap[progress.stage];
          if (status) {
            // Fire-and-forget — don't block indexing on status updates.
            this.updateDocStatus(owner, kbId, docId, status, progress.chunkCount ?? 0).catch(
              () => {},
            );
          }
        },
      );

      await this.updateDocStatus(owner, kbId, docId, "indexed", result.chunkCount);
      await this.refreshStats(owner, kbId);
    } catch (err) {
      await this.updateDocStatus(
        owner,
        kbId,
        docId,
        "error",
        0,
        err instanceof Error ? err.message : "Indexing failed",
      );
    }

    return (await this.getDocument(owner, kbId, docId))!;
  }

  async listDocuments(owner: string, kbId: string): Promise<KbDocument[]> {
    const docs = await this.store.list<KbDocument>(owner, "kb_documents");
    return docs.filter((d) => d.kbId === kbId);
  }

  async getDocument(owner: string, kbId: string, docId: string): Promise<KbDocument | null> {
    const doc = await this.store.get<KbDocument>(owner, "kb_documents", docId);
    if (!doc || doc.kbId !== kbId) return null;
    return doc;
  }

  async deleteDocument(owner: string, kbId: string, docId: string): Promise<void> {
    const doc = await this.getDocument(owner, kbId, docId);
    if (!doc) throw new Error("Document not found");

    // Cascade: delete vectors.
    if (this.store.pg) {
      await deleteDocVectors(this.store.pg, kbId, docId);
    }

    await this.store.remove(owner, "kb_documents", docId);

    // Remove file-system directory.
    try {
      rmSync(join(this.kbDir, kbId, docId), { recursive: true, force: true });
    } catch {
      // Best-effort.
    }

    await this.refreshStats(owner, kbId);
  }

  /** Read the raw bytes of a document file. */
  async readDocumentBytes(owner: string, kbId: string, docId: string): Promise<Buffer> {
    const doc = await this.getDocument(owner, kbId, docId);
    if (!doc) throw new Error("Document not found");
    const path = join(this.kbDir, kbId, docId, "file");
    if (!existsSync(path)) throw new Error("Document file not found on disk");
    return readFileSync(path);
  }

  // ── Search ─────────────────────────────────────────────────────────────────

  async search(
    owner: string,
    kbId: string,
    query: string,
    options?: SearchOptions,
  ): Promise<RetrievalResult[]> {
    const kb = await this.get(owner, kbId);
    if (!kb) throw new Error("Knowledge base not found");
    if (!this.store.pg) throw new Error("PGlite required for search");

    return hybridSearch(this.store.pg, this.embedder, kbId, query, options);
  }

  /** Find a knowledge base by name (exact match). Used by the agent tool. */
  async findByName(owner: string, name: string): Promise<KnowledgeBase | null> {
    const kbs = await this.listByOwner(owner);
    return kbs.find((kb) => kb.name === name) ?? null;
  }

  // ── Internal helpers ───────────────────────────────────────────────────────

  private async updateDocStatus(
    owner: string,
    kbId: string,
    docId: string,
    status: DocumentStatus,
    chunkCount: number,
    errorMessage?: string,
  ): Promise<void> {
    const doc = await this.getDocument(owner, kbId, docId);
    if (!doc) return;

    const updated: KbDocument = {
      ...doc,
      status,
      chunkCount: chunkCount || doc.chunkCount,
      errorMessage: errorMessage ?? doc.errorMessage,
      updatedAt: new Date().toISOString(),
    };
    await this.store.put(owner, "kb_documents", updated);
  }

  private async refreshStats(owner: string, kbId: string): Promise<void> {
    const kb = await this.get(owner, kbId);
    if (!kb) return;

    const docs = await this.listDocuments(owner, kbId);
    const indexed = docs.filter((d) => d.status === "indexed");
    const totalSize = docs.reduce((sum, d) => sum + d.sizeBytes, 0);
    const totalChunks = indexed.reduce((sum, d) => sum + d.chunkCount, 0);

    // Also count from doc_vectors for accuracy.
    let vectorCount = 0;
    if (this.store.pg) {
      try {
        vectorCount = await countDocVectors(this.store.pg, kbId);
      } catch {
        // Vector table may not exist yet.
      }
    }

    const updated: KnowledgeBase = {
      ...kb,
      documentCount: docs.length,
      chunkCount: Math.max(totalChunks, vectorCount),
      totalSizeBytes: totalSize,
      updatedAt: new Date().toISOString(),
    };
    await this.store.put(owner, "knowledge_bases", updated);
  }
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function detectMimeType(fileName: string): string {
  const ext = fileName.split(".").pop()?.toLowerCase();
  switch (ext) {
    case "pdf":
      return "application/pdf";
    case "md":
    case "markdown":
      return "text/markdown";
    case "txt":
      return "text/plain";
    default:
      throw new Error(`Unsupported file extension: .${ext}. Supported: .pdf, .md, .txt`);
  }
}
