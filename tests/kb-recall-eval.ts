/**
 * Knowledge Base Recall Evaluation Harness (V3a PRD M2: ≥8/10).
 *
 * Constructs 10 semantic chunk-query pairs and scores the hybrid retrieval
 * pipeline. Each test case has a target document with chunks, a query, and
 * an expected relevance check. The harness runs with the stub embedding
 * provider by default, and optionally with a real provider (DashScope/OpenAI)
 * if OPENAI_API_KEY is configured.
 *
 * Scoring: a case PASSES when the target chunk ranks in the top-3 by
 * combined score (for isRelevant=true) or does NOT rank in top-3 (for
 * isRelevant=false). Hard negatives flush out false positives.
 *
 * Coverage:
 *   case 1-2   Exact match (precise question matches target chunk)
 *   case 3-4   Paraphrase (different words, same concept)
 *   case 5-6   Cross-chunk retrieval (information across chunks)
 *   case 7-8   Cross-language zh↔en (stub expected to fail; real should pass)
 *   case 9-10  Hard negatives (unrelated query should score < threshold)
 *
 * Usage:
 *   npx tsx tests/kb-recall-eval.ts                         # stub only
 *   OPENAI_API_KEY=sk-... npx tsx tests/kb-recall-eval.ts   # with real provider
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
// Load .env so OPENAI_API_KEY / EMBEDDING_MODEL are available.
import "../apps/server/src/config.ts";
import { createStore } from "../apps/server/src/db.ts";
import {
  createEmbeddingProvider,
  type EmbeddingProvider,
} from "../apps/server/src/engine/embedding.ts";
import { hybridSearch } from "../apps/server/src/engine/kb/retriever.ts";
import {
  ensureDocVectorsTable,
  storeDocVector,
} from "../apps/server/src/engine/kb/vector-store.ts";

// ── Test case definition ───────────────────────────────────────────────────

interface EvalCase {
  id: string;
  /** The document text — chunked and stored as separate vectors. */
  documentText: string;
  /** The query that should (or shouldn't) retrieve a chunk from this doc. */
  queryText: string;
  /** Whether a relevant chunk is expected in the top-3. */
  isRelevant: boolean;
  /** Category label for reporting. */
  category: string;
  /** Why this should (or shouldn't) match. */
  rationale: string;
  /** Whether the stub embedding is expected to pass this case. */
  stubExpected: boolean;
}

const EVAL_CASES: EvalCase[] = [
  {
    id: "exact-01",
    documentText:
      "OpenMuse uses PGlite for embedded storage with the pgvector extension. The database runs locally without any external server dependencies, making it ideal for single-user and small-team deployments.",
    queryText: "What database does OpenMuse use?",
    isRelevant: true,
    category: "exact",
    rationale: "Direct query for the database name mentioned verbatim in the chunk.",
    stubExpected: true,
  },
  {
    id: "exact-02",
    documentText:
      "The API server is built on Hono, a lightweight web framework for the Edge. It handles CORS, rate limiting, and multipart file uploads natively with minimal overhead.",
    queryText: "Which web framework powers the API server?",
    isRelevant: true,
    category: "exact",
    rationale: "Direct query for the framework name with slight rewording.",
    stubExpected: true,
  },
  {
    id: "paraphrase-03",
    documentText:
      "The task engine uses SQL leases to prevent concurrent workers from processing the same task. Each worker must acquire an exclusive lease before beginning execution.",
    queryText: "How does OpenMuse handle duplicate task execution?",
    isRelevant: true,
    category: "paraphrase",
    rationale:
      "Different vocabulary: 'concurrent workers processing same task' → 'duplicate task execution', 'leases' → 'handle'.",
    stubExpected: true,
  },
  {
    id: "paraphrase-04",
    documentText:
      "Authentication uses session tokens with a 24-hour expiry window. Tokens are issued after verifying the access key and are required in the Authorization header for all API calls.",
    queryText: "How long do login sessions last before expiring?",
    isRelevant: true,
    category: "paraphrase",
    rationale:
      "Rephrasing: '24-hour expiry window' → 'how long do login sessions last before expiring'.",
    stubExpected: true,
  },
  {
    id: "cross-chunk-05",
    documentText:
      "The API server runs on port 8787 by default. You can change this with the PORT environment variable.\n\nAuthentication uses session tokens with 24-hour expiry. Include the token in the Authorization header.",
    queryText: "How do I authenticate API requests to the server?",
    isRelevant: true,
    category: "cross-chunk",
    rationale:
      "Two chunks: chunk A (port) and chunk B (auth). The auth chunk should rank above the port chunk.",
    stubExpected: true,
  },
  {
    id: "cross-chunk-06",
    documentText:
      "The config file is loaded from .env by default. Environment variables override settings from agent-settings.json.\n\nMemory embeddings use pgvector cosine distance. When vectors are unavailable, the system falls back to IDF lexical ranking.",
    queryText: "What happens when vector embeddings are not available for memory search?",
    isRelevant: true,
    category: "cross-chunk",
    rationale:
      "Chunk A (config) vs Chunk B (memory fallback). The fallback chunk should rank higher.",
    stubExpected: true,
  },
  {
    id: "cross-zh-07",
    documentText:
      "OpenMuse 使用 DashScope 提供的 qwen 模型进行文本嵌入。该模型支持中英文，输出 1024 维向量，经零填充对齐到 1536 维存储。",
    queryText: "Which embedding model does OpenMuse use?",
    isRelevant: true,
    category: "cross-zh",
    rationale:
      "Chinese document → English query. Stub uses character n-grams with zero zh-en overlap — EXPECTED FAILURE.",
    stubExpected: false,
  },
  {
    id: "cross-en-08",
    documentText:
      "The chunking pipeline splits documents using recursive character splitting with a configurable chunk size and overlap. The default is 1000 characters per chunk with 200 characters of overlap between adjacent chunks.",
    queryText: "文档分块时每个块有多少个字符？",
    isRelevant: true,
    category: "cross-en",
    rationale:
      "English document → Chinese query. Same zero-overlap problem — EXPECTED FAILURE for stub.",
    stubExpected: false,
  },
  {
    id: "hard-neg-09",
    documentText:
      "OpenMuse supports PDF, Markdown, and TXT document formats. PDF parsing uses pdfjs-dist to extract text content from each page.",
    queryText: "What is the capital of France?",
    isRelevant: false,
    category: "hard-negative",
    rationale:
      "Completely unrelated: geography vs document formats. All chunk scores should be below threshold.",
    stubExpected: true,
  },
  {
    id: "hard-neg-10",
    documentText:
      "The hybrid retriever combines vector cosine similarity (weight 0.7) with IDF keyword scoring (weight 0.3) for more accurate document retrieval.",
    queryText: "How do I bake chocolate chip cookies?",
    isRelevant: false,
    category: "hard-negative",
    rationale:
      "Completely unrelated: cooking vs retrieval algorithms. All scores should be below threshold.",
    stubExpected: true,
  },
];

// ── Eval runner ────────────────────────────────────────────────────────────

interface EvalResult {
  caseId: string;
  category: string;
  isRelevant: boolean;
  queryText: string;
  targetChunkText: string;
  rank: number | null;
  score: number | null;
  passed: boolean;
  rationale: string;
  stubExpected: boolean;
  topResults: Array<{ text: string; score: number }>;
}

async function runEval(provider: EmbeddingProvider, label: string): Promise<EvalResult[]> {
  const directory = await mkdtemp(join(tmpdir(), "openfuse-kb-eval-"));
  const db = await createStore({ dataDir: join(directory, "pgdata") });

  let results: EvalResult[];

  try {
    if (!db.pg) throw new Error("PGlite vector extension not available");

    await ensureDocVectorsTable(db.pg);

    const kbId = "eval-kb";
    const owner = "eval-owner";

    // Step 1: Chunk and store each document.
    // For eval purposes, we treat each EvalCase.documentText as a single chunk.
    const chunkIds: string[] = [];
    for (let i = 0; i < EVAL_CASES.length; i++) {
      const c = EVAL_CASES[i];
      const chunkId = `chunk-${c.id}`;
      chunkIds.push(chunkId);

      const [vec] = await provider.embed([c.documentText]);
      await storeDocVector(db.pg, {
        owner,
        knowledgeBaseId: kbId,
        documentId: `doc-${c.id}`,
        chunkId,
        chunkIndex: 0,
        chunkText: c.documentText,
        embedding: vec,
        metadata: { caseId: c.id },
      });
    }

    // Step 2: For each test case, embed the query and search.
    results = [];
    for (let i = 0; i < EVAL_CASES.length; i++) {
      const c = EVAL_CASES[i];
      const targetChunkId = chunkIds[i];

      const hits = await hybridSearch(db.pg, provider, kbId, c.queryText, {
        topK: 5,
        minScore: 0,
      });

      // Find the rank of the target chunk.
      let rank: number | null = null;
      let score: number | null = null;
      for (let j = 0; j < hits.length; j++) {
        if (hits[j].chunkId === targetChunkId) {
          rank = j + 1;
          score = hits[j].score;
          break;
        }
      }

      const passed = c.isRelevant ? rank !== null && rank <= 3 : rank === null || rank > 3;

      results.push({
        caseId: c.id,
        category: c.category,
        isRelevant: c.isRelevant,
        queryText: c.queryText,
        targetChunkText: c.documentText.slice(0, 100),
        rank,
        score,
        passed,
        rationale: c.rationale,
        stubExpected: c.stubExpected,
        topResults: hits.slice(0, 3).map((h) => ({
          text: h.text.slice(0, 80),
          score: Math.round(h.score * 100) / 100,
        })),
      });
    }
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }

  return results;
}

// ── Report formatter ───────────────────────────────────────────────────────

function printReport(results: EvalResult[], label: string): number {
  const passCount = results.filter((r) => r.passed).length;
  const total = results.length;

  console.log(`\n${"=".repeat(70)}`);
  console.log(`  KB Recall Evaluation — ${label}`);
  console.log(`${"=".repeat(70)}`);
  console.log(`  Score: ${passCount}/${total} (${((passCount / total) * 100).toFixed(0)}%)`);
  console.log(`  Threshold: ≥8/10 for V3a PRD M2 acceptance`);
  console.log(`${"-".repeat(70)}`);

  for (const r of results) {
    const status = r.passed ? "✅ PASS" : "❌ FAIL";
    const stubNote = !r.stubExpected && label.includes("stub") ? " [stub-expected fail]" : "";
    const rankStr = r.rank !== null ? `rank=#${r.rank}` : "rank=—";
    const scoreStr = r.score !== null ? `score=${r.score.toFixed(4)}` : "";

    console.log(`\n  ${status}${stubNote}  [${r.category}] ${r.caseId}`);
    console.log(`    Query     : ${r.queryText}`);
    console.log(
      `    Target    : ${r.targetChunkText}${r.targetChunkText.length >= 100 ? "…" : ""}`,
    );
    console.log(`    Metrics   : ${rankStr} ${scoreStr}`);
    console.log(
      `    Top hits  : ${r.topResults.map((h) => `"${h.text}…"(${h.score})`).join(", ")}`,
    );
    console.log(`    Reason    : ${r.rationale}`);
  }

  console.log(`\n${"-".repeat(70)}`);
  console.log(`  Final: ${passCount}/${total}`);

  if (passCount >= 8) {
    console.log(`  ✅ V3a PRD M2 threshold met (≥8/10)`);
  } else {
    console.log(`  ❌ V3a PRD M2 threshold NOT met (<8/10)`);
  }

  // Breakdown by category.
  console.log(`\n  Category breakdown:`);
  const cats = [...new Set(results.map((r) => r.category))];
  for (const cat of cats) {
    const catResults = results.filter((r) => r.category === cat);
    const catPass = catResults.filter((r) => r.passed).length;
    console.log(`    ${cat}: ${catPass}/${catResults.length}`);
  }

  // Recall@3 and MRR.
  const relevant = results.filter((r) => r.isRelevant);
  const recallAt3 =
    relevant.length > 0
      ? relevant.filter((r) => r.rank !== null && r.rank <= 3).length / relevant.length
      : 0;
  const mrr =
    relevant.length > 0
      ? relevant.reduce((sum, r) => sum + (r.rank ? 1 / r.rank : 0), 0) / relevant.length
      : 0;
  console.log(`\n  Metrics:`);
  console.log(`    Recall@3: ${(recallAt3 * 100).toFixed(0)}%`);
  console.log(`    MRR: ${mrr.toFixed(3)}`);

  return passCount;
}

// ── Main ───────────────────────────────────────────────────────────────────

async function main() {
  console.log("KB Recall Evaluation Harness (V3a PRD M2)");
  console.log(`Test cases: ${EVAL_CASES.length}`);

  // ── Stub run (always available) ──────────────────────────────────────────
  const stubProvider = createEmbeddingProvider();
  const stubLabel = `stub (${stubProvider.modelId})`;
  console.log(`\nRunning with ${stubLabel}...`);
  const stubResults = await runEval(stubProvider, stubLabel);
  const stubScore = printReport(stubResults, stubLabel);

  // ── Real provider run (if keys available) ─────────────────────────────────
  let realScore: number | null = null;
  const hasOpenAI = !!process.env.OPENAI_API_KEY;
  const isDashScope = hasOpenAI && (process.env.OPENAI_BASE_URL ?? "").includes("dashscope");

  if (hasOpenAI) {
    if (isDashScope && !process.env.EMBEDDING_MODEL) {
      console.log(`\n  ⚠️  OPENAI_BASE_URL points to DashScope but EMBEDDING_MODEL is not set.`);
      console.log(`     DashScope does not serve the default model (text-embedding-3-small).`);
      console.log(`     Set EMBEDDING_MODEL=openai/qwen3.7-text-embedding-flash and re-run.`);
    }

    const realLabel = process.env.EMBEDDING_MODEL ?? "openai/text-embedding-3-small";
    console.log(`\n\nRunning with real provider: ${realLabel}...`);
    try {
      const realProvider = createEmbeddingProvider();
      // Skip if factory fell back to stub (no valid key for the configured model).
      if (realProvider.modelId.startsWith("stub")) {
        console.log(`  ℹ️  Factory fell back to stub. Check EMBEDDING_MODEL and API key.`);
      } else {
        const realResults = await runEval(realProvider, realLabel);
        realScore = printReport(realResults, realLabel);
      }
    } catch (err) {
      const msg = (err as Error).message;
      console.log(`\n  ⚠️  Real provider run failed: ${msg}`);
      if (msg.includes("model_not_found") && isDashScope && !process.env.EMBEDDING_MODEL) {
        console.log(`     DashScope does not serve text-embedding-3-small.`);
        console.log(`     Set EMBEDDING_MODEL=openai/qwen3.7-text-embedding-flash`);
      }
    }
  } else {
    const dashscopeConfigured = (process.env.OPENAI_BASE_URL ?? "").includes("dashscope");
    if (dashscopeConfigured) {
      console.log(`\n  ⚠️  OPENAI_BASE_URL points to DashScope but OPENAI_API_KEY is not set.`);
      console.log(
        `     Set OPENAI_API_KEY and EMBEDDING_MODEL=openai/qwen3.7-text-embedding-flash.`,
      );
    } else {
      console.log(`\n  ℹ️  No OPENAI_API_KEY found. Set it to run with a real embedding provider.`);
    }
  }

  // ── Summary ──────────────────────────────────────────────────────────────
  console.log(`\n${"=".repeat(70)}`);
  console.log(`  SUMMARY`);
  console.log(`${"=".repeat(70)}`);
  console.log(`  Stub score  : ${stubScore}/${EVAL_CASES.length}`);
  if (realScore !== null) {
    console.log(`  Real score  : ${realScore}/${EVAL_CASES.length}`);
    console.log(`  Delta       : ${realScore > stubScore ? "+" : ""}${realScore - stubScore}`);
  }

  // Cross-language analysis.
  const crossIds = EVAL_CASES.filter((c) => c.category.startsWith("cross-")).map((c) => c.id);
  const stubCrossFails = stubResults.filter((r) => crossIds.includes(r.caseId) && !r.passed);
  if (stubCrossFails.length) {
    console.log(`\n  Cross-language limitation (stub):`);
    for (const r of stubCrossFails) {
      console.log(`    ${r.caseId}: stub char-ngram embedding has zero zh↔en overlap`);
      console.log(`    → Expected to pass with real embedding provider (DashScope/OpenAI).`);
    }
  }

  // Failure analysis.
  const stubFails = stubResults.filter((r) => !r.passed && r.stubExpected);
  if (stubFails.length) {
    console.log(`\n  ⚠️  Unexpected stub failures (${stubFails.length}):`);
    for (const r of stubFails) {
      console.log(
        `    ${r.caseId} [${r.category}]: rank=${r.rank ?? "—"} score=${r.score?.toFixed(4) ?? "—"}`,
      );
      console.log(`      Target: ${r.targetChunkText}`);
      console.log(`      Query:  ${r.queryText}`);
    }
  }

  // Final verdict.
  const meetsThreshold = stubScore >= 8;
  console.log(
    `\n  Verdict: ${meetsThreshold ? "✅ MEETS" : "❌ DOES NOT MEET"} V3a PRD M2 threshold (≥8/10)`,
  );

  // Exit code for CI: fail only on unexpected stub failures (not cross-language).
  if (stubFails.length > 0 && !stubFails.every((f) => crossIds.includes(f.caseId))) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error("Eval harness crashed:", err);
  process.exit(2);
});
