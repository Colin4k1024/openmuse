# OpenMuse 现状评估报告

**评估日期：** 2026-12-01  
**代码仓：** `/Users/jiafan/Desktop/poc/openmuse`（原仓库 `CopilotKit/openfuse`）  
**评估类型：** 纯调查，未修改任何代码或配置  

---

## 结论先行

> **根因一句话：OpenMuse 不是技术上"不可用"——typecheck 通过、server build 通过、639 个全量测试 100% 通过、dev server 正常启动；它的"不可用"是产品层面的：官方已于 2026 年 9 月将其合并入 OpenBot（CopilotKit 的商业产品），此仓库标记为 "no longer maintained"，默认运行在 sample 模式（虚构数据），需配置 LLM API Key 才有真实 AI 能力，且缺乏持续维护和安全更新。**

---

## 1. 技术栈盘点

### 1.1 运行时与基础

| 层级 | 技术 | 版本/说明 |
|------|------|-----------|
| **运行时** | Node.js | ≥22 LTS（要求 Node 24 LTS，但 Node 22 实测通过） |
| **包管理** | pnpm | 11.19.0，monorepo workspace（3 个子项目） |
| **语言** | TypeScript | ~5.9.2，严格模式 |
| **代码质量** | Biome | ^2.4.0（格式化 + lint） |
| **测试框架** | Node.js 原生 test runner | `tsx --test`，639 个测试用例 |

### 1.2 后端

| 组件 | 技术 | 用途 |
|------|------|------|
| **HTTP 框架** | Hono ^4.11.4 | 轻量 API 服务器 |
| **Agent 框架** | CopilotKit Runtime 1.70.1 | Agent 编排、流式响应、Thread 管理 |
| **Agent 协议** | AG-UI (@ag-ui/client 0.0.59, @ag-ui/core 0.0.59) | Agent-UI 事件流协议 |
| **AI 模型接入** | @tanstack/ai-openai 0.23.2, @tanstack/ai-anthropic 0.18.13, @tanstack/ai-gemini 0.32.1 | 多 Provider 模型桥接 |
| **MCP 协议** | @modelcontextprotocol/sdk ^1.30.0 | MCP 工具服务器接入 |
| **数据库** | PGlite（@electric-sql/pglite ^0.3.14）+ pg ^8.16.3 | 嵌入式 PostgreSQL |
| **浏览器自动化** | Playwright（apps/worker） | 独立 Chromium worker 服务 |
| **Docker** | 自建镜像（apps/computer） | Linux 终端沙箱 |
| **PDF 处理** | pdf-lib ^1.17.1 + pdfjs-dist ^6.5.438 | PDF 解析/生成/填表 |
| **交互式 UI** | @typesafe-ai/sdk 0.6.0 | Jev 生成式 UI（可选） |

### 1.3 前端

| 组件 | 技术 | 用途 |
|------|------|------|
| **框架** | Expo ~54.0.0 + React Native 0.81.5 + React 19.1.0 | 跨平台 UI |
| **Agent UI** | @copilotkit/react-native 1.70.1 | CopilotKit headless chat hooks |
| **Markdown** | markdown-it 14.1.0 + react-native-markdown-renderer 4.1.1 | 富文本渲染 |
| **图标** | lucide-react-native ^0.468.0 | UI 图标 |
| **PDF 查看** | react-native-pdf ^7.0.3, react-native-blob-util ^0.22.2 | 原生 PDF 渲染 |
| **WebView** | react-native-webview 13.15.0 | 浏览器控制台内嵌 |
| **Web 导出** | react-native-web ^0.21.0 + react-dom 19.1.0 | Web 平台兼容 |
| **桌面** | Electron（apps/desktop/main.cjs） | macOS 桌面壳 |

### 1.4 基础设施

| 组件 | 路径 | 用途 |
|------|------|------|
| **Docker Compose** | infra/compose.yaml | 浏览器 Worker + API 容器化部署 |
| **Render Blueprint** | render.yaml | 一键部署（API + Web + Browser 三服务） |
| **桌面打包** | build/dmg/ | macOS DMG 构建脚本 |
| **CI/CD** | .github/workflows/ | GitHub Actions（lint/typecheck/test/build/browser/computer） |

### 1.5 代码规模

```
apps/server/src/       ~45 个源文件    (API、Agent 引擎、任务调度)
apps/mobile/src/       ~50 个源文件    (聊天界面、PDF 阅读、浏览器控制台)
apps/worker/src/       ~8 个源文件     (Playwright Chromium worker)
apps/desktop/          ~3 个源文件     (Electron 主进程)
apps/computer/         ~3 个源文件     (Docker 沙箱)
packages/domain/       ~5 个源文件     (共享类型定义)
packages/integrations/ ~4 个源文件     (Google、GitHub、PDF、Vault 适配器)
packages/backends/     ~1 个源文件     (OpenBot 适配器，已禁用)
tests/                 ~70 个测试文件  (639 个测试用例)
─────────────────────────────────────
总计约 27,000 行应用代码
```

---

## 2. 功能盘点

### 2.1 设计目标（从 README/ROADMAP/代码推断）

OpenMuse 定位为**个人 AI Agent 应用**，核心理念：

- 用户提出结果目标 → Agent 规划工作 → 展示计划 → 用户审查操作 → 返回结果
- 持久化工作（后台运行，中断可恢复，租约防丢）
- 富交互结果（内嵌浏览器预览、PDF 卡片、邮件、图表、表单）

架构图（来自 README）：

```
Client[Expo / React Native / Web]
    → API[Hono + CopilotKit runtime]
    → Tasks[Durable task worker]
    → Store[(PGlite or PostgreSQL)]
    → Google[Gmail / Calendar adapters]
    → Browser[Chromium worker]
    → Computer[Optional Docker Linux computer]
```

### 2.2 已实现功能详细清单

#### Chat 对话 ✅ 完整
- CopilotKit AG-UI 流式对话
- Send/Stop 一体输入按钮
- 可见的跟进队列
- 保留草稿（导航不丢失）
- 委托任务入口

#### Delegated Tasks（委托任务）✅ 完整
- 持久化任务引擎（PGlite 存储）
- SQL 租约（lease）防多 worker 并发和进程崩溃丢任务
- 暂停/恢复/取消/重试 全生命周期控制
- 审批流：操作提案 → 用户审查 → 批准/拒绝 → 执行
- 步骤计划展示，进度跟踪
- 任务详情页（关联文件、浏览器会话、事件时间线）
- 通知（任务完成/失败/等待输入/等待审批）

#### Agent Computer — 浏览器 ✅ 完整
- Playwright Chromium worker（独立进程，Token 认证）
- 持久化浏览器 profile（跨会话保留登录态）
- 页面读取（提取文本内容）
- 页面截图（PNG）
- **Take Control**：用户可接管浏览器会话，实时交互
- PDF 下载导入
- 短链接签名 URL（防越权访问）

#### Linux Computer — 终端 + 文件 ✅ 完整
- Docker 非 root 容器
- bash / Python / Node / git 命令
- 30 秒命令超时，输出截断
- 命令执行回执（stdout/stderr/exit code 持久化保存）
- 持久化 `/workspace` 卷
- 文件编辑器（文本编辑）
- PDF 导入/导出
- 智能引号修正（pasted smart quotes → straight quotes）
- 停止/重启恢复

#### PDF 工作流 ✅ 完整
- 邮件附件 → PDF 导入 → 字段识别（AcroForms）
- 用户填写表单值 → 生成新 PDF（原文件不变）
- 审查 → 准备回复邮件 → 审批 → 发送
- 原生 PDF 查看器（iOS/Android/Web）
- 分页、缩放

#### Gmail / Calendar ✅ 适配器完整（未经真实账号验收）
- Google OAuth 2.0 认证
- 完整邮件线程（MIME 解析）
- 草稿保存/发送（CRLF 格式）
- 附件处理
- 日历事件 CRUD（含 ETag 乐观锁）
- 时区/DST 处理
- 重复事件识别（不支持编辑）
- **注意：所有 Google 测试使用 HTTP fixture mock，未用真实 Google 账号验收**

#### GitHub 集成 ✅ 完整
- gh-cli 模式（使用服务器上的 `gh auth login` 会话）
- PAT 模式（加密存储 fine-grained PAT）
- 仓库白名单（GITHUB_ALLOWED_REPOS）
- 读取 PR（标题、状态、draft、分支）
- 读取 Issue（标题、标签）
- CI Checks 状态
- 可选写入操作（创建 PR、评论等）
- GitHub Enterprise 支持（自定义 API host）

#### Ideas（智能建议）✅ 完整
- 基于邮件内容的自动建议（检测表单/约会邮件）
- 基于目标（无 milestone 的目标提示制定计划）
- 来源证据展示
- 接受/编辑提示/驳回
- 去重（已发送邮件不回建议，已完成任务不重复）
- 自动刷新（每 15 分钟）

#### Goals & Tracking（目标追踪）✅ 完整
- 目标和里程碑管理
- 定期页面监控（三种条件类型）：
  - `change`：页面内容变化（智能忽略相对时间变化如 "3 minutes ago"）
  - `contains`：页面包含指定文本
  - `price`：USD 价格低于阈值
- 变更去重告警
- 失败指数退避（最多 5 次后暂停）
- 自动暂停/恢复

#### Finance（财务跟踪）✅ 完整
- CSV 交易导入
- 自动分类汇总（收入/支出/结余）
- 美分精度
- 交互式消费追踪 artifact

#### Routines（例行任务）✅ 完整
- 每日/每周定时自然语言任务
- 幂等执行（基于 routine id + scheduled instant 的确定性 task id）
- 重启后自动恢复调度
- 错过窗口逐个补跑（不合并）

#### Digest（GitHub 每日摘要）✅ 完整
- 每日定时汇总指定仓库
- PR 列表（含 draft 标记）、CI 失败检查、Issue 列表
- 日级去重（同一天只跑一次）
- 失败重试 + 暂停机制

#### Memories（记忆系统）✅ 完整
- Agent 自动提取记忆候选（对话中的偏好/事实）
- 文本去重
- 用户审核：接受（进入 prompt）/ 遗忘（删除）
- 上限保护（pending 最多 20 条，候选每次最多 5 条）

#### Notifications（通知系统）✅ 完整
- 应用内通知收件箱
- 已读/未读状态
- 点击跳转到关联任务
- 桌面端原生 macOS 通知（Electron Notification API）
- 启动时不重复通知既有内容

#### Rich Threads（对话持久化）✅ 完整
- 本地模式（PGlite 存储，无需外部 key）——满足隐私需求
- 云端模式（CopilotKit Intelligence）
- 主对话 + 侧面对话
- 重命名/归档/恢复/回放
- 富工具结果回链（任务、文档、浏览器会话）

#### Web Search ✅ 完整
- Parallel 免费无密钥搜索 MCP
- 返回来源 URL 和摘要
- 委托任务保存为 evidence
- 可禁用（WEB_SEARCH_ENABLED=false）

#### MCP 工具 ✅ 完整
- 用户通过 agent-settings.json 配置 MCP Server
- 支持自定义 headers（认证）
- 无效条目启动时告警
- 读取操作全局可用，写入操作单一用户门控

#### 桌面应用 ✅ 完整
- Electron 壳（macOS）
- 内嵌 API Server（子进程） + Web 静态服务
- Agent 模型设置 UI → 自动重启 API
- 崩溃自恢复（非正常退出 1.5s 后自动重启）
- 应用休眠防护（powerSaveBlocker）
- 单实例锁
- 退出时等待 API 子进程优雅关闭（SIGTERM → 8s 超时 → SIGKILL）

### 2.3 未完成/部分完成

| 功能 | 状态 | 说明 |
|------|------|------|
| iOS/Android 原生应用 | ⚠️ Bundle 导出通过，Android 未在真机/模拟器安装验证 | iOS 模拟器验证过 |
| Google 真实验收 | ❌ 仅 mock 测试 | 需真实 Google 账号端到端测试 |
| OpenBot 适配器 | ⚠️ 已禁用 | 协议契约测试通过，live bridge 未实现 |
| 语音输入/输出 | ❌ ROADMAP 计划 | 未开始 |
| 多模态（图片理解/生成） | ❌ ROADMAP 计划 | 未开始 |
| 多用户认证 | ❌ 单 owner 设计 | 非多租户 |
| 设备推送通知 | ❌ ROADMAP 计划 | 仅应用内通知 |
| 更多 Connector（银行/健康/社交） | ❌ ROADMAP 计划 | 仅 Google/GitHub |

---

## 3. "不可用"根因分析

### 3.1 构建与启动验证（全部通过）

```sh
# 测试环境
$ node --version
v22.22.2
$ pnpm --version
11.19.0

# TypeScript 类型检查
$ pnpm typecheck
✅ 通过（server + mobile + worker，零错误）

# Server 构建
$ pnpm build:server
✅ 通过（tsc -p tsconfig.build.json，零错误）

# 全量测试
$ pnpm test
✅ 639 pass, 0 fail, 0 skipped（耗时 53s）

# Dev Server 启动
$ pnpm dev
✅ OpenFuse sample API ready at http://localhost:8787
```

**技术层面完全可用。没有任何构建失败、运行时崩溃或测试失败。**

### 3.2 真正的"不可用"根因

1. **默认 sample 模式是"假 Agent"**
   - 默认 `.env.example` 配置 `AGENT_BACKEND=sample`
   - Agent 使用预制的虚构回复（`apps/server/src/demo/model.ts`），不会调用任何 LLM
   - 需手动配置 `AGENT_BACKEND=model` + `MODEL=openai/your-model` + Provider API Key 才有真实 AI 能力

2. **仓库已归档（最根本原因）**
   - README 开头声明 **"Status: no longer maintained"**
   - 项目已于 2026 年 9 月合并入 [OpenBot](https://github.com/CopilotKit/OpenBot)（CopilotKit 商业产品）
   - 不再有 bug 修复、安全更新、依赖升级
   - README 引导用户去 OpenBot 使用 OpenFuse skin

3. **依赖链风险**
   - 核心依赖 `@copilotkit/runtime` v1.70.1 是 CopilotKit 私有 SDK，随商业策略演进
   - `@tanstack/ai-*` 系列是实验性包，pinned 在 `minimumReleaseAgeExclude`
   - `@typesafe-ai/sdk` 依赖外部 TypeSafe 服务

4. **关键功能需外部服务配置**
   - Google OAuth → 需 Google Cloud 项目 + API 启用 + 同意屏幕
   - Browser Worker → 需单独启动 Playwright + Chromium
   - Linux Computer → 需 Docker 环境
   - Cloud Threads → 需 CopilotKit Intelligence API Key
   - E2B Desktop → 需 E2B API Key

5. **文档与实际偏差**
   - README 要求 Node 24 LTS，实测 Node 22 也通过（但未保证长期兼容）
   - CHANGELOG 最新版本为 0.1.0-alpha（2026-09-15），之后无更新

---

## 4. 资产判断

### 4.1 可复用模块（高价值，可直接迁移）

| 模块 | 路径 | 复用价值 | 理由 |
|------|------|----------|------|
| **任务引擎** | `apps/server/src/engine/worker.ts` | ⭐⭐⭐⭐⭐ | 持久化任务调度器，SQL lease 防丢，暂停/恢复/取消/重试，审批流集成，生产级质量 |
| **Agent Service** | `apps/server/src/engine/service.ts` | ⭐⭐⭐⭐⭐ | 完整的任务生命周期管理（~1656 行），监控/Digest/Routines 调度，通知/事件发布 |
| **Action/Review 系统** | `apps/server/src/actions.ts` | ⭐⭐⭐⭐ | 操作提案→审查→批准/拒绝→执行，hash/version 绑定防重放，幂等 key |
| **Google 适配器** | `packages/integrations/src/google.ts` | ⭐⭐⭐⭐ | 完整 Gmail/Calendar API 封装：OAuth、MIME、CRLF、ETag、时区/DST、重复事件 |
| **GitHub 适配器** | `packages/integrations/src/github.ts` | ⭐⭐⭐⭐ | gh-cli/PAT 双模式，PR/Issue/Checks API，企业版支持 |
| **浏览器 Worker** | `apps/worker/` | ⭐⭐⭐⭐ | Playwright Chromium 持久化 profile，页面读取/截图/交互，Token 认证 |
| **PDF 工作流** | `apps/server/src/files.ts` + `packages/integrations/src/pdf.ts` | ⭐⭐⭐⭐ | 导入/字段提取/填表（AcroForms）/生成，签名 URL |
| **Linux Computer** | `apps/server/src/computer.ts` + `apps/computer/` | ⭐⭐⭐ | Docker 沙箱管理，命令执行/回执，文件持久化，Python 辅助脚本 |
| **金融分析** | `apps/server/src/engine/finance.ts` | ⭐⭐⭐ | CSV 解析，美分精度，分类汇总 |
| **页面 Diff** | `apps/server/src/engine/page-diff.ts` | ⭐⭐⭐ | 页面变更检测，智能忽略相对时间，变更描述 |
| **前端 UI 组件** | `apps/mobile/src/` | ⭐⭐⭐ | React Native 聊天 UI，PDF 阅读器，浏览器控制台，任务卡片（需去 CopilotKit 化） |
| **桌面壳** | `apps/desktop/` | ⭐⭐⭐ | Electron 封装，子进程管理，崩溃自恢复，原生通知 |
| **共享类型/校验** | `packages/domain/src/` | ⭐⭐⭐⭐⭐ | Zod schema + TS 类型，Agent/Computer/日期/Jev/API 契约 |
| **配置系统** | `apps/server/src/config.ts` | ⭐⭐⭐⭐ | 环境变量/env 文件/agent-settings.json 三层配置，provider 覆盖逻辑 |
| **认证系统** | `apps/server/src/auth.ts` | ⭐⭐⭐ | Session token + 签名 URL，角色分离 |
| **Rate Limiting** | `apps/server/src/rate-limit.ts` | ⭐⭐⭐ | 基于 socket address，X-Forwarded-For 可配置信任 |
| **搜索服务** | `apps/server/src/search.ts` + MCP 集成 | ⭐⭐⭐ | Parallel MCP 封装，可替换 provider |
| **Routines 调度** | `apps/server/src/routines.ts` | ⭐⭐⭐⭐ | cron 语义解析，时区验证，错过窗口逐个补跑 |

### 4.2 需重写的模块

| 模块 | 原因 | 重写难度 |
|------|------|----------|
| **Agent 模型调用层** | 深度绑定 `@tanstack/ai-*` 和 `@copilotkit/runtime` | 高 |
| **CopilotKit Runtime 整合** | `apps/server/src/agent.ts` 的 `makeRuntime()` 完全依赖 CopilotKit `CopilotRuntime` + `createCopilotHonoHandler` | 高 |
| **Conversation Agent** | `apps/server/src/engine/conversation.ts` 中的 tool 定义、system prompt、tool calling loop 与 CopilotKit `BuiltInAgent` 强耦合 | 中 |
| **前端 CopilotKit Hooks** | `apps/mobile/` 大量使用 `@copilotkit/react-native` headless hooks（`useCopilotChat`、`useThreads` 等） | 中 |
| **OpenBot 适配器** | `packages/backends/src/openbot.ts` 已禁用且不完整 | 低（直接删除） |
| **Jev 集成** | `apps/server/src/jev/` 依赖 TypeSafe 外部 API | 低（可选功能） |

### 4.3 复用策略建议

```
可复用层（迁移成本低）:
├── packages/domain/         → 直接复用（独立类型包，零依赖修改）
├── packages/integrations/   → 直接复用（Google/GitHub/PDF/Vault，接口干净）
├── apps/server/src/engine/worker.ts  → 直接复用（任务引擎，接口清晰）
├── apps/server/src/engine/service.ts → 大部分复用（去掉 TanStack AI 依赖的部分）
├── apps/server/src/actions.ts → 直接复用
├── apps/server/src/config.ts  → 直接复用
├── apps/server/src/db.ts      → 直接复用（PGlite wrapper）
├── apps/worker/               → 直接复用（独立服务）

需适配层（迁移成本中）:
├── apps/server/src/app.ts    → 保留路由/中间件结构，替换 Agent 层
├── apps/mobile/src/          → 保留组件 UI，替换 CopilotKit hooks 为自有状态管理

需重写层（迁移成本高）:
├── apps/server/src/agent.ts  → 替换 CopilotKit Runtime 为自有 Agent 编排
├── apps/server/src/engine/conversation.ts  → 重写 system prompt + tool loop
├── apps/server/src/engine/model.ts         → 去掉 TanStack AI，直接接 LLM API
```

---

## 5. 与 Grok Bot 级能力的初步差距

### 5.1 能力矩阵对比

| Grok Bot 能力 | OpenMuse 现状 | 差距评估 |
|---------------|---------------|----------|
| **对话引擎** | ❌ 缺失（依赖外部模型，sample 模式是假 Agent） | 需从零构建：system prompt 设计、多轮上下文管理、对话策略 |
| **模型接入** | ⚠️ 半成品（通过 TanStack AI 桥接，未真实验收） | 需替换为直接 API 接入 |
| **Tool Use / Function Calling** | ✅ 有基础（浏览器、终端、邮件、日历、GitHub、MCP） | 工具注册/选择策略/结果格式化需增强 |
| **Memory（记忆）** | ✅ 有基础（用户编辑 + Agent 自动提取） | 需增强：向量化语义检索、长期记忆压缩、跨会话自动注入 |
| **RAG / 知识检索** | ⚠️ 仅有 web search | 需大幅增强：文档索引、向量数据库、混合检索 |
| **Browser（网页浏览）** | ✅ 良好 | 可直接复用，需加强认证会话管理 |
| **Code Interpreter** | ✅ 有基础（Docker 沙箱） | 可直接复用，需扩展包管理和结果可视化 |
| **文件处理** | ✅ 良好（PDF 全流程） | 可直接复用，需扩展 Office 文档、OCR |
| **多模态（图片理解）** | ❌ 缺失 | 需从零构建 |
| **语音输入/输出** | ❌ 缺失 | 需从零构建 |
| **实时信息** | ⚠️ 仅有 web search + 页面监控 | 需扩展结构化 API 集成 |
| **第三方集成** | ⚠️ 仅有 Gmail/Calendar/GitHub | 需大幅扩展 |
| **前端界面** | ✅ 有（iOS/Android/Web/Desktop） | 可直接复用，需去 CopilotKit 化 |
| **多平台部署** | ✅ 良好（iOS/Android/Web/Desktop/Docker/Render） | 可直接复用 |
| **Auth / 多用户** | ❌ 缺失（单 owner + Access Key） | 需从零构建 |
| **安全与合规** | ⚠️ 基础（Token 加密、签名 URL、CORS、Rate Limit） | 需加强：审计日志、数据保留、PII |
| **可观测性** | ⚠️ 仅 CopilotKit Telemetry | 需从零构建：日志、Metrics、Tracing、告警 |
| **Streaming** | ✅ 有（AG-UI SSE） | 可复用协议思路 |
| **长时运行任务** | ✅ 良好（SQL lease、断点续传） | 可直接复用 |

### 5.2 差距汇总与工作量估算

| 优先级 | 缺失能力 | 估算工作量 | 依赖 |
|--------|----------|------------|------|
| **P0（阻塞）** | 真实模型接入（去掉 TanStack AI/CopilotKit，直接接 LLM API） | 3-4 周 | 无 |
| **P0（阻塞）** | 对话引擎（system prompt、多轮管理、tool calling loop） | 2-3 周 | P0-模型接入 |
| **P1（核心）** | 多模态支持（图片理解、图片生成） | 2-3 周 | P0-模型接入 |
| **P1（核心）** | 前端去 CopilotKit 化 | 3-4 周 | 无 |
| **P1（核心）** | 记忆系统增强（向量检索、语义搜索） | 2-3 周 | P0-模型接入 |
| **P2（重要）** | RAG 知识库（文档解析/索引/检索） | 2-3 周 | P1-记忆系统 |
| **P2（重要）** | 多用户 Auth + 数据隔离 | 2-3 周 | 无 |
| **P2（重要）** | 更多第三方集成（Slack、Notion、Drive） | 4-6 周 | 无 |
| **P3（增强）** | 语音 I/O | 3-4 周 | P0-模型接入 |
| **P3（增强）** | 可观测性（日志/Metrics/Tracing/告警） | 2-3 周 | 无 |
| **P3（增强）** | 安全加固（审计日志、PII、渗透测试） | 2-3 周 | P2-多用户 |

**总计估算：3-4 个月，2-3 人全栈团队，可从当前代码库到达 Grok Bot 级别 MVP。**

---

## 附录 A：环境验证记录

```
$ node --version
v22.22.2

$ pnpm --version
11.19.0

$ pnpm typecheck
✅ 通过（零错误）

$ pnpm build:server
✅ 通过（零错误）

$ pnpm test
✅ 639 pass, 0 fail, 0 skipped（53s）

$ pnpm dev
✅ OpenFuse sample API ready at http://localhost:8787
```

## 附录 B：关键文件索引

| 文件 | 用途 |
|------|------|
| `apps/server/src/index.ts` | API 入口 |
| `apps/server/src/app.ts` | 路由和中间件（453 行） |
| `apps/server/src/config.ts` | 配置系统（356 行） |
| `apps/server/src/agent.ts` | Agent Runtime 创建（94 行） |
| `apps/server/src/engine/service.ts` | Agent Service 核心（1656 行） |
| `apps/server/src/engine/worker.ts` | 任务 Worker（SQL lease 调度） |
| `apps/server/src/engine/conversation.ts` | 对话 Agent（tool 定义 + system prompt） |
| `apps/server/src/engine/model.ts` | 模型调用（TanStack AI 桥接） |
| `apps/server/src/actions.ts` | 操作提案/审查/执行 |
| `apps/server/src/db.ts` | PGlite 数据访问层 |
| `apps/worker/src/index.ts` | Browser Worker 入口 |
| `apps/worker/src/browser.ts` | Playwright 浏览器管理 |
| `apps/desktop/main.cjs` | Electron 主进程（480 行） |
| `packages/integrations/src/google.ts` | Google API 适配器 |
| `packages/integrations/src/github.ts` | GitHub API 适配器 |
| `packages/domain/src/agent.ts` | Agent 域类型定义 |