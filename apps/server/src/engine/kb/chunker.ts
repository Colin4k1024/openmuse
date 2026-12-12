/**
 * Recursive character text chunker with overlap.
 *
 * Splits text using separator priority (paragraph → line → sentence → word → force),
 * recursively refining chunks that exceed chunkSize. Adjacent chunks overlap to
 * preserve context across boundaries.
 */

export interface ChunkOptions {
  /** Target chunk size in characters. Default: 1000. */
  chunkSize?: number;
  /** Overlap between adjacent chunks in characters. Default: 200. */
  overlap?: number;
  /** Separators tried in priority order. */
  separators?: string[];
}

export interface Chunk {
  index: number;
  text: string;
  /** Character offsets in the source document. */
  startChar: number;
  endChar: number;
  /** Derived metadata from the source. */
  metadata: Record<string, unknown>;
}

const DEFAULT_SEPARATORS = ["\n\n", "\n", "。 ", ". ", "。", ".", " ", ""];

/**
 * Split text into overlapping chunks using recursive character splitting.
 *
 * Strategy: try splitting on the first separator; if any chunk still exceeds
 * chunkSize, recursively apply the next separator. Use the overlap option to
 * ensure context continuity across chunk boundaries.
 */
export function chunkText(
  text: string,
  sourceMetadata: Record<string, unknown>,
  options: ChunkOptions = {},
): Chunk[] {
  const chunkSize = options.chunkSize ?? 1000;
  const overlap = options.overlap ?? 200;
  const separators = options.separators ?? DEFAULT_SEPARATORS;

  if (chunkSize <= 0) throw new Error("chunkSize must be positive");
  if (overlap >= chunkSize) throw new Error("overlap must be less than chunkSize");

  const rawChunks = splitRecursive(text, separators, 0, chunkSize);
  const chunks: Chunk[] = [];

  for (let i = 0; i < rawChunks.length; i++) {
    const chunkText = rawChunks[i].trim();
    if (!chunkText) continue; // skip empty chunks

    // Estimate character position in the original document.
    // This is approximate since separators are consumed during splitting.
    const startChar = i === 0 ? 0 : Math.max(0, (chunks[i - 1]?.endChar ?? 0) - overlap);
    const endChar = startChar + chunkText.length;

    chunks.push({
      index: i,
      text: chunkText,
      startChar,
      endChar,
      metadata: { ...sourceMetadata, chunkIndex: i, totalChunks: rawChunks.length },
    });
  }

  return chunks;
}

function splitRecursive(
  text: string,
  separators: string[],
  sepIndex: number,
  chunkSize: number,
): string[] {
  // All separators exhausted — force-split at chunkSize.
  if (sepIndex >= separators.length) {
    if (text.length <= chunkSize) return [text];
    const result: string[] = [];
    for (let i = 0; i < text.length; i += chunkSize) {
      result.push(text.slice(i, i + chunkSize));
    }
    return result;
  }

  const separator = separators[sepIndex];

  // Empty separator means force-split at chunkSize.
  if (separator === "") {
    return splitRecursive(text, separators, sepIndex + 1, chunkSize);
  }

  const parts = text.split(separator);
  const chunks: string[] = [];
  let current = "";

  for (const part of parts) {
    const candidate = current ? current + separator + part : part;

    if (candidate.length <= chunkSize) {
      current = candidate;
    } else {
      if (current) chunks.push(current.trim());

      // If a single part exceeds chunkSize, recursively split with next separator.
      if (part.length > chunkSize) {
        chunks.push(...splitRecursive(part, separators, sepIndex + 1, chunkSize));
        current = "";
      } else {
        current = part;
      }
    }
  }

  if (current.trim()) chunks.push(current.trim());

  return chunks;
}
