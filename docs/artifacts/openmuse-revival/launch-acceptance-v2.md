# OpenMuse v2.0 上线验收（Launch Acceptance）

**文档信息**

| 项 | 值 |
|----|----|
| 日期 | 2026-12-08 |
| 验收对象 | OpenMuse v2.0（多模态 + 多用户轻量共享） |
| 验收角色 | Pm（放行门禁主责，关键项亲自复验） |
| 输入 | [prd-v2.md](prd-v2.md)、[arch-design-v2.md](arch-design-v2.md)、[delivery-plan-v2.md](delivery-plan-v2.md)、v1 [launch-acceptance.md](launch-acceptance.md) |

---

## 结论先行

> **放行。** 多模态（图片理解+生成）与多用户轻量共享双双落地，真实链路验证通过，754 测试全绿，MULTI_USER=false 时与 v1 行为完全一致。比计划（12-27）提前 19 天。

## 1. 验收范围

In Scope：Epic 1 多模态（图片理解、图片生成、前端传图链路）；Epic 2 多用户方案 A（access key→owner 隔离、admin API、MULTI_USER 开关）。
Out of Scope（PRD v2 明示）：语音、RAG、完整账号体系（方案 B，后续演进）。

## 2. 验收证据

| 指标 | 结论 | 证据 |
|------|------|------|
| 图片理解真实链路 | ✅ | qwen3-vl-plus 真实识别测试图（红色 PNG→"red"）；模型名纠偏（qwen-vl-max 已下线）经 Pm 亲查 /models 确认 |
| 图片生成真实链路 | ✅ | 通义万相 wanx2.1-t2i-turbo 真实出图（~10s），异步 submit→poll→result |
| 前端传图链路 | ✅ | Web/原生三端：选择、压缩（≤2048px）、预览、发送、内嵌展示、点击放大；四态齐全；三端导出通过（web 3.26MB / iOS 5.69MB / Android 5.65MB） |
| 多用户隔离 | ✅ | **Pm 亲自复跑** tests/demo-multi-user-run.ts：双用户线程互不可见、非管理员 403、禁用 401、轮换后旧 key 失效新 key 生效 |
| MULTI_USER=false 回归 | ✅ | 开关关闭时行为与 v1 完全一致（14 个新测试含向后兼容回归） |
| 测试不降级 | ✅ | Pm 亲测 754/754 全绿（v1 放行时 682，v2 新增 72：多模态 39+19、多用户 14） |
| 文档齐备 | ✅ | prd-v2、arch-design-v2、delivery-plan-v2、本文档；§5.3 两问已裁决关闭 |

## 3. 风险判断

**已消解**：视觉模型不可用（模型名纠偏，qwen3-vl-plus 在账号实测可用）、原生传图依赖缺失（expo-image-picker/manipulator 已装并带可读降级）、静默丢图（Q1 裁决：可读提示）。

**可接受风险（明示）**：
1. 原生真机（iOS/Android 设备）上的选图/压缩未在物理设备验证——建议首次真机使用时观察；
2. 多用户 PGlite 承载上限 ~10 用户（>50 需迁移 PostgreSQL，路径已记录未实施）；
3. 图片生成有费用——IMAGE_GEN_ENABLED 总开关已就位，建议关注 DashScope 用量；
4. v1 遗留技术债未治理：测试套件 ~6 分钟、conversation-jev 清理 hang 超时旁路；
5. DashScope Key 轮换提醒仍然有效（曾明文发群）。

## 4. 上线结论

**允许上线。** 前提条件：无。观察重点：真机传图体验、多用户隔离在实际使用中的边界、图片生成费用。

确认记录：多用户隔离演示与全量测试由 Pm 亲自复跑通过（2026-12-08）；多模态真实链路证据见 item 14 验收记录。
