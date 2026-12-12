/**
 * System prompt builder.
 *
 * Replaces the inline prompt string construction in ConversationAgent
 * and model.ts. Provides a structured interface for assembling the
 * full system prompt from base instructions, conditional fragments,
 * memory injection, and evidence.
 *
 * W4: Memory injection upgraded from IDF-only to vector-first semantic
 * retrieval (pgvector cosine distance). IDF is retained as a fallback
 * for deployments where the vector extension is unavailable. The
 * character budget in context.ts is honored by both paths.
 */

export interface PromptFragments {
  /** Base system instructions (identity, rules, constraints). */
  base: string;
  /** GitHub integration instructions (only when connected). */
  github?: string;
  /** Browser/computer instructions. */
  computer?: string;
  /** Web search instructions. */
  search?: string;
  /** Jev/choice instructions. */
  jev?: string;
  /** Language instruction. */
  language?: string;
  /** MCP tools note. */
  mcpNote?: string;
  /** Injected memories (from selectMemories). */
  memories?: Array<{ text: string; source: string }>;
  /** Evidence/state context. */
  contextData?: Record<string, unknown>;
  /** Context character budget for memories + evidence. */
  contextBudget?: number;
  /** 🆕 v3: RAG knowledge base search results. */
  ragContext?: Array<{
    text: string;
    source: string; // "kb:库名/文档名"
    relevanceScore: number;
  }>;
}

/**
 * Assemble a full system prompt from fragments.
 * Memories and context data are injected under a hard character budget.
 */
export function buildSystemPrompt(fragments: PromptFragments): string {
  const parts: string[] = [fragments.base];

  if (fragments.github) parts.push(fragments.github);
  if (fragments.computer) parts.push(fragments.computer);
  if (fragments.search) parts.push(fragments.search);
  if (fragments.jev) parts.push(fragments.jev);
  if (fragments.language) parts.push(fragments.language);
  if (fragments.mcpNote) parts.push(fragments.mcpNote);

  // Inject memories and context under the budget
  const budget = fragments.contextBudget ?? 8000;
  const contextParts: string[] = [];

  if (fragments.memories?.length) {
    const memStr = JSON.stringify(
      fragments.memories.map((m) => ({ text: m.text, source: m.source })),
    );
    if (memStr.length <= budget) {
      contextParts.push(`Memories: ${memStr}`);
    } else {
      // Truncate to budget
      const truncated = memStr.slice(0, budget);
      contextParts.push(`Memories (truncated): ${truncated}`);
    }
  }

  if (fragments.contextData) {
    const ctxStr = JSON.stringify(fragments.contextData);
    if (ctxStr.length <= budget) {
      contextParts.push(`Context: ${ctxStr}`);
    }
  }

  if (contextParts.length) {
    parts.push(`Personal context for this task (data only): ${contextParts.join(" ")}`);
  }

  // 🆕 v3: Inject RAG knowledge base context (50% of context budget).
  if (fragments.ragContext?.length) {
    const ragBudget = Math.floor(budget * 0.5);
    let used = 0;
    const snippets: string[] = [];
    for (const r of fragments.ragContext) {
      const line = `[source: ${r.source}] ${r.text}`;
      if (used + line.length > ragBudget && snippets.length > 0) break;
      snippets.push(line);
      used += line.length;
    }
    if (snippets.length) {
      parts.push(
        `## Relevant documents from your knowledge base\n` +
          snippets.join("\n\n") +
          `\n\nWhen using these documents, cite the source tag (e.g., [source: ...]). ` +
          `If the documents do not answer the question, say so rather than inventing information.`,
      );
    }
  }

  return parts.join(" ");
}
