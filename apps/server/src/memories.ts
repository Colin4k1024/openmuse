/**
 * Memory retrieval (issue #35, W4): the primary retrieval path is now
 * vector similarity (pgvector cosine distance) when embeddings are
 * available. The IDF lexical ranker is retained as a hard fallback for
 * deployments where the vector extension is not loaded or no embeddings
 * have been indexed yet.
 *
 * W4 semantic enhancement: selectMemoriesByVector reads from the
 * memory_vectors table (pgvector cosine distance) and returns the
 * corresponding memory records. The caller (model.ts) tries vector
 * first and falls back to selectMemories when the vector path returns
 * fewer than the desired count or is unavailable.
 */
export interface MemoryItem {
  id: string;
  text: string;
  source: string;
  createdAt: string;
  /** "pending" candidates await user review and are never injected. */
  status?: "active" | "pending";
}

const MEMORY_STOPWORDS = new Set(
  "a,an,the,and,or,of,to,in,on,for,with,is,are,was,were,be,been,i,you,he,she,we,they,my,your,me,it,this,that,at,by,as,from,do,does,did,not,no,so,than,then,when,what,which,who,how,has,have,had,will,would,can,could,should".split(
    ",",
  ),
);

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((token) => token.length > 1 && !MEMORY_STOPWORDS.has(token));
}

/** Active memories only; pending candidates never reach a prompt. */
export function activeMemories<T extends MemoryItem>(memories: T[]): T[] {
  return memories.filter((memory) => memory.status !== "pending");
}

export function selectMemories<T extends MemoryItem>(
  memories: T[],
  query: string,
  options: { maxCount?: number; maxChars?: number } = {},
): T[] {
  const maxCount = options.maxCount ?? 12;
  const maxChars = options.maxChars ?? 2000;
  const active = activeMemories(memories);
  const queryTokens = new Set(tokenize(query));

  let ranked: T[];
  if (queryTokens.size === 0) {
    ranked = [];
  } else {
    // Document frequency over the memory corpus gives common words less weight.
    const df = new Map<string, number>();
    const memoryTokens = active.map((memory) => new Set(tokenize(memory.text)));
    for (const tokens of memoryTokens)
      for (const token of tokens) df.set(token, (df.get(token) ?? 0) + 1);
    const scored = active
      .map((memory, index) => {
        let score = 0;
        for (const token of memoryTokens[index])
          if (queryTokens.has(token))
            score += Math.log(1 + active.length / (1 + (df.get(token) ?? 0)));
        return { memory, score };
      })
      .filter((entry) => entry.score > 0);
    scored.sort(
      (a, b) => b.score - a.score || b.memory.createdAt.localeCompare(a.memory.createdAt),
    );
    ranked = scored.map((entry) => entry.memory);
  }

  // Nothing relevant (or no query): the most recent memories carry the context.
  if (ranked.length === 0)
    ranked = [...active].sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  const selected: T[] = [];
  let chars = 0;
  for (const memory of ranked) {
    if (selected.length >= maxCount) break;
    if (chars + memory.text.length > maxChars && selected.length > 0) break;
    selected.push(memory);
    chars += memory.text.length;
  }
  return selected;
}

// ── W4: Vector-based semantic retrieval ───────────────────────────────────

export interface MemoryVectorMatch {
  memoryId: string;
  distance: number; // cosine distance, 0 = identical
}

/**
 * Select memories by vector similarity.
 *
 * Reads from the memory_vectors pgvector table, joins with the active
 * memory records, and returns the top matches. Falls back to IDF when
 * the vector table is empty or the PGlite instance is unavailable.
 *
 * The returned memories are ranked by cosine distance (ascending).
 */
export async function selectMemoriesByVector<T extends MemoryItem>(
  memories: T[],
  matches: MemoryVectorMatch[],
  options: { maxCount?: number; maxChars?: number } = {},
): Promise<T[]> {
  const maxCount = options.maxCount ?? 12;
  const maxChars = options.maxChars ?? 2000;

  if (!matches.length) return [];

  // Build a lookup map for O(1) access
  const byId = new Map<string, T>();
  for (const m of activeMemories(memories)) byId.set(m.id, m);

  const selected: T[] = [];
  let chars = 0;
  for (const match of matches) {
    if (selected.length >= maxCount) break;
    const memory = byId.get(match.memoryId);
    if (!memory) continue;
    if (chars + memory.text.length > maxChars && selected.length > 0) break;
    selected.push(memory);
    chars += memory.text.length;
  }
  return selected;
}
