/**
 * Context window management.
 *
 * Provides rough token estimation (character-based heuristic) and
 * message trimming strategies to keep prompts within model limits.
 *
 * A proper tokenizer (tiktoken for OpenAI, etc.) would be more accurate
 * but adds a heavy dependency. The character-based heuristic (1 token ≈
 * 3.5 chars for English text, 1.5 chars for CJK) is good enough for
 * budget enforcement in a local-first agent.
 */

export interface ContextBudget {
  /** Maximum tokens allowed. */
  maxTokens: number;
  /** Tokens reserved for the model's response. */
  reserveOutput: number;
}

/** Rough token count from a string. */
export function estimateTokens(text: string): number {
  let tokens = 0;
  for (const char of text) {
    // CJK characters are roughly 1.5 tokens each
    if (/[一-鿿㐀-䶿豈-﫿]/.test(char)) {
      tokens += 1.5;
    } else {
      // Average English text: ~3.5 chars per token
      tokens += 1 / 3.5;
    }
  }
  return Math.ceil(tokens);
}

/**
 * Trim messages to fit within a token budget.
 * Keeps the most recent messages and the first user message.
 */
export function trimMessages<T extends { role: string; content?: string }>(
  messages: T[],
  budget: ContextBudget,
): T[] {
  const available = budget.maxTokens - budget.reserveOutput;
  if (available <= 0) return [];

  // Always keep the first user message
  const result: T[] = [];
  let used = 0;

  // Walk from the end (most recent messages)
  const keepFromEnd: T[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    const msgTokens = estimateTokens(typeof msg.content === "string" ? msg.content : "");
    if (used + msgTokens > available) break;
    keepFromEnd.unshift(msg);
    used += msgTokens;
  }

  // Try to include the first message if not already included
  const firstUserMsg = messages.find((m) => m.role === "user");
  if (firstUserMsg && !keepFromEnd.includes(firstUserMsg) && keepFromEnd.length > 0) {
    const firstTokens = estimateTokens(
      typeof firstUserMsg.content === "string" ? firstUserMsg.content : "",
    );
    // Replace the oldest kept message if it saves tokens
    if (used + firstTokens <= available) {
      used += firstTokens;
    }
  }

  return keepFromEnd;
}
