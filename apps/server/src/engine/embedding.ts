/**
 * Embedding provider interface and implementations.
 *
 * Supports:
 * - OpenAI text-embedding-3-small (1536 dims, via openai SDK)
 * - DashScope qwen3.7-text-embedding-flash (1024 dims → 1536 zero-pad, via OpenAI-compatible endpoint)
 * - Google Gemini text-embedding-004 (768 dims → 1536 zero-pad, via @google/genai SDK)
 * - Deterministic stub embedding (word-hash projection, 1536 dims, no API key)
 *
 * All providers produce 1536-dimensional vectors (zero-padded when the native
 * dimension is smaller). Zero-padding does not change cosine distance.
 *
 * The stub produces semantically-meaningful results (texts with overlapping
 * words get similar vectors), enabling offline testing of the full pipeline.
 */

export interface EmbeddingProvider {
  readonly modelId: string;
  readonly dimensions: number;
  /** Generate embeddings for one or more texts. Returns one vector per input. */
  embed(texts: string[]): Promise<Float32Array[]>;
}

// ── Stub (local deterministic, no API key) ────────────────────────────────

const STUB_DIMENSIONS = 1536;

/**
 * Deterministic word-hash embedding.
 * Same text → same vector every call. Texts with word overlap get similar
 * vectors (cosine distance), enabling meaningful pipeline testing offline.
 */
export function createStubEmbeddingProvider(dimensions = STUB_DIMENSIONS): EmbeddingProvider {
  return {
    modelId: "stub/deterministic",
    dimensions,
    async embed(texts: string[]): Promise<Float32Array[]> {
      return texts.map((text) => stubEmbed(text, dimensions));
    },
  };
}

function stubEmbed(text: string, dimensions: number): Float32Array {
  const vec = new Float32Array(dimensions);
  const normalized = text.toLowerCase();

  // Character 3-grams for dense feature representation.
  for (let i = 0; i < normalized.length - 2; i++) {
    const trigram = normalized.slice(i, i + 3);
    let hash = 0;
    for (let j = 0; j < trigram.length; j++)
      hash = ((hash << 5) - hash + trigram.charCodeAt(j)) | 0;
    vec[Math.abs(hash) % dimensions] += 1;
  }

  // Word features (higher weight) for semantic overlap.
  const words = normalized.split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 0);
  for (const word of words) {
    let hash = 0;
    for (let i = 0; i < word.length; i++) hash = ((hash << 5) - hash + word.charCodeAt(i)) | 0;
    // Offset hash so word and trigram features don't collide.
    vec[Math.abs(hash * 7 + 3) % dimensions] += 2;
  }

  // L2-normalize
  let norm = 0;
  for (let i = 0; i < dimensions; i++) norm += vec[i] * vec[i];
  if (norm > 0) {
    norm = Math.sqrt(norm);
    for (let i = 0; i < dimensions; i++) vec[i] /= norm;
  }
  return vec;
}

// ── OpenAI text-embedding-3-small ─────────────────────────────────────────

export function createOpenAIEmbeddingProvider(config?: {
  apiKey?: string;
  baseURL?: string;
  /** Model ID override (e.g. "qwen3.7-text-embedding-flash" for DashScope). */
  modelId?: string;
}): EmbeddingProvider {
  const apiKey = config?.apiKey ?? process.env.OPENAI_API_KEY;
  if (!apiKey) throw new Error("OPENAI_API_KEY is required for OpenAI embedding provider");

  const modelId = config?.modelId ?? "text-embedding-3-small";
  const providerDims = modelId.includes("qwen") ? 1024 : 1536;

  // Import lazily — the openai package may not be in all deployments.
  const createClient = (): Promise<{
    embeddings: {
      create(args: {
        model: string;
        input: string[];
        dimensions?: number;
      }): Promise<{ data: Array<{ embedding: number[] }> }>;
    };
  }> =>
    import("openai").then((mod) => {
      const OpenAI = mod.default;
      return new OpenAI({
        apiKey,
        baseURL: config?.baseURL ?? process.env.OPENAI_BASE_URL,
        timeout: 10000, // 10s — prevent hanging on unreachable endpoints
        maxRetries: 1, // single retry at 10s, then fail fast
      });
    });

  return {
    modelId: `openai/${modelId}`,
    dimensions: STUB_DIMENSIONS, // always report 1536 — zero-padding happens inside embed()
    async embed(texts: string[]): Promise<Float32Array[]> {
      const client = await createClient();
      const response = await client.embeddings.create({
        model: modelId,
        input: texts,
      });
      // The OpenAI API returns embeddings in the same order as the input.
      // Zero-pad to 1536 dims (needed for DashScope 1024-d and Gemini 768-d).
      return response.data.map((item) => {
        const vec = new Float32Array(STUB_DIMENSIONS);
        vec.set(item.embedding.slice(0, providerDims));
        return vec;
      });
    },
  };
}

// ── Google Gemini embedding ───────────────────────────────────────────────

export function createGeminiEmbeddingProvider(config?: { apiKey?: string }): EmbeddingProvider {
  const apiKey = config?.apiKey ?? process.env.GOOGLE_API_KEY;
  if (!apiKey) throw new Error("GOOGLE_API_KEY is required for Gemini embedding provider");

  const GEMINI_DIMS = 768;

  return {
    modelId: "google/text-embedding-004",
    dimensions: GEMINI_DIMS,
    async embed(texts: string[]): Promise<Float32Array[]> {
      // Lazy import — @google/genai may not be in all deployments.
      const mod = await import("@google/genai");
      const client = new mod.GoogleGenAI({ apiKey });
      const results: Float32Array[] = [];
      for (const text of texts) {
        const response = await client.models.embedContent({
          model: "text-embedding-004",
          contents: text,
        });
        const values = response.embeddings?.[0]?.values;
        if (!values)
          throw new Error(`Gemini embedding returned no values for: ${text.slice(0, 50)}`);
        // Pad to 1536 so all providers produce the same storage dimension.
        const vec = new Float32Array(STUB_DIMENSIONS);
        vec.set(values.slice(0, GEMINI_DIMS));
        results.push(vec);
      }
      return results;
    },
  };
}

// ── Factory: auto-detect ──────────────────────────────────────────────────

/**
 * Auto-detect the best available embedding provider.
 *
 * When EMBEDDING_MODEL is set, it takes priority in "provider/model" format:
 *   EMBEDDING_MODEL=openai/qwen3.7-text-embedding-flash  → DashScope (OPENAI_BASE_URL)
 *   EMBEDDING_MODEL=openai/text-embedding-3-small         → OpenAI
 *   EMBEDDING_MODEL=google/text-embedding-004             → Gemini
 *
 * When unset, falls back to auto-detection: OpenAI > Gemini > stub.
 * The stub is always available and produces meaningful test vectors.
 */
export function createEmbeddingProvider(config?: {
  openaiApiKey?: string;
  googleApiKey?: string;
  openaiBaseURL?: string;
  /** Explicit model override in "provider/model" format. */
  embeddingModel?: string;
}): EmbeddingProvider {
  const model = config?.embeddingModel ?? process.env.EMBEDDING_MODEL;
  const openaiKey = config?.openaiApiKey ?? process.env.OPENAI_API_KEY;
  const googleKey = config?.googleApiKey ?? process.env.GOOGLE_API_KEY;

  if (model?.startsWith("openai/") && openaiKey) {
    const [, modelId] = model.split("/", 2);
    return createOpenAIEmbeddingProvider({
      apiKey: openaiKey,
      baseURL: config?.openaiBaseURL,
      modelId,
    });
  }
  if (model?.startsWith("google/") && googleKey)
    return createGeminiEmbeddingProvider({ apiKey: googleKey });

  // Fallback: auto-detect from available keys
  if (openaiKey)
    return createOpenAIEmbeddingProvider({ apiKey: openaiKey, baseURL: config?.openaiBaseURL });
  if (googleKey) return createGeminiEmbeddingProvider({ apiKey: googleKey });
  return createStubEmbeddingProvider();
}
