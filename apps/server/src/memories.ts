/**
 * Memory retrieval (issue #35): instead of dumping every memory into the
 * prompt, score the active memories against the task/query text with a local
 * lexical ranker (IDF-weighted token overlap — no model, no network, works
 * with any backend including local LLMs with small context windows) and
 * inject the top few under a hard character budget. When nothing matches,
 * the most recent memories are the fallback; a caller without any retrieval
 * signal degrades, never errors.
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
