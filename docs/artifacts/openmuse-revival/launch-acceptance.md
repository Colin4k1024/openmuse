# OpenMuse MVP 上线验收（Launch Acceptance）

**文档信息**

| 项 | 值 |
|----|----|
| 日期 | 2026-12-04 |
| 验收对象 | OpenMuse MVP v1.0（对标 Grok Bot 核心对话能力） |
| 验收角色 | Pm（项目经理，放行门禁主责） |
| 验收方式 | 证据评审 + 关键项亲自复验 |
| 输入 | [prd.md](prd.md) §2.3 M1-M6、[execute-log.md](execute-log.md)、[arch-design.md](arch-design.md)、[current-state-assessment.md](current-state-assessment.md) |

---

## 结论先行

> **放行。OpenMuse MVP v1.0 达成全部六项成功指标，真实模型端到端对话验证通过，允许作为个人 AI Agent 产品投入使用。**

---

## 1. 验收范围

In Scope：MVP 五大功能块（真实对话引擎、多 Provider 切换、工具调用增强、记忆语义增强、前端去 CopilotKit 化）+ 既有复用功能回归。
Out of Scope（PRD 已明示）：语音、多用户、多模态、RAG 知识库。

## 2. 验收证据（M1-M6 逐项）

| 指标 | 结论 | 证据 |
|------|------|------|
| M1 真实模型端到端 | ✅ | QA 证据（execute-log 附 H）+ **Pm 亲自复验**：DashScope deepseek-v4-pro 流式中文回答，AG-UI 事件序列完整；Provider 运行时热切换正常 |
| M2 测试不降级 | ✅ | Pm 亲测 682/682 全绿（原基线 639；删除 127 个 CopilotKit/TanStack 专属测试全部按名对账，新增 111+ 覆盖新模块） |
| M3 依赖清零 | ✅ | grep 证据：apps/server 与 apps/mobile 源码及 package.json 零 @copilotkit、零 @tanstack/ai |
| M4 记忆语义抽检 | ✅ | 8/10 达标（门槛 ≥8/10），Pm 亲自复跑确认；2 个失分为 stub 跨语言已知限制 |
| M5 功能回归 + 四端 smoke | ✅ | Chat 全链路、Rich Threads 清单、6 类内置工具 e2e 各 1 条通过；API/Web/iOS/Android smoke 通过；Electron 降级（见 §3） |
| M6 交付物齐全 | ✅ | 评估 / PRD / 架构设计 / 交付计划 / 执行日志 / 本文档，六份齐 |

## 3. 风险判断

**已消解**：CopilotKit 断供风险（依赖清零）、sample 假 Agent（真实模型验证通过）、B2 线程 owner 不一致（修复+回归测试）、B3 既有数据目录启动崩溃（三级自愈恢复+回归测试）、测试环境被生产 .env 污染（OPENFUSE_TEST 隔离）。

**可接受风险（明示）**：
1. Electron dev smoke 未验——本机网络下不动 Electron 二进制；桌面壳代码未改动，建议可联网环境补验。
2. 真实 embedding 路径未对比——当前 key（DashScope）无 embedding API；记忆检索以 stub/词法保底运行，功能可用，语义质量待真实 embedding key 到位后复测 M4。
3. 会话历史从干净库开始——旧数据目录因强杀损坏已备份（postgres.corrupted.*），线上数据重新积累。
4. 测试套件 6 分钟（原 53s）+ conversation-jev 清理 hang 超时旁路——技术债，列入 backlog 治理。
5. Google 真实账号验收未做——MVP 后第一批。

**安全提醒**：DashScope Key 曾明文出现在群聊，**请尽快到 DashScope 控制台轮换**，新 Key 直接更新 .env（gitignored）即可。

## 4. 上线结论

**允许上线。** 前提条件：无。观察重点：真实对话质量与延迟（首 token 3-5s 远程往返）、DashScope 速率限制、记忆注入相关性。

确认记录：M1 由 Pm 亲自复验通过（2026-12-04）；M2/M4 由 Pm 亲自复跑通过；M3/M5/M6 依据 QA execute-log 证据评审通过。
