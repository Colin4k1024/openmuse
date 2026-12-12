# OpenMuse v3 架构增量设计：RAG 知识库

**文档版本：** v1.0  
**设计日期：** 2026-12-09  
**作者：** Architect  
**关联需求：** OpenMuse v3.0 — RAG 知识库  
**依赖输入：** [arch-design.md](./arch-design.md)（v1）、[arch-design-v2.md](./arch-design-v2.md)（v2）  
**代码基线：** `/Users/jiafan/Desktop/poc/openmuse`，v1 + v2 已实施落地  
**决策记录：** 老板 12-09 指示启动 v3 RAG 知识库

---

## 结论先行

RAG 知识库建立在 v1/v2 已落地的成熟基础设施之上，**80% 的底层能力已就绪**：

- **pgvector + embedding 层**：接口抽象完整（`EmbeddingProvider`）、表结构已验证（`memory_vectors`）、向量检索可用（`searchSimilarMemories`）
- **Embedding 供应链**：DashScope 提供 `qwen3.7-text-embedding-flash`（1024 维，经实测可用，OpenAI 兼容端点）。现有 `OPENAI_API_KEY` + `OPENAI_BASE_URL` 即可驱动，无需新增 API key
- **文件基础设施**：PDF 解析（`pdfjs-dist`）、文件上传（`/api/files` multipart）、签名 URL 访问控制

核心新增工作：文档解析分块管道、知识库管理 API、混合检索（向量 + 关键词）、召回质量 eval harness。改动约 1,600 行，预估 2 周。

---

## 1. 复用基础盘点（代码确认）

### 1.1 pgvector + Embedding 层（W4 已落地）

| 文件 | 提供的能力 | 复用方式 |
|------|-----------|----------|
| `engine/embedding.ts:13-18` | `EmbeddingProvider` 接口：`modelId`、`dimensions`、`embed(texts[])` | **直接复用**，RAG 文档 chunk 使用相同接口 |
| `engine/embedding.ts:29-69` | `createStubEmbeddingProvider()` — 确定性词哈希 stub（无需 API key，离线可用） | RAG eval 开发期使用 stub 快速迭代 |
| `engine/embedding.ts:73-107` | `createOpenAIEmbeddingProvider()` — 通过 OpenAI SDK 调用 `/v1/embeddings` | **直接复用**——DashScope 是 OpenAI 兼容端点 |
| `engine/embedding.ts:111-141` | `createGeminiEmbeddingProvider()` — Google text-embedding-004（768 维→1536 零填充） | 备选 |
| `engine/embedding.ts:150-162` | `createEmbeddingProvider()` — 自动检测工厂 | 扩展 factory 识别 DashScope 模型 |
| `engine/memory-vector.ts:20-28` | `ensureVectorTable()` — `CREATE TABLE memory_vectors(owner, memory_id, embedding vector(1536))` | 参考模式，新建 `doc_vectors` 表 |
| `engine/memory-vector.ts:32-45` | `storeMemoryEmbedding()` — 单条向量 upsert | 参考实现 |
| `engine/memory-vector.ts:57-76` | `searchSimilarMemories()` — pgvector `<=>` cosine 距离搜索 | **参考实现**，改为按 kb_id 过滤 |
| `engine/memory-vector.ts:124-148` | `lazyIndexMemories()` — 增量索引 | 参考实现，用于 doc 重建索引 |

### 1.2 文件与文档处理基础设施

| 文件 | 提供的能力 | 复用方式 |
|------|-----------|----------|
| `apps/server/src/files.ts` | FileService：上传、存储、签名 URL、PDF 填充 | 复用文件存储层，新增文档上传类型 |
| `apps/server/src/app.ts` | `/api/files` POST（multipart）路由 | 新增 `/api/kb/:id/documents` POST 路由 |
| `apps/server/src/auth.ts:51-75` | `sign(owner, path)` → 签名 URL，`verify(url)` → owner | 复用签名 URL 机制保护文档内容访问 |
| `packages/integrations/src/pdf.ts` | pdf-lib AcroForms 填充 | 不适用——RAG 需要文本提取而非表单填充 |
| `package.json` → `pdfjs-dist: ^6.5.438` | PDF.js 文本提取 | **直接使用**——`getTextContent()` 提取 PDF 文本 |
| `apps/server/src/db.ts:14-192` | `Store` 类：`put(owner, kind, id, value)`、`list(owner, kind)` 等 | 知识库元数据存于 `records` 表（kind='knowledge_bases'/'kb_documents'） |
| v2 `apps/server/src/images.ts` | ImageService：存储、检索、签名 URL | 参考——DocumentService 采用相同的文件存储 + DB 元数据双层模式 |

### 1.3 多用户隔离（v2 方案 A 已落地）

| 机制 | 状态 | RAG 适配 |
|------|------|----------|
| Auth：`auth.owner()` 返回真实 user ID | ✅ 已落地 | KB API 通过 `c.get("owner")` 获取 owner |
| Store：所有方法带 `owner` 参数，PK 为 `(owner, kind, id)` | ✅ 已落地 | `kb_documents` 和 `knowledge_bases` 以 owner 为第一键 |
| `memory_vectors` 表：`PRIMARY KEY (owner, memory_id)` | ✅ 已落地 | `doc_vectors` 以 `(knowledge_base_id, chunk_id)` 为 PK（knowledge_base_id 隐含 owner） |

### 1.4 检索与上下文注入

| 文件 | 提供的能力 | RAG 集成点 |
|------|-----------|-----------|
| `engine/memory-vector.ts:57-76` | `searchSimilarMemories()` — 向量相似搜索 | `searchDocs()` 新增，按 kb_id 过滤 |
| `engine/context.ts:21-33` | `estimateTokens()` — 字符级 token 估算 | 复用——控制检索结果注入量 |
| `engine/context.ts:39-73` | `trimMessages()` — 消息裁剪 | 不直接使用（RAG 注入在 prompt 层而非 message 层） |
| `engine/prompt.ts:42-81` | `buildSystemPrompt()` — 碎片化 prompt 组装 | **RAG 检索结果作为新的 `PromptFragments` 字段注入**——`ragContext` |
| `memories.ts:37-84` | `selectMemories()` — IDF 词法排序 | 参考——混合检索中关键词侧使用 IDF 打分 |

---

## 2. Embedding 供应链 Spike 结果

### 2.1 实验记录

```bash
# 1. 模型清单验证
$ curl https://dashscope.aliyuncs.com/compatible-mode/v1/models -H "Authorization: Bearer <key>"
→ 197 models total
→ 2 embedding models: qwen3.7-text-embedding-flash, qwen3.7-text-embedding

# 2. API 连通性验证
$ curl https://dashscope.aliyuncs.com/compatible-mode/v1/embeddings \
  -H "Authorization: Bearer <key>" \
  -H "Content-Type: application/json" \
  -d '{"model":"qwen3.7-text-embedding-flash","input":["OpenMuse 是一个个人 AI Agent 应用"]}'
→ ✅ 200 OK, 1024-dimensional vector returned
→ usage: { prompt_tokens: 21, total_tokens: 21 }

# 3. 维度确认
qwen3.7-text-embedding-flash:  1024 dims ✅
qwen3.7-text-embedding:       1024 dims ✅
```

### 2.2 结论

| 问题 | 答案 |
|------|------|
| DashScope 是否有 text-embedding 模型？ | ✅ 有两个：`qwen3.7-text-embedding-flash`（推荐）和 `qwen3.7-text-embedding` |
| API 协议是否 OpenAI 兼容？ | ✅ 完全兼容——现有 `createOpenAIEmbeddingProvider` 只需改 `model` 参数 |
| 维度是否匹配当前 `vector(1536)` 表结构？ | ⚠️ 不匹配——DashScope 1024-d vs 表定义 1536-d |
| 需要新增 API key 吗？ | ❌ 不需要——复用 `OPENAI_API_KEY` + `OPENAI_BASE_URL` |

### 2.3 维度不匹配处理

当前 `memory_vectors` 表硬编码 `vector(1536)`（OpenAI text-embedding-3-small 维度）。已有处理模式：Gemini 768 维 → 零填充到 1536（`embedding.ts:130-136`）。

**推荐方案：embedding 层统一零填充到 1536，不修改表结构。**

理由：
- 与现有 Gemini 处理模式一致（`embedding.ts:133-134`）
- 零填充不改变余弦距离（填充维度在两向量中均为零，对点积和范数无贡献）
- 不引入表结构迁移——`memory_vectors` 和 `doc_vectors` 共用同一 `vector(1536)` 类型
- 存储开销：每向量增加 ~2KB（1024→1536 零填充），对于 <10 万文档场景可忽略
- 未来如需精确维度存储，可通过 `VECTOR_DIMS` 配置化，但当前 YAGNI

**备选方案（不推荐）：** 动态维度——`doc_vectors` 使用 `vector(1024)` 而 `memory_vectors` 使用 `vector(1536)`。不选原因：增加代码分支复杂度，不同 Provider 需两张表的检索函数，且未来切换 Provider（如 OpenAI 1536→DashScope 1024）需要数据迁移。

### 2.4 Embedding Provider 配置化

将现有 embedding factory 从硬编码 `"text-embedding-3-small"` 改为配置化：

```bash
# .env 新增（可选，不设则 stub 模式）
EMBEDDING_MODEL=openai/qwen3.7-text-embedding-flash
# EMBEDDING_MODEL=openai/text-embedding-3-small
# EMBEDDING_MODEL=google/text-embedding-004
```

```typescript
// embedding.ts — factory 扩展

export function createEmbeddingProvider(config?: {
  openaiApiKey?: string;
  googleApiKey?: string;
  openaiBaseURL?: string;
  embeddingModel?: string;  // 🆕 "openai/qwen3.7-text-embedding-flash"
}): EmbeddingProvider {
  const model = config?.embeddingModel ?? process.env.EMBEDDING_MODEL;
  const openaiKey = config?.openaiApiKey ?? process.env.OPENAI_API_KEY;
  const googleKey = config?.googleApiKey ?? process.env.GOOGLE_API_KEY;

  if (model?.startsWith("openai/") && openaiKey) {
    const [, modelId] = model.split("/");
    return createOpenAIEmbeddingProvider({ apiKey: openaiKey, baseURL: config?.openaiBaseURL, modelId });
  }
  if (model?.startsWith("google/") && googleKey) {
    return createGeminiEmbeddingProvider({ apiKey: googleKey });
  }
  // Fallback: auto-detect (existing behavior)
  if (openaiKey)
    return createOpenAIEmbeddingProvider({ apiKey: openaiKey, baseURL: config?.openaiBaseURL });
  if (googleKey) return createGeminiEmbeddingProvider({ apiKey: googleKey });
  return createStubEmbeddingProvider();
}
```

> **注意：** `createOpenAIEmbeddingProvider` 当前硬编码 `model: "text-embedding-3-small"`（第 100 行）。需要新增 `modelId` 参数支持传入 `"qwen3.7-text-embedding-flash"`。改动约 5 行。

---

## 3. RAG 主链路设计

### 3.1 全链路数据流

```mermaid
sequenceDiagram
    participant User as User (Chat/API)
    participant API as Hono API
    participant KB as KnowledgeBaseService
    participant Doc as DocumentService
    participant Parser as DocParser
    participant Chunker as ChunkPipeline
    participant Embed as EmbeddingProvider
    participant DB as PGlite (pgvector)
    participant Search as HybridRetriever
    participant Prompt as buildSystemPrompt
    participant Agent as AgentLoop

    Note over User,Agent: === 文档入库 ===
    User->>API: POST /api/kb/:id/documents (multipart file)
    API->>KB: addDocument(owner, kbId, file)
    KB->>Doc: store(file) → file_id
    Doc->>DB: INSERT records(kind='kb_documents', data)
    Doc-->>KB: { id, path, mimeType, sizeBytes }

    KB->>Parser: parse(file) → rawText
    Note over Parser: PDF: pdfjs-dist getTextContent()<br>MD/TXT: readFile

    KB->>Chunker: chunk(rawText, strategy)
    Note over Chunker: Recursive split: 1000 chars, 200 overlap

    Chunker-->>KB: chunks: Array<{ index, text, metadata }>

    KB->>Embed: embed(chunks.map(c => c.text))
    Embed-->>KB: Float32Array[] (1024-dim → 1536 zero-pad)

    KB->>DB: batch INSERT doc_vectors(owner, kb_id, doc_id, chunk_id, chunk_index, text, embedding, metadata)
    KB->>DB: UPDATE kb_documents SET status='indexed', chunk_count=N
    KB-->>User: 201 { docId, chunkCount, status }

    Note over User,Agent: === 检索查询 ===
    Agent->>Search: search(owner, kbId, query, { topK: 5 })
    Search->>Embed: embed([query])
    Embed-->>Search: queryVec

    Search->>DB: pgvector cosine distance → topK*2 candidates
    Search->>Search: keyword re-rank (IDF/tsvector boost)
    Search-->>Agent: topK results: [{ chunkId, text, score, source }]

    Agent->>Prompt: buildSystemPrompt({ ragContext: results })
    Note over Prompt: <source> tags + character budget
    Prompt-->>Agent: full system prompt with RAG context
    Agent->>Agent: agent loop uses prompt → tool calls → response with citations
```

### 3.2 文档解析管道

```typescript
// engine/kb/parser.ts（新文件）

interface ParsedDocument {
  text: string;
  metadata: {
    title?: string;
    author?: string;
    pageCount?: number;    // PDF only
    language?: string;
  };
}

/** Parse a document buffer into plain text. */
async function parseDocument(
  buffer: Buffer,
  mimeType: string,
  fileName: string,
): Promise<ParsedDocument> {
  switch (mimeType) {
    case "application/pdf":
      return parsePDF(buffer, fileName);
    case "text/markdown":
    case "text/x-markdown":
      return { text: buffer.toString("utf-8"), metadata: { title: fileName } };
    case "text/plain":
      return { text: buffer.toString("utf-8"), metadata: { title: fileName } };
    default:
      throw new Error(`Unsupported document type: ${mimeType}`);
  }
}

/** Extract text from PDF using pdfjs-dist (already in deps). */
async function parsePDF(buffer: Buffer, fileName: string): Promise<ParsedDocument> {
  const pdfjs = await import("pdfjs-dist");
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buffer) }).promise;

  const pages: string[] = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const content = await page.getTextContent();
    pages.push(content.items.map((item: { str: string }) => item.str).join(" "));
  }

  return {
    text: pages.join("\n\n"),
    metadata: {
      title: fileName.replace(/\.pdf$/i, ""),
      pageCount: doc.numPages,
    },
  };
}
```

### 3.3 分块策略

```typescript
// engine/kb/chunker.ts（新文件）

interface ChunkOptions {
  /** Target chunk size in characters. Default: 1000. */
  chunkSize?: number;
  /** Overlap between adjacent chunks in characters. Default: 200. */
  overlap?: number;
  /** Separators tried in priority order. */
  separators?: string[];
}

interface Chunk {
  index: number;
  text: string;
  /** Character offsets in the source document. */
  startChar: number;
  endChar: number;
  /** Derived metadata from the source. */
  metadata: Record<string, unknown>;
}

const DEFAULT_SEPARATORS = ["\n\n", "\n", "。 ", ". ", " "];

/**
 * Recursive character split with overlap.
 *
 * Strategy: try splitting on the first separator; if any chunk still exceeds
 * chunkSize, recursively apply the next separator. Overlap ensures context
 * continuity across chunk boundaries.
 */
export function chunkText(
  text: string,
  sourceMetadata: Record<string, unknown>,
  options: ChunkOptions = {},
): Chunk[] {
  const chunkSize = options.chunkSize ?? 1000;
  const overlap = options.overlap ?? 200;
  const separators = options.separators ?? DEFAULT_SEPARATORS;

  const rawChunks = splitRecursive(text, separators, 0, chunkSize);
  const chunks: Chunk[] = [];
  let charPos = 0;

  for (let i = 0; i < rawChunks.length; i++) {
    const chunkText = rawChunks[i];
    const startChar = Math.max(0, charPos - (i > 0 ? overlap : 0));
    const endChar = startChar + chunkText.length;

    chunks.push({
      index: i,
      text: chunkText,
      startChar,
      endChar,
      metadata: { ...sourceMetadata, chunkIndex: i, totalChunks: rawChunks.length },
    });

    charPos = endChar;
  }

  return chunks;
}

function splitRecursive(
  text: string,
  separators: string[],
  sepIndex: number,
  chunkSize: number,
): string[] {
  if (sepIndex >= separators.length) {
    // Force-split at chunkSize
    const result: string[] = [];
    for (let i = 0; i < text.length; i += chunkSize) {
      result.push(text.slice(i, i + chunkSize));
    }
    return result;
  }

  const separator = separators[sepIndex];
  const parts = text.split(separator);
  const chunks: string[] = [];
  let current = "";

  for (const part of parts) {
    if (current.length + part.length + separator.length <= chunkSize) {
      current += (current ? separator : "") + part;
    } else {
      if (current) chunks.push(current);
      // If a single part exceeds chunkSize, recursively split with next separator
      if (part.length > chunkSize) {
        chunks.push(...splitRecursive(part, separators, sepIndex + 1, chunkSize));
        current = "";
      } else {
        current = part;
      }
    }
  }
  if (current) chunks.push(current);

  return chunks;
}
```

### 3.4 向量存储表设计

新增 `doc_vectors` 表（沿用 `memory_vectors` 模式）：

```sql
-- engine/kb/vector-store.ts 创建（新文件）
CREATE TABLE IF NOT EXISTS doc_vectors (
  owner TEXT NOT NULL,
  knowledge_base_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  chunk_id TEXT NOT NULL,
  chunk_index INTEGER NOT NULL,
  chunk_text TEXT NOT NULL,
  embedding vector(1536),
  metadata JSONB DEFAULT '{}',
  PRIMARY KEY (knowledge_base_id, chunk_id)
);

-- 索引：按知识库的向量检索
CREATE INDEX IF NOT EXISTS idx_doc_vectors_kb_embedding
  ON doc_vectors USING ivfflat (embedding vector_cosine_ops)
  WITH (lists = 100)
  WHERE knowledge_base_id IS NOT NULL;
```

**与 `memory_vectors` 的关系：**

| 维度 | `memory_vectors` | `doc_vectors` |
|------|-----------------|---------------|
| **用途** | Agent 记忆（偏好/事实）的语义检索 | 用户上传文档的知识检索 |
| **粒度** | 一条记忆 = 一个向量 | 一个 chunk = 一个向量（一篇文档 N 个 chunk） |
| **生命周期** | 跟随记忆（accept → active, forget → delete） | 跟随文档（delete doc → cascade delete vectors） |
| **表名** | `memory_vectors` | `doc_vectors` |
| **检索函数** | `searchSimilarMemories(owner, vec, limit)` | `searchSimilarDocs(kbId, vec, limit)` |
| **owner 隔离** | `PRIMARY KEY (owner, memory_id)` | `knowledge_base_id` 隐含 owner |
| **向量维度** | 1536（共用） | 1536（共用） |

两表独立，互不检索对方数据。

### 3.5 混合检索策略

```typescript
// engine/kb/retriever.ts（新文件）

interface RetrievalResult {
  chunkId: string;
  documentId: string;
  text: string;
  score: number;
  vectorScore: number;
  keywordScore: number;
  metadata: Record<string, unknown>;
}

interface SearchOptions {
  topK?: number;         // 最终返回数量，默认 5
  vectorWeight?: number; // 向量得分权重，默认 0.7
  keywordWeight?: number;// 关键词得分权重，默认 0.3
  minScore?: number;     // 最低得分阈值，默认 0.3
}

/**
 * Two-stage hybrid retriever.
 *
 * Stage 1: pgvector cosine distance → topK * 3 candidates.
 * Stage 2: keyword re-rank via PG tsvector (if available) or client-side IDF.
 * Final: weighted combination → topK results.
 */
async function hybridSearch(
  db: PGlite,
  embedder: EmbeddingProvider,
  kbId: string,
  query: string,
  options: SearchOptions = {},
): Promise<RetrievalResult[]> {
  const topK = options.topK ?? 5;
  const vectorWeight = options.vectorWeight ?? 0.7;
  const keywordWeight = options.keywordWeight ?? 0.3;

  // Stage 1: Vector search — pgvector cosine distance
  const [queryVec] = await embedder.embed([query]);
  const candidates = await vectorSearch(db, kbId, queryVec, topK * 3);

  // Stage 2: Keyword re-rank
  const results = candidates.map((c) => {
    const keywordScore = idfScore(c.text, query);  // reused from memories.ts pattern
    const combined = vectorWeight * (1 - c.distance) + keywordWeight * keywordScore;
    return {
      chunkId: c.chunkId,
      documentId: c.documentId,
      text: c.text,
      score: combined,
      vectorScore: 1 - c.distance,
      keywordScore,
      metadata: c.metadata,
    };
  });

  return results
    .filter((r) => r.score >= (options.minScore ?? 0.3))
    .sort((a, b) => b.score - a.score)
    .slice(0, topK);
}

/** pgvector cosine-distance search against doc_vectors. */
async function vectorSearch(
  db: PGlite,
  kbId: string,
  vec: Float32Array,
  limit: number,
): Promise<Array<{
  chunkId: string; documentId: string; text: string;
  distance: number; metadata: Record<string, unknown>;
}>> {
  const formatted = `[${Array.from(vec).join(",")}]`;
  const result = await db.query(
    `SELECT chunk_id, document_id, chunk_text, embedding <=> $1::vector AS distance, metadata
     FROM doc_vectors
     WHERE knowledge_base_id = $2
     ORDER BY distance
     LIMIT $3`,
    [formatted, kbId, limit],
  );
  return result.rows.map((row: Record<string, unknown>) => ({
    chunkId: row.chunk_id as string,
    documentId: row.document_id as string,
    text: row.chunk_text as string,
    distance: Number(row.distance),
    metadata: (row.metadata as Record<string, unknown>) ?? {},
  }));
}
```

### 3.6 对话上下文注入

检索结果注入到 `PromptFragments`（扩展现有 `prompt.ts`），与 `context.ts` 的字符预算兼容：

```typescript
// prompt.ts — 扩展 PromptFragments + buildSystemPrompt

export interface PromptFragments {
  // ... 现有字段
  ragContext?: Array<{
    text: string;
    source: string;       // "kb:财务报告/第3页.md"
    relevanceScore: number;
  }>;
}

// buildSystemPrompt 中新增 ragContext 注入：
if (fragments.ragContext?.length) {
  const ragBudget = Math.floor((fragments.contextBudget ?? 8000) * 0.5); // 50% budget for RAG
  let used = 0;
  const snippets: string[] = [];
  for (const r of fragments.ragContext) {
    const line = `[source: ${r.source}] ${r.text}`;
    if (used + line.length > ragBudget) break;
    snippets.push(line);
    used += line.length;
  }
  if (snippets.length) {
    parts.push(
      `## Relevant documents from your knowledge base\n` +
      snippets.join("\n\n") +
      `\n\nWhen using these documents, cite the source tag (e.g., [source: ...]). ` +
      `If the documents do not answer the question, say so rather than inventing information.`
    );
  }
}
```

**Agent tool 层**：新增 `search_knowledge_base` tool 供模型主动检索：

```typescript
// engine/conversation.ts — 新增 tool

defineTool({
  name: "search_knowledge_base",
  description: "Search a knowledge base for information relevant to the current task",
  parameters: z.object({
    kb_name: z.string().describe("Knowledge base name (exact match)"),
    query: z.string().min(1).max(2000).describe("Natural language search query"),
    top_k: z.number().int().min(1).max(10).default(5),
  }),
  execute: async ({ kb_name, query, top_k }) => {
    const kb = await service.kb.findByName(owner, kb_name);
    if (!kb) return { error: `Knowledge base "${kb_name}" not found` };
    const results = await service.kb.search(owner, kb.id, query, { topK: top_k });
    return {
      results: results.map(r => ({
        text: r.text,
        source: `kb:${kb.name}/${r.documentId}#chunk${r.chunkId}`,
        score: r.score,
      })),
    };
  },
})
```

---

## 4. 知识库管理 API

### 4.1 API 设计

```
POST   /api/kb                        创建知识库  { name, description? }
GET    /api/kb                        列出我的知识库
GET    /api/kb/:id                    知识库详情（含文档列表）
DELETE /api/kb/:id                    删除知识库（级联删除文档 + vectors）
PUT    /api/kb/:id/reindex            重建索引（文档已修改后）

POST   /api/kb/:id/documents          上传文档（multipart file）
GET    /api/kb/:id/documents          列出知识库中的文档
GET    /api/kb/:id/documents/:docId   文档详情（chunk count, status, metadata）
DELETE /api/kb/:id/documents/:docId   删除文档（级联删除 chunks + vectors）

POST   /api/kb/:id/search             检索  { query, topK?, minScore? }
```

### 4.2 数据模型

```typescript
// packages/domain/src/kb.ts（新文件，或扩展 agent.ts）

interface KnowledgeBase {
  id: string;
  owner: string;
  name: string;
  description?: string;
  documentCount: number;
  chunkCount: number;
  totalSizeBytes: number;
  embeddingModel: string;
  createdAt: string;
  updatedAt: string;
}

interface KbDocument {
  id: string;
  kbId: string;
  owner: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  status: "uploading" | "parsing" | "chunking" | "indexing" | "indexed" | "error";
  chunkCount: number;
  errorMessage?: string;
  createdAt: string;
}

interface KbSearchResult {
  chunkId: string;
  documentId: string;
  documentFileName: string;
  text: string;
  score: number;
}
```

### 4.3 Owner 隔离

```typescript
// 所有 KB API handler 遵循现有模式

app.post("/api/kb", async (c) => {
  const owner = c.get("owner") as string;  // ← v2 多用户方案 A 已落地
  const kb = await kbService.create(owner, body);
  return c.json(kb, 201);
});

app.get("/api/kb", async (c) => {
  const owner = c.get("owner") as string;
  const kbs = await kbService.listByOwner(owner);
  return c.json(kbs);
});
```

DB 层隔离：
- `records(kind='knowledge_bases')` → PK `(owner, 'knowledge_bases', kbId)`
- `records(kind='kb_documents')` → PK `(owner, 'kb_documents', docId)`
- `doc_vectors` → `knowledge_base_id` 唯一关联 kb（kb 查 owner）

---

## 5. 检索质量验收口径

### 5.1 Eval Harness 设计

参照 `tests/memory-recall-eval.ts` 的模式（10 个案例、pass/fail 评分、stub + real 双跑），设计 `tests/kb-recall-eval.ts`：

```
tests/kb-recall-eval.ts — 10 个测试案例

案例 1-2: Exact match（精确问题匹配对应 chunk）
  - 文档: "OpenMuse uses PGlite for embedded storage with pgvector extension"
  - 查询: "What database does OpenMuse use?"
  - 预期: 目标 chunk 在 top-3，rank ≤ 2

案例 3-4: Paraphrase（同义改写）
  - 文档: "The task engine uses SQL leases to prevent concurrent workers from processing the same task"
  - 查询: "How does OpenMuse handle duplicate task execution?"
  - 预期: top-3 命中

案例 5-6: Cross-chunk retrieval（信息跨 chunk）
  - 文档 chunk A: "API server runs on Hono framework on port 8787"
  - 文档 chunk B: "Authentication uses session tokens with 24-hour expiry"
  - 查询: "How do I authenticate API requests to the server?"
  - 预期: chunk B（auth）排在 chunk A（port）前面

案例 7-8: Cross-language zh↔en
  - 文档: "OpenMuse 使用 DashScope 提供的 qwen 模型进行文本嵌入"
  - 查询: "Which embedding model does OpenMuse use?"
  - 预期: stub 失败，real provider 通过

案例 9-10: Hard negatives（不相关查询不应返回高置信度结果）
  - 知识库: OpenMuse 技术文档
  - 查询: "What is the capital of France?"
  - 预期: 所有 chunk score < 0.3（minScore 阈值）

通过标准：≥8/10（与 memory-recall-eval 一致）。
```

### 5.2 Harness 结构

```typescript
// tests/kb-recall-eval.ts（新文件，参照 memory-recall-eval.ts）

// 1. 创建测试知识库
// 2. 上传测试文档
// 3. 索引（stub embedding → chunk → vector store）
// 4. 对每个测试案例：embed query → hybrid search → 检查目标 chunk 排名
// 5. 打印格式化报告（✅ PASS / ❌ FAIL + rank + score）
// 6. 可选：real provider 对比跑（EMBEDDING_MODEL=openai/qwen3.7-text-embedding-flash）

// 关键指标：
// - Recall@3: 目标 chunk 在 top-3 中的出现率
// - MRR (Mean Reciprocal Rank): 目标 chunk 排名的调和均值
// - Hard Negative Precision: hard neg case 的 max score 是否 < minScore
```

---

## 6. 技术选型与设计决策

| 决策点 | 选型 | 原因 |
|--------|------|------|
| **向量存储** | PGlite pgvector（复用） | 已落地、已验证、零运维。`doc_vectors` 表遵循 `memory_vectors` 模式 |
| **Embedding 模型** | DashScope `qwen3.7-text-embedding-flash`（推荐） | Spike 已验证可用；复用现有 API key；1024 维，中英文均优；成本低于 OpenAI |
| **维度处理** | 零填充 1024→1536 | 与 Gemini 768→1536 模式一致；不改表结构；余弦距离不变 |
| **分块策略** | 递归字符分割（`\n\n` → `\n` → `。` → 硬截断），1000 char + 200 overlap | KISS；覆盖 PDF/MD/TXT 的段落结构；对中文和英文段落分隔符分别处理 |
| **检索策略** | 混合——pgvector 余弦距离（primary, weight 0.7） + IDF 关键词（rerank, weight 0.3） | 向量保证语义召回，关键词提高精确匹配（如专有名词、代码标识符） |
| **文档格式** | PDF + Markdown + TXT | YAGNI——覆盖 95% 用户文档场景；后续可扩展 HTML、Office |
| **PDF 解析** | pdfjs-dist `getTextContent()` | 已安装（`^6.5.438`），纯 JS 无原生依赖，支持中英文 |
| **表格/图像处理** | v3.0 不覆盖 | 图片理解依赖 v2 多模态（已落地但文档中 image 提取 ROI 不确定） |
| **前台索引** | 同步——上传后阻塞直到索引完成 | 用户上传文档量小（单篇 < 50 页），同步体验更直接；大文件（>100 页）预留后台索引升级路径 |
| **Owner 隔离** | 复用 v2 方案 A 的 `owner` 字段 | Store 层天然隔离，无需额外开发 |
| **文档存储** | 文件系统（`DATA_DIR/kb/{kbId}/{docId}`） + DB 元数据 | 与 `DATA_DIR/images/` 模式一致；文件级联删除简单 |

---

## 7. 工作量估算

| 任务 | 文件 | 新/改行数 | 工时 |
|------|------|----------|------|
| **Embedding 层升级** | | | |
| `embedding.ts` — modelId 参数化 + DashScope 识别 | 改 | ~30 行 | 0.5d |
| **文档解析管道** | | | |
| `engine/kb/parser.ts` — PDF/MD/TXT 解析 | 新 | ~150 行 | 1.5d |
| `engine/kb/chunker.ts` — 递归分块 | 新 | ~120 行 | 1d |
| **向量存储** | | | |
| `engine/kb/vector-store.ts` — doc_vectors 表 + CRUD | 新 | ~180 行 | 1.5d |
| `engine/kb/indexer.ts` — 文档→chunk→embed→store 管道 | 新 | ~120 行 | 1d |
| **混合检索** | | | |
| `engine/kb/retriever.ts` — 向量 + IDF 混合搜索 | 新 | ~150 行 | 1.5d |
| **知识库管理** | | | |
| `engine/kb/service.ts` — KnowledgeBaseService CRUD | 新 | ~180 行 | 1.5d |
| `apps/server/src/app.ts` — 7 个 KB API 路由 | 改 | ~100 行 | 1d |
| **System prompt 注入** | | | |
| `engine/prompt.ts` — ragContext 字段 | 改 | ~40 行 | 0.5d |
| `engine/conversation.ts` — search_knowledge_base tool | 改 | ~60 行 | 0.5d |
| **前端（最小可用）** | | | |
| 知识库列表/创建页 + 文档上传入口 | mobile/* 新 | ~150 行 | 1d |
| **检索质量验证** | | | |
| `tests/kb-recall-eval.ts` — 10 case eval harness | 新 | ~200 行 | 1.5d |
| **Config + 集成测试** | | | |
| `config.ts` — EMBEDDING_MODEL 等 | 改 | ~20 行 | 0.5d |
| 集成测试（parser/chunker/retriever/KB API） | ~12 用例 | ~120 行 | 1d |
| **合计** | | **~1,620 行** | **~14d（2 周）** |

---

## 附录 A：新增文件清单

| 文件 | 行数 | 说明 |
|------|------|------|
| `apps/server/src/engine/kb/parser.ts` | ~150 | PDF/MD/TXT 解析 |
| `apps/server/src/engine/kb/chunker.ts` | ~120 | 递归分块 + overlap |
| `apps/server/src/engine/kb/vector-store.ts` | ~180 | doc_vectors 表 CRUD |
| `apps/server/src/engine/kb/indexer.ts` | ~120 | 文档→索引管道 |
| `apps/server/src/engine/kb/retriever.ts` | ~150 | 混合检索 |
| `apps/server/src/engine/kb/service.ts` | ~180 | KnowledgeBaseService |
| `tests/kb-recall-eval.ts` | ~200 | 召回质量 eval harness |
| `packages/domain/src/kb.ts` | ~50 | Kb 类型定义 |

### 修改文件

| 文件 | 改动 | 行数 |
|------|------|------|
| `engine/embedding.ts` | modelId 参数化 | ~30 行 |
| `engine/prompt.ts` | ragContext 字段 + 注入逻辑 | ~40 行 |
| `engine/conversation.ts` | search_knowledge_base tool | ~60 行 |
| `apps/server/src/app.ts` | 7 个 KB API 路由 | ~100 行 |
| `config.ts` | EMBEDDING_MODEL 等 | ~20 行 |

### 不修改文件

v1/v2 所有已落地模块原样保留——`agent-loop.ts`、`memory-vector.ts`（不影响）、`context.ts`、`db.ts`（schema 通过 migration 新增）、`auth.ts`、`orchestrator/`、所有 `provider/`、`packages/integrations/`。

---

## 附录 B：环境变量 v3 扩展

```bash
# ── Embedding（v3 新增） ──────────────────────────────

# Embedding 模型（provider/model 格式）
EMBEDDING_MODEL=openai/qwen3.7-text-embedding-flash
# 不设则自动检测：OPENAI_API_KEY → text-embedding-3-small；
# GOOGLE_API_KEY → text-embedding-004；
# 都没有 → stub（离线，dev 可用，不可生产）

# 分块参数（可选）
KB_CHUNK_SIZE=1000          # 默认 1000 字符
KB_CHUNK_OVERLAP=200        # 默认 200 字符

# 检索参数（可选）
KB_SEARCH_TOP_K=5           # 默认 5
KB_SEARCH_MIN_SCORE=0.3     # 默认 0.3
```

---

## 附录 C：与现有 Memory 系统的关系

```
                         ┌─────────────────────────┐
                         │   Agent Context 注入      │
                         │   (prompt.ts: buildSP)    │
                         └───────────┬─────────────┘
                                     │
                    ┌────────────────┼────────────────┐
                    ▼                ▼                 ▼
            ┌──────────────┐ ┌──────────────┐ ┌──────────────┐
            │  Memories    │ │  RAG (v3)    │ │  Evidence    │
            │  (agent提取)  │ │  (用户上传)   │ │  (工具结果)   │
            └──────┬───────┘ └──────┬───────┘ └──────┬───────┘
                   │                │                 │
            ┌──────▼───────┐ ┌──────▼───────┐         │
            │memory_vectors│ │ doc_vectors  │         │
            │vector(1536)  │ │vector(1536)  │         │
            │PK:(owner,mid)│ │PK:(kb_id,id) │         │
            └──────────────┘ └──────────────┘         │
                   │                │                  │
            ┌──────▼───────┐ ┌──────▼───────┐         │
            │searchSimilar │ │ hybridSearch │         │
            │Memories()    │ │()            │         │
            │(cosine only) │ │(cosine+IDF)  │         │
            └──────────────┘ └──────────────┘         │
                   │                │                  │
                   ▼                ▼                  ▼
            ┌─────────────────────────────────────────┐
            │       PGlite (pgvector extension)        │
            │       records + memory_vectors +         │
            │       doc_vectors (v3)                   │
            └─────────────────────────────────────────┘
```

- **Memories**：Agent 从对话中自动提取的偏好/事实，短文本（<500 字符），用户审核后注入。向量检索为主，IDF 为 fallback。
- **RAG (v3)**：用户主动上传的文档，长文本经过分块后注入。混合检索（向量 + IDF/tsvector）。
- **Evidence**：工具执行结果（web search snippets、GitHub PR excerpts），直接拼接进 prompt（不向量化）。
- 三者使用不同的注入渠道、不同的 DB 表、不同的检索函数，但共享同一个 `EmbeddingProvider` 和 `vector(1536)` 类型。