import { useSyncExternalStore } from "react";

/**
 * UI internationalization (issue #31), deliberately lightweight: gettext-style
 * keys (the English string is the key, so untranslated text passes through),
 * zh + en dictionaries, system-locale detection, and a manual override that
 * persists on web/desktop (localStorage). This is independent of the agent
 * reply language (identity.language) — the UI can be Chinese while replies
 * stay in English, or vice versa.
 *
 * Kept free of react-native imports so plain node tests can exercise it.
 */
export type UiLocale = "en" | "zh";

/** device locale ("zh-CN", "zh-Hans", "en-US", …) → supported UI locale. */
export function detectLocale(deviceLocale?: string): UiLocale {
  return deviceLocale?.toLowerCase().startsWith("zh") ? "zh" : "en";
}

function deviceLocale(): string | undefined {
  try {
    // Web/desktop: the browser language. Native: the Intl default (Hermes
    // supports resolvedOptions on current Hermes).
    if (typeof navigator !== "undefined" && navigator.language) return navigator.language;
    return Intl.DateTimeFormat().resolvedOptions().locale;
  } catch {
    return undefined;
  }
}

const STORAGE_KEY = "openfuse-ui-locale";

function loadStored(): UiLocale | undefined {
  try {
    if (typeof localStorage === "undefined") return undefined;
    const value = localStorage.getItem(STORAGE_KEY);
    return value === "en" || value === "zh" ? value : undefined;
  } catch {
    return undefined;
  }
}

let storedOverride: UiLocale | undefined = loadStored();
let current: UiLocale = storedOverride ?? detectLocale(deviceLocale());
const listeners = new Set<() => void>();

export function getLocale(): UiLocale {
  return current;
}

/** Whether the UI follows the device locale (no stored override). */
export function followsSystem(): boolean {
  return storedOverride === undefined;
}

function notify(): void {
  for (const listener of listeners) listener();
}

export function setLocale(locale: UiLocale): void {
  storedOverride = locale;
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(STORAGE_KEY, locale);
  } catch {
    /* private mode: the in-memory locale still applies for the session */
  }
  if (locale !== current) {
    current = locale;
  }
  notify();
}

/** Clear the manual override; the UI follows the device locale again. */
export function clearLocale(): void {
  storedOverride = undefined;
  try {
    if (typeof localStorage !== "undefined") localStorage.removeItem(STORAGE_KEY);
  } catch {
    /* ignore */
  }
  const detected = detectLocale(deviceLocale());
  if (detected !== current) current = detected;
  notify();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Translate one English key into the locale, interpolating {name} variables. */
export function translate(locale: UiLocale, key: string, vars?: Record<string, string>): string {
  let text = locale === "en" ? key : (zh[key] ?? key);
  if (vars)
    for (const [name, value] of Object.entries(vars)) text = text.split(`{${name}}`).join(value);
  return text;
}

/** React binding: components re-render immediately on a locale switch. */
export function useI18n() {
  // The snapshot covers both the locale and the follow-system flag.
  const snapshot = useSyncExternalStore(
    subscribe,
    () => `${getLocale()}:${followsSystem() ? "system" : "custom"}`,
  );
  const locale = snapshot.split(":")[0] as UiLocale;
  return {
    locale,
    system: snapshot.endsWith("system"),
    setLocale,
    clearLocale,
    t: (key: string, vars?: Record<string, string>) => translate(locale, key, vars),
  };
}

/**
 * Chinese translations for the main surfaces (shell, settings, activity,
 * notifications). Missing keys fall back to the English key itself.
 */
const zh: Record<string, string> = {
  // Shell / navigation (App.tsx)
  Chat: "对话",
  Activity: "动态",
  Ideas: "灵感",
  Goals: "目标",
  Apps: "应用",
  "Plans, progress, decisions and results.": "计划、进展、决定与结果。",
  "Useful next steps, grounded in your world.": "基于你的日常，给出有用的下一步。",
  "Longer-term goals and things to keep an eye on.": "长期目标，以及需要留意的事。",
  "Connect tools, tune your assistant, review memory.": "连接工具、调整你的助手、查看记忆。",
  "Welcome to OpenFuse.": "欢迎使用 OpenFuse。",
  "A little room for your day.": "给你的日常留一点空间。",
  "Workspace access key": "工作区访问密钥",
  "Required for a live workspace": "正式工作区需要填写",
  "Open workspace": "打开工作区",
  "Opening your workspace…": "正在打开你的工作区…",
  "Try again": "重试",
  "Back to Apps": "返回应用",
  "Side chat": "侧边对话",
  "Retry main chat": "重试主对话",
  "Open conversations and menu": "打开会话与菜单",
  "Here when you need me": "需要时我都在",
  "Picking up your next task…": "正在处理你的下一个任务…",
  "The assistant server is unavailable. Use Reload Assistant (⌘R) from the app menu to try again.":
    "助手服务不可用。请使用应用菜单中的“重新加载助手”（⌘R）重试。",
  // Settings — personality & memory
  "Personality & memory": "个性与记忆",
  Name: "名字",
  "Reply language": "回复语言",
  "Show background updates in chat": "在对话中显示后台进展",
  "Activity and notifications always keep the full record, including requests for approval.":
    "动态与通知始终保留完整记录，包括待审批的请求。",
  "Save preferences": "保存偏好",
  Memory: "记忆",
  "Context you can inspect, correct or forget.": "可以查看、纠正或遗忘的上下文。",
  "Remember something about me": "记住关于我的一件事",
  "I prefer morning meetings": "我偏好上午开会",
  Remember: "记住",
  Suggested: "待确认",
  "not used until you accept it": "确认后才会被使用",
  Accept: "接受",
  Dismiss: "忽略",
  // Settings — interface language
  "Interface language": "界面语言",
  "Follows your system by default; replies keep their own language setting.":
    "默认跟随系统；助手回复语言是独立的设置。",
  // Settings — model
  "Assistant model": "助手模型",
  "The bot replies with a model you configure: any OpenAI-compatible endpoint works, including a local one. Leave everything empty to keep the guided sample assistant.":
    "助手使用你配置的模型回复：任何兼容 OpenAI 的端点都可以，包括本地端点。全部留空则使用内置的引导示例助手。",
  "Model ID": "模型 ID",
  "OpenAI-compatible endpoint (optional)": "兼容 OpenAI 的端点（可选）",
  "API key": "API 密钥",
  "API key (saved — leave blank to keep)": "API 密钥（已保存——留空保持不变）",
  "Save model": "保存模型",
  "Reset to sample assistant": "重置为示例助手",
  "Saved. Restarting the assistant…": "已保存。正在重启助手…",
  "Saved. Restart the API server to apply the model.": "已保存。重启 API 服务以应用模型。",
  "Saved. Restart the API server to connect the MCP servers.":
    "已保存。重启 API 服务以连接 MCP 服务器。",
  "Saved.": "已保存。",
  // Settings — MCP
  "MCP tool sources": "MCP 工具源",
  "Connect MCP servers to give the assistant extra tools. Read-only tools run right away; anything that changes something waits for your approval in Activity.":
    "连接 MCP 服务器为助手扩展工具。只读工具会直接运行；任何会产生变更的操作都会先在“动态”中等待你的批准。",
  "Connected · {count} tools": "已连接 · {count} 个工具",
  "Unavailable: {error}": "不可用：{error}",
  "Applies on the next assistant restart": "将在助手下次重启后生效",
  Remove: "移除",
  "Server name": "服务器名称",
  "Server URL": "服务器地址",
  "Headers (optional, one per line: Name: value)": "请求头（可选，每行一个：名称: 值）",
  "Add MCP server": "添加 MCP 服务器",
  // Settings — data export
  "Your data": "你的数据",
  "Everything this install knows about you — conversations, memories, goals, tasks and settings — as one JSON archive. Credentials and API keys are never included.":
    "本安装所知的关于你的一切——对话、记忆、目标、任务与设置——打包为一个 JSON 归档。凭据与 API 密钥绝不包含在内。",
  "Download my data": "下载我的数据",
  "Export and share my data": "导出并分享我的数据",
  // Common labels
  Warm: "温和",
  Concise: "简洁",
  Thoughtful: "周到",
  Auto: "自动",
  Save: "保存",
  Cancel: "取消",
  // Activity
  "Ready to review": "待审阅",
  "Needs your input": "需要你的输入",
  Queued: "排队中",
  Running: "运行中",
  Paused: "已暂停",
  Completed: "已完成",
  Failed: "失败",
  Cancelled: "已取消",
  // Notifications
  Notifications: "通知",
  "Mark all read": "全部标为已读",
  "No notifications yet.": "暂无通知。",
  // Goals / routines
  Tracking: "关注",
  Track: "关注",
  Routines: "例行任务",
  "New routine": "新建例行任务",
  "Recurring work on a schedule — “every morning, summarize my calendar”.":
    "按计划重复的工作——“每天早上汇总我的日历”。",
  Daily: "每天",
  Weekly: "每周",
  Active: "进行中",
  "Create a goal": "创建目标",
  "Big plans start with one small step.": "大计划从一小步开始。",
  "Track something": "关注一个页面",
  "Save routine": "保存例行任务",
  "Routine name": "例行任务名称",
  "What should the assistant do?": "助手应该做什么？",
  Repeats: "重复",
  "Local time (HH:MM)": "本地时间（HH:MM）",
  "Timezone (optional, IANA name; default is this server's)":
    "时区（可选，IANA 名称；默认为服务器所在时区）",
  Delete: "删除",
  Pause: "暂停",
  Resume: "恢复",
  // Notifications / activity detail
  "Close agent settings": "关闭助手设置",
  "Your agent": "你的助手",
  "Results and decisions that need your attention.": "需要你关注的结果与决定。",
  New: "新",
  "View task": "查看任务",
  Read: "已读",
  "Mark read": "标为已读",
  "You're all caught up": "都处理完了",
  "Results, meaningful changes and requests for your input will appear here.":
    "结果、重要变化与需要你输入的请求会出现在这里。",
  "All activity": "全部动态",
  "Needs review": "待审阅",
  "Your actions": "你的操作",
  "awaiting review": "待审阅",
  executing: "执行中",
  succeeded: "已完成",
  failed: "失败",
  denied: "已拒绝",
  expired: "已过期",
  "outcome unknown": "结果未知",
  "Checking every {minutes} minutes": "每 {minutes} 分钟检查一次",
  "Attach to email": "附加到邮件",
  "Add your details below. Saving creates a new copy and keeps the original intact.":
    "在下方填写你的信息。保存会生成新副本，原件保持不变。",
  To: "收件人",
  Cc: "抄送",
  "Local · example data": "本地 · 示例数据",
  "Live workspace": "正式工作区",
  "Guided workflows": "引导式流程",
  "Model connected": "模型已连接",
  "Model not configured": "模型未配置",
  "Tell me what’s on your mind. I can make a plan, work with your apps, and use my computer to help.":
    "说说你在想什么。我可以制定计划、操作你的应用、用我的电脑来帮忙。",
  Done: "完成",
  "Review requested": "请求审阅",
  "Your input is needed": "需要你的输入",
  All: "全部",
  "In progress": "进行中",
  Finished: "已结束",
  Report: "报告",
  Finance: "财务",
  Document: "文档",
  View: "查看",
  "Saving {name}…": "正在保存{name}…",
  "Ticket prices, a reservation, a page you’re watching.": "机票价格、餐厅订位、你关注的页面。",
  "Next run: {time}": "下次运行：{time}",
  "Last run: {time}": "上次运行：{time}",
  "Agent updates unavailable.": "助手进展暂时不可用。",
  "Reconnect agent": "重新连接助手",
  "Worker is offline. Saved work will continue when it reconnects.":
    "后台工作器离线。已保存的工作会在其恢复后继续。",
  // chat
  "Add a document": "添加文档",
  "Import a PDF in Files to use it in a conversation.":
    "先在「文件」中导入 PDF，即可在对话中使用。",
  "Message…": "发消息…",
  "Connecting…": "连接中…",
  "Conversation unavailable": "对话不可用",
  "Loading conversation…": "正在加载对话…",
  "Message OpenFuse": "给 OpenFuse 发消息",
  "Recent results": "最近的结果",
  "Hide recent results": "收起最近的结果",
  "Waiting for the server.": "等待服务器响应。",
  "Open the workspace to see the saved result.": "打开工作区查看已保存的结果。",
  "Agent progress": "助手进展",
  Goal: "目标",
  "Find cool things on Hacker News": "看看 Hacker News 上的有趣内容",
  "Summarize copilotkit.ai": "总结一下 copilotkit.ai",
  "Keep an eye on a website": "帮我盯一个网站",
  // screens (mail / calendar / files / browser / apps)
  "Everything, together": "一切，尽在此处",
  "On your calendar": "你的日历",
  "Some breathing room": "一些喘息空间",
  "Make time for something": "为某件事腾出时间",
  "From your inbox": "来自收件箱",
  "Inbox is quiet": "收件箱很安静",
  "A hand with the little things": "小事帮手",
  "Search your inbox": "搜索收件箱",
  "A fresh page": "新的一页",
  "Previous week": "上一周",
  "Next week": "下一周",
  "Your calendars": "你的日历",
  "Checking your calendar…": "正在查看你的日历…",
  "A little open space": "一点空闲",
  "Browse in a private, persistent workspace session.": "在私密的、可持续的工作区会话中浏览。",
  "Browser sessions": "浏览器会话",
  "Start with a website": "从一个网站开始",
  "Your documents live here": "你的文档都在这里",
  "Workspace timeline": "工作区时间线",
  "The beginning of something lighter": "更轻盈的开始",
  "Local data": "本地数据",
  "No matching connectors.": "没有匹配的连接器。",
  Environment: "环境",
  Assistant: "助手",
  "Google connections": "Google 连接",
  "GitHub connection": "GitHub 连接",
  "A computer for your agent": "助手的电脑",
  "Reading repositories, issues and PRs through the GitHub CLI on this machine. Writes always wait for your approval in Activity.":
    "通过本机的 GitHub CLI 读取仓库、issue 和 PR。写操作一律先在「动态」中等待你的批准。",
  "GitHub connects through the GitHub CLI (gh) on this machine: install gh, run gh auth login, then enable GITHUB_ENABLED in the server environment.":
    "GitHub 通过本机的 GitHub CLI（gh）连接：安装 gh，运行 gh auth login，并在服务器环境中启用 GITHUB_ENABLED。",
  "Repositories (read)": "仓库（只读）",
  "Issues & PRs": "Issue 与 PR",
  "Code search": "代码搜索",
  "Reviewed writes": "经审批的写操作",
  Status: "状态",
  Connected: "已连接",
  Unavailable: "不可用",
  "Not configured": "未配置",
  "Refresh connections": "刷新连接状态",
  // details (sheets / compose / event form / review)
  "Your workspace": "你的工作区",
  "A little room for everything.": "一切的小空间。",
  "Loading the conversation…": "正在加载对话…",
  "Reload conversation": "重新加载对话",
  Optional: "可选",
  Bcc: "密送",
  Subject: "主题",
  "What’s on your mind?": "在想什么？",
  Message: "正文",
  "Start your message…": "开始写正文…",
  Attachments: "附件",
  "Event title": "日程标题",
  "What are you making time for?": "要为哪件事腾时间？",
  "All-day event": "全天日程",
  Starts: "开始",
  Ends: "结束",
  "Time zone": "时区",
  "Location or meeting link": "地点或会议链接",
  Attendees: "参与人",
  "Email addresses, separated by commas": "邮箱地址，用逗号分隔",
  Notes: "备注",
  "Anything else to keep in mind?": "还有什么要记住的？",
  "This time overlaps": "这个时间有冲突",
  Account: "账户",
  "No attachments": "无附件",
  Event: "日程",
  "All day": "全天",
  Location: "地点",
  Calendar: "日历",
  "Fill this form": "填写此表单",
  "Website address": "网站地址",
  "Retry connection": "重试连接",
  "Connecting to your browser…": "正在连接浏览器…",
  // agent-ui (activity / ideas / task detail / forms / onboarding / desktop settings)
  "A place for the work": "工作的归处",
  "Reviews & receipts": "审阅与回执",
  "Ready for your review": "等待你的审阅",
  "Review the exact action and account before it proceeds.": "在执行前，核对具体的操作与账户。",
  "Your answer": "你的回答",
  "Add the missing details…": "补充缺失的信息…",
  "Fields (JSON: field name to value)": "字段（JSON：字段名 → 值）",
  Plan: "计划",
  Sources: "来源",
  Timeline: "时间线",
  "The worker will record each step here.": "工作器会在这里记录每一步。",
  "Finance tracker": "财务追踪",
  "Spending, savings, and a plan for what’s next.": "支出、储蓄，以及下一步的计划。",
  "Where your money went": "钱花去了哪里",
  "Your savings goal is saved in Goals.": "你的储蓄目标已保存在「目标」中。",
  "Turn this into a savings goal": "设为储蓄目标",
  "What would you like to save for?": "想为什么存钱？",
  "Hand over an outcome": "交办一个任务",
  "OpenFuse saves a plan and keeps working on the server.":
    "OpenFuse 会保存计划并在服务器上持续执行。",
  "What would you like done?": "想让它做什么？",
  "Choose the email with the PDF": "选择包含 PDF 的邮件",
  "Transaction CSV": "交易记录 CSV",
  "Inspired by your connected apps": "来自你已连接应用的灵感",
  "Room for a good idea": "好主意的空间",
  Started: "已开始",
  "What should OpenFuse do?": "让 OpenFuse 做什么？",
  "Your goal": "你的目标",
  "Build a three-month emergency fund": "建立三个月应急基金",
  "What does success look like?": "成功的样子是？",
  "Milestones (one per line)": "里程碑（每行一个）",
  "What are you watching?": "想关注什么？",
  "A table at my favorite restaurant": "常去餐厅的订位",
  "Try the built-in availability page": "试用内置示例页面",
  "Public page URL": "公开页面地址",
  "Notify me when": "通知我，当",
  "Check every (minutes)": "检查间隔（分钟）",
  "Welcome — set up your assistant": "欢迎——设置你的助手",
  "A minute now saves a hunt through settings later. Everything is optional.":
    "花一分钟，省去之后在设置里翻找。全部可选。",
  "API key (optional)": "API 密钥（可选）",
  "Save and start": "保存并开始",
  "Skip for now": "先跳过",
  "Search apps": "搜索应用",
  "Search connectors": "搜索连接器",
  "On your computer": "在你的电脑上",
  "Desktop notifications": "桌面通知",
  "A system notification when a task completes or needs your approval, even when the window is closed. Separate from background updates in chat.":
    "任务完成或需要你批准时弹出系统通知，即使窗口已关闭。与对话中的后台进展相互独立。",
  "System notifications": "系统通知",
  "The notification setting could not be saved.": "通知设置保存失败。",
  "Morning briefing": "晨间简报",
  "Summarize today's calendar and unread mail": "汇总今天的日程和未读邮件",
};
