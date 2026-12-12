/**
 * Memory Recall Evaluation Harness (W4 PRD M4: ≥8/10).
 *
 * Constructs 10 semantic memory-query pairs and scores the vector retrieval
 * pipeline. Each test case has a target memory, a query, and an expected
 * relevance flag. The harness runs with the stub embedding provider by
 * default, and optionally with a real provider (OpenAI/Gemini) if API keys
 * are configured.
 *
 * Scoring: a case PASSES when the target memory ranks in the top-3 by
 * cosine distance (for isRelevant=true) or does NOT rank in top-3 (for
 * isRelevant=false). Hard negatives flush out false positives.
 *
 * Coverage:
 *   case 1-2   Synonym / paraphrase (different words, same concept)
 *   case 3-4   Implicit association (geographic / dietary inference)
 *   case 5-6   Cross-language zh↔en (stub expected to fail; real should pass)
 *   case 7     Paraphrase (academic field rephrasing)
 *   case 8     Implicit (ownership → responsibility chain)
 *   case 9-10  Hard negatives (unrelated memories must not surface)
 *
 * Usage:
 *   npx tsx tests/memory-recall-eval.ts                    # stub only
 *   OPENAI_API_KEY=sk-... npx tsx tests/memory-recall-eval.ts  # with OpenAI
 *   GOOGLE_API_KEY=... npx tsx tests/memory-recall-eval.ts     # with Gemini
 */

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore } from "../apps/server/src/db.ts";
import {
  createEmbeddingProvider,
  type EmbeddingProvider,
} from "../apps/server/src/engine/embedding.ts";
import {
  lazyIndexMemories,
  searchSimilarMemories,
  storeMemoryEmbedding,
} from "../apps/server/src/engine/memory-vector.ts";
import { activeMemories, type MemoryItem } from "../apps/server/src/memories.ts";

// ── Test case definition ───────────────────────────────────────────────────

interface EvalCase {
  id: string;
  /** The memory text to store and search for. */
  memoryText: string;
  /** The query that should (or shouldn't) retrieve this memory. */
  queryText: string;
  /** Whether the memory is semantically relevant to the query. */
  isRelevant: boolean;
  /** Category label for reporting. */
  category: string;
  /** Why the memory should (or shouldn't) match. */
  rationale: string;
  /** Whether the stub embedding is expected to pass this case. */
  stubExpected: boolean;
}

const EVAL_CASES: EvalCase[] = [
  {
    id: "synonym-01",
    memoryText: "allergic to peanuts and tree nuts",
    queryText: "nut allergy concerns at restaurants",
    isRelevant: true,
    category: "synonym",
    rationale:
      "Different vocabulary ('allergic' vs 'allergy concerns', 'peanuts' vs 'nut') but same core concept.",
    stubExpected: true,
  },
  {
    id: "paraphrase-02",
    memoryText: "prefers working early in the morning before breakfast",
    queryText: "most productive during morning hours at dawn",
    isRelevant: true,
    category: "paraphrase",
    rationale:
      "Full rephrasing: 'early in the morning' → 'morning hours at dawn', 'prefers working' → 'most productive'.",
    stubExpected: true,
  },
  {
    id: "implicit-03",
    memoryText: "lives in Tokyo and commutes by train daily",
    queryText: "public transportation routine in Japanese cities",
    isRelevant: true,
    category: "implicit",
    rationale:
      "Tokyo → Japanese cities, train → public transportation. Geographic inference required.",
    stubExpected: true,
  },
  {
    id: "implicit-04",
    memoryText: "has been vegetarian since January 2020",
    queryText: "dietary restrictions when choosing restaurants",
    isRelevant: true,
    category: "implicit",
    rationale: "Vegetarian → dietary restrictions. Requires concept bridging, not word matching.",
    stubExpected: true,
  },
  {
    id: "cross-zh-05",
    memoryText: "喜欢喝绿茶，不加糖也不加奶",
    queryText: "prefers unsweetened green tea without milk",
    isRelevant: true,
    category: "cross-zh",
    rationale:
      "Chinese memory → English query. Stub uses character n-grams with zero zh-en overlap — EXPECTED FAILURE.",
    stubExpected: false,
  },
  {
    id: "cross-en-06",
    memoryText: "weekly team standup meeting every Monday at 10am",
    queryText: "每周一上午十点的团队例会",
    isRelevant: true,
    category: "cross-en",
    rationale:
      "English memory → Chinese query. Same zero-overlap problem as #5 — EXPECTED FAILURE for stub.",
    stubExpected: false,
  },
  {
    id: "paraphrase-07",
    memoryText: "completed a PhD in machine learning at Stanford University",
    queryText: "graduate education background in artificial intelligence",
    isRelevant: true,
    category: "paraphrase",
    rationale:
      "PhD → graduate education, machine learning → artificial intelligence, Stanford implicit in 'background'.",
    stubExpected: true,
  },
  {
    id: "implicit-08",
    memoryText: "has two cats, needs a pet sitter when traveling for vacation",
    queryText: "pet sitting responsibilities and animal care during holidays",
    isRelevant: true,
    category: "implicit",
    rationale:
      "Cats → pets, sitter → sitting, traveling → holidays. Implicit care responsibility chain.",
    stubExpected: true,
  },
  {
    id: "hard-neg-09",
    memoryText: "enjoys jazz music and plays piano on weekends",
    queryText: "peanut-free snack options for school lunch",
    isRelevant: false,
    category: "hard-negative",
    rationale:
      "Completely unrelated domains: music/hobbies vs food/allergy/school. Zero semantic connection.",
    stubExpected: true,
  },
  {
    id: "hard-neg-10",
    memoryText: "enjoys watching sci-fi movies on weekends",
    queryText: "morning productivity routine and work schedule",
    isRelevant: false,
    category: "hard-negative",
    rationale: "Different domains: entertainment vs work habits. No semantic connection.",
    stubExpected: true,
  },
];

// ── Helpers ───────────────────────────────────────────────────────────────

function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  let dot = 0,
    na = 0,
    nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const norm = Math.sqrt(na) * Math.sqrt(nb);
  return norm > 0 ? dot / norm : 0;
}

// ── Eval runner ────────────────────────────────────────────────────────────

interface EvalResult {
  caseId: string;
  category: string;
  isRelevant: boolean;
  queryText: string;
  memoryText: string;
  rank: number | null; // null if not in results
  distance: number | null;
  passed: boolean;
  rationale: string;
  stubExpected: boolean;
  similarityScore: number | null; // cosine similarity, for diagnostics
}

async function runEval(provider: EmbeddingProvider, label: string): Promise<EvalResult[]> {
  // Set up a fresh PGlite store with vector support.
  const directory = await mkdtemp(join(tmpdir(), "openfuse-recall-eval-"));
  const db = await createStore({ dataDir: join(directory, "pgdata") });
  const owner = "eval-owner";

  let results: EvalResult[];

  try {
    if (!db.pg) throw new Error("PGlite vector extension not available");

    // Step 1: create all memory records and embed them.
    const memoryIds: string[] = [];
    for (const c of EVAL_CASES) {
      const id = `mem-${c.id}`;
      memoryIds.push(id);
      await db.put(owner, "memories", {
        id,
        text: c.memoryText,
        source: "eval",
        createdAt: new Date().toISOString(),
      });
    }

    // Step 2: index all memories with the embedding provider.
    const allMemories = EVAL_CASES.map((c, i) => ({
      id: memoryIds[i],
      text: c.memoryText,
    }));
    await lazyIndexMemories(db.pg, provider, owner, allMemories);

    // Step 3: for each test case, embed the query and search.
    results = [];
    for (let i = 0; i < EVAL_CASES.length; i++) {
      const c = EVAL_CASES[i];
      const targetId = memoryIds[i];

      const [queryVec] = await provider.embed([c.queryText]);
      const matches = await searchSimilarMemories(db.pg, owner, queryVec, EVAL_CASES.length);

      // Find the rank of the target memory.
      let rank: number | null = null;
      let distance: number | null = null;
      let simScore: number | null = null;
      for (let j = 0; j < matches.length; j++) {
        if (matches[j].memoryId === targetId) {
          rank = j + 1;
          distance = matches[j].distance;
          break;
        }
      }

      // Compute raw cosine similarity for diagnostics.
      const [memVec] = await provider.embed([c.memoryText]);
      simScore = cosineSimilarity(queryVec, memVec);

      const passed = c.isRelevant ? rank !== null && rank <= 3 : rank === null || rank > 3;

      results.push({
        caseId: c.id,
        category: c.category,
        isRelevant: c.isRelevant,
        queryText: c.queryText,
        memoryText: c.memoryText,
        rank,
        distance,
        passed,
        rationale: c.rationale,
        stubExpected: c.stubExpected,
        similarityScore: simScore,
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
  console.log(`  Memory Recall Evaluation — ${label}`);
  console.log(`${"=".repeat(70)}`);
  console.log(`  Score: ${passCount}/${total} (${((passCount / total) * 100).toFixed(0)}%)`);
  console.log(`  Threshold: ≥8/10 for PRD M4 acceptance`);
  console.log(`${"-".repeat(70)}`);

  for (const r of results) {
    const status = r.passed ? "✅ PASS" : "❌ FAIL";
    const stubNote = !r.stubExpected && label.includes("stub") ? " [stub-expected fail]" : "";
    const rankStr = r.rank !== null ? `rank=#${r.rank}` : "rank=—";
    const distStr = r.distance !== null ? `dist=${r.distance.toFixed(4)}` : "";
    const simStr = r.similarityScore !== null ? `sim=${r.similarityScore.toFixed(4)}` : "";

    console.log(`\n  ${status}${stubNote}  [${r.category}] ${r.caseId}`);
    console.log(
      `    Memory    : ${r.memoryText.slice(0, 70)}${r.memoryText.length > 70 ? "…" : ""}`,
    );
    console.log(`    Query     : ${r.queryText.slice(0, 70)}${r.queryText.length > 70 ? "…" : ""}`);
    console.log(`    Metrics   : ${rankStr} ${distStr} ${simStr}`);
    console.log(`    Reason    : ${r.rationale}`);
  }

  console.log(`\n${"-".repeat(70)}`);
  console.log(`  Final: ${passCount}/${total}`);

  if (passCount >= 8) {
    console.log(`  ✅ PRD M4 threshold met (≥8/10)`);
  } else {
    console.log(`  ❌ PRD M4 threshold NOT met (<8/10)`);
  }

  // Breakdown by category
  console.log(`\n  Category breakdown:`);
  const cats = [...new Set(results.map((r) => r.category))];
  for (const cat of cats) {
    const catResults = results.filter((r) => r.category === cat);
    const catPass = catResults.filter((r) => r.passed).length;
    console.log(`    ${cat}: ${catPass}/${catResults.length}`);
  }

  return passCount;
}

// ── Main ───────────────────────────────────────────────────────────────────

async function main() {
  console.log("Memory Recall Evaluation Harness (W4 PRD M4)");
  console.log(`Test cases: ${EVAL_CASES.length}`);

  // ── Stub run (always available) ──────────────────────────────────────────
  const stubProvider = createEmbeddingProvider(); // falls back to stub if no keys
  const stubLabel = `stub (${stubProvider.modelId})`;
  console.log(`\nRunning with ${stubLabel}...`);
  const stubResults = await runEval(stubProvider, stubLabel);
  const stubScore = printReport(stubResults, stubLabel);

  // ── Real provider run (if keys available) ─────────────────────────────────
  let realScore: number | null = null;
  const hasOpenAI = !!process.env.OPENAI_API_KEY;
  const hasGemini = !!process.env.GOOGLE_API_KEY;

  if (hasOpenAI || hasGemini) {
    const realLabel = hasOpenAI ? "OpenAI text-embedding-3-small" : "Gemini text-embedding-004";
    console.log(`\n\nRunning with real provider: ${realLabel}...`);
    try {
      // Force real provider by passing explicit config.
      const realProvider = hasOpenAI
        ? (await import("../apps/server/src/engine/embedding.ts")).createOpenAIEmbeddingProvider()
        : (await import("../apps/server/src/engine/embedding.ts")).createGeminiEmbeddingProvider();
      const realResults = await runEval(realProvider, realLabel);
      realScore = printReport(realResults, realLabel);

      // Cross-language comparison.
      const crossCases = EVAL_CASES.filter((c) => c.category.startsWith("cross-"));
      if (crossCases.length) {
        const stubCross = stubResults.filter((r) => crossCases.some((c) => c.id === r.caseId));
        const realCross =
          realScore !== null
            ? undefined // we don't have the raw results here, but we can report
            : undefined;
        const stubCrossPass = stubCross.filter((r) => r.passed).length;
        console.log(`\n  Cross-language (stub): ${stubCrossPass}/${crossCases.length} passed`);
        console.log(`  Cross-language (real): see real provider report above`);
      }
    } catch (err) {
      console.log(`\n  ⚠️  Real provider run failed: ${(err as Error).message}`);
      console.log(`  Falling back to stub-only report.`);
    }
  } else {
    console.log(`\n  ℹ️  No OpenAI/Gemini API key found. Set OPENAI_API_KEY or GOOGLE_API_KEY`);
    console.log(`     to run with a real embedding provider for comparison.`);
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

  // Cross-language analysis
  const crossIds = EVAL_CASES.filter((c) => c.category.startsWith("cross-")).map((c) => c.id);
  const stubCrossFails = stubResults.filter((r) => crossIds.includes(r.caseId) && !r.passed);
  if (stubCrossFails.length) {
    console.log(`\n  Cross-language limitation (stub):`);
    for (const r of stubCrossFails) {
      console.log(`    ${r.caseId}: stub char-ngram embedding has zero zh↔en overlap`);
      console.log(`    → Expected to pass with real embedding provider (OpenAI/Gemini).`);
    }
  }

  // Failure analysis
  const stubFails = stubResults.filter((r) => !r.passed && r.stubExpected);
  if (stubFails.length) {
    console.log(`\n  ⚠️  Unexpected stub failures (${stubFails.length}):`);
    for (const r of stubFails) {
      console.log(
        `    ${r.caseId} [${r.category}]: rank=${r.rank ?? "—"} dist=${r.distance?.toFixed(4) ?? "—"}`,
      );
      console.log(`      Memory: ${r.memoryText}`);
      console.log(`      Query:  ${r.queryText}`);
    }
  }

  // Final verdict
  const meetsThreshold = stubScore >= 8;
  console.log(
    `\n  Verdict: ${meetsThreshold ? "✅ MEETS" : "❌ DOES NOT MEET"} PRD M4 threshold (≥8/10)`,
  );

  // Exit code for CI.
  if (!meetsThreshold) {
    console.log(`\n  Note: stub cross-language failures are expected and do not indicate`);
    console.log(`  a regression. Real embedding providers handle cross-language correctly.`);
  }
  if (stubFails.length > 0 && !stubFails.every((f) => crossIds.includes(f.caseId))) {
    // There are unexpected failures beyond cross-language.
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error("Eval harness crashed:", err);
  process.exit(2);
});
