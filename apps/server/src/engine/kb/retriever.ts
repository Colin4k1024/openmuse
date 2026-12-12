/**
 * Hybrid retriever: vector cosine similarity + IDF keyword re-rank.
 *
 * Two-stage retrieval:
 *   Stage 1: pgvector cosine distance → topK * 3 candidates.
 *   Stage 2: Keyword re-rank via client-side IDF.
 *   Final: weighted combination → topK results.
 *
 * IDF scoring reuses the pattern from memories.ts (selectMemories).
 */

import type { PGlite } from "@electric-sql/pglite";
import type { EmbeddingProvider } from "../embedding.ts";
import { DOC_VECTORS_TABLE } from "./vector-store.ts";

export interface RetrievalResult {
  chunkId: string;
  documentId: string;
  text: string;
  score: number; // combined score
  vectorScore: number; // 1 - cosine distance
  keywordScore: number; // IDF score [0, 1]
  metadata: Record<string, unknown>;
}

export interface SearchOptions {
  /** Final result count. Default: 5. */
  topK?: number;
  /** Vector score weight. Default: 0.7. */
  vectorWeight?: number;
  /** Keyword score weight. Default: 0.3. */
  keywordWeight?: number;
  /** Minimum combined score threshold. Default: 0.3. */
  minScore?: number;
}

// ── IDF keyword scoring (reused from memories.ts pattern) ────────────────────

const STOPWORDS = new Set(
  "a,an,the,and,or,of,to,in,on,for,with,is,are,was,were,be,been,i,you,he,she,we,they,my,your,me,it,this,that,at,by,as,from,do,does,did,not,no,so,than,then,when,what,which,who,how,has,have,had,will,would,can,could,should".split(
    ",",
  ),
);

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((token) => token.length > 1 && !STOPWORDS.has(token));
}

/** Compute IDF score for query tokens against a single document text (0-1). */
function idfScore(docText: string, query: string, corpusDocCount = 1): number {
  const queryTokens = new Set(tokenize(query));
  if (queryTokens.size === 0) return 0;

  const docTokens = tokenize(docText);
  if (docTokens.length === 0) return 0;

  // Count how many query tokens appear in the document.
  const docTokenSet = new Set(docTokens);
  let matchCount = 0;
  for (const t of queryTokens) {
    if (docTokenSet.has(t)) matchCount++;
  }

  // Normalize by query token count, then boost by corpus size for IDF effect.
  const recall = matchCount / queryTokens.size;
  return recall * Math.min(1, Math.log(1 + corpusDocCount) / 3);
}

// ── Vector search ────────────────────────────────────────────────────────────

interface VectorCandidate {
  chunkId: string;
  documentId: string;
  text: string;
  distance: number;
  metadata: Record<string, unknown>;
}

async function vectorSearch(
  db: PGlite,
  kbId: string,
  vec: Float32Array,
  limit: number,
): Promise<VectorCandidate[]> {
  const formatted = `[${Array.from(vec).join(",")}]`;
  const result = await db.query<{
    chunk_id: string;
    document_id: string;
    chunk_text: string;
    distance: number;
    metadata: Record<string, unknown>;
  }>(
    `SELECT chunk_id, document_id, chunk_text,
            embedding <=> $1::vector AS distance, metadata
     FROM ${DOC_VECTORS_TABLE}
     WHERE knowledge_base_id = $2
     ORDER BY distance
     LIMIT $3`,
    [formatted, kbId, limit],
  );
  return result.rows.map((row) => ({
    chunkId: row.chunk_id,
    documentId: row.document_id,
    text: row.chunk_text,
    distance: Number(row.distance),
    metadata: row.metadata ?? {},
  }));
}

// ── Hybrid search ────────────────────────────────────────────────────────────

/**
 * Two-stage hybrid retrieval.
 *
 * Stage 1: pgvector cosine distance → topK * 3 candidates.
 * Stage 2: Client-side IDF keyword re-rank.
 * Final: weighted combination → filtered + sorted → topK.
 */
export async function hybridSearch(
  db: PGlite,
  embedder: EmbeddingProvider,
  kbId: string,
  query: string,
  options: SearchOptions = {},
): Promise<RetrievalResult[]> {
  const topK = options.topK ?? 5;
  const vectorWeight = options.vectorWeight ?? 0.7;
  const keywordWeight = options.keywordWeight ?? 0.3;
  const minScore = options.minScore ?? 0.3;

  // Stage 1: Vector search — fetch topK * 3 candidates.
  const [queryVec] = await embedder.embed([query]);
  const candidates = await vectorSearch(db, kbId, queryVec, Math.max(topK * 3, 10));

  if (candidates.length === 0) return [];

  // Stage 2: Keyword re-rank.
  const results: RetrievalResult[] = candidates.map((c) => {
    const kwScore = idfScore(c.text, query, candidates.length);
    const combined = vectorWeight * (1 - c.distance) + keywordWeight * kwScore;
    return {
      chunkId: c.chunkId,
      documentId: c.documentId,
      text: c.text,
      score: combined,
      vectorScore: 1 - c.distance,
      keywordScore: kwScore,
      metadata: c.metadata,
    };
  });

  // Filter, sort, slice.
  return results
    .filter((r) => r.score >= minScore)
    .sort((a, b) => b.score - a.score)
    .slice(0, topK);
}
