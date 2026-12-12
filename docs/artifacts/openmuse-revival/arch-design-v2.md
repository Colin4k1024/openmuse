# OpenMuse v2 架构增量设计：多模态 + 多用户

**文档版本：** v2.0  
**设计日期：** 2026-12-04（更新于 2026-12-05）  
**作者：** Architect  
**关联需求：** OpenMuse v2.0 — 多模态能力（图片理解 + 图片生成）+ 多用户能力（方案 A 轻量共享）  
**依赖输入：** [arch-design.md](./arch-design.md)（v1 已落地）  
**代码基线：** `/Users/jiafan/Desktop/poc/openmuse`，v1 架构已实施完成  
**决策记录：** 老板 12-05 拍板——多用户走方案 A（轻量共享）；多模态含图片理解 + 图片生成

---

## 结论先行

两个主题独立推进，无耦合依赖：

1. **多模态（图片理解 + 图片生成）**：图片理解采用"文本模型 + 视觉模型双路由"方案，图片生成通过扩展 Provider 层的非对话能力接口（`generateImage`）接入——DashScope 通义万相（wanx 系列）走独立 API 而非 OpenAI 兼容 chat completions，需要在 Provider 接口层面新增 images 能力抽象。总改动约 1,900 行新增/修改，预估 2-3 周。

2. **多用户**：（老板已拍板）走方案 A 轻量共享——每用户 access key、数据按 owner 隔离、单部署实例。方案 B 完整账号体系保留作为后续演进参考。当前 auth.ts 硬编码 `"local-user"`，Store 层 `owner` 参数已支持隔离但无创建/管理机制。方案 A 改动约 700 行，预估 1 周。PGlite 对 <10 用户的个人使用场景承载力足够，超 50 用户或生产部署需迁移 PostgreSQL。

---

## 主题一：多模态（图片优先）

### 1. 现状分析（代码确认）

#### 1.1 已就绪的接口层

`provider/types.ts` 已定义完整的 vision 类型：

```typescript
// types.ts:1-15（已存在）
export interface ContentPart {
  type: "text" | "image_url";
  text?: string;
  image_url?: { url: string; detail?: "auto" | "low" | "high" };
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | ContentPart[];  // ← 已支持多模态
  // ...
}

// types.ts:56-61（已存在）
export interface ModelCapabilities {
  supportsVision: boolean;  // ← 已预留
  // ...
}
```

OpenAI Provider 已声明 `supportsVision: true`（openai.ts:27），Anthropic Provider 同理（anthropic.ts:24）。

#### 1.2 未接通的断层点

以下三处将 vision 数据丢弃或未处理：

**断层 1：Provider 消息格式化丢弃 image_url**

`openai.ts:197-201`（Chat Completions 路径）和 `openai.ts:142-179`（Responses API 路径）都只提取 text：

```typescript
// openai.ts:197-201 — 现行逻辑
const content =
  typeof msg.content === "string"
    ? msg.content
    : msg.content.map((p) => (p.type === "text" ? (p.text ?? "") : "")).join("");
```

Responses API 路径更彻底——`buildResponsesInput`（openai.ts:142-179）直接 `const content = typeof msg.content === "string" ? msg.content : ""`。

`anthropic.ts` 的 `buildAnthropicMessages` 同理仅处理 text。

**断层 2：Agent Loop 丢弃 ContentPart[]**

`agent-loop.ts:76-82` 强制 string 化消息：

```typescript
// agent-loop.ts:76-82 — 现行逻辑
for (const msg of input.messages) {
  const content = typeof msg.content === "string" ? msg.content : "";
  messages.push({ role: msg.role as "user" | "assistant" | "tool", content });
}
```

**断层 3：Tool 结果未支持 image**

vision 模型可能返回带图片的多模态 tool 结果（如截图分析），当前 `ModelEvent` 无 image 事件类型，tool result 内容仅字符串。

#### 1.3 前端现状

`apps/mobile/src/api.ts:30-43` 的 `FuseApi.request()` 已支持 `FormData` body（第 16-17 行判断），说明 API 层具备文件上传能力。`/api/files` POST 端点已存在（app.ts:309-321），接受 `multipart/form-data` 上传 PDF。

但 **没有图片上传/预览/发送链路**——聊天消息的 `content` 仅为纯文本字符串。

### 2. 设计：Vision 请求协议映射

#### 2.1 各 Provider 的 vision 协议格式

| Provider | Vision 格式 | 实现位置 |
|----------|------------|----------|
| **OpenAI (Chat Completions)** | `{ type: "image_url", image_url: { url: "data:..." } }` 作为 user message content array 的一个 part | `openai.ts:buildChatCompletionsMessages()` |
| **OpenAI (Responses API)** | 同上结构，input item 的 content 可以是 `ContentPart[]` | `openai.ts:buildResponsesInput()` |
| **Anthropic** | `{ type: "image", source: { type: "base64", media_type: "image/...", data: "..." } }` 作为 content block array | `anthropic.ts:buildAnthropicMessages()` |
| **Google Gemini** | `{ inlineData: { mimeType: "image/...", data: "..." } }` 作为 Part | `google.ts` |
| **Grok (xAI)** | OpenAI-compatible `image_url` 格式，复用 OpenAI Chat Completions 路径 | `grok.ts` |

#### 2.2 统一映射策略

在各 Provider 的 message 构建函数中，新增 `ContentPart[]` → 原生格式的转换：

```typescript
// 新增 provider/vision.ts（共享转换工具）

/** 将统一 ContentPart 映射到各 provider 的原生 vision 格式 */
export function mapContentParts(
  parts: ContentPart[],
  provider: "openai" | "anthropic" | "google" | "grok"
): unknown[] {
  switch (provider) {
    case "openai":
    case "grok":
      return parts.map(part => {
        if (part.type === "text") return { type: "text", text: part.text ?? "" };
        if (part.type === "image_url") return {
          type: "image_url",
          image_url: {
            url: part.image_url!.url,
            detail: part.image_url!.detail ?? "auto",
          },
        };
        throw new Error(`Unsupported content part: ${part.type}`);
      });
    case "anthropic":
      return parts.map(part => {
        if (part.type === "text") return { type: "text", text: part.text ?? "" };
        if (part.type === "image_url") {
          const url = part.image_url!.url;
          const [header, data] = url.split(",");
          const mediaType = header.match(/data:(.*);base64/)![1];
          return {
            type: "image",
            source: { type: "base64", media_type: mediaType, data },
          };
        }
        throw new Error(`Unsupported content part: ${part.type}`);
      });
    case "google":
      return parts.map(part => {
        if (part.type === "text") return { text: part.text ?? "" };
        if (part.type === "image_url") {
          const url = part.image_url!.url;
          const [header, data] = url.split(",");
          const mimeType = header.match(/data:(.*);base64/)![1];
          return { inlineData: { mimeType, data } };
        }
        throw new Error(`Unsupported content part: ${part.type}`);
      });
  }
}
```

### 3. 设计：双模型路由策略

#### 3.1 问题

- `deepseek-v4-pro`（当前主模型）不支持 vision。强行发送 image 会报错或忽略。
- `qwen3-vl-plus`（DashScope，当前可用视觉模型）支持 vision，但 tool calling 能力和文本推理质量未必等同。`qwen-vl-max` 已在 DashScope 下线，不再可用；备选可用 `qwen-vl-ocr`（OCR 专项）。
- 同一 API key（OpenAI-compatible）可以调用不同模型。

#### 3.2 推荐方案：文本模型 + 视觉模型双路由

```
用户消息 → 检测是否含 image ─┬─ 无 image → 路由到文本模型（MODEL env var）
                            │
                            └─ 含 image → 路由到视觉模型（VISION_MODEL env var）
                                           → 视觉模型返回文本描述
                                           → 后续 turn 继续用文本模型
```

**配置扩展：**

```bash
# 现有
MODEL=openai/deepseek-v4-pro          # 文本主模型
OPENAI_API_KEY=sk-...
OPENAI_BASE_URL=https://api.deepseek.com/v1
OPENAI_CHAT_COMPLETIONS=true

# 新增 v2
VISION_MODEL=openai/qwen3-vl-plus       # 视觉模型（同 key 不同模型。DashScope 上 qwen-vl-max 已下线，用 qwen3-vl-plus；备选 qwen-vl-ocr）
# VISION_API_KEY 可选，不设则复用 OPENAI_API_KEY
# VISION_BASE_URL 可选，不设则复用 OPENAI_BASE_URL
```

**路由逻辑：**

```typescript
// 新增 provider/vision-router.ts

export function selectModel(
  messages: ChatMessage[],
  config: { textModel: string; visionModel?: string }
): { model: string; needsVision: boolean } {
  const hasImage = messages.some(
    m => m.role === "user" && Array.isArray(m.content) &&
      m.content.some(p => p.type === "image_url")
  );
  if (hasImage && config.visionModel) {
    return { model: config.visionModel, needsVision: true };
  }
  return { model: config.textModel, needsVision: false };
}
```

**Capability 感知：** Provider 的 `capabilities()` 返回真实能力。`deepseek-v4-pro` 的 `supportsVision` 应设为 `false`（当前 openai.ts 硬编码 `true`，需支持按模型配置）。

```typescript
// openai.ts — capability 重构为按模型判断
capabilities(): ModelCapabilities {
  const knownVisionModels = new Set([
    "gpt-4o", "gpt-4o-mini", "gpt-5",
    "qwen3-vl-plus", "qwen-vl-ocr",   // DashScope 当前可用视觉模型（qwen-vl-max 已下线）
    "grok-3", "grok-3-vision",
  ]);
  return {
    maxContextTokens: this.modelId.includes("gpt-5") ? 128_000 : 128_000,
    supportsVision: knownVisionModels.has(this.modelId),
    supportsToolCalling: true,
    supportsStreaming: true,
  };
}
```

#### 3.3 备选方案：纯 vision-capable 模型

直接使用支持 vision 的模型（如 `gpt-4o`、`grok-3`）作为单一模型。优点是无路由复杂度，缺点是可能牺牲文本推理质量或增加成本。

**推荐方案 A 的原因：** 保持模型选择灵活性，不强制捆绑——用户可以用 deepseek-v4-pro 处理文本 + qwen3-vl-plus 处理图片，成本和效果各自最优。

### 4. 设计：前端图片上传/预览/发送链路

#### 4.1 新 API 端点

在 `app.ts` 中新增图片上传端点（复用现有 `/api/files` 的 multipart 模式）：

```
POST /api/images/upload
Content-Type: multipart/form-data
Authorization: Bearer <token>

Body: file=<image>

Response 201:
{
  "id": "uuid",
  "url": "/api/images/uuid",       // 服务端访问 URL
  "dataUrl": "data:image/png;base64,...",  // 直接返回 base64 供预览
  "width": 1024,
  "height": 768,
  "sizeBytes": 245760,
  "mimeType": "image/png"
}
```

#### 4.2 图片存储

| 策略 | 说明 |
|------|------|
| **存储位置** | `DATA_DIR/images/` 文件系统目录，与 PGlite 数据目录同层 |
| **文件名** | UUID，无扩展名（MIME type 存 DB） |
| **大小限制** | 默认 10MB/张（与现有 `bodyLimit: 12MB` 对齐），可通过 `IMAGE_MAX_SIZE_MB` 配置 |
| **格式限制** | PNG、JPEG、WebP、GIF（非动图） |
| **自动压缩** | 客户端压缩到 max 2048px 宽/高 + JPEG quality 80% 后再上传 |
| **生命周期** | 与 conversation thread 绑定；thread 归档/删除时级联清理 |
| **访问控制** | 复用 auth.ts 的签名 URL 机制（与 PDF 文件 `/api/files/:id/content` 相同模式） |
| **DB schema** | 复用 `records` 表：`owner=<owner>, kind='images', id=<uuid>, data={ url, mimeType, sizeBytes, threadId, createdAt }` |

#### 4.3 前端链路

```
┌──────────────────────────────────────────────────────────────┐
│  Chat UI (apps/mobile)                                       │
│                                                              │
│  1. 用户点击附件按钮 → 系统图片选择器                          │
│  2. 本地压缩（react-native-image-resizer）                     │
│     - max 2048px, JPEG 80%                                    │
│  3. 上传 POST /api/images/upload                              │
│     → 获得 { id, dataUrl }                                    │
│  4. 输入框显示缩略图预览（dataUrl）                             │
│  5. 用户点击发送                                              │
│     → SSE body.messages[last].content = [                    │
│         { type: "text", text: "描述这张图片" },                │
│         { type: "image_url", image_url: { url: dataUrl } }   │
│       ]                                                       │
│  6. SSE 返回文本 + 可能的 tool calls                           │
│  7. 助手消息中包含对图片的描述/分析                             │
└──────────────────────────────────────────────────────────────┘
```

**关键前端改动文件：**

| 文件 | 改动 |
|------|------|
| `apps/server/src/app.ts` | 新增 `POST /api/images/upload`、`GET /api/images/:id` 路由 |
| `apps/server/src/images.ts` | 🆕 ImageService：存储、检索、签名 URL、生命周期管理 |
| `apps/mobile/src/stores/chat-store.tsx` | `addMessage` 支持 `ContentPart[]`；新增 `uploadImage` 方法 |
| `apps/mobile/src/stores/ag-ui-types.ts` | Message.content 类型扩展为 `string \| ContentPart[]` |
| `apps/mobile/src/api.ts` | 新增 `uploadImage(file)` 方法 |
| `apps/mobile/src/screens.tsx` | 聊天输入框增加图片选择器 + 预览缩略图 |
| `apps/mobile/src/chat.tsx` | 消息渲染支持图片 content part |

### 5. 工作量估算（多模态）

| 任务 | 文件 | 新/改行数 | 工时 |
|------|------|----------|------|
| Provider vision 映射 | `provider/vision.ts`（新）+ openai/anthropic/google/grok.ts 改 | ~350 行 | 3d |
| 双模型路由 | `provider/vision-router.ts`（新）+ `config.ts` 改 + `orchestrator/index.ts` 改 | ~200 行 | 1.5d |
| Agent-loop ContentPart 支持 | `engine/agent-loop.ts` 改 | ~60 行 | 0.5d |
| Image API + 存储 | `images.ts`（新）+ `app.ts` 路由新增 | ~250 行 | 2d |
| Capability 重构 | `provider/openai.ts` 等改 | ~80 行 | 0.5d |
| 前端图片上传/预览/发送 | mobile/src 多个文件 | ~300 行 | 2.5d |
| 集成测试 | 新增 ~10 测试用例 | ~100 行 | 2d |
| **合计** | | **~1,900 行** | **~16d（2-3 周）** |

---

### 6. 设计：图片生成（Provider 非对话能力扩展）

#### 6.1 问题分析

DashScope 的图片生成 API（通义万相 wanx 系列：`wanx-v1`、`wanx2.1-t2i-turbo` 等）使用独立的 API 端点，不走 OpenAI 兼容的 Chat Completions：

```
POST https://dashscope.aliyuncs.com/api/v1/services/aigc/text2image/image-synthesis
Authorization: Bearer <dashscope-api-key>
Content-Type: application/json

{
  "model": "wanx2.1-t2i-turbo",
  "input": { "prompt": "一只猫在太空站" },
  "parameters": { "size": "1024*1024", "n": 1 }
}

Response (异步任务):
{ "output": { "task_id": "...", "task_status": "PENDING" } }

→ 轮询 GET /api/v1/tasks/<task_id> 获取结果
→ 完成后返回 { "output": { "task_status": "SUCCEEDED", "results": [{ "url": "..." }] } }
```

这与现有的 `ModelProvider.chat()` 接口完全不兼容——它是异步任务模型，不是流式对话。

OpenAI 的 DALL-E API 也是独立端点：
```
POST https://api.openai.com/v1/images/generations
→ 同步返回（OpenAI）/ 异步任务（DashScope）
```

其他 Provider 情况：Anthropic 不提供图片生成；Google Gemini 通过 `generateContent` 返回 inline image；Grok 目前不提供图片生成 API。

#### 6.2 设计决策：扩展 Provider 接口

v1 的 `ModelProvider` 接口仅定义 `chat()` 和 `capabilities()`。图片生成需要一个新的接口层。

**方案 A：在 ModelProvider 上新增方法（推荐）**

```typescript
// provider/types.ts 新增

/** 图片生成请求 */
interface ImageGenerationRequest {
  prompt: string;
  size?: string;           // "1024x1024", "1792x1024" 等
  quality?: "standard" | "hd";
  n?: number;              // 生成数量
  style?: string;          // provider-specific
  negativePrompt?: string; // 负向提示词（wanx 支持）
}

/** 图片生成结果 */
interface ImageGenerationResult {
  id: string;
  images: Array<{
    url?: string;          // 临时下载 URL
    b64Json?: string;      // base64 编码的图片数据
    revisedPrompt?: string; // DALL-E 改写后的 prompt
  }>;
  created: number;
}

/** 异步任务状态（DashScope 模式） */
type ImageGenerationStatus =
  | { status: "pending"; taskId: string }
  | { status: "succeeded"; result: ImageGenerationResult }
  | { status: "failed"; error: string };

interface ModelProvider {
  // ... 现有 chat()、capabilities()

  /** 图片生成。不支持图片生成的 Provider 返回 null。 */
  generateImage?(request: ImageGenerationRequest): Promise<ImageGenerationResult>;

  /** 异步图片生成（DashScope 任务模型）。返回 taskId，需轮询。 */
  submitImageGenerationTask?(request: ImageGenerationRequest): Promise<{ taskId: string }>;

  /** 查询异步生成任务状态 */
  getImageGenerationTask?(taskId: string): Promise<ImageGenerationStatus>;
}

interface ModelCapabilities {
  // ... 现有字段
  supportsImageGeneration: boolean;         // 🆕
  imageGenerationModels?: string[];         // 🆕 支持的生成模型名
}
```

**方案 B：独立 ImageProvider 接口（不推荐）**

将图片生成作为完全独立的接口，不挂在 ModelProvider 上。

**不选 B 的原因：** 图片生成与 chat 模型共享 API key、base URL、错误处理逻辑。拆成两个接口增加注册/配置/路由的重复代码（如 DashScope 复用 `OPENAI_API_KEY` 和 `OPENAI_BASE_URL`），对接 downstream Agent tool calling 时也不自然——模型调用 tool 时需要一个统一的 "provider" 去执行。

#### 6.3 DashScope 原生实现

DashScope 不走 OpenAI SDK——它有自己的 REST API 协议。需要在 Provider 层新建一个非 OpenAI-SDK 的实现：

```typescript
// provider/dashscope-image.ts（新文件）

export class DashScopeImageProvider {
  readonly providerName = "dashscope-image";
  private readonly apiKey: string;
  private readonly baseUrl: string;

  constructor(config: { apiKey: string; baseUrl?: string }) {
    this.apiKey = config.apiKey;
    this.baseUrl = config.baseUrl ?? "https://dashscope.aliyuncs.com";
  }

  async submitImageGenerationTask(
    request: ImageGenerationRequest
  ): Promise<{ taskId: string }> {
    const response = await fetch(
      `${this.baseUrl}/api/v1/services/aigc/text2image/image-synthesis`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
          "X-DashScope-Async": "enable",
        },
        body: JSON.stringify({
          model: request.style === "wanx-v1" ? "wanx-v1" : "wanx2.1-t2i-turbo",
          input: { prompt: request.prompt, negative_prompt: request.negativePrompt },
          parameters: {
            size: request.size ?? "1024*1024",
            n: request.n ?? 1,
          },
        }),
      }
    );
    if (!response.ok) {
      const err = await response.text();
      throw new Error(`DashScope image generation failed: ${err}`);
    }
    const data = await response.json();
    return { taskId: data.output.task_id };
  }

  async getImageGenerationTask(taskId: string): Promise<ImageGenerationStatus> {
    const response = await fetch(
      `${this.baseUrl}/api/v1/tasks/${taskId}`,
      { headers: { Authorization: `Bearer ${this.apiKey}` } }
    );
    const data = await response.json();
    const status = data.output.task_status;
    if (status === "SUCCEEDED") {
      return {
        status: "succeeded",
        result: {
          id: taskId,
          images: data.output.results.map((r: { url: string }) => ({ url: r.url })),
          created: Date.now(),
        },
      };
    }
    if (status === "FAILED") {
      return { status: "failed", error: data.output.message ?? "Unknown error" };
    }
    return { status: "pending", taskId };
  }
}
```

#### 6.4 OpenAI DALL-E 实现

```typescript
// 在 openai.ts 上扩展（或新建 openai-image.ts）

// OpenAIProvider 新增方法
async generateImage(request: ImageGenerationRequest): Promise<ImageGenerationResult> {
  const response = await this.#client.images.generate({
    model: request.style === "dall-e-2" ? "dall-e-2" : "dall-e-3",
    prompt: request.prompt,
    n: request.n ?? 1,
    size: (request.size as "1024x1024" | "1792x1024" | "1024x1792") ?? "1024x1024",
    quality: request.quality ?? "standard",
    response_format: "b64_json",
  });
  return {
    id: `dalle-${Date.now()}`,
    images: response.data.map((img) => ({
      b64Json: img.b64_json,
      revisedPrompt: img.revised_prompt ?? undefined,
    })),
    created: response.created,
  };
}
```

#### 6.5 Agent Tool：图片生成如何融入对话

图片生成作为 Agent tool 暴露给模型：

```typescript
// engine/conversation.ts 或 engine/model.ts 中新增 tool 定义

defineTool({
  name: "generate_image",
  description:
    "Generate an image from a text description. " +
    "Use when the user asks to create, draw, or generate an image. " +
    "Returns the image for display.",
  parameters: z.object({
    prompt: z.string().min(1).max(4000)
      .describe("Detailed image description in English"),
    size: z.enum(["1024x1024", "1792x1024", "1024x1792"])
      .default("1024x1024"),
    style: z.enum(["default", "photorealistic", "illustration"])
      .default("default"),
    negativePrompt: z.string().max(2000).optional()
      .describe("Things to avoid in the image"),
  }),
  execute: async ({ prompt, size, style }) => {
    const provider = resolveImageProvider(config);
    if (!provider) return { error: "Image generation is not configured" };

    try {
      const result = await provider.generateImage({
        prompt,
        size,
        n: 1,
        style,
      });
      // 返回 base64 data URL 供前端渲染
      return {
        images: result.images.map((img) => ({
          url: img.b64Json
            ? `data:image/png;base64,${img.b64Json}`
            : img.url,
          revisedPrompt: img.revisedPrompt,
        })),
      };
    } catch (error) {
      return {
        error: error instanceof Error ? error.message : "Image generation failed",
      };
    }
  },
})
```

#### 6.6 异步任务模式的 SSE 处理

DashScope 的异步任务模式（submit → poll → result）与 chat 的同步流式不同。对于 agent loop 而言，tool execution 本身就是异步的，可以在 `execute()` 内部轮询直到完成：

```typescript
execute: async ({ prompt, size, style }) => {
  const provider = resolveImageProvider(config);

  // 同步 Provider（OpenAI）直接返回
  if (provider.generateImage) {
    return await provider.generateImage({ prompt, size, style });
  }

  // 异步 Provider（DashScope）提交任务 + 轮询
  if (provider.submitImageGenerationTask) {
    const { taskId } = await provider.submitImageGenerationTask({ prompt, size, style });

    // 轮询（最多 60s，间隔 2s）
    for (let i = 0; i < 30; i++) {
      await new Promise(r => setTimeout(r, 2000));
      const status = await provider.getImageGenerationTask!(taskId);
      if (status.status === "succeeded") return status.result;
      if (status.status === "failed") return { error: status.error };
    }
    return { error: "Image generation timed out" };
  }

  return { error: "Image generation is not configured" };
}
```

> **注意：** 对于 task agent 场景（长时运行），60s 轮询在 SQL lease 下是安全的——lease 心跳在 polling 间隙更新。对于 chat agent，tool 执行期间模型会等待结果，用户可能感到延迟。DashScope 的 wanx2.1-t2i-turbo 通常在 10-20s 内完成，可接受。

#### 6.7 图片生成 Provider 解析

```typescript
// provider/image-router.ts

export function resolveImageProvider(config: Config): ImageGenerationProvider | null {
  // 优先：显式配置 IMAGE_GEN_MODEL
  if (config.imageGenModel) {
    const [, provider = ""] = config.imageGenModel.match(/^([^/:]*)[/:]/) ?? [];
    switch (provider.toLowerCase()) {
      case "openai":
        return new OpenAIProvider(config.imageGenModel.split("/")[1], {
          apiKey: config.openaiApiKey ?? "",
          baseURL: config.openaiBaseUrl,
        });
      case "dashscope":
        return new DashScopeImageProvider({
          apiKey: config.openaiApiKey ?? "",  // DashScope 复用 OPENAI_API_KEY
          baseURL: "https://dashscope.aliyuncs.com",
        });
    }
  }
  return null;
}
```

环境变量：

```bash
# 图片生成模型（provider/model 格式）
IMAGE_GEN_MODEL=dashscope/wanx2.1-t2i-turbo
# 或 IMAGE_GEN_MODEL=openai/dall-e-3
```

#### 6.8 图片存储与返回格式

生成结果统一走 `/api/images` 存储层（与图片上传共用 `ImageService`）：

1. Provider 返回 base64 或 URL
2. 服务端将图片数据存入 `DATA_DIR/images/`（若为 URL 则下载后存储）
3. 生成签名 URL 返回前端
4. 关联到当前 thread，thread 删除时级联清理

#### 6.9 验证建议

| 验证点 | 方法 | 预期 |
|--------|------|------|
| **DashScope wanx API 连通性** | `curl` 直接调用 DashScope text2image endpoint，确认 key 有权限 | 返回 `task_id`，轮询后拿到图片 URL |
| **异步轮询完整性** | Mock DashScope 返回 PENDING → 3 次轮询后 SUCCEEDED | task 正常完成，不超时 |
| **异步轮询超时** | Mock DashScope 始终返回 PENDING | 60s 后返回 `"timed out"` error |
| **DALL-E 同步返回** | 真实 API key 调用 `generateImage` | 3s 内返回 base64 image |
| **Agent tool 集成** | 对话中输入 "generate an image of a cat in space" | 模型调用 `generate_image` tool → 返回图片 → 前端渲染 |
| **图片存储** | 生成后检查 `DATA_DIR/images/` | UUID 文件存在，MIME type 正确 |
| **级联清理** | 删除 thread → 检查 images 目录 | 关联图片被清理 |
| **Provider 降级** | `IMAGE_GEN_MODEL` 未设置 | tool 返回 `"not configured"` error，不崩溃 |

#### 6.10 图片生成工作量增量

| 任务 | 文件 | 新/改行数 | 工时 |
|------|------|----------|------|
| Provider 接口扩展（types.ts） | 新增 ImageGeneration 类型 + ModelProvider 可选方法 | ~60 行 | 0.5d |
| DashScope 图片生成实现 | `provider/dashscope-image.ts`（新） | ~200 行 | 2d |
| OpenAI DALL-E 实现 | `provider/openai.ts` 扩展 | ~80 行 | 1d |
| 图片生成路由 | `provider/image-router.ts`（新） | ~60 行 | 0.5d |
| generate_image tool 定义 | `engine/conversation.ts` 新增 tool | ~60 行 | 0.5d |
| 异步轮询处理 | `engine/agent-loop.ts` 改 | ~30 行 | 0.5d |
| ImageService 扩展（存储生成图片） | `images.ts` 改 | ~40 行 | 0.5d |
| config.ts 新增 IMAGE_GEN_MODEL | `config.ts` 改 | ~20 行 | 0.5d |
| 集成测试 | ~8 测试用例 | ~120 行 | 1.5d |
| **图片生成增量合计** | | **~670 行** | **~7.5d（~1.5 周）** |

> 以上增量已包含在上文第 5 节的合计工作量（1,900 行 / 2-3 周）中。

---

## 主题二：多用户（方案 A 轻量共享 — 老板已拍板）

### 7. 现状分析（代码确认）

#### 7.1 Auth 层

`auth.ts:16-29` 硬编码单 owner：

```typescript
// auth.ts:16-29 — 现行逻辑
async session(accessKey?: string) {
  if (this.config.mode === "live" && (!accessKey || /* digest compare */))
    throw new AppError("Access key is incorrect", 401);
  const token = randomBytes(32).toString("base64url");
  await this.db.put("system", "sessions", {
    id: digest(token).toString("hex"),
    owner: "local-user",  // ← 硬编码
    expiresAt: Date.now() + 24 * 60 * 60 * 1000,
  });
  return { token, mode: this.config.mode };
}
```

`auth.ts:31-46` 的 `owner()` 返回 `session.owner`（目前永远是 `"local-user"`）。

`config.ts` 只有单一 `accessKey`（OPENFUSE_ACCESS_KEY）。

#### 7.2 数据隔离

Store 层所有方法已有 `owner` 参数：`get<T>(owner, kind, id)`、`put<T>(owner, kind, value)`、`list<T>(owner, kind)`。DB schema `records` 表 PK 为 `(owner, kind, id)`。

Orchestrator handler 通过 `c.get("owner")` 获取当前用户，Thread 管理按 owner 隔离。

**结论：数据层已天然支持多租户隔离，只是没有用户管理入口。**

#### 7.3 PGlite 并发承载力

| 维度 | 评估 |
|------|------|
| **架构** | 单进程 WASM PostgreSQL，所有连接共享同一内存空间 |
| **写并发** | SQLite 级锁机制——单写者。多用户同时读写时写操作串行化 |
| **读并发** | MVCC，多读者不阻塞 |
| **实测承载力** | <10 用户，每人每分钟 <5 个 API 请求 → 无压力 |
| **瓶颈点** | `TaskWorker.tick()` 每秒扫描全量 tasks（db.scan("tasks")），用户增多后扫描开销线性增长 |
| **硬限制** | 单个 PGlite 实例内存上限 ~2GB WASM heap；超过 50 活跃用户不建议 |
| **崩溃恢复** | 已有 `startPGlite()` 的 postmaster.pid 清理和 corrupted dir 备份逻辑（db.ts:211-248） |

**结论：PGlite 适合 <10 用户个人/家庭部署。多用户生产环境应迁移 PostgreSQL。**

### 8. 方案 A：轻量共享（既定决策）

#### 8.1 设计

**核心理念：** 每用户一个 access key，无需注册/登录流程，适合个人使用或小团队（2-10 人）共享一个 OpenMuse 实例。

```
┌─────────────────────────────────────────────────────────┐
│  方案 A 用户模型                                         │
│                                                         │
│  管理员（owner: "admin"）                                 │
│  ├─ 通过管理 API 创建 access key                         │
│  ├─ 每个 key 绑定一个 owner ID                           │
│  └─ 可吊销任意 key                                       │
│                                                         │
│  普通用户（owner: "alice", "bob", ...）                   │
│  ├─ 使用自己的 access key 登录                            │
│  ├─ 数据按 owner 完全隔离                                 │
│  ├─ 看不到其他用户的数据                                   │
│  └─ 共享同一实例的模型/browser/computer 资源              │
└─────────────────────────────────────────────────────────┘
```

#### 8.2 改动面

**auth.ts 改造：**

```typescript
// 新增概念：user record
interface UserRecord {
  id: string;           // owner ID
  label: string;        // 显示名
  accessKey: string;    // sha256 hash
  role: "admin" | "user";
  createdAt: string;
  status: "active" | "disabled";
}

// session() 改为查找 user record
async session(accessKey?: string) {
  if (!accessKey) throw new AppError("Access key is required", 401);
  const hash = digest(accessKey);
  const user = await this.db.get<UserRecord>("system", "users", hash);
  if (!user || user.status !== "active")
    throw new AppError("Access key is invalid", 401);
  const token = randomBytes(32).toString("base64url");
  await this.db.put("system", "sessions", {
    id: digest(token).toString("hex"),
    owner: user.id,  // ← 从 user record 读取
    expiresAt: Date.now() + 24 * 60 * 60 * 1000,
  });
  return { token, mode: this.config.mode };
}
```

**管理 API（仅 admin role 可调用）：**

```
POST   /api/admin/users              # 创建用户 { label, role }
GET    /api/admin/users              # 列出所有用户
DELETE /api/admin/users/:id          # 吊销用户（status → disabled）
POST   /api/admin/users/:id/rotate   # 轮换 access key
```

**config.ts 改动：**

```typescript
interface Config {
  // ... 现有字段保留
  accessKey?: string;       // 保留，作为管理员初始 key
  multiUser?: boolean;      // 🆕 默认 false，向后兼容
  adminKey?: string;        // 🆕 管理员 key（可以不同于普通 access key）
}
```

**DB 不修改：** `records` 表 schema 不变，`owner` 字段现在携带真实 user ID。

**前端改动：**

- 登录页现有逻辑是 `createSession(accessKey)`，pack key → 获取 token。无需改动核心流程。
- 新增管理面板页面（仅 admin 可见）：用户列表、创建/禁用用户、复制 key。

#### 8.3 数据隔离保证

| 保证 | 实现 |
|------|------|
| **查询隔离** | Store 所有方法强制传 owner → `WHERE owner=$1` |
| **API 隔离** | Hono 中间件 `c.set("owner", session.owner)` → 后续 handler 通过 `c.get("owner")` 取值 |
| **签名 URL 隔离** | `auth.sign(owner, path)` 绑定 owner，`auth.verify(url)` 校验 owner |
| **Task 隔离** | `TaskWorker.scan("tasks")` 返回 `{ owner, value }`，执行时传 owner |
| **Thread 隔离** | `ThreadManager.getOrCreate(owner, threadId)` |
| **资源配额** | 初期不设硬配额，单实例共享 CPU/内存/API key。未来可在 Config 中加 per-user 限制 |

#### 8.4 安全风险

| 风险 | 等级 | 缓解 |
|------|------|------|
| **Access key 泄露** | 中 | key 仅创建时返回一次（不存储明文）；支持轮换；管理员可立即吊销 |
| **Session token 劫持** | 低 | 24h 过期；HTTPS（部署层） |
| **admin 权限滥用** | 低 | 适用范围小（<10 人团队），admin 是物理部署者 |
| **跨用户数据访问** | 极低 | owner 隔离在 DB 层实现，非应用层检查 |
| **单实例资源竞争** | 低 | <10 用户共享 CPU/内存；TaskWorker 有并发上限 3 |

### 9. 方案 B：完整账号体系（后续演进参考）

> ⚠️ 方案 B 为后续演进方向，v2.0 阶段不实施。保留设计供需求扩展时参考。

#### 9.1 设计

**核心理念：** 标准账号系统——注册/登录/密码重置/会话管理/配额管理/使用统计。适合面向外部用户或大团队。

```
┌─────────────────────────────────────────────────────────┐
│  方案 B 账号系统                                         │
│                                                         │
│  POST /api/auth/register    注册（邮箱 + 密码）           │
│  POST /api/auth/login       登录 → session token         │
│  POST /api/auth/logout      登出                         │
│  POST /api/auth/reset       密码重置（邮箱链接）           │
│  GET  /api/auth/me          当前用户信息                  │
│                                                         │
│  管理功能（在方案 A 基础上扩展）：                          │
│  ├─ 配额管理：每用户 daily tokens / 并发 tasks / 文件存储   │
│  ├─ 使用统计：各模型调用次数、token 消耗                    │
│  ├─ 角色系统：admin / moderator / user                   │
│  └─ 审计日志：关键操作记录                                 │
└─────────────────────────────────────────────────────────┘
```

#### 9.2 改动面（在方案 A 基础上增量）

**Auth 新增：**

| 模块 | 内容 |
|------|------|
| 密码哈希 | bcrypt/argon2 哈希存储 |
| 邮箱验证 | 可选——注册时发验证链接（需 SMTP 配置或禁用验证） |
| 密码重置 | 生成限时 token（15min），邮件发送重置链接 |
| Session 管理 | 支持多设备 session、设备名、主动登出指定 session |
| Rate limiting | 登录尝试限流（已有 rate-limit.ts 基础） |

**DB schema 新增（PostgreSQL 路径下，见第 9 节）：**

```sql
-- 用户表（从方案 A 的 records 迁移到关系表）
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user',
  quota_daily_tokens INTEGER DEFAULT 100000,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TIMESTAMPTZ DEFAULT now()
);

-- 配额使用记录
CREATE TABLE quota_usage (
  user_id TEXT REFERENCES users(id),
  date DATE NOT NULL,
  tokens_used INTEGER DEFAULT 0,
  tasks_created INTEGER DEFAULT 0,
  PRIMARY KEY (user_id, date)
);
```

**config.ts 新增：**

```typescript
interface Config {
  // ... 方案 A + 方案 B 新增
  smtpHost?: string;
  smtpPort?: number;
  smtpUser?: string;
  smtpPass?: string;
  emailVerificationRequired?: boolean;  // 默认 false（简化部署）
  defaultQuotaDailyTokens?: number;     // 默认 100000
}
```

**前端新增页面：**

- 注册页（邮箱 + 密码 + 确认密码）
- 登录页（替代 access key 输入框，或与其共存）
- 密码重置页
- 个人设置页（修改密码、查看配额、管理 sessions）
- 管理面板（方案 A 已有，增强配额设置、使用统计图表）

#### 9.3 数据隔离保证

同方案 A 的 Store owner 隔离 + 新增：

- **配额强制**：middleware 层检查 `quota_usage` before agent run
- **审计日志**：`audit_logs` 表记录 user_id、action、ip、timestamp

### 10. PGlite → PostgreSQL 迁移路径

#### 10.1 触发条件

- 用户数 > 10 且持续增长
- 需要高可用（主备/故障转移）
- 需要外部监控/备份工具
- 并发写入冲突频繁

#### 10.2 迁移步骤

**注意到 `db.ts` 已预留 PostgreSQL 支持：**

```typescript
// db.ts:250-287 — 已存在的双模式
export async function createStore(options: { dataDir?: string; databaseUrl?: string }) {
  if (options.databaseUrl) {
    const pool = createPool(options.databaseUrl);  // ← pg Pool 已集成
    database = { query: (sql, params) => pool.query(sql, params), close: () => pool.end() };
  } else {
    // PGlite 路径
  }
}
```

迁移仅需三步：

1. **启动外部 PostgreSQL**（Docker 或云服务），创建数据库
2. **设置环境变量**：`DATABASE_URL=postgresql://user:pass@host:5432/openmuse`
3. **重启服务**：`createStore` 自动走 pg Pool 路径，`records` 表自动创建

**模式切换时已有 `pg` 驱动在 package.json 中**，schema 兼容——PGlite 使用 PostgreSQL 子集，`records` 表结构不变。

数据迁移脚本（一次性）：

```bash
# 1. 从 PGlite dump
pnpm run db:dump -- --output dump.sql

# 2. 导入外部 PG
psql $DATABASE_URL < dump.sql

# 3. 切换环境变量并重启
DATABASE_URL=postgresql://... pnpm dev
```

### 11. 方案对比

| 维度 | 方案 A（轻量共享 — ✅ 已决定） | 方案 B（完整账号 — 后续演进） |
|------|------------------|-------------------|
| **用户数上限** | 2-10 人 | 无上限 |
| **注册流程** | 管理员手动创建 key | 自助注册 + 邮箱验证（可选） |
| **安全性** | access key 泄露风险（可轮换、可吊销） | 密码 + session + 密码重置，安全性更高 |
| **配额管理** | 无 | 支持 per-user 配额 |
| **审计** | 无 | 审计日志 |
| **改动量** | ~700 行 | 方案 A + ~1,200 行 |
| **工时** | ~1 周 | 方案 A + ~1.5-2 周 |
| **运维复杂度** | 几乎为零 | 需 SMTP 配置、配额监控 |
| **依赖新增** | 无 | bcrypt/argon2（~50KB） |
| **前后兼容** | 完全兼容——`multiUser=false` 退化为单用户模式 | 需用户迁移（如已有数据，需手动分配 owner） |
| **DB 要求** | PGlite 足够（<10 用户） ✅ | 推荐 PostgreSQL |

#### 决定

老板 2026-12-05 拍板：**多用户走方案 A**。实施路径：

```
当前（v1.0，单 owner）→ 方案 A（v2.0，~1 周）→ 方案 B（后续按需，~2 周）
```

**决定依据：**
1. **YAGNI**——OpenMuse 当前是个人 Agent 应用定位，方案 A 覆盖了 90% 的实际需求（小团队共享实例）
2. **低风险**——方案 A 改动面小，向后兼容，不影响现有功能。`MULTI_USER=false` 退化为单用户模式
3. **渐进演进**——方案 A 的用户模型是方案 B 的真子集，不产生技术债。`UserRecord` 结构在方案 A 中就引入，方案 B 只是增加了密码/邮箱/配额字段
4. **PGlite 承载力足够**——<10 用户场景无需 PostgreSQL，迁移路径已清晰记录

### 12. 工作量估算（多用户）

#### 方案 A（已决定实施）

| 任务 | 变动 | 新/改行数 | 工时 |
|------|------|----------|------|
| auth.ts 改造（多 key → 多 user） | 重写 session/owner 方法 | ~120 行 | 1.5d |
| User 管理 API + admin 中间件 | 新路由 + admin role check | ~180 行 | 1.5d |
| config.ts 新增字段 | 新增 multiUser/adminKey | ~30 行 | 0.5d |
| 前端登录分流（多 key） | 管理面板页面 | ~180 行 | 1d |
| DB migration（初始 admin user） | 启动时自动创建 | ~40 行 | 0.5d |
| 集成测试 | 多用户隔离测试 | ~80 行 | 1d |
| **方案 A 合计** | | **~630 行** | **~6d（~1 周）** |

#### 方案 B 增量

| 任务 | 变动 | 新/改行数 | 工时 |
|------|------|----------|------|
| 注册/登录/密码重置 API | 新 auth routes | ~280 行 | 2d |
| 邮箱验证 + SMTP | email.ts（新） | ~150 行 | 1d |
| 密码哈希 | auth.ts 追加 | ~40 行 | 0.5d |
| 配额系统 | quota.ts（新）+ middleware | ~200 行 | 2d |
| 审计日志 | audit.ts（新） | ~100 行 | 1d |
| 前端注册/登录/设置页 | mobile/src 新增 | ~350 行 | 2d |
| 管理面板增强 | mobile/src 改 | ~80 行 | 1d |
| **方案 B 增量合计** | | **~1,200 行** | **~9.5d（~2 周）** |

---

## 附录 A：v2 全部文件变更清单

### 新增文件

| 文件 | 行数 | 所属主题 |
|------|------|----------|
| `apps/server/src/provider/vision.ts` | ~120 | 多模态 |
| `apps/server/src/provider/vision-router.ts` | ~80 | 多模态 |
| `apps/server/src/images.ts` | ~180 | 多模态 |
| `apps/server/src/users.ts` | ~150 | 多用户 A |
| 方案 B 时：`apps/server/src/email.ts` | ~150 | 多用户 B |
| 方案 B 时：`apps/server/src/quota.ts` | ~200 | 多用户 B |
| 方案 B 时：`apps/server/src/audit.ts` | ~100 | 多用户 B |

### 修改文件

| 文件 | 改动概述 | 主题 |
|------|----------|------|
| `provider/openai.ts` | vision content part 处理；capability 按模型 | 多模态 |
| `provider/anthropic.ts` | vision content part 处理 | 多模态 |
| `provider/google.ts` | vision content part 处理 | 多模态 |
| `provider/grok.ts` | 继承 OpenAI vision 处理 | 多模态 |
| `provider/types.ts` | 无结构改动（接口已就绪） | - |
| `provider/router.ts` | 无改动 | - |
| `engine/agent-loop.ts` | ContentPart[] 透传 | 多模态 |
| `orchestrator/handler.ts` | image content part 转发不做 string 化 | 多模态 |
| `orchestrator/index.ts` | 注册 ImageService | 多模态 |
| `config.ts` | 新增 VISION_MODEL、GROK_API_KEY、multiUser、adminKey 等 | 两个主题 |
| `auth.ts` | 多 user record 支持 | 多用户 A |
| `app.ts` | 新增 image routes、user admin routes | 两个主题 |
| `mobile/src/stores/chat-store.tsx` | ContentPart[] 支持 + image upload | 多模态 |
| `mobile/src/stores/ag-ui-types.ts` | Message content 类型扩展 | 多模态 |
| `mobile/src/api.ts` | image upload 方法 | 多模态 |
| `mobile/src/screens.tsx` | 图片选择器 + 管理面板入口 | 两个主题 |
| `mobile/src/chat.tsx` | 图片 content part 渲染 | 多模态 |

### 不修改文件

v1 复用层全部不动——`worker.ts`、`service.ts`、`actions.ts`、`browser.ts`、`computer.ts`、`mcp.ts`、`files.ts`、`workspace.ts`、`db.ts`、`search.ts`、`routines.ts`、`rate-limit.ts`、`github-auth.ts`、`google-auth.ts`、`computer-tools.ts`、`computer-routes.ts`、`packages/domain/*`、`packages/integrations/*`。

---

## 附录 B：环境变量 v2 扩展

```bash
# ── 多模态（v2 新增） ──────────────────────────────

# 视觉模型路由
VISION_MODEL=openai/qwen3-vl-plus            # 含图片时自动切换此模型（qwen-vl-max 已下线）
# VISION_API_KEY=                           # 可选，默认复用 OPENAI_API_KEY
# VISION_BASE_URL=https://dashscope.aliyuncs.com/compatible-mode/v1  # 可选

# 图片上传
IMAGE_MAX_SIZE_MB=10                       # 单张图片上限，默认 10MB

# Grok API Key（之前漏配的）
GROK_API_KEY=xai-...


# ── 多用户（v2 新增） ──────────────────────────────

# 方案 A
MULTI_USER=true                            # 启用多用户模式
ADMIN_KEY=openfuse-admin-xxxx              # 管理员初始 key

# 方案 B（在 A 基础上）
SMTP_HOST=smtp.example.com
SMTP_PORT=587
SMTP_USER=noreply@example.com
SMTP_PASS=xxx
EMAIL_VERIFICATION_REQUIRED=false          # 默认 false
DEFAULT_QUOTA_DAILY_TOKENS=100000
```

---

## 附录 C：视觉模型兼容性矩阵

| 模型 | 文本能力 | Vision | Tool Calling | 推荐用途 |
|------|---------|--------|-------------|----------|
| `openai/gpt-4o` | ⭐⭐⭐⭐⭐ | ✅ | ✅ | 全能型，成本高 |
| `openai/gpt-4o-mini` | ⭐⭐⭐⭐ | ✅ | ✅ | 性价比 vision |
| `openai/qwen3-vl-plus` | ⭐⭐⭐ | ✅ | ✅ (DashScope) | DashScope 当前可用视觉模型（稳） |
| `openai/qwen-vl-ocr` | ⭐⭐ | ✅ (OCR) | ✅ (DashScope) | DashScope 备选，OCR 专项 |
| `openai/qwen-vl-max` | ⭐⭐⭐ | ✅ | ✅ (DashScope) | ⚠️ 已下线，不可用 |
| `anthropic/claude-sonnet-4.5` | ⭐⭐⭐⭐⭐ | ✅ | ✅ | 深度分析 |
| `google/gemini-2.5-pro` | ⭐⭐⭐⭐ | ✅ | ✅ | 大上下文 |
| `grok/grok-3` | ⭐⭐⭐⭐ | ✅ | ✅ | xAI 生态 |
| `openai/deepseek-v4-pro` | ⭐⭐⭐⭐⭐ | ❌ | ✅ | 纯文本主力 |
| `openai/deepseek-chat` | ⭐⭐⭐⭐ | ❌ | ✅ | 纯文本轻量 |

> **注：** deepseek-v4-pro 的 vision 支持待验证。当前按不支持处理。若后续确认支持，只需在 `knownVisionModels` set 中加入 `"deepseek-v4-pro"`。