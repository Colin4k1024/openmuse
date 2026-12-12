# OpenMuse 激活手册：从 sample 模式到真实 LLM

**版本：** 1.0  
**日期：** 2026-12-01  
**适用：** OpenMuse（原名 OpenFuse），本地开发/自部署场景  

---

## 前置条件

| 组件 | 最低版本 | 验证命令 |
|------|----------|----------|
| Node.js | ≥22 LTS | `node --version` |
| pnpm | ≥11 | `pnpm --version` |
| Git | 任意 | `git --version` |

```sh
# 安装依赖（首次）
cd /path/to/openmuse
pnpm install
```

---

## 第一步：验证当前状态（无需配置）

```sh
pnpm typecheck   # TypeScript 类型检查，应零错误
pnpm test        # 全量测试，应 637+ pass / 0 fail
pnpm dev         # 启动开发服务器，输出 "OpenFuse sample API ready"
```

如果以上全部通过，代码健康，可以继续。

---

## 第二步：选择 Provider 并申请 API Key

OpenMuse 通过 `provider/model-id` 格式（如 `openai/gpt-5`）接入 LLM。支持四种 Provider：

### 选项 A：OpenAI（官方）
1. 访问 https://platform.openai.com/api-keys
2. 登录或注册 → Create new secret key → 复制 `sk-...`
3. 月费按用量计，新账户有免费额度

### 选项 B：Anthropic
1. 访问 https://console.anthropic.com/keys
2. 登录或注册 → Create Key → 复制 `sk-ant-...`
3. 月费按用量计

### 选项 C：Google Gemini
1. 访问 https://aistudio.google.com/apikey
2. 登录 Google 账号 → Create API Key → 复制
3. Gemini 2.5 Pro 有免费层级（每分钟/每天限制）

### 选项 D：xAI Grok（OpenAI 兼容 API）
1. 访问 https://console.x.ai → API Keys
2. 登录或注册 → Create API Key → 复制 `xai-...`
3. Grok 走 OpenAI 兼容接口，需额外开启 Chat Completions 模式

> **注意：** xAI Grok 通过现有 `OPENAI_BASE_URL` 配置即可接入，无需修改任何代码。见下方配置示例。

---

## 第三步：编辑 `.env` 并贴 Key

项目根目录已有 `.env`（从 `.env.example` 预填）。找到对应 Provider 段落，取消注释并填入 Key：

### 示例 A：OpenAI
```ini
AGENT_BACKEND=model
MODEL=openai/gpt-5
OPENAI_API_KEY=sk-proj-xxxxxxxxxxxxx
```

### 示例 B：Anthropic
```ini
AGENT_BACKEND=model
MODEL=anthropic/claude-sonnet-4.5
ANTHROPIC_API_KEY=sk-ant-api03-xxxxxxxxxxxxx
```

### 示例 C：Google Gemini
```ini
AGENT_BACKEND=model
MODEL=google/gemini-2.5-pro
GOOGLE_API_KEY=AIzaSyDxxxxxxxxxxxxx
```

### 示例 D：xAI Grok
```ini
AGENT_BACKEND=model
MODEL=openai/grok-3
OPENAI_API_KEY=xai-xxxxxxxxxxxxx
OPENAI_BASE_URL=https://api.x.ai/v1
OPENAI_CHAT_COMPLETIONS=true
```

> **xAI Grok 说明：** Grok 使用 OpenAI 兼容的 Chat Completions API（不是 Responses API）。`OPENAI_BASE_URL` 指向 `https://api.x.ai/v1`，`OPENAI_CHAT_COMPLETIONS=true` 切换到 Chat Completions 协议。这两项配置均已在代码中支持——无需改动一行代码。

### 示例 F：多模态 Vision（图片理解）

```ini
# 主模型（文本，不支持 vision）
MODEL=openai/deepseek-v4-pro
OPENAI_API_KEY=sk-xxxxxxxxxxxxx
OPENAI_BASE_URL=https://dashscope.aliyuncs.com/compatible-mode/v1
OPENAI_CHAT_COMPLETIONS=true

# 视觉模型（含图消息自动路由）——DashScope 当前可用：qwen3-vl-plus
VISION_MODEL=openai/qwen3-vl-plus
# qwen-vl-max 已在 DashScope 下线，不可用。备选：qwen-vl-ocr（OCR 专项）
# VISION_API_KEY 不设置则复用 OPENAI_API_KEY
# VISION_BASE_URL 不设置则复用 OPENAI_BASE_URL

# 图片生成模型
IMAGE_GEN_MODEL=dashscope/wanx2.1-t2i-turbo
```

> **Vision 说明：** 当用户消息包含图片时，Agent 自动路由到 `VISION_MODEL` 指定的视觉模型处理，后续纯文本 turn 继续使用主模型。未配置 `VISION_MODEL` 时含图消息不会静默丢弃——会返回可读提示引导用户设置。

### 示例 E：其他 OpenAI 兼容端点（DeepSeek / Ollama / vLLM / LiteLLM）
```ini
AGENT_BACKEND=model
MODEL=openai/deepseek-chat          # 或 openai/llama3.1（Ollama）等
OPENAI_API_KEY=sk-your-key
OPENAI_BASE_URL=https://api.deepseek.com  # 或 http://localhost:11434/v1（Ollama）
OPENAI_CHAT_COMPLETIONS=true
```

> **关键：** 只有 `provider` 为 `openai` 时 `OPENAI_BASE_URL` 和 `OPENAI_CHAT_COMPLETIONS` 才生效。对于 Anthropic/Gemini，使用各自专用的 `ANTHROPIC_BASE_URL` / `GOOGLE_GENERATIVE_AI_BASE_URL`。

---

## 第四步：重启并验证

```sh
# Ctrl+C 停止旧进程，然后：
pnpm dev
```

成功标志：终端输出 `OpenFuse sample API ready`（`WORKSPACE_MODE=sample` 时 host 仍显示 sample），但 Agent 回复中将不再使用虚构数据。

### 快速冒烟验证

在另一个终端中发送测试请求：

```sh
curl -s -X POST http://localhost:8787/api/threads \
  -H 'Content-Type: application/json' \
  -H 'Authorization: Bearer test' \
  -d '{"title":"test"}' | head -c 200
```

或者在桌面客户端中直接对话，确认回复来自真实模型（不再是固定的 canned reply）。

---

## 第五步（可选）：启用进阶组件

### Browser Worker（网页浏览）

```sh
# 终端 1：API server
pnpm dev

# 终端 2：Browser Worker
pnpm dev:worker
```

`.env` 中确保：
```ini
BROWSER_WORKER_URL=http://127.0.0.1:8790
WORKER_TOKEN=<随机 32+ 字符密钥>  # API 和 Worker 使用相同值
```

### Docker Computer 沙箱（终端/代码执行）

```sh
# 构建镜像
docker build -t openfuse-computer:local apps/computer

# .env 中启用
COMPUTER_ENABLED=true
COMPUTER_IMAGE=openfuse-computer:local
```

### GitHub 集成

```sh
# 使用 gh CLI 认证（推荐，不存储 token）
gh auth login

# .env 中启用
GITHUB_ENABLED=true
GITHUB_ALLOWED_REPOS=owner/repo,owner/another
```

---

## 完整环境变量速查表

| 变量 | 必需 | 用途 |
|------|------|------|
| `AGENT_BACKEND` | ✅ | `sample` / `model` / `agui` |
| `MODEL` | model 模式必需 | `provider/model-id` 格式 |
| `OPENAI_API_KEY` | 三选一 | OpenAI API Key |
| `ANTHROPIC_API_KEY` | 三选一 | Anthropic API Key |
| `GOOGLE_API_KEY` | 三选一 | Google AI API Key |
| `OPENAI_BASE_URL` | 可选 | OpenAI 兼容端点 URL（Grok、DeepSeek 等） |
| `OPENAI_CHAT_COMPLETIONS` | 可选 | `true` = 使用 Chat Completions 协议（非 Responses API） |
| `ANTHROPIC_BASE_URL` | 可选 | Anthropic 自定义端点 |
| `GOOGLE_GENERATIVE_AI_BASE_URL` | 可选 | Google AI 自定义端点 |
| `WORKSPACE_MODE` | ✅ | `sample` 或 `live` |
| `PORT` | 可选 | 默认 8787 |
| `HOST` | 可选 | 默认 127.0.0.1 |
| `PUBLIC_API_URL` | 推荐 | OAuth 回调基地址 |
| `DATA_DIR` | 可选 | 默认 `.openfuse` |
| `WEB_SEARCH_ENABLED` | 可选 | 默认 true |
| `BROWSER_WORKER_URL` | browser 必需 | Worker 地址 |
| `WORKER_TOKEN` | browser 必需 | Worker 认证 token |
| `COMPUTER_ENABLED` | computer 必需 | `true` 启用 Docker 沙箱 |
| `GOOGLE_CLIENT_ID` / `_SECRET` | live 模式必需 | Google OAuth 凭据 |
| `OPENFUSE_ACCESS_KEY` | live 模式必需 | ≥24 字符随机密钥 |
| `TOKEN_ENCRYPTION_KEY` | live 模式必需 | 32 字节 base64 |
| `GITHUB_ENABLED` | github 必需 | `true` 启用 GitHub 集成 |
| `VISION_MODEL` | 可选 | `provider/model-id` 格式，含图消息自动路由 |
| `IMAGE_GEN_MODEL` | 可选 | `provider/model-id` 格式，图片生成模型 |

---

## 切换过程中的配置优先级

环境变量 > `agent-settings.json` > 默认值。如果同时设置了环境变量和 `DATA_DIR/agent-settings.json`，环境变量优先。启动时如有冲突会打印告警：

```
[OpenFuse] Using OPENAI_API_KEY from the environment instead of .env.
```

---

## 故障排查

| 现象 | 可能原因 | 解决 |
|------|----------|------|
| `Unknown provider` 错误 | MODEL 格式不对 | 必须 `provider/model-id`（含斜杠或冒号） |
| 401 Unauthorized | Key 错误或过期 | 重新申请 Key |
| 403 Forbidden | 无该模型权限 | 检查 Provider 后台的模型权限 |
| 连接超时 | 网络不通或 base URL 错误 | 检查 `*_BASE_URL` 和防火墙/代理 |
| Grok 返回 `unknown endpoint` | 未开启 Chat Completions | 设 `OPENAI_CHAT_COMPLETIONS=true` |
| "Model required" 错误 | Key 未设或 model 名为空 | 检查 AGENT_BACKEND=model + MODEL + Key 三者均已配置 |
| 切回 model 后还是 sample | AGENT_BACKEND 被环境变量覆盖 | `echo $AGENT_BACKEND` 检查shell环境 |

---

## 老板贴 Key 后的剩余操作（≤3 步）

1. **编辑 `.env`**：取消注释 `AGENT_BACKEND=model`，填入 `MODEL=openai/gpt-5`（或所选 provider），填入对应的 API Key。
2. **重启服务**：`Ctrl+C` 停止 → `pnpm dev` 重新启动。
3. **在应用中对话验证**：发送一条自然语言请求，确认回复来自真实模型（非 canned reply）。

完成。无需其他配置。