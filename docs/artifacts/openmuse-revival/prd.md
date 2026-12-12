# OpenMuse 复活 PRD：对标 Grok Bot 的 MVP

**文档信息**

| 项 | 值 |
|----|----|
| 版本 | v1.0 |
| 日期 | 2026-12-01 |
| 主责角色 | product-manager |
| 输入依据 | [current-state-assessment.md](current-state-assessment.md)（2026-12-01，§2 功能盘点、§4 资产判断、§5 能力差距矩阵） |
| 关联工作项 | Pm item 3 交付物 |
| 下一跳 | tech-lead（intake/plan）、architect（编排层重写与流式协议裁决） |

---

## 结论先行

> MVP = **一个真实可用的个人 AI Agent**：自有对话引擎（脱离 CopilotKit）+ 多 Provider 模型切换 + 增强的工具调用与审批 + 语义化记忆 + 去 CopilotKit 化的四端前端。语音、多用户、多模态、RAG 明确放入后续版本。按评估报告工作量口径，MVP 估算 **6–8 周（2–3 人全栈）**；评估报告中"3–4 个月"对应的是含多模态/RAG/多用户的 Grok Bot 全量对标，不在本次 MVP 口径内。

---

## 1. 背景

### 1.1 业务问题

OpenMuse（原 `CopilotKit/openfuse`）技术上健康——typecheck 通过、server build 通过、639 个测试全绿、dev server 正常启动——但产品上"不可用"：

- 默认 `AGENT_BACKEND=sample`，Agent 输出预制虚构回复，不接任何真实 LLM；
- 上游已于 2026 年 9 月归档（"no longer maintained"，合并入 CopilotKit 商业产品 OpenBot），不再有 bug 修复与安全更新；
- 核心能力绑定 CopilotKit 私有 SDK（`@copilotkit/runtime`）与实验性包（`@tanstack/ai-*`），存在商业与维护风险。

同时，仓库内已沉淀一批生产级资产（任务引擎、审批流、Google/GitHub/PDF 集成、浏览器/终端沙箱、四端前端），全部沉没在"假 Agent"模式下。

### 1.2 触发原因

老板决定复活 OpenMuse，目标对标 Grok Bot 能力，并已拍板三项决策：

1. **先快速复活**（配真实模型 Key 跑通真实对话），再迭代；
2. **重写 Agent 编排层**，脱离 CopilotKit；
3. **模型多 Provider 可切换**。

### 1.3 当前约束

- 上游归档，无外部维护；本仓库为 fork 后的自有资产，全部演进责任自担。
- 复用/适配/重写分层以评估报告 §4.3 为既定输入：`packages/domain`、`packages/integrations`、任务引擎、审批流、配置系统直接复用；`app.ts` 与前端 UI 保留结构做适配；`agent.ts`、`engine/conversation.ts`、`engine/model.ts` 重写。
- 现有系统为单 owner 设计（非多租户），MVP 不改变该假设。
- Gmail/Calendar 适配器仅经 HTTP fixture mock 验证，未经真实 Google 账号端到端验收（存量风险，见 §5）。
- README 标称 Node 24 LTS，实测 Node 22 通过，长期兼容无保证。

## 2. 目标与成功标准

### 2.1 业务目标

- 把沉没的生产级资产重新激活为一个**真实可对话、可干活**的个人 AI Agent；
- 摆脱 CopilotKit 商业绑定，编排层自有化，模型层不被单一 Provider 锁定；
- 以 MVP 验证"对标 Grok Bot"的核心路径，为后续多模态/多用户/RAG 版本打底。

### 2.2 用户价值

- 用户用自然语言提出目标，Agent 真实理解并规划执行，不再是 sample 假数据；
- 浏览器、终端、PDF、邮件、日历、GitHub 等工具在对话中可用、可审批、可回链；
- Agent 记住用户偏好并在后续对话中主动使用；
- 四端（iOS/Android/Web/Desktop）体验不因底层重写而退化。

### 2.3 可量化成功指标

| # | 指标 | 验收口径 |
|---|------|----------|
| M1 | 真实对话 | 配置真实 Key + `AGENT_BACKEND=model` 后，smoke 用例集（≥10 条，覆盖多轮引用、工具调用、中断恢复）100% 通过 |
| M2 | 依赖移除 | `apps/server` 与 `apps/mobile` 的 package.json 中 `@copilotkit/*`、`@tanstack/ai-*` 依赖为 0；`pnpm typecheck`、`pnpm build:server`、`pnpm test` 全绿，测试数不降级（≥639，新增另计） |
| M3 | 工具调用 | 6 类内置工具（浏览器/终端/PDF/Gmail/Calendar/GitHub）各 ≥1 条端到端用例通过；写入类工具 100% 经过审批流 |
| M4 | 记忆系统 | 语义检索注入准确率人工抽检 ≥8/10（抽检集由 QA 定义）；现有记忆护栏（pending ≤20、候选 ≤5、接受/遗忘）回归通过 |
| M5 | 前端回归 | 评估报告 §2.2 中 Chat 与 Rich Threads 功能清单逐项回归通过；四端 smoke 通过 |
| M6 | 性能基线 | 流式首 token 延迟 P50 ≤ 3s（本地 dev、常用模型；作为基线记录，非硬门槛） |

## 3. 用户故事

### Epic 1 — 真实对话引擎（P0，对应老板决策 1、2）

- **US-1.1** 作为用户，我可以用自然语言与 Agent 进行多轮对话并得到流式回复。
  - 验收：配置真实模型 Key 后，同一 thread 内 ≥5 轮对话上下文引用正确；回复以流式呈现；Send/Stop 可中断生成。
- **US-1.2** 作为用户，我的对话持久化，中断后可继续。
  - 验收：重启 server 后，本地模式（PGlite）下历史 thread 可回放、可继续对话。
- **US-1.3** 作为维护者，对话策略与 system prompt 自有化、可审计。
  - 验收：server 源码不再 import `@copilotkit/*` 与 `@tanstack/ai-*`；system prompt、tool 定义、tool calling loop 在仓库内可读可改。

### Epic 2 — 多 Provider 模型切换（P0，对应老板决策 3）

- **US-2.1** 作为部署者，我可以通过配置在 OpenAI / Anthropic / Gemini 之间切换模型。
  - 验收：仅修改配置（env / agent-settings.json）即可切换，不改代码；切换后对话 smoke 通过；Key 缺失或无效时给出可读错误，不崩溃、不静默回退 sample。
- **US-2.2** 作为开发者，我可以保留 sample 模式用于离线开发与测试。
  - 验收：`AGENT_BACKEND=sample` 路径保留，现有依赖 sample 的测试套件继续通过。

### Epic 3 — 工具调用增强（P0 基础可用 + P1 策略增强）

- **US-3.1** 作为用户，Agent 能在对话中调用浏览器、终端、PDF、Gmail、Calendar、GitHub 工具完成任务。
  - 验收：每类工具至少 1 条端到端用例通过（对话发起 → 工具执行 → 结果回链到任务/会话）；工具结果以富卡片呈现。
- **US-3.2** 作为用户，写入类操作必须经过我审批。
  - 验收：工具注册表集中定义（名称/描述/参数 schema/风险等级）；写入类工具默认走"操作提案 → 审查 → 批准/拒绝 → 执行"，沿用 actions.ts 的 hash/version 绑定与幂等 key。
- **US-3.3** 作为用户，我配置的 MCP 工具在新编排层继续可用。
  - 验收：agent-settings.json 中的 MCP server 正常注册调用；无效条目启动时告警（现状能力保留）。

### Epic 4 — 记忆系统增强（P1）

- **US-4.1** 作为用户，Agent 自动记住我的偏好和事实，并在后续对话中主动使用。
  - 验收：现有"自动提取候选 → 用户审核 → 进入 prompt"链路回归通过；新增语义检索：与当前话题相关的历史记忆被自动注入，且注入来源可观测（UI 或日志可查）。
- **US-4.2** 作为用户，我可以管理记忆。
  - 验收：接受/遗忘/编辑入口保留；pending ≤20、每轮候选 ≤5 的护栏保留；长期记忆压缩策略有配置项与说明文档。

### Epic 5 — 前端去 CopilotKit 化（P1）

- **US-5.1** 作为用户，聊天体验不因底层重写而退化。
  - 验收：`@copilotkit/react-native` 从 `apps/mobile` 移除；Send/Stop 一体按钮、跟进队列、草稿保留、thread 列表/重命名/归档/回放、富工具结果回链逐项回归通过；iOS/Android/Web/Desktop 四端 smoke 通过。
- **US-5.2** 作为维护者，前端消费自有流式协议。
  - 验收：前端不再依赖 CopilotKit SDK；流式协议（自有 SSE 或自实现 AG-UI 事件模型）有协议文档，前后端按契约联调。

## 4. 范围

### In Scope（MVP）

1. 真实对话引擎：自有 Agent 编排层（重写 `agent.ts`、`engine/conversation.ts`、`engine/model.ts`），system prompt + 多轮上下文管理 + tool calling loop；
2. 多 Provider 模型切换（OpenAI / Anthropic / Gemini），配置驱动；
3. 工具调用增强：6 类内置工具打通 + 工具注册表 + 写入审批门控 + MCP 保留；
4. 记忆系统增强：语义检索注入 + 现有管理护栏保留；语义检索以 IDF 为基线，pgvector 为增强；
5. 前端去 CopilotKit 化：hooks 替换为自有状态管理 + 自有流式协议；
6. 回归保障：639 测试全绿为底线，新增能力配新测试。

### Out of Scope（后续版本，本次明确不做）

- 语音输入/输出（P3）
- 多用户认证与数据隔离（P2，但架构设计不得堵死该扩展，见风险 R6）
- 多模态（图片理解/生成）（评估报告列 P1，按老板决策移至后续版本）
- RAG 知识库（文档索引/向量库/混合检索）
- 新第三方集成（Slack/Notion/Drive 等）
- 设备推送通知、可观测性体系（日志/Metrics/Tracing/告警）、安全加固（审计日志/PII）
- OpenBot 适配器（直接删除）
- 真实 Google 账号端到端验收（建议列为 MVP 后第一批，见 Q3）

## 5. 风险与依赖

### 5.1 风险

| # | 风险 | 等级 | 缓解 |
|---|------|------|------|
| R1 | CopilotKit 解耦复杂度被低估：runtime、前端 hooks、AG-UI 事件协议三层耦合 | 高 | 架构阶段先裁决流式协议归属（Q1），前端按协议编程而非按 SDK 编程；重写期间以 639 测试为安全网 |
| R2 | 重写过程中既有测试被削弱或绕过 | 中 | 测试数不降级写入 M2；CI 门槛（lint/typecheck/test/build）不放松 |
| R3 | 记忆语义检索在 PGlite 上的向量能力（pgvector 可用性）未验证 | 中 | IDF 基线已锁定，pgvector spike 在 Epic 4 第一周执行，失败降级关键词检索 |
| R4 | 真实模型的调用成本与速率限制 | 中 | 多 Provider 切换即缓解；sample 模式保留用于开发/测试 |
| R5 | 存量实验性依赖（`@tanstack/ai-*` pinned）与归档仓库的安全更新缺失 | 中 | MVP 移除该两组依赖本身即去风险；Biome/CI 保持依赖审计习惯 |
| R6 | 单 owner 假设贯穿现有设计（auth、rate limit、存储），后续多用户扩展成本 | 低 | 架构契约中预留 user 维度，不在 MVP 实现 |
| R7 | Gmail/Calendar 仅 mock 验收，真实账号行为未知 | 中 | 列入待确认 Q3；MVP 内该两工具的 e2e 用例允许继续基于 fixture，但须在测试计划中显式标注 |

### 5.2 依赖

| # | 依赖 | 提供方/裁决方 |
|---|------|----------------|
| D1 | 真实 LLM API Key（OpenAI / Anthropic / Gemini 至少各一） | 老板/部署者，MVP 开工前到位 |
| D2 | 流式协议归属与编排层重写方案 | architect（下一跳） |
| D3 | 评估报告 §4.3 复用/适配/重写分层结论 | 已锁定（本 PRD 输入） |
| D4 | Docker（Linux Computer）、Chromium（Browser Worker）等外部服务 | 沿用现状，MVP 不改动 |

### 5.3 待确认项（2026-12-01 已全部裁决关闭）

完整裁决依据见 [delivery-plan.md §5](delivery-plan.md)。

| # | 问题 | 裁决结论 | 状态 |
|---|------|----------|------|
| Q1 | 流式协议：自有 SSE 协议，还是自实现 AG-UI 兼容事件模型？ | 采纳架构 ADR-002：保留 AG-UI 事件模型语义、服务端自建实现、P0 前端零改动 | 已关闭（2026-12-01 Pm 裁决） |
| Q2 | 记忆向量存储：PGlite 内 pgvector，还是外置向量库？ | 分阶段：US-4.1 以现有 IDF 词法匹配为 MVP 基线；pgvector spike 列入 Epic 4 第一周，失败降级关键词检索并记录，不阻塞 MVP | 已关闭（2026-12-01 Pm 裁决） |
| Q3 | 真实 Google 账号端到端验收是否纳入 MVP？ | 不纳入 MVP，列为 MVP 后第一批 | 已关闭（2026-12-01 Pm 裁决） |
| Q4 | 桌面端（Electron）是否作为 MVP 交付出口，还是仅 dev 运行可用？ | MVP 保 dev 模式可用（四端 smoke 含 dev 模式 Electron）；DMG 打包放收口阶段视资源定 | 已关闭（2026-12-01 Pm 裁决） |

---

## 附：估算口径说明

评估报告 §5.2 的"3–4 个月、2–3 人"对应 Grok Bot 全量对标（含多模态、RAG、多用户、语音）。本 PRD 的 MVP 仅取其中：P0 模型接入（3–4 周）、P0 对话引擎（2–3 周，与模型接入部分并行）、P1 前端去 CopilotKit（3–4 周，可并行）、P1 记忆增强（2–3 周，依赖模型接入、可与对话引擎并行）。2–3 人全栈配置下关键路径约 **6–8 周**，含联调与回归缓冲。详细排期由 project-manager 在 Delivery Plan 阶段细化。
