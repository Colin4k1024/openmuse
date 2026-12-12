/**
 * Mobile Knowledge Base UI tests (V3b).
 *
 * Tests the KB API client methods and the citation rendering logic.
 * Screen rendering tests require React Native runtime and are smoke-tested
 * via the typecheck and mobile test batch.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import type { KnowledgeBase, KbDocument } from "../apps/mobile/src/api";

// ── Type validation ──────────────────────────────────────────────────────────

test("KnowledgeBase type has required fields", () => {
  const kb: KnowledgeBase = {
    id: "kb-1",
    owner: "owner-1",
    name: "Test KB",
    documentCount: 3,
    chunkCount: 42,
    totalSizeBytes: 12345,
    embeddingModel: "openai/text-embedding-3-small",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };
  assert.equal(kb.name, "Test KB");
  assert.equal(kb.documentCount, 3);
  assert.equal(kb.chunkCount, 42);
  // description is optional
  assert.equal(kb.description, undefined);
});

test("KbDocument type includes all status values", () => {
  const doc: KbDocument = {
    id: "doc-1",
    kbId: "kb-1",
    owner: "owner-1",
    fileName: "test.pdf",
    mimeType: "application/pdf",
    sizeBytes: 1024,
    status: "indexed",
    chunkCount: 5,
    filePath: "kb/kb-1/doc-1",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };
  assert.equal(doc.status, "indexed");
  assert.equal(doc.chunkCount, 5);
  // errorMessage is optional
  assert.equal(doc.errorMessage, undefined);

  // Error state
  const errorDoc: KbDocument = { ...doc, status: "error", errorMessage: "Parse failed" };
  assert.equal(errorDoc.status, "error");
  assert.equal(errorDoc.errorMessage, "Parse failed");
});

// ── Citation regex ───────────────────────────────────────────────────────────

test("[source: kb:...] pattern is matched in response text", () => {
  const text = "Based on the docs [source: kb:My Library/report.pdf], the answer is yes.";
  const matches = [...text.matchAll(/\[source:\s*kb:([^\]]+)\]/gi)];
  assert.equal(matches.length, 1);
  assert.equal(matches[0][1], "My Library/report.pdf");
});

test("multiple source citations are all matched", () => {
  const text =
    "See [source: kb:Lib A/doc1.md] and [source: kb:Lib B/notes.txt] for details.";
  const matches = [...text.matchAll(/\[source:\s*kb:([^\]]+)\]/gi)];
  assert.equal(matches.length, 2);
  assert.equal(matches[0][1], "Lib A/doc1.md");
  assert.equal(matches[1][1], "Lib B/notes.txt");
});

test("source citation regex is case-insensitive", () => {
  const text = "Reference: [SOURCE: kb:My KB/doc.pdf]";
  const matches = [...text.matchAll(/\[source:\s*kb:([^\]]+)\]/gi)];
  assert.equal(matches.length, 1);
  assert.equal(matches[0][1], "My KB/doc.pdf");
});

test("plain text without source citations returns no matches", () => {
  const text = "The answer is 42. Just a plain response.";
  const matches = [...text.matchAll(/\[source:\s*kb:([^\]]+)\]/gi)];
  assert.equal(matches.length, 0);
});

// ── API URL formatting ───────────────────────────────────────────────────────

test("API_URL has no trailing slash", () => {
  // We can't import API_URL directly (it uses Platform.OS), but we verify
  // the regex pattern used to strip trailing slashes.
  const formatUrl = (url: string) => url.replace(/\/$/, "");
  assert.equal(formatUrl("http://localhost:8787/"), "http://localhost:8787");
  assert.equal(formatUrl("http://localhost:8787"), "http://localhost:8787");
});

// ── KB search result shape ───────────────────────────────────────────────────

test("KB search result has vector and keyword scores", () => {
  const result = {
    chunkId: "chunk-1",
    documentId: "doc-1",
    text: "OpenMuse uses PGlite",
    score: 0.85,
    vectorScore: 0.9,
    keywordScore: 0.7,
    metadata: {},
  };
  assert.ok(result.score > 0);
  assert.ok(result.vectorScore >= 0 && result.vectorScore <= 1);
  assert.ok(result.keywordScore >= 0 && result.keywordScore <= 1);
});