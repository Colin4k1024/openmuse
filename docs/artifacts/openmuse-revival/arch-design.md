# OpenMuse 架构设计：脱离 CopilotKit + 多 Provider 模型抽象层

**文档版本：** v1.0  
**设计日期：** 2026-12-01  
**作者：** Architect  
**关联需求：** OpenMuse Revival — P0 阶段（Agent 编排层 + 模型抽象层重写）  
**依赖输入：** [current-state-assessment.md](./current-state-assessment.md)

---

## 结论先行

本架构设计的核心思路是 **"替换而非重写"**——保留 OpenMuse 中已验证的生产级资产（任务引擎、集成适配器、沙箱、前端 UI），仅替换两处深度绑定外部 SDK 的关键层：

1. **Agent 编排层**：用自建 `Orchestrator` + SSE Handler 替换 `CopilotRuntime` + `createCopilotHonoHandler`
2. **模型抽象层**：用统一 `ModelProvider` 接口 + 各 Provider 直连实现替换 `@tanstack/ai-*` + `BuiltInAgent`

流式协议保留 AG-UI 事件类型（与前端已耦合），但实现全部自控。整体改动聚焦在 `apps/server/src/agent.ts`、`apps/server/src/engine/tanstack-agent.ts`、`apps/server/src/engine/conversation.ts`、`apps/server/src/engine/model.ts` 四个文件及其新增支撑模块，其余约 85% 代码原样复用。

---

## 1. 系统边界

### 1.1 边界图

```
┌──────────────────────────────────────────────────────────────────────┐
│                        OpenMuse v2 系统边界                            │
│                                                                      │
│  ┌───────────────────────────┐    ┌───────────────────────────────┐  │
│  │   Frontend (Expo/RN/Web)  │    │   Desktop Shell (Electron)    │  │
│  │   ⚠ 需去 CopilotKit 化     │    │   ✅ 直接复用                   │  │
│  └─────────────┬─────────────┘    └───────────────┬───────────────┘  │
│                │                                  │                  │
│       SSE (AG-UI events)                  HTTP (child process)       │
│                │                                  │                  │
│  ┌─────────────▼──────────────────────────────────▼───────────────┐  │
│  │                    API Server (Hono)                            │  │
│  │  ┌──────────────────────────────────────────────────────────┐  │  │
│  │  │  🆕 Agent Orchestrator (替换 CopilotRuntime)              │  │  │
│  │  │  ├─ SSE Handler (AG-UI 事件流)                            │  │  │
│  │  │  ├─ Thread Manager (对话持久化，替换 CopilotKit Threads)   │  │  │
│  │  │  └─ Agent Registry (多 Agent 注册与路由)                   │  │  │
│  │  └──────────────────────────────────────────────────────────┘  │  │
│  │  ┌──────────────────────────────────────────────────────────┐  │  │
│  │  │  🆕 Model Provider Layer (替换 @tanstack/ai-*)            │  │  │
│  │  │  ├─ Provider Interface (统一 streaming / tool calling)     │  │  │
│  │  │  ├─ OpenAI Provider    ├─ Anthropic Provider               │  │  │
│  │  │  ├─ Google Provider    └─ Grok (xAI) Provider              │  │  │
│  │  │  └─ Model Router (provider/model 字符串 → 具体实现)        │  │  │
│  │  └──────────────────────────────────────────────────────────┘  │  │
│  │  ┌──────────────────────────────────────────────────────────┐  │  │
│  │  │  🆕 Conversation Engine (重写对话 Agent)                   │  │  │
│  │  │  ├─ System Prompt Manager                                 │  │  │
│  │  │  ├─ Tool Calling Loop (自建 agent loop)                    │  │  │
│  │  │  └─ Context Window Manager                                │  │  │
│  │  └──────────────────────────────────────────────────────────┘  │  │
│  │  ┌──────────────────────────────────────────────────────────┐  │  │
│  │  │  ✅ 复用层（原样保留）                                      │  │  │
│  │  │  ├─ TaskWorker (SQL lease 调度)                            │  │  │
│  │  │  ├─ AgentService (任务生命周期)                             │  │  │
│  │  │  ├─ ActionService (操作提案/审查/执行)                      │  │  │
│  │  │  ├─ Google/GitHub/PDF/Vault 适配器                         │  │  │
│  │  │  ├─ BrowserService / ComputerService                       │  │  │
│  │  │  ├─ Files / WorkspaceService / SearchService               │  │  │
│  │  │  ├─ Auth / Rate Limit / MCP Manager                        │  │  │
│  │  │  └─ Config / DB (PGlite)                                   │  │  │
│  │  └──────────────────────────────────────────────────────────┘  │  │
│  └──────────────────────────────────────────────────────────────┘  │  │
│                                                                      │
│  ┌─────────────────┐  ┌──────────────┐  ┌────────────────────────┐  │
│  │  Browser Worker  │  │  Docker      │  │  External LLM APIs     │  │
│  │  (Playwright)    │  │  Sandbox     │  │  OpenAI/Anthropic/     │  │
│  │  ✅ 直接复用       │  │  ✅ 直接复用   │  │  Google/xAI Grok      │  │
│  └─────────────────┘  └──────────────┘  └────────────────────────┘  │
└──────────────────────────────────────────────────────────────────────┘

图例：✅ 直接复用  ⚠ 需适配  🆕 新模块
```

### 1.2 外部依赖

| 外部系统 | 协议 | 用途 | 变更 |
|----------|------|------|------|
| OpenAI API | HTTPS + SSE | 模型推理 | 🆕 直连替代 TanStack AI 桥接 |
| Anthropic API | HTTPS + SSE | 模型推理 | 🆕 直连替代 TanStack AI 桥接 |
| Google Generative AI API | HTTPS + SSE | 模型推理 | 🆕 直连替代 TanStack AI 桥接 |
| xAI Grok API | HTTPS + SSE | 模型推理 | 🆕 新增 Provider |
| Google OAuth 2.0 | HTTPS | Gmail/Calendar 认证 | ✅ 不变 |
| GitHub API (gh-cli/PAT) | HTTPS | PR/Issue/Checks | ✅ 不变 |
| Playwright Chromium | HTTP (Token) | 浏览器自动化 | ✅ 不变 |
| Docker Socket/CLI | Unix Socket | 终端沙箱 | ✅ 不变 |
| MCP Servers | stdio/SSE | 用户配置的工具源 | ✅ 不变 |
| PGlite | 进程内 | 数据持久化 | ✅ 不变 |

### 1.3 不在范围内

- 前端去 CopilotKit 化（`@copilotkit/react-native` hooks 替换）——P1 阶段独立任务
- 多模态支持（图片理解/生成）——P1 阶段
- 多用户 Auth 系统——P2 阶段
- 语音 I/O——P3 阶段
- OpenBot 适配器——直接删除
- Jev/TypeSafe 集成——保留现状，不做变更

---

## 2. 组件拆分

### 2.1 新增模块总览

```
apps/server/src/
├── agent.ts                    → ⚠ 重写：makeRuntime() → 自有 Orchestrator
├── orchestrator/               → 🆕 新增目录
│   ├── index.ts                → Orchestrator 主入口
│   ├── handler.ts              → SSE Handler（Hono 中间件）
│   ├── registry.ts             → Agent 注册表
│   ├── thread-manager.ts       → 对话线程管理（替代 CopilotKit Threads）
│   └── events.ts               → AG-UI 事件构造工具
├── provider/                   → 🆕 新增目录
│   ├── types.ts                → ModelProvider 接口定义
│   ├── router.ts               → 模型路由（provider/model → 具体实现）
│   ├── openai.ts               → OpenAI 直连 Provider
│   ├── anthropic.ts            → Anthropic 直连 Provider
│   ├── google.ts               → Google Gemini 直连 Provider
│   ├── grok.ts                 → xAI Grok Provider
│   └── stream.ts               → 流式响应解析工具
├── engine/
│   ├── conversation.ts         → ⚠ 重写：去 CopilotKit 依赖
│   ├── agent-loop.ts           → 🆕 自建 Agent Loop（替代 BuiltInAgent）
│   ├── model.ts                → ⚠ 重写：去 TanStack AI 依赖
│   ├── prompt.ts               → 🆕 System Prompt 管理
│   ├── context.ts              → 🆕 上下文窗口管理
│   ├── service.ts              → ⚠ 微调：替换模型调用路径
│   ├── worker.ts               → ✅ 原样复用
│   └── tanstack-agent.ts       → ❌ 删除
```

### 2.2 模块职责

#### 2.2.1 Orchestrator（Agent 编排层）

| 子模块 | 职责 | 替代对象 |
|--------|------|----------|
| `handler.ts` | Hono 中间件，接收 `/api/copilotkit/*` 请求，管理 SSE 连接生命周期，将请求路由到对应 Agent | `createCopilotHonoHandler` |
| `registry.ts` | 注册和查找 Agent 实现，支持 `default` 主 Agent + 未来扩展专用 Agent | `AgentsFactory` |
| `thread-manager.ts` | 对话线程的 CRUD、消息持久化、Thread 状态管理；支持 local store 模式（不依赖 CopilotKit Intelligence） | `CopilotRuntime` thread 管理 + `DurableThreadRunner` |
| `events.ts` | AG-UI 事件类型的构造辅助函数（RUN_STARTED, TEXT_MESSAGE_START/CONTENT/END, TOOL_CALL_START/ARGS/END, TOOL_CALL_RESULT, RUN_FINISHED, RUN_ERROR） | CopilotKit 内部事件流 |

#### 2.2.2 Model Provider Layer（模型抽象层）

| 子模块 | 职责 | 替代对象 |
|--------|------|----------|
| `types.ts` | `ModelProvider` 接口：`chat(messages, tools, systemPrompt, options) → AsyncIterable<ModelEvent>` + `modelInfo()` | `@tanstack/ai` 的 `chat()` |
| `router.ts` | 解析 `"provider/model"` 字符串，返回对应 `ModelProvider` 实例；支持 OpenAI-compatible 网关 | `adapter()` 函数 |
| `openai.ts` | OpenAI Responses API / Chat Completions API 直连实现 | `@tanstack/ai-openai` |
| `anthropic.ts` | Anthropic Messages API 直连实现 | `@tanstack/ai-anthropic` |
| `google.ts` | Google Generative AI API 直连实现 | `@tanstack/ai-gemini` |
| `grok.ts` | xAI Grok API（OpenAI-compatible 协议）直连实现 | 🆕 新增 |
| `stream.ts` | 各 Provider 的 SSE/JSONL 流解析 → 统一 `ModelEvent` 流 | TanStack AI 内部流处理 |

**ModelProvider 接口定义：**

```typescript
// provider/types.ts

/** 统一的消息结构 */
interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | ContentPart[];
  toolCallId?: string;
  toolCalls?: ToolCall[];
  name?: string;
}

/** 工具定义 */
interface ToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>; // JSON Schema
}

/** 模型返回事件流 */
type ModelEvent =
  | { type: "text-delta"; delta: string }
  | { type: "tool-call-start"; id: string; name: string }
  | { type: "tool-call-args"; id: string; delta: string }
  | { type: "tool-call-end"; id: string }
  | { type: "finish"; finishReason: "stop" | "tool_calls" | "length" | "error" }
  | { type: "error"; message: string };

/** 模型调用选项 */
interface ModelOptions {
  maxTokens?: number;
  temperature?: number;
  abortController?: AbortController;
  maxRetries?: number;
}

/** 每个 Provider 实现的接口 */
interface ModelProvider {
  /** 模型标识 */
  readonly modelId: string;
  readonly providerName: string;

  /** 发起流式 chat 请求，返回统一事件流 */
  chat(
    messages: ChatMessage[],
    tools: ToolDef[],
    systemPrompt: string,
    options?: ModelOptions,
  ): AsyncIterable<ModelEvent>;

  /** 模型能力描述 */
  capabilities(): ModelCapabilities;
}

interface ModelCapabilities {
  maxContextTokens: number;
  supportsVision: boolean;
  supportsToolCalling: boolean;
  supportsStreaming: boolean;
}
```

#### 2.2.3 Conversation Engine（对话引擎）

| 子模块 | 职责 | 替代对象 |
|--------|------|----------|
| `agent-loop.ts` | 自建 Agent Loop：调用模型 → 解析 tool calls → 执行 tools → 将结果反馈模型 → 循环，支持 maxSteps 和 shouldContinue | `BuiltInAgent` |
| `prompt.ts` | System prompt 模板管理：base prompt + 条件片段组装（GitHub/搜索/浏览器/语言）+ 记忆注入 + evidence 注入 | `ConversationAgent.runInternal()` 中的 prompt 拼接 |
| `context.ts` | 上下文窗口管理：token 估算、消息裁剪策略、记忆选择预算控制 | 隐式在 `TanStackAIStreamHandler` 中 |

### 2.3 复用层边界（明确不修改的模块）

以下模块接口契约保持不变，新架构通过相同的接口调用：

| 模块 | 文件 | 调用方式 | 保证 |
|------|------|----------|------|
| AgentService | `engine/service.ts` | 同一 constructor DI 注入 | `createTask`, `snapshot`, `createGoal`, `createMonitor`, `suggestMemories` 等 API 不变 |
| TaskWorker | `engine/worker.ts` | `TaskWorker` 类实例化 | `start()`, `stop()`, `abort()` 不变；`TaskHandler` 签名不变 |
| ActionService | `actions.ts` | 同一 constructor DI 注入 | `propose()`, `decide()` 不变 |
| WorkspaceService | `workspace.ts` | 同一 constructor DI 注入 | `snapshot`, `eventsPage`, `searchMail`, `thread`, `importAttachment` 不变 |
| Files | `files.ts` | 同一 constructor DI 注入 | `list`, `get`, `fill`, `readText`, `bytes`, `import` 不变 |
| BrowserService | `browser.ts` | 同一 constructor DI 注入 | `create`, `get`, `navigate`, `close`, `observe`, `observeForThread` 不变 |
| ComputerService | `computer.ts` | 同一 constructor DI 注入 | `execute`, `stop`, `restart` 不变 |
| GitHubAuth | `github-auth.ts` | 同一 constructor DI 注入 | `adapterFor`, `configured`, `connected` 不变 |
| McpManager | `mcp.ts` | 同一 constructor DI 注入 | `callTool`, `configured`, `toolDefinitions` 不变 |
| Config | `config.ts` | 同一 `readConfig()` | Config 类型不变，新增 `xai` provider 的 env key 解析 |
| Auth | `auth.ts` | 同一 `createAuth()` | `owner`, `session`, `verify`, `revoke` 不变 |
| Store (DB) | `db.ts` | 同一 DI 注入 | `get`, `put`, `list`, `scan`, `compareAndSwap`, `insertIfAbsent` 不变 |
| 所有 Integrations | `packages/integrations/src/` | 同一 import | Google/GitHub/PDF/Vault 适配器不变 |
| 所有 Domain Types | `packages/domain/src/` | 同一 import | AgentTask, Evidence, Goal, Monitor, Routine 等全部不变 |
| Browser Worker | `apps/worker/` | HTTP 协议不变 | 独立进程，完全不修改 |
| Docker Sandbox | `apps/computer/` | HTTP 协议不变 | 独立进程，完全不修改 |
| Desktop Shell | `apps/desktop/` | Hono 路由不变 | 仅 `/api/health` 等路由不变 |
| 前端 UI | `apps/mobile/` | SSE 协议兼容 | AG-UI 事件类型保持一致 |

---

## 3. 关键数据流

### 3.1 实时对话流（Chat SSE）

```mermaid
sequenceDiagram
    participant Client as Frontend (Expo/Web)
    participant Hono as Hono API Server
    participant Orch as Orchestrator
    participant Agent as ConversationAgent
    participant Loop as AgentLoop
    participant Provider as ModelProvider
    participant LLM as LLM API
    participant Tools as Tool Executors
    participant DB as PGlite

    Client->>Hono: POST /api/copilotkit { messages, threadId, runId }
    Hono->>Orch: route to "default" agent
    Orch->>Agent: run(input)
    Agent->>Agent: 组装 system prompt
    Note over Agent: prompt.ts: base + 条件片段 + 记忆 + evidence
    Agent->>Loop: start(messages, tools, systemPrompt)
    Loop->>Orch: SSE: RUN_STARTED
    Orch-->>Client: event: RUN_STARTED

    loop Tool Calling Loop (maxSteps = 6-16)
        Loop->>Provider: chat(messages, tools, systemPrompt)
        Provider->>LLM: POST /v1/responses (or equiv)
        LLM-->>Provider: SSE stream
        Provider-->>Loop: ModelEvent stream

        alt text delta
            Loop->>Orch: SSE: TEXT_MESSAGE_CONTENT
            Orch-->>Client: event: TEXT_MESSAGE_CONTENT { delta }
        else tool call
            Loop->>Orch: SSE: TOOL_CALL_START/ARGS/END
            Orch-->>Client: events: TOOL_CALL_*
            Loop->>Tools: execute(toolName, args)
            Tools-->>Loop: result
            Loop->>Orch: SSE: TOOL_CALL_RESULT
            Orch-->>Client: event: TOOL_CALL_RESULT
        else finish
            Loop->>Orch: SSE: RUN_FINISHED
            Orch-->>Client: event: RUN_FINISHED
        else error
            Loop->>Orch: SSE: RUN_ERROR
            Orch-->>Client: event: RUN_ERROR
        end
    end

    Orch->>DB: persist thread messages
```

### 3.2 委托任务执行流

```mermaid
sequenceDiagram
    participant Chat as Chat Agent
    participant Service as AgentService
    participant Worker as TaskWorker
    participant TaskExec as Task Executor (model.ts)
    participant Loop as AgentLoop
    participant Provider as ModelProvider
    participant Actions as ActionService
    participant User as User (Approval UI)

    Chat->>Service: createTask(owner, { kind, prompt })
    Service->>Service: 写入 tasks 表 (status: queued)
    Service-->>Chat: { id, status: "queued" }

    Worker->>Service: tick() 检测到 queued task
    Worker->>Worker: 获取 SQL lease
    Worker->>TaskExec: execute(owner, task, context)
    TaskExec->>TaskExec: 组装 system prompt + 记忆 + evidence
    TaskExec->>Loop: start(messages, tools, systemPrompt)

    loop Agent Loop (maxSteps = 16)
        Loop->>Provider: chat(...)
        Provider-->>Loop: stream

        alt tool call: set_plan / read_workspace / search_web
            Loop->>TaskExec: execute tool
            TaskExec->>Worker: checkpoint(state update)
            Worker->>Service: persist to PGlite
            Loop->>Loop: 继续循环
        else tool call: prepare_email / prepare_event / github_prepare_*
            Loop->>TaskExec: execute prepare tool
            TaskExec->>Actions: propose(owner, task, proposal)
            Actions->>Service: persist action (status: awaiting_review)
            TaskExec-->>Worker: checkpoint(status: waiting_approval)
            Note over Worker: 释放 lease，等待审批

            User->>Actions: decide(actionId, "approve")
            Actions->>Actions: execute proposal
            Worker->>Worker: tick() 检测到 waiting_approval task
            Worker->>TaskExec: resume execution
        else tool call: ask_user
            TaskExec-->>Worker: checkpoint(status: waiting_input)
            Note over Worker: 释放 lease，等待用户输入

            User->>Service: answer(question, answer)
            Worker->>TaskExec: resume with answer
        else tool call: finish_task
            TaskExec->>Service: finish(task, summary)
            TaskExec-->>Worker: checkpoint(status: succeeded)
        end
    end

    Worker->>Service: publishOutcome(task) → 通知
```

### 3.3 模型 Provider 路由流

```mermaid
flowchart TD
    A[MODEL env var: 'openai/gpt-5'] --> B{ModelRouter.parse}
    B --> C[provider='openai', model='gpt-5']
    C --> D{Provider Registry}
    D -->|openai| E[OpenAIProvider]
    D -->|anthropic| F[AnthropicProvider]
    D -->|google/gemini| G[GoogleProvider]
    D -->|grok/xai| H[GrokProvider]

    E --> I{OPENAI_CHAT_COMPLETIONS?}
    I -->|true| J[OpenAI Chat Completions API]
    I -->|false| K[OpenAI Responses API]

    F --> L[Anthropic Messages API]
    G --> M[Google Generative AI API]
    H --> N[xAI Grok API - OpenAI-compatible]

    J --> O[StreamParser: SSE → ModelEvent]
    K --> O
    L --> P[StreamParser: SSE → ModelEvent]
    M --> Q[StreamParser: JSONL → ModelEvent]
    N --> R[StreamParser: SSE → ModelEvent]

    O --> S[统一 ModelEvent 流]
    P --> S
    Q --> S
    R --> S

    S --> T[AgentLoop 消费]
```

---

## 4. 接口约定

### 4.1 SSE 流式协议（AG-UI 兼容）

保留 AG-UI 事件类型，确保前端 SSE 解析无需修改：

```
POST /api/copilotkit
Content-Type: application/json

{
  "threadId": "uuid",
  "runId": "uuid",
  "messages": [
    { "id": "...", "role": "user", "content": "帮我查看 GitHub PR" }
  ],
  "tools": [],
  "state": {},
  "context": [],
  "forwardedProps": {}
}
```

响应：`text/event-stream` (SSE)

```
event: RUN_STARTED
data: {"type":"RUN_STARTED","threadId":"...","runId":"..."}

event: TEXT_MESSAGE_START
data: {"type":"TEXT_MESSAGE_START","messageId":"...","role":"assistant"}

event: TEXT_MESSAGE_CONTENT
data: {"type":"TEXT_MESSAGE_CONTENT","messageId":"...","delta":"好的"}

event: TEXT_MESSAGE_END
data: {"type":"TEXT_MESSAGE_END","messageId":"..."}

event: TOOL_CALL_START
data: {"type":"TOOL_CALL_START","toolCallId":"...","toolCallName":"github_list_prs","parentMessageId":"..."}

event: TOOL_CALL_ARGS
data: {"type":"TOOL_CALL_ARGS","toolCallId":"...","delta":"{\"repo\":\"..."}

event: TOOL_CALL_END
data: {"type":"TOOL_CALL_END","toolCallId":"..."}

event: TOOL_CALL_RESULT
data: {"type":"TOOL_CALL_RESULT","toolCallId":"...","messageId":"...","role":"tool","content":"[...]"}

event: RUN_FINISHED
data: {"type":"RUN_FINISHED","threadId":"...","runId":"..."}

event: RUN_ERROR
data: {"type":"RUN_ERROR","message":"error description"}
```

### 4.2 内部 API：Agent 注册接口

```typescript
// orchestrator/registry.ts

interface AgentInstance {
  readonly agentId: string;
  run(input: RunAgentInput): Observable<BaseEvent>;
  clone?(): AgentInstance;
}

interface AgentRegistry {
  register(agent: AgentInstance): void;
  resolve(agentId: string): AgentInstance | undefined;
}
```

### 4.3 内部 API：Thread Manager 接口

```typescript
// orchestrator/thread-manager.ts

interface ThreadManager {
  /** 获取或创建线程 */
  getOrCreate(owner: string, threadId: string, agentId: string): Promise<ThreadRecord>;

  /** 追加消息到线程 */
  appendMessage(owner: string, threadId: string, message: Message): Promise<void>;

  /** 获取线程完整消息历史 */
  getMessages(owner: string, threadId: string): Promise<Message[]>;

  /** 列出用户的所有线程 */
  listThreads(owner: string): Promise<ThreadSummary[]>;

  /** 重命名/归档线程 */
  updateThread(owner: string, threadId: string, patch: Partial<ThreadRecord>): Promise<void>;
}

interface ThreadRecord {
  threadId: string;
  agentId: string;
  title?: string;
  status: "active" | "archived";
  createdAt: string;
  updatedAt: string;
}
```

### 4.4 内部 API：Model Router

```typescript
// provider/router.ts

interface ModelRouter {
  /** 解析 'provider/model' 字符串，返回 Provider 实例 */
  resolve(spec: string): ModelProvider;

  /** 列出所有可用的 provider 前缀 */
  availableProviders(): string[];
}

// 使用示例
const router = new ModelRouter({
  openai: (modelId) => new OpenAIProvider(modelId, { baseURL, apiKey, maxRetries }),
  anthropic: (modelId) => new AnthropicProvider(modelId, { baseURL, apiKey, maxRetries }),
  google: (modelId) => new GoogleProvider(modelId, { baseURL, apiKey, maxRetries }),
  grok: (modelId) => new GrokProvider(modelId, { apiKey, maxRetries }),
  xai: (modelId) => new GrokProvider(modelId, { apiKey, maxRetries }), // alias
});
```

### 4.5 配置扩展

在现有 `Config` 类型基础上，新增 xAI Grok 相关 env key：

```bash
# 已有
MODEL=openai/gpt-5
OPENAI_API_KEY=sk-...
OPENAI_BASE_URL=https://api.openai.com/v1
ANTHROPIC_API_KEY=sk-ant-...
GOOGLE_API_KEY=...

# 新增
GROK_API_KEY=xai-...
# MODEL 示例: grok/grok-3, xai/grok-3, openai/gpt-5, anthropic/claude-sonnet-4.5, google/gemini-2.5-pro
```

Config 类型新增字段：

```typescript
interface Config {
  // ... 现有字段全部保留
  grokApiKey?: string;  // 新增
}
```

---

## 5. 技术选型

### 5.1 选型决策表

| 决策点 | 选型 | 原因 | 替代方案及不选原因 |
|--------|------|------|-------------------|
| **HTTP 框架** | Hono（保留） | 现有投资，轻量高性能，中间件生态完善 | Express/Fastify：切换成本高，无实际收益 |
| **流式协议** | AG-UI events over SSE（保留协议，自建实现） | 前端已深度集成 AG-UI 事件类型；SSE 简单可靠，单向流场景最优 | WebSocket：双向通信对 chat 场景过度设计；NDJSON/JSONL：需修改前端解析 |
| **Agent Loop** | 自建 while 循环 `provider/agent-loop.ts`（~150 行） | KISS 原则；逻辑简单（while shouldContinue → call model → exec tools → repeat）；可控性强 | LangChain AgentExecutor：过度抽象，引入大量依赖；Vercel AI SDK：和 @tanstack/ai-* 同质问题 |
| **模型 Provider 集成** | 各 Provider 官方 SDK 直连 | 零中间层，最小延迟，API 兼容性最佳 | Vercel AI SDK：又一个中间层；LangChain：过重；继续用 TanStack AI：实验性包且已有维护风险 |
| **OpenAI 实现** | `openai` npm 官方 SDK（Responses API + Chat Completions fallback） | 官方维护，类型完整，自动重试，支持 streaming | 手写 fetch：需自行处理重试、流解析、错误码 |
| **Anthropic 实现** | `@anthropic-ai/sdk` 官方 SDK | 同上 | 同上 |
| **Google 实现** | `@google/genai` 官方 SDK | 同上 | 同上 |
| **Grok 实现** | 复用 OpenAI SDK（Grok API 是 OpenAI-compatible） | 零额外依赖，仅指向 `https://api.x.ai/v1` | 手写 fetch：不必要 |
| **依赖注入** | 保持现有 constructor DI 模式 | 一致性；无运行时 DI 框架开销；TypeScript 类型安全 | tsyringe/Inversify：引入不必要的复杂度和装饰器 |
| **数据库** | PGlite（保留） | 嵌入式 PG，零运维，现有 schema 完全复用 | SQLite：需迁移 schema；外部 PG：增加部署复杂度 |
| **测试框架** | Node.js 原生 test runner（保留） | 现有 639 个测试通过，无需迁移 | Vitest/Jest：迁移成本高，无实际收益 |
| **TypeScript** | 严格模式（保留） | 现有 tsconfig 通过，类型安全 | - |

### 5.2 新增依赖

| 包 | 版本 | 用途 | 大小影响 |
|----|------|------|----------|
| `openai` | ^5.x | OpenAI/Grok API 直连 | ~800KB |
| `@anthropic-ai/sdk` | ^0.x | Anthropic API 直连 | ~600KB |
| `@google/genai` | ^1.x | Google Gemini API 直连 | ~400KB |
| **移除** | | | |
| `@copilotkit/runtime` | - | 移除 | ~2MB |
| `@tanstack/ai-openai` | - | 移除 | ~200KB |
| `@tanstack/ai-anthropic` | - | 移除 | ~150KB |
| `@tanstack/ai-gemini` | - | 移除 | ~150KB |
| `@tanstack/ai` | - | 移除 | ~300KB |

**净效果：减少约 400KB 依赖体积，减少 3 个实验性依赖，增加 3 个官方 SDK。**

### 5.3 关键设计决策 ADR

#### ADR-001：自建 Agent Loop 而非使用 LangChain / Vercel AI SDK

**背景：** OpenMuse 需要 tool calling loop（模型回复 → 解析 tool call → 执行 → 反馈模型 → 循环）。

**选项：**

| 选项 | 优点 | 缺点 |
|------|------|------|
| A: 自建 while 循环 | 极简，完全可控，零依赖，~150 行 | 需自行实现，无社区最佳实践参考 |
| B: LangChain AgentExecutor | 社区活跃，模式丰富 | 抽象层过厚，回调地狱，包体积大（>5MB），与 Hono/Observable 范式冲突 |
| C: Vercel AI SDK | TypeScript 原生，流式支持好 | 与 @tanstack/ai-* 同质（又一个中间层），API 不稳定 |

**决策：** 选 A。tool calling loop 本质上就是 `while shouldContinue: callModel → runTools → repeat`，不需要框架。自建循环与现有 observable 模式 / AG-UI 事件流天然契合。

#### ADR-002：保留 AG-UI 事件协议

**背景：** 前端（React Native）深度依赖 AG-UI 事件类型（TEXT_MESSAGE_CONTENT, TOOL_CALL_* 等）来渲染聊天 UI。

**选项：**

| 选项 | 优点 | 缺点 |
|------|------|------|
| A: 保留 AG-UI 协议 | 前端零改动，SSE 解析逻辑不变 | 协议受限于 AG-UI 设计 |
| B: 自创协议 | 完全自由设计 | 前端需全部重写 SSE 解析，工作量大，与 P1 阶段前端改造重叠 |

**决策：** 选 A。AG-UI 事件类型设计合理，涵盖了 chat agent 所需的所有事件语义。自创协议无实际收益，且 P1 阶段前端去 CopilotKit 化时仍需稳定的事件契约。

#### ADR-003：自定义 ModelProvider 接口而非使用 AI SDK 标准

**背景：** 不同 LLM Provider 的 API 接口差异大（tool calling 格式、streaming 格式、system prompt 位置）。

**选项：**

| 选项 | 优点 | 缺点 |
|------|------|------|
| A: 自定义 `ModelProvider` 接口 | 精确匹配需求，无冗余 | 需自行实现各 Provider 适配 |
| B: OpenAI 作为标准协议 | 生态兼容性好 | Anthropic tool calling 差异大，force-fit 导致信息丢失 |

**决策：** 选 A。接口设计中 `ModelEvent` 直接映射到 AG-UI 事件类型，减少转换层。各 Provider 实现约 150-200 行/个，总代码量可控。

---

## 6. 风险与约束

### 6.1 技术风险

| 风险 | 概率 | 影响 | 缓解措施 |
|------|------|------|----------|
| **官方 SDK API 变更** | 低 | 中 | 锁定 SDK 主版本；Provider 适配层隔离变更；CI 中有 typecheck |
| **Grok API 不稳定** | 中 | 中 | Grok 使用 OpenAI-compatible 协议，fallback 到 OpenAI Provider 实现；独立 env key 配置 |
| **AG-UI 协议演进** | 低 | 低 | 事件类型向上兼容；新增事件类型不影响现有解析 |
| **流式解析兼容性** | 中 | 中 | 各 Provider 的 SSE/JSONL 格式有细微差异，stream.ts 统一处理；全量集成测试覆盖 |
| **Agent Loop 无限循环** | 低 | 高 | maxSteps 硬限制（chat: 6, task: 16）；5 分钟超时；AbortController 取消 |
| **上下文超限** | 中 | 中 | context.ts 实现 token 估算 + 消息裁剪；记忆选择有字符预算 |
| **回归风险（Task Engine 等复用层**） | 低 | 高 | 复用层不修改代码；全量 639 个测试保持通过；新模块独立测试 |

### 6.2 迁移约束

| 约束 | 说明 |
|------|------|
| **Thread 数据兼容** | 新 `thread-manager.ts` 需兼容现有 PGlite 中 `conversations` 和 `threads` 表的 schema。local 模式下 thread 的 message 存储格式不变 |
| **API 路径兼容** | `/api/copilotkit/*` 路径保留；`/api/agent/*`、`/api/workspace` 等复用路径不变 |
| **前端不修改** | P0 阶段前端代码不修改；SSE 事件格式与 AG-UI 完全兼容 |
| **环境变量兼容** | 现有 `MODEL`、`OPENAI_API_KEY`、`ANTHROPIC_API_KEY`、`GOOGLE_API_KEY` 全部保留；新增 `GROK_API_KEY` |
| **agent-settings.json 兼容** | 现有 `agentBackend`、`model`、`openaiApiKey` 字段保留；新增 `grokApiKey` |
| **测试保持通过** | 复用模块的 639 个测试继续通过；新增 Provider 层和 Agent Loop 的独立测试 |

### 6.3 后续依赖

| 依赖项 | 负责阶段 | 说明 |
|--------|----------|------|
| 前端去 CopilotKit 化 | P1 | `@copilotkit/react-native` hooks 替换为自有状态管理；AG-UI 事件类型保持一致，降低对接成本 |
| 多模态支持 | P1 | ModelProvider 接口已预留 `supportsVision` capability；message content 已支持 `ContentPart[]` |
| 记忆向量化 | P1 | `prompt.ts` 的记忆注入接口可扩展为向量检索；当前 IDF 词法匹配继续工作 |
| 多用户 Auth | P2 | Orchestrator 已通过 `owner` 参数隔离；Auth 层不变 |
| 可观测性 | P3 | Agent Loop 预留 event hook 点；Provider 层可注入 logging middleware |

---

## 附录 A：文件变更清单

### 新增文件

| 文件 | 预计行数 | 说明 |
|------|----------|------|
| `apps/server/src/orchestrator/index.ts` | ~50 | Orchestrator 主入口，组装 SSE handler + registry + thread manager |
| `apps/server/src/orchestrator/handler.ts` | ~120 | SSE handler：Hono 中间件，管理 SSE 连接，路由到 Agent |
| `apps/server/src/orchestrator/registry.ts` | ~40 | Agent 注册表：Map<agentId, AgentInstance> |
| `apps/server/src/orchestrator/thread-manager.ts` | ~150 | Thread 管理：基于 PGlite 的对话持久化 |
| `apps/server/src/orchestrator/events.ts` | ~80 | AG-UI 事件构造辅助函数 |
| `apps/server/src/provider/types.ts` | ~80 | ModelProvider 接口定义 |
| `apps/server/src/provider/router.ts` | ~80 | 模型路由：解析 "provider/model" → Provider 实例 |
| `apps/server/src/provider/openai.ts` | ~200 | OpenAI Provider：Responses API + Chat Completions fallback |
| `apps/server/src/provider/anthropic.ts` | ~180 | Anthropic Provider |
| `apps/server/src/provider/google.ts` | ~160 | Google Gemini Provider |
| `apps/server/src/provider/grok.ts` | ~80 | Grok Provider（复用 OpenAI SDK） |
| `apps/server/src/provider/stream.ts` | ~120 | 流式解析：SSE/JSONL → ModelEvent |
| `apps/server/src/engine/agent-loop.ts` | ~180 | 自建 Agent Loop |
| `apps/server/src/engine/prompt.ts` | ~120 | System Prompt 管理 |
| `apps/server/src/engine/context.ts` | ~100 | 上下文窗口管理 |
| **总计新增** | **~1740 行** | |

### 重写文件

| 文件 | 原行数 | 新行数 | 说明 |
|------|--------|--------|------|
| `apps/server/src/agent.ts` | 94 | ~80 | `makeRuntime()` → 使用 Orchestrator |
| `apps/server/src/engine/conversation.ts` | 861 | ~400 | 去 CopilotKit 依赖，tool 定义独立 |
| `apps/server/src/engine/model.ts` | 749 | ~300 | 去 TanStack AI 依赖 |
| `apps/server/src/app.ts` | 453 | ~440 | 替换 CopilotKit 相关 import |
| `apps/server/src/config.ts` | 356 | ~370 | 新增 grokApiKey 配置 |

### 删除文件

| 文件 | 说明 |
|------|------|
| `apps/server/src/engine/tanstack-agent.ts` | BuiltInAgent + TanStack AI 桥接，全部替换 |
| `apps/server/src/threads.ts` | CopilotKit thread hooks，替换为 thread-manager.ts |
| `apps/server/src/threads-runner.ts` | CopilotKit DurableThreadRunner，替换为 thread-manager.ts |
| `apps/server/src/threads-context.ts` | CopilotKit AsyncLocalStorage context，合并到 handler.ts |
| `packages/backends/` | OpenBot 适配器，已禁用，直接删除 |

### 不修改文件

所有不在以上清单中的文件原样保留，包括但不限于：

- `apps/server/src/engine/worker.ts`（任务引擎）
- `apps/server/src/engine/service.ts`（AgentService）
- `apps/server/src/actions.ts`（Action 系统）
- `apps/server/src/db.ts`（数据访问层）
- `apps/server/src/auth.ts`（认证）
- `apps/server/src/files.ts`（文件管理）
- `apps/server/src/browser.ts`（浏览器服务）
- `apps/server/src/computer.ts`（沙箱服务）
- `apps/server/src/mcp.ts`（MCP 管理）
- `apps/server/src/search.ts`（搜索）
- `apps/server/src/routines.ts`（例行任务调度）
- `apps/server/src/rate-limit.ts`（限流）
- `apps/server/src/github-auth.ts`、`github-executor.ts`
- `apps/server/src/google-auth.ts`
- `apps/server/src/computer-tools.ts`、`computer-routes.ts`
- `apps/server/src/workspace.ts`
- `apps/server/src/log.ts`、`errors.ts`
- `packages/domain/src/*`（所有类型定义）
- `packages/integrations/src/*`（所有适配器）
- `apps/worker/src/*`（浏览器 Worker）
- `apps/computer/*`（Docker 沙箱）
- `apps/desktop/*`（Electron 壳）
- `apps/mobile/*`（前端 UI — P0 阶段不修改）
- `tests/*`（全量 639 测试保持通过）

---

## 附录 B：环境变量对照表

| 旧变量 | 新变量 | 变更说明 |
|--------|--------|----------|
| `MODEL` | `MODEL`（保留） | 新增 `grok/<model>` 和 `xai/<model>` provider 前缀 |
| `AGENT_BACKEND` | `AGENT_BACKEND`（保留） | `model` / `sample` / `agui` 三种模式不变 |
| `OPENAI_API_KEY` | `OPENAI_API_KEY`（保留） | - |
| `OPENAI_BASE_URL` | `OPENAI_BASE_URL`（保留） | - |
| `OPENAI_CHAT_COMPLETIONS` | `OPENAI_CHAT_COMPLETIONS`（保留） | 保留 OpenAI-compatible 网关兼容 |
| `ANTHROPIC_API_KEY` | `ANTHROPIC_API_KEY`（保留） | - |
| `ANTHROPIC_BASE_URL` | `ANTHROPIC_BASE_URL`（保留） | - |
| `GOOGLE_API_KEY` | `GOOGLE_API_KEY`（保留） | - |
| `GOOGLE_GENERATIVE_AI_BASE_URL` | `GOOGLE_GENERATIVE_AI_BASE_URL`（保留） | - |
| - | `GROK_API_KEY` | 🆕 新增 |
| `CPK_INTELLIGENCE_API_KEY` | `THREADS_BACKEND=local`（默认） | 去除 CopilotKit Intelligence 依赖，local 模式成为默认 |
| `THREADS_BACKEND` | `THREADS_BACKEND`（保留） | `local` 值保留，`intelligence` 值废弃并在启动时告警 |

---

## 附录 C：Model Provider 功能矩阵

| 功能 | OpenAI | Anthropic | Google Gemini | Grok (xAI) |
|------|--------|-----------|---------------|-------------|
| 流式响应 | ✅ SSE | ✅ SSE | ✅ JSONL | ✅ SSE |
| Tool Calling | ✅ 原生 | ✅ 原生 | ✅ 原生 | ✅ OpenAI-compatible |
| System Prompt | ✅ | ✅ | ✅ (systemInstruction) | ✅ |
| 多模态输入 | ✅ | ✅ | ✅ | ⚠ 有限 |
| 上下文窗口 | 128K | 200K | 1M+ | 128K |
| 官方 SDK | `openai` ^5.x | `@anthropic-ai/sdk` ^0.x | `@google/genai` ^1.x | 复用 `openai` SDK |
| API 兼容 | Responses API + Chat Completions | Messages API | generateContent | Chat Completions (OpenAI-compatible) |
| 重试策略 | SDK 内置 408/409/429/5xx | SDK 内置 5xx | SDK 内置 408/429/500-504 | SDK 内置 |