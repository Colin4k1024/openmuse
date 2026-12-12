# OpenMuse 复活 Delivery Plan

**文档信息**

| 项 | 值 |
|----|----|
| 版本 | v1.0 |
| 日期 | 2026-12-01 |
| 主责角色 | project-manager（Pm） |
| 输入依据 | [current-state-assessment.md](current-state-assessment.md)、[prd.md](prd.md)、[arch-design.md](arch-design.md) |
| 关联工作项 | Pm item 1（总倡议）、item 2（快速复活）、item 3（PRD）、item 4（架构设计） |

---

## 结论先行

> 两阶段推进：**M0 快速复活本周内完成**（配置真实模型 Key 即可用），**MVP v1.0 关键路径 6-8 周**（2026-12-02 → 2027-01-16 前后放行评审）。P0 服务端重写与 P1 前端去 CopilotKit 化并行，记忆语义增强尾随模型层。唯一外部依赖：老板提供至少一个真实 LLM API Key。

---

## 1. 版本目标

| 里程碑 | 目标 | 放行标准 | 计划时间 |
|--------|------|----------|----------|
| **M0 快速复活** | OpenMuse 脱离 sample 假 Agent，真实模型跑通对话 | 老板贴 Key 后一次完整对话成功；activation-runbook.md 可复现 | 2026-12-03 前 |
| **MVP v1.0** | PRD §2.3 的 M1-M6 全部达标 | 639 测试不降级、CopilotKit/TanStack 依赖清零、6 类工具 e2e、四端 smoke | 2027-01-16 放行评审 |

## 2. 工作拆解

| # | 工作项 | 主责 | 依赖 | 计划时间 |
|---|--------|------|------|----------|
| W0 | 快速复活：配置链打通 + xAI 接入验证 + 激活手册 | worker（item 2，进行中） | 无；最后一步需老板贴 Key | 12-01 → 12-03 |
| W1 | P0 模型抽象层 + 编排层重写（provider/*、orchestrator/*，arch §附录A） | Backend（worker 实施） | arch-design 已定稿；**须等 W0 合并**（同碰 model/config 层，避免冲突） | 12-03 → 12-23 |
| W2 | P0 对话引擎（agent-loop、prompt、context；含工具注册表 + 审批门控） | Backend（worker 实施） | W1 接口先定稿，可部分并行 | 12-08 → 12-23 |
| W3 | P1 前端去 CopilotKit 化（hooks → 自有状态管理，AG-UI 事件不变） | Frontend（worker 实施） | arch-design；与 W1/W2 并行，联调靠后 | 12-08 → 12-30 |
| W4 | P1 记忆语义增强（pgvector spike 第 1 周，失败则降级关键词检索） | Backend（worker 实施） | W1 完成 | 12-23 → 01-09 |
| W5 | 联调 + 回归 + 四端 smoke（M1-M6 全量验收） | Pm 组织，worker 执行 | W1-W4 全部完成 | 01-09 → 01-16 |

角色说明：群内角色 bot 负责设计、评审与验收把关；代码实施由 worker 在 openmuse 仓库执行，Pm 统一分派与收口。

## 3. 风险与缓解

| 风险 | 影响 | 缓解 | Owner |
|------|------|------|-------|
| R1 CopilotKit 解耦复杂度被低估 | P0 延期 | AG-UI 协议保留已定（ADR-002），前端 P0 零改动；639 测试为安全网 | Backend |
| R2 重写削弱既有测试 | 回归失控 | 测试数不降级写入 M2，CI 门槛不放松 | Pm |
| R3 PGlite pgvector 可用性未验证 | W4 返工 | spike 前置到 W4 第 1 周；降级方案=关键词检索，不阻塞 MVP | Backend |
| R4 真实模型成本与速率限制 | 体验/成本 | 多 Provider 切换即缓解；sample 模式保留供开发测试 | Backend |
| R7 Gmail/Calendar 仅 mock 验收 | 集成工具真实性 | MVP 内允许 fixture e2e 并显式标注；真实 Google 验收列为 MVP 后第一批 | Pm |
| D1 老板 API Key 未到位 | M0 阻塞 | activation-runbook 写清申请入口；W0 报告时提醒 | 老板 |

## 4. 节点检查

| 节点 | 内容 | 状态/时间 |
|------|------|-----------|
| 方案评审 | PRD + 架构设计评审，PRD §5.3 待确认项裁决 | ✅ 2026-12-01 完成（Q1-Q4 已裁决，见 prd.md §5.3） |
| M0 复活验收 | 老板贴 Key 后真实对话跑通 | 待 W0 完成，预计 12-03 |
| P0 完成检查 | 编排层/模型层/对话引擎重写完，测试全绿，依赖清零达标 | 12-23 |
| P1 完成检查 | 前端去 CopilotKit + 记忆增强完成 | 01-09 |
| MVP 放行评审 | M1-M6 验收 + 放行结论 | 01-16 |

## 5. PRD §5.3 待确认项裁决记录（2026-12-01，Pm）

- **Q1 流式协议**：采纳架构 ADR-002——保留 AG-UI 事件模型语义，服务端自建实现，P0 前端零改动。**已关闭**。
- **Q2 向量存储**：分阶段——US-4.1 以现有 IDF 词法匹配为 MVP 基线；pgvector spike 列入 W4 第 1 周，失败则降级关键词检索并记录，不阻塞 MVP。**已关闭**。
- **Q3 真实 Google 账号验收**：采纳建议不纳入 MVP，列为 MVP 后第一批。**已关闭**。
- **Q4 Electron**：MVP 保 dev 模式可用（四端 smoke 含 dev 模式 Electron）；DMG 打包发布放收口阶段视资源定。**已关闭**。
