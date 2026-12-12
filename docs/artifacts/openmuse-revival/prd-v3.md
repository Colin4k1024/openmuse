# OpenMuse v3 PRD 增量：RAG 知识库（第一版）

**文档信息**

| 项 | 值 |
|----|----|
| 版本 | v3.0 |
| 日期 | 2026-12-09 |
| 主责角色 | product-manager |
| 决策来源 | 老板 2026-12-09 拍板：启动 v3 RAG 知识库；知识来源 = 文档上传先行（PDF/MD/TXT），网页抓取与 Gmail 等集成列入后续迭代 |
| 输入依据 | [arch-design-v3.md](arch-design-v3.md)（Architect，2026-12-09，含 Embedding spike 实测与质量验收口径） |
| 上游基线 | [prd-v2.md](prd-v2.md)（v2 已定稿并落地） |
| 下一跳 | project-manager（Delivery Plan）、qa-engineer（Test Plan） |
| 状态 | 已定稿（2026-12-09：§4 范围按老板拍板先行定稿、本次未改一字；其余章节按 arch-design-v3.md 补齐） |

---

## 结论先行

> v3 = **RAG 知识库第一版**：用户上传 PDF/MD/TXT 文档建库，Agent 在对话中基于文档作答并强制 `[source: kb:库名/文档]` 引用，答不了就明说。架构盘点显示 **80% 底层能力已就绪**（pgvector + embedding 层 W4 已落地、文件基础设施、v2 owner 隔离），核心新增为文档解析分块管道、混合检索（向量 0.7 + IDF 重排 0.3）、知识库管理 API 与召回质量 harness。Embedding 复用现有 DashScope key（`qwen3.7-text-embedding-flash`，1024 维，spike 实测可用），**无需新增 API key**。估算约 **1,620 行 / 2 周**。质量门槛：`tests/kb-recall-eval.ts` 10 例真实链路 ≥8/10。

---

## 1. 背景

### 1.1 业务问题

v1（复活 MVP）与 v2（多模态 + 多用户方案 A）落地后，对标 Grok Bot 剩余的旗舰差距是**知识库能力**：用户无法让自己的文档进入对话。现有记忆系统只承载 Agent 从对话提取的短偏好/事实（<500 字符），不支持用户主动上传的长文档知识；v1 的 Web Search 是实时搜索，不等于私有知识库。

### 1.2 触发原因

老板 2026-12-09 指示启动 v3 RAG 知识库，并拍板知识来源范围：**文档上传先行（PDF/MD/TXT），网页抓取与 Gmail 等集成打通列入后续迭代**。

### 1.3 当前约束

- §4 范围章节已按老板拍板先行定稿，本 PRD 不再改动。
- 技术决策以 arch-design-v3.md §6 为锁定输入：DashScope embedding 零填充 1024→1536（不改表结构）、递归分块（1000 字符 + 200 overlap）、混合检索（0.7/0.3，minScore 0.3）、同步索引（定位单篇 <50 页，>100 页预留后台索引升级路径）、`doc_vectors` 独立于 `memory_vectors`。
- 文档内的表格与图像内容本期不覆盖（arch §6 已定）；扫描件 PDF（无文本层）无法解析，必须返回可读错误而非静默索引空内容。
- 规模边界延续 v2 口径：单实例 PGlite、<10 用户。
- Embedding 供应链已经 spike 实测：DashScope `qwen3.7-text-embedding-flash`（1024 维，OpenAI 兼容端点）复用现有 `OPENAI_API_KEY` + `OPENAI_BASE_URL`，无需新增 key。

## 2. 目标与成功标准

### 2.1 业务目标

- 补齐对标 Grok Bot 的知识库能力第一版，让用户的私有文档成为 Agent 的对话依据；
- 建立可重复的检索质量验收机制（harness 门禁），知识库能力不靠主观观感放行；
- 知识来源架构可扩展：文档上传链路跑通后，网页抓取与第三方集成在后续版本叠加。

### 2.2 用户价值

- 用户上传 PDF/MD/TXT 文档后，可以直接对话提问，Agent 基于文档内容作答；
- 每条基于知识库的回答都带 `[source: kb:库名/文档]` 引用，来源可溯源、可核对；
- 文档答不了的问题，Agent 明说而非编造——可信是知识库的第一产品属性。

### 2.3 可量化成功指标

| # | 指标 | 验收口径 |
|---|------|----------|
| M1 | 测试不降级 | v1/v2 既有测试全绿；v3 新增集成测试（parser/chunker/retriever/KB API，~12 用例）全部通过；typecheck/build 零错误 |
| M2 | 检索质量门禁 | `tests/kb-recall-eval.ts` 10 个案例（精确匹配/同义改写/跨 chunk/中英跨语言/hard negative）：真实 DashScope embedding 跑 **≥8/10** 为验收门槛；stub 跑用于开发期快速迭代（跨语言用例允许 stub 失败，arch §5.1 已标注） |
| M3 | 真实链路端到端 | 复用现有 DashScope key：上传 PDF/MD/TXT → 解析分块 → 索引完成 → 对话提问 → 回答基于文档且带 `[source: kb:库名/文档]` 引用 |
| M4 | 知识库管理与隔离 | 7 个核心管理端点可用（知识库 CRUD 5 + 文档上传 1 + 检索 1；文档列表/详情/删除为子资源路由，见 arch §4.1）；跨用户知识库互不可见（owner 隔离）；删除知识库/文档后 chunks 与向量级联清理 |
| M5 | Embedding 供应链 | 不新增 API key；`EMBEDDING_MODEL` 可配置；未配置时按 OPENAI/GOOGLE key 自动检测；都无 key 时降级 stub（仅 dev，生产部署检查须拦截） |
| M6 | 不捏造 | hard negative 用例所有 chunk score < minScore（0.3）；prompt 层"文档答不了就明说"有用例锁定 |

## 3. 用户故事

### Epic 1 — 知识库管理（文档上传链路）

- **US-1.1** 作为用户，我可以创建并管理自己的知识库。
  - 验收：创建/列表/详情/删除/重建索引可用；知识库元数据可见（文档数、chunk 数、总大小、embedding 模型、时间戳）。
- **US-1.2** 作为用户，我可以上传 PDF/MD/TXT 文档进知识库，并看到处理进展与失败原因。
  - 验收：上传后状态流转可见（uploading → parsing → chunking → indexing → indexed / error）；失败时 `errorMessage` 可读（含扫描件无文本层场景）；索引完成后文档可被检索。
- **US-1.3** 作为用户，删除是干净彻底的。
  - 验收：删除文档 → 其 chunks 与向量级联删除；删除知识库 → 全部文档、chunks、向量级联删除；文件系统目录（`DATA_DIR/kb/{kbId}/{docId}`）同步清理。
- **US-1.4** 作为用户，我的知识库与他人隔离。
  - 验收：跨用户列表/详情/检索均不可见（owner 隔离，复用 v2 方案 A）；文档内容访问走签名 URL 并校验 owner。

### Epic 2 — 检索增强对话

- **US-2.1** 作为用户，Agent 基于我的知识库作答，且回答带来源引用。
  - 验收：命中知识库的回答带 `[source: kb:库名/文档]` 引用格式；引用可定位到具体文档；检索结果注入受 context 预算约束（RAG 预算 = 50% context budget，arch §3.6）。
- **US-2.2** 作为用户，Agent 可以主动检索知识库。
  - 验收：`search_knowledge_base` 工具可用（kb_name 精确匹配 + query + top_k）；库名不存在时返回可读错误。
- **US-2.3** 作为用户，知识库答不了的问题，Agent 明确告知而非编造。
  - 验收：prompt 层注入"documents do not answer → say so"指令；hard negative 用例（如问无关常识）所有 chunk score < 0.3 不注入，Agent 回答不伪引来源。
- **US-2.4** 作为用户，语义与精确匹配都好用。
  - 验收：混合检索（向量 0.7 + IDF 关键词 0.3）对同义改写问题能召回（语义侧），对专有名词/代码标识符精确命中（关键词侧）；M2 harness 用例覆盖两类场景。

### Epic 3 — 检索质量与供应链保障

- **US-3.1** 作为部署者，embedding 开箱即用且不新增钥匙。
  - 验收：默认复用现有 `OPENAI_API_KEY` + `OPENAI_BASE_URL` 驱动 DashScope `qwen3.7-text-embedding-flash`；`EMBEDDING_MODEL` 可切换（OpenAI/Gemini 备选）；无 key 时 stub 模式仅限 dev，生产启动有显式告警。
- **US-3.2** 作为维护者，检索质量有可持续的门禁。
  - 验收：`tests/kb-recall-eval.ts` 进入测试套件，输出格式化报告（pass/fail + rank + score、Recall@3、MRR、hard negative precision）；真实与 stub 双跑模式均有文档说明。

## 4. 范围

### In Scope（RAG 第一版）

知识来源仅限**用户主动上传的文档**，链路完整覆盖：

1. 文档上传：支持 PDF / Markdown / TXT 三种格式；
2. 文档解析与索引：上传文档进入知识库，可被检索；
3. 检索增强对话：对话中 Agent 可基于已上传文档作答；
4. 来源可溯源：回答可引用/定位到具体上传文档。

### Out of Scope（第一版明确不做，列入后续迭代）

- **网页抓取**作为知识来源（URL 抓取、页面订阅入库）——后续版本；
- **Gmail 等第三方集成打通**作为知识来源（邮件、日历、GitHub 等内容入库）——后续版本；
- 说明：v1 已有的 Web Search 实时搜索不属于 RAG 知识库范畴，行为不受本版本影响。

## 5. 风险与依赖

### 5.1 风险

| # | 风险 | 等级 | 缓解 |
|---|------|------|------|
| R1 | 检索质量不达标（分块参数、混合权重需调优） | 高 | M2 harness 门禁（10 例 ≥8/10）先行；stub 快速迭代 + 真实 DashScope 验收；`KB_CHUNK_SIZE`/`KB_CHUNK_OVERLAP`/`KB_SEARCH_TOP_K`/`KB_SEARCH_MIN_SCORE` 全部配置化 |
| R2 | Agent 脱离文档编造答案（幻觉） | 高 | prompt 层强制"答不了就明说" + 引用格式强制 + hard negative 用例锁定（M6） |
| R3 | 扫描件 PDF 无文本层，解析为空 | 中 | 解析结果为空时返回可读错误、文档状态置 error；OCR 支持列入后续版本 |
| R4 | 维度零填充（1024→1536）影响检索精度 | 低 | 设计已论证余弦距离不受零填充影响（arch §2.3）；M2 真实链路门禁兜底 |
| R5 | 同步索引阻塞大文件上传体验 | 中 | 定位单篇 <50 页；>100 页预留后台索引升级路径（arch §6）；超限文件给可读提示 |
| R6 | 知识库数据膨胀加剧 PGlite 单实例压力 | 中 | 规模边界延续 v2（<10 用户）；`doc_vectors` 建 ivfflat 索引；迁移 PostgreSQL 路径沿用 v2 已记录方案 |
| R7 | stub 模式误入生产导致"假检索" | 中 | stub 标注"不可生产"；部署/启动检查拦截无 key 的生产配置（M5） |

### 5.2 依赖

| # | 依赖 | 提供方/状态 |
|---|------|------------|
| D1 | Embedding API key | 无需新增——复用现有 DashScope key（spike 已实测可用，arch §2） |
| D2 | arch-design-v3.md 全部设计决策（分块/混合检索/表设计/管理 API/质量口径） | 已锁定（本 PRD 输入） |
| D3 | v1/v2 已落地基线：pgvector + embedding 层（W4）、文件基础设施、v2 owner 隔离 | 已完成 |
| D4 | 老板 12-09 拍板：启动 v3 + 知识来源范围 | 已完成 |

### 5.3 待确认项

无。知识来源范围已由老板 2026-12-09 拍板（§4 定稿）；技术决策已由 arch-design-v3.md §6 锁定；检索参数默认值上线后按真实反馈调优，属配置项不构成待确认项。

---

## 附：估算口径说明

按 arch-design-v3.md §7 既定估算：合计约 **1,620 行新增/修改、约 14 个工作日（2 周）**，单一主线推进（与 v2 双 Epic 并行不同）。构成：embedding 层升级 0.5d、文档解析分块 2.5d、向量存储与索引管道 2.5d、混合检索 1.5d、知识库管理与 API 2.5d、prompt 注入与检索工具 1d、前端最小可用（知识库列表/创建 + 上传入口）1d、eval harness 1.5d、配置与集成测试 1.5d。详细排期由 project-manager 在 Delivery Plan 阶段细化。
