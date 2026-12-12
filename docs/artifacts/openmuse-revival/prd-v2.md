# OpenMuse v2 PRD 增量：多模态 + 多用户轻量共享

**文档信息**

| 项 | 值 |
|----|----|
| 版本 | v2.0 |
| 日期 | 2026-12-05 |
| 主责角色 | product-manager |
| 决策来源 | [arch-design-v2.md](arch-design-v2.md)（Architect，2026-12-04 设计、12-05 更新）+ 老板 2026-12-05 两项拍板 |
| 上游基线 | [prd.md](prd.md)（v1 MVP，已落地：execute-log.md、launch-acceptance.md） |
| 下一跳 | project-manager（Delivery Plan）、qa-engineer（Test Plan） |
| 状态 | 已定稿（2026-12-06，§5.3 全部裁决关闭） |

---

## 结论先行

> v2 = 两个相互独立、可并行的 Epic：**多模态（图片理解 + 图片生成）** 与 **多用户（方案 A 轻量共享）**。老板 2026-12-05 已拍板：多模态理解与生成一起上；多用户走方案 A（每用户 access key + owner 数据隔离），方案 B 完整账号体系明确列为 v2.0 不实施的后续演进。按架构设计工作量口径，两个 Epic 合计约 **3–4 周（2–3 人全栈，并行）**。成功指标口径延续 v1：全量测试不降级、真实链路验证、文档齐备。

---

## 1. 背景

### 1.1 业务问题

v1 MVP 已完成"复活"：真实对话引擎（自有编排层、脱离 CopilotKit）、多 Provider 模型切换、工具调用与审批、记忆系统、四端前端均已落地并通过上线验收。但对标 Grok Bot 仍差两块用户可感知的能力：

- **多模态缺失**：用户无法发图问答、无法让 Agent 生成图片。代码层面 vision 类型已预留（`ContentPart`、`supportsVision`），但存在三处断层：Provider 消息格式化丢弃 `image_url`、Agent Loop 强制 string 化消息、Tool 结果无 image 事件类型。
- **多用户缺失**：当前为单 owner 设计，auth 层硬编码 `"local-user"`，家人或小团队无法共享一个实例。Store 层已天然支持 owner 隔离（`records` 表 PK 为 `(owner, kind, id)`），缺的是用户创建与管理入口。

### 1.2 触发原因

老板 2026-12-05 拍板两项决策：

1. **多模态：图片理解 + 图片生成一起上**——理解走"文本模型 + 视觉模型双路由"（`VISION_MODEL` 可选，含图消息自动切换）；生成走 DashScope 通义万相原生异步 API（不复用 OpenAI 兼容对话接口），Agent 侧统一 `generate_image` 工具。
2. **多用户：方案 A 轻量共享先行**——每用户 access key 映射 owner ID，Store 层按 owner 隔离，新增 admin API 管理用户/key，单实例部署；方案 B 完整账号体系为后续演进。

### 1.3 当前约束

- 以 arch-design-v2.md 为既定设计输入，本 PRD 不重开已裁决的技术选型。
- 多用户定位个人/小团队（2–10 人）共享单实例：PGlite 在 <10 用户下承载力足够；>50 用户需迁移 PostgreSQL（本期只记录迁移路径，不实施）。
- 资源模型为单实例共享：模型/browser/computer 资源所有用户共用，本期不设 per-user 配额。
- v1 的质量底线延续：全量测试不降级、`pnpm typecheck`/`build`/`test` 全绿。

## 2. 目标与成功标准

### 2.1 业务目标

- 多模态能力补齐到对标 Grok Bot 的图片理解与图片生成基线；
- 一个 OpenMuse 实例可安全地服务 2–10 人小团队，数据互不泄露；
- 两个 Epic 解耦交付，任何一方延期不阻塞另一方。

### 2.2 用户价值

- 用户可以在对话里直接发图提问（截图、照片、文档图片），Agent 看图回答；
- 用户可以让 Agent 生成图片并在对话中直接看到结果；
- 管理员可以把实例分享给家人/同事，每人一把 key，各看各的数据，无需注册流程。

### 2.3 可量化成功指标

| # | 指标 | 验收口径 |
|---|------|----------|
| M1 | 测试不降级 | v1 既有测试全绿；v2 新增集成测试（多模态 ~10 条、图片生成 ~8 条、多用户隔离用例）全部通过；typecheck/build 零错误 |
| M2 | 图片理解真实链路 | 真实视觉模型 key 下，端到端"选图→压缩→预览→发送→Agent 正确描述图片内容"通过；含图消息自动路由 `VISION_MODEL` |
| M3 | 图片生成真实链路 | 真实 DashScope key 下，对话中触发出图（`generate_image` 工具 → 异步轮询完成 → 图片渲染进对话）端到端通过；未配置 `IMAGE_GEN_MODEL` 或 `IMAGE_GEN_ENABLED=false` 时工具返回可读提示、不崩溃 |
| M4 | 多用户隔离 | 两个用户互不可见对方 threads/tasks/files/images/memories；签名 URL 跨用户访问被拒；非 admin 调用管理 API 被拒 |
| M5 | 向后兼容 | `MULTI_USER` 未开启时，行为与 v1 单用户模式一致（回归全绿） |
| M6 | 规模边界成文 | PRD/文档明确 <10 用户 PGlite 安全、>50 迁移 PostgreSQL 的口径与迁移路径（只记录、不实施） |

## 3. 用户故事

### Epic 1 — 多模态（图片理解 + 图片生成）

- **US-1.1** 作为用户，我可以在对话中发送图片并得到 Agent 的理解与回答。
  - 验收：聊天输入支持系统图片选择器 → 客户端自动压缩（≤2048px、JPEG 80%）→ 输入框缩略图预览 → 发送；消息以 `ContentPart[]`（text + image_url）透传，不再被 string 化丢弃；含图消息自动路由到 `VISION_MODEL` 指定的视觉模型，回复正确描述图片内容；消息历史正确渲染图片。
- **US-1.2** 作为用户，未配置视觉模型时我能得到可读反馈。
  - 验收：含图消息且未配置 `VISION_MODEL` 时，严禁静默丢图——明确提示"当前未配置视觉模型，图片未发送"（2026-12-06 Pm 裁决；行为在测试中有用例锁定）。
- **US-1.3** 作为用户，我上传的图片安全存储、受访问控制。
  - 验收：图片存于 `DATA_DIR/images/`（UUID 文件名，MIME 存 DB）；单张上限默认 10MB（`IMAGE_MAX_SIZE_MB` 可配）；仅接受 PNG/JPEG/WebP/GIF；访问走签名 URL（复用 auth 签名机制）；thread 删除时关联图片级联清理。
- **US-1.4** 作为用户，我可以让 Agent 根据文字描述生成图片。
  - 验收：对话中触发 `generate_image` 工具（参数：prompt/size/negativePrompt）；DashScope 走原生异步 API（提交任务 → 轮询 ≤60s → 取结果），超时返回可读错误；生成图片经 ImageService 存储并渲染进对话，且与 thread 绑定、级联清理。
- **US-1.5** 作为部署者，图片生成 Provider 可配置、可降级。
  - 验收：`IMAGE_GEN_MODEL=dashscope/wanx2.1-t2i-turbo` 或 `openai/dall-e-3` 即切换；未配置时工具返回"not configured"类可读错误；DashScope 复用 `OPENAI_API_KEY` 时可用 `VISION_API_KEY`/`VISION_BASE_URL` 覆盖；配置层提供 `IMAGE_GEN_ENABLED` 开关用于成本控制，关闭时 `generate_image` 返回可读提示（2026-12-06 Pm 裁决）。
- **US-1.6** 作为维护者，多模态不破坏纯文本链路。
  - 验收：无图消息路由文本模型，行为与 v1 一致；模型 capability 按模型判定（如 `deepseek-v4-pro` `supportsVision=false`）；OpenAI/Anthropic/Google/Grok 四 Provider 的 vision 协议映射各有用例覆盖。

### Epic 2 — 多用户（方案 A 轻量共享）

- **US-2.1** 作为管理员，我可以通过 admin API 创建、列出、吊销、轮换用户 key。
  - 验收：`ADMIN_KEY` 初始化 admin 身份；`POST /api/admin/users` 创建用户并仅在创建时返回一次明文 key（服务端只存 hash）；`GET` 列表、`DELETE` 吊销（status → disabled）、`POST /:id/rotate` 轮换可用；非 admin 调用管理 API 返回 403。
- **US-2.2** 作为普通用户，我用自己的 access key 使用实例，数据与他人完全隔离。
  - 验收：登录后 session owner 为我的 user ID（不再是硬编码 `local-user`）；threads、tasks、files、images、memories、goals、routines 均按 owner 隔离，互不可见；签名 URL 绑定 owner，跨用户访问被拒；共享同一实例的模型/browser/computer 资源。
- **US-2.3** 作为部署者，多用户模式向后兼容、默认可关。
  - 验收：`MULTI_USER` 缺省/false 时系统行为与 v1 单用户一致，既有测试全绿；开启后首次启动自动创建初始 admin user；session token 维持 24h 过期。
- **US-2.4** 作为维护者，规模边界与演进路径清晰可查。
  - 验收：文档明确 <10 用户 PGlite 安全、>50 用户迁移 PostgreSQL；迁移路径（`DATABASE_URL` + dump/导入三步）记录但不实施；`UserRecord` 结构为方案 B 的真子集，不留技术债。

## 4. 范围

### In Scope（v2）

1. 图片理解：四 Provider vision 协议映射、双模型路由（`VISION_MODEL`）、Agent Loop `ContentPart[]` 透传、capability 按模型判定；
2. 图片上传与存储：`POST /api/images/upload`、`GET /api/images/:id`、签名 URL、10MB/格式限制、thread 级联清理；
3. 图片生成：`generate_image` 工具、DashScope 原生异步 API 实现（含轮询与超时）、OpenAI DALL-E 同步实现、`IMAGE_GEN_MODEL` 路由、`IMAGE_GEN_ENABLED` 成本控制开关；
4. 前端图片链路：选择 → 压缩 → 预览 → 发送 → 渲染（含生成图）；
5. 多用户方案 A：UserRecord、auth 多 key 改造、admin 管理 API（创建/列表/吊销/轮换）、`MULTI_USER`/`ADMIN_KEY` 配置、管理面板页面（仅 admin 可见）、初始 admin 自动创建；
6. 两个 Epic 的新增测试与全量回归。

### Out of Scope（本期明确不做）

- 方案 B 完整账号体系：注册/登录/密码重置/邮箱验证/配额管理/使用统计/审计日志（后续演进，设计已留档于 arch-design-v2.md §9）；
- PostgreSQL 迁移实施（只记录路径与触发条件）；
- per-user 资源配额（单实例共享资源，本期不设硬配额）；
- 语音、视频/音频多模态、RAG 知识库、新第三方集成（延续 v1 的后续版本口径）；
- 多实例/高可用部署。

## 5. 风险与依赖

### 5.1 风险

| # | 风险 | 等级 | 缓解 |
|---|------|------|------|
| R1 | DashScope 异步出图延迟影响 chat 体验（wanx2.1-t2i-turbo 通常 10–20s） | 中 | 工具内轮询 ≤60s + 超时返回可读错误；task agent 场景在 SQL lease 心跳下安全（设计已确认） |
| R2 | 视觉模型（如 qwen-vl-max）tool calling 与推理质量弱于文本主模型 | 中 | 双路由设计已规避：视觉模型只产出图片描述，后续 turn 回到文本模型；capability 按模型判定 |
| R3 | access key 泄露导致他人数据暴露 | 中 | key 仅存 sha256 hash、仅创建时返回一次明文；支持轮换与立即吊销；session 24h 过期 |
| R4 | PGlite 单写者与 TaskWorker 全量扫描随用户增长的性能瓶颈 | 中 | 定位锁死 <10 用户；>50 迁移 PostgreSQL 路径已成文（M6）；不在本期扩容 |
| R5 | 单实例资源竞争（共享 CPU/内存/模型 key，无配额） | 低 | 小团队定位接受该约束；配额系统留方案 B |
| R6 | 真实验收依赖外部服务（DashScope key 权限、视觉模型 endpoint 可用性） | 中 | 开工前确认 key 与权限到位（D1/D2）；离线场景用 mock 用例保底，真实链路用例单独标记 |
| R7 | 前端四端图片选择器/压缩库兼容性差异 | 低 | 四端 smoke 纳入回归；压缩参数统一（2048px/JPEG 80%） |
| R8 | `deepseek-v4-pro` 的 vision 支持未证实（arch-design-v2 附录 C 按不支持处理） | 低 | 按不支持实现；若证实支持，仅需改 `knownVisionModels` 配置 |

### 5.2 依赖

| # | 依赖 | 提供方/裁决方 |
|---|------|----------------|
| D1 | 真实 DashScope API Key（含 wanx 系列图片生成权限） | 老板/部署者，Epic 1 验收前到位 |
| D2 | 可达的视觉模型 endpoint（`VISION_MODEL` 指向，如 qwen-vl-max） | 老板/部署者 |
| D3 | v1 已落地基线（自有编排层、Provider 层、四端前端） | 已完成（execute-log.md、launch-acceptance.md） |
| D4 | arch-design-v2.md 全部设计决策（双路由、Provider 接口扩展、方案 A、文件变更清单） | 已锁定（本 PRD 输入） |

### 5.3 待确认项（2026-12-06 已全部裁决关闭）

| # | 问题 | 裁决结论 | 状态 |
|---|------|----------|------|
| Q1 | 含图消息但未配置 `VISION_MODEL` 时的产品行为 | 采纳建议：给可读提示，明确告知"当前未配置视觉模型，图片未发送"，严禁静默丢图；已写入 US-1.2 验收标准 | 已关闭（2026-12-06 Pm 裁决） |
| Q2 | `generate_image` 是否纳入 v1 的写入类工具审批流 | 采纳建议：不纳入审批流（不触碰外部账户、单图成本低）；补充：配置层提供 `IMAGE_GEN_ENABLED` 开关便于成本控制，已写入 US-1.5 验收标准与 §4 范围 | 已关闭（2026-12-06 Pm 裁决） |

---

## 附：估算口径说明

按 arch-design-v2.md 既定估算：多模态约 1,900 行新增/修改、~16 个工作日（2–3 周，其中图片生成增量 ~670 行 / ~7.5 天已含在内）；多用户方案 A 约 630 行、~6 个工作日（~1 周）。两个 Epic 无耦合依赖，2–3 人全栈并行时合计约 **3–4 周**（含联调与全量回归）。详细排期由 project-manager 在 Delivery Plan 阶段细化。
