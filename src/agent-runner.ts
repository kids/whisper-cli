// =============================================================================
// Agent Runner — orchestrates one (Platform + AI CLI) pair
// Merges feishu-cursor features: admin console, projects routing, /review, attachments
// =============================================================================
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { resolve } from "node:path";
import { hostname } from "node:os";
import type { AgentConfig, AiResult, CumulativeUsage, AgentState } from "./types";
import { emptyCumulativeUsage } from "./types";
import { FeishuClient, buildPromptWithAttachments } from "./platform/feishu";
import { SlackClient, slackCommandText } from "./platform/slack";
import { buildSessionChannelName } from "./channel-name";
import { WeComClient } from "./platform/wecom";
import { TelegramClient } from "./platform/telegram";
import { PLATFORM_LABEL, isChatKey, type ChatEvent, type ImClient } from "./platform/types";
import {
  runCodebuddy,
  stopCodebuddyRun,
  clearCodebuddySession,
  setCodebuddySession,
  getCodebuddySession,
  queryCodebuddyModels,
} from "./ai/codebuddy";
import {
  runCursor,
  stopCursorRun,
  clearCursorSession,
  setCursorSession,
  getCursorSession,
} from "./ai/cursor";
import {
  runCodex,
  stopCodexRun,
  clearCodexSession,
  setCodexSession,
  getCodexSession,
  getCodexDefaultModel,
} from "./ai/codex";
import {
  runClaude,
  stopClaudeRun,
  clearClaudeSession,
  setClaudeSession,
  getClaudeSession,
} from "./ai/claude";
import {
  runGemini,
  stopGeminiRun,
  clearGeminiSession,
  setGeminiSession,
  getGeminiSession,
  GEMINI_MODEL_ALIASES,
} from "./ai/gemini";
import {
  runPi,
  stopPiRun,
  clearPiSession,
  setPiSession,
  getPiSession,
} from "./ai/pi";
import {
  runDsh,
  stopDshRun,
  clearDshSession,
  setDshSession,
  getDshSession,
} from "./ai/dsh";
import { getProjects, loadProjects, matchProjectPrefix, parseProjectArg, routePrompt, watchProjects } from "./projects";
import { getChatInstructions } from "./announcement";
import {
  applyMemoryOps, chatOf, extractMemoryOps, forgetMemory, formatMemory, isWorkspaceMemory, joinInstructions, listMemory, memoryCommand,
} from "./memory";
import {
  RESET_ARGS, formatWorkspaceHint, getSavedWorkspace, parseSwitchWorkspaceIntent, resolveWorkspaceTarget, saveWorkspace,
  savedWorkspaces, workspaceCommandArg, type ChatWorkspace,
} from "./workspace";
import { repoRoot } from "./git";
import { flushRecent, recordTurn } from "./recent";
import { extractSendOps, formatSendHint, resolveOutgoing, sendRoots } from "./outgoing";
import {
  addWatch, buildReportPrompt, buildWakePrompt, cancelWatch, describeSpec, extractWatchOps, formatWatchContext, getWatch,
  isWatchNoteUpdate, listWatches, parseStopWatchIntent, parseWatchNote, parseWatchSpec, planStopWatches,
  registerWatchHost, renderWatchCard, setWatchNote, startWatches, tickWatches, updateWatch, watchCommandKind,
  type CheckResult, type Watch,
} from "./watch";
import {
  buildReviewPrompt,
  parseReviewCommand,
  wrapWithProjectPrompt,
  wrapWithWorkspaceHint,
} from "./prompt";

/** Strip leftover [[task]] / [[团队]] lines (orc removed; agents may still emit them). */
function stripTaskProtocol(text: string): string {
  let fence = false;
  const keep: string[] = [];
  for (const line of (text || "").split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    if (!fence && /^[ \t>*-]*`?\[\[(task|团队|任务)\]\]\b/i.test(line)) continue;
    keep.push(line);
  }
  return keep.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
import { collectSysStatus } from "./sys-status";
import {
  bindTasks,
  formatRelativeTime,
  titleFromPrompt,
  type TaskApi,
} from "./tasks";

// ---------------------------------------------------------------------------
// Serial queue — per chat (replaces busy lock; messages queue up)
// ---------------------------------------------------------------------------

/** Strip [[watch]] / [[image]] / … protocol lines so streaming cards never show them raw. */
function stripProtocolForDisplay(text: string): string {
  let t = text || "";
  t = extractMemoryOps(t).text;
  t = extractWatchOps(t).text;
  t = stripTaskProtocol(t);
  t = extractSendOps(t).text;
  return t.replace(/\n{3,}/g, "\n\n").trim();
}

const CHAT_QUEUES = new Map<string, Promise<void>>();
function enqueue(chatId: string, task: () => Promise<void>): void {
  const prev = CHAT_QUEUES.get(chatId) ?? Promise.resolve();
  const queued = CHAT_QUEUES.has(chatId);
  if (queued) console.log(`[queue] chat=${chatId.slice(0, 8)} queued behind in-flight turn`);
  const next = prev
    .catch(() => {})
    .then(async () => {
      const t0 = Date.now();
      console.log(`[queue] chat=${chatId.slice(0, 8)} turn start`);
      try {
        await task();
      } finally {
        console.log(`[queue] chat=${chatId.slice(0, 8)} turn end ${Date.now() - t0}ms`);
      }
    })
    .catch((e) => console.error("[queue] task error:", e))
    .finally(() => {
      if (CHAT_QUEUES.get(chatId) === next) CHAT_QUEUES.delete(chatId);
    });
  CHAT_QUEUES.set(chatId, next);
}

// ---------------------------------------------------------------------------
// Session store — per agent (chat_id -> thread/session_id)
// ---------------------------------------------------------------------------

/** Per-chat workspace: explicit setting (src/workspace.ts, persisted) > registered task > WORKDIR */
const chatWorkspace = new Map<string, ChatWorkspace>();

// ---------------------------------------------------------------------------
// Agent state persistence
// ---------------------------------------------------------------------------

/** Push chat→session into the AI module Map that runXxx actually reads. */
function pushSessionToAi(aiCli: AgentConfig["aiCli"], chatId: string, sid: string): void {
  if (aiCli === "codebuddy") setCodebuddySession(chatId, sid);
  else if (aiCli === "cursor") setCursorSession(chatId, sid);
  else if (aiCli === "codex") setCodexSession(chatId, sid);
  else if (aiCli === "claude") setClaudeSession(chatId, sid);
  else if (aiCli === "gemini") setGeminiSession(chatId, sid);
  else if (aiCli === "pi") setPiSession(chatId, sid);
  else if (aiCli === "dsh") setDshSession(chatId, sid);
}

/** Session ids are not portable between CLIs (cursor: UUID, dsh: "session-<uuid>"). */
function sessionFitsBackend(aiCli: AgentConfig["aiCli"], sid: string): boolean {
  if (aiCli === "cursor") return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sid);
  if (aiCli === "dsh") return /^session-[0-9a-f-]{36}$/i.test(sid);
  return true;
}

// ---------------------------------------------------------------------------
// Usage footer — per-turn + cumulative
// ---------------------------------------------------------------------------

function formatUsageFooter(
  chatId: string,
  model: string | null,
  usage: NonNullable<AiResult["usage"]>,
  cumUsage: Map<string, CumulativeUsage>,
  scheduleSave: () => void,
): string {
  const turnTotal = usage.inputTokens + usage.outputTokens + (usage.cacheReadTokens || 0) + (usage.cacheWriteTokens || 0);
  if (turnTotal === 0) return "";

  const cum = cumUsage.get(chatId) ?? emptyCumulativeUsage();
  cum.inputTokens += usage.inputTokens;
  cum.outputTokens += usage.outputTokens;
  cum.cacheReadTokens += usage.cacheReadTokens || 0;
  cum.cacheWriteTokens += usage.cacheWriteTokens || 0;
  cum.turns += 1;
  cumUsage.set(chatId, cum);
  scheduleSave();

  const fmt = (n: number) => n.toLocaleString("en-US");
  const cumTotal = cum.inputTokens + cum.outputTokens + cum.cacheReadTokens + cum.cacheWriteTokens;
  const bj = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
    hour12: false,
  }).format(new Date()).replace(", ", " ");

  const parts: string[] = [`\`${model || "default"}\``];
  let turnStr = `🎫 本轮 ${fmt(turnTotal)} tokens`;
  const detail: string[] = [];
  if (usage.inputTokens) detail.push(`↑${fmt(usage.inputTokens)}`);
  if (usage.outputTokens) detail.push(`↓${fmt(usage.outputTokens)}`);
  if (usage.cacheReadTokens) detail.push(`⚡命中${fmt(usage.cacheReadTokens)}`);
  if (detail.length) turnStr += `（${detail.join(" ")}）`;
  parts.push(turnStr);
  parts.push(`📊 累计 ${fmt(cumTotal)} tokens / ${cum.turns} 条`);
  parts.push(`🕒 ${bj}`);

  return `\n\n---\n${parts.join("  ·  ")}`;
}

function isStopCommand(text: string): boolean {
  return /^\/(stop|cancel|停止|终止|中止|abort)\s*$/i.test(text.trim());
}

// ---------------------------------------------------------------------------
// Agent runner class
// ---------------------------------------------------------------------------

export interface AgentBins {
  codebuddyBin?: string;
  cursorAgentBin?: string;
  codexBin?: string;
  claudeBin?: string;
  geminiBin?: string;
  piBin?: string;
  dshBin?: string;
}

export class AgentRunner {
  private config: AgentConfig;
  private im?: ImClient;
  private workdir: string;
  private bins: AgentBins;
  private statePath: string;
  private tasks: TaskApi;
  private sessions = new Map<string, string>();
  private models = new Map<string, string>();
  private cumUsage = new Map<string, CumulativeUsage>();
  private saveTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    config: AgentConfig,
    workdir: string,
    bins: AgentBins = {},
    stateDir?: string,
  ) {
    this.config = config;
    this.workdir = workdir;
    this.bins = bins;
    this.statePath = resolve(
      stateDir || workdir,
      `state_${config.index}.json`,
    );
    this.tasks = bindTasks(config.index);

    // Load into this runner's Maps, then hydrate AI module Maps (codex threads / cursor sessions / …)
    const loadedSessions = this.loadAgentState();
    for (const [chatId, sid] of Object.entries(loadedSessions)) {
      if (!sessionFitsBackend(config.aiCli, sid)) {
        this.sessions.delete(chatId); // left over from another backend; keep the file entry for that backend
        console.warn(`[state] skip foreign session chat=${chatId.slice(0, 8)} sid=${sid.slice(0, 24)}`);
        continue;
      }
      pushSessionToAi(config.aiCli, chatId, sid);
    }

    if (config.adminChatId) this.tasks.setAdminChat(config.adminChatId);

    // Hydrate chatWorkspace from registered tasks; also backfill session if state file lacked it
    for (const t of this.tasks.listTasks(true)) {
      chatWorkspace.set(t.chatId, { workspace: t.workspace, label: t.projectLabel });
      if (t.cursorSessionId && sessionFitsBackend(config.aiCli, t.cursorSessionId)) {
        this.rememberSession(t.chatId, t.cursorSessionId, { persist: false });
      }
    }
    // Explicit per-chat settings (/工作区, 「把工作目录切到 …」, `项目名:指令`) win over task defaults
    for (const [chatId, ws] of Object.entries(savedWorkspaces())) chatWorkspace.set(chatId, ws);
  }

  async start(): Promise<void> {
    const { platform } = this.config;

    loadProjects();
    watchProjects(() => console.log(`[${this.label}] projects.json reloaded`));

    let im: ImClient;
    if (platform === "feishu") {
      if (!this.config.feishu) throw new Error("Missing Feishu config");
      im = new FeishuClient(this.config.feishu);
    } else if (platform === "wecom") {
      if (!this.config.wecom) throw new Error("Missing WeCom config");
      im = new WeComClient(this.config.wecom);
    } else if (platform === "slack") {
      if (!this.config.slack) throw new Error("Missing Slack config");
      im = new SlackClient(this.config.slack);
    } else {
      if (!this.config.telegram) throw new Error("Missing Telegram config");
      im = new TelegramClient(this.config.telegram);
    }
    this.im = im;
    im.onMessage(this.handleMessage.bind(this));
    await im.start();
    console.log(`[${this.label}] ${PLATFORM_LABEL[platform]} started (adminMode=${!!this.config.adminMode})`);
    await this.recoverInflight(im);
    {
      // long-running work: probe on a timer, update cards, wake the agent when something happens
      registerWatchHost(this.config.name, {
        card: async (w) => { if (w.cardId) await this.im?.updateCardMessage(w.cardId, renderWatchCard(w)); },
        fire: (w, r) => this.onWatchFire(w, r),
        report: (w, r) => this.onWatchReport(w, r),
      });
      startWatches();

      if (this.config.adminMode) {
        const adminChat = this.config.adminChatId || this.tasks.getStore().adminChatId;
        if (adminChat) {
          const p = this.commandPrefix;
          const slack = this.config.platform === "slack";
          setTimeout(() => {
            this.im?.sendMarkdown(adminChat, [
              `**${this.config.name} 已上线**`,
              slack
                ? `私聊发 \`${p}help\` 或 \`${p}new <项目>\``
                : `私聊发 \`${p}帮助\` 或 \`${p}新任务 测试\``,
              `${slack ? "工作频道" : "工作群"}内直接对话；\`${p}review\` 审视上一轮；\`${p}stop\` 终止`,
            ].join("\n")).catch((e) => console.warn("[startup notify]", e));
          }, 3000);
        }
      }
    }

    for (const sig of ["SIGINT", "SIGTERM"] as const) {
      process.on(sig, () => {
        this.flushState();
        flushRecent();
      });
    }
  }

  /**
   * Record sessionId in this runner's sessions Map (what writeStateNow persists)
   * and mirror it into the AI module Map (what the next run resumes from).
   */
  private rememberSession(chatId: string, sid: string, opts?: { persist?: boolean }): void {
    this.sessions.set(chatId, sid);
    pushSessionToAi(this.config.aiCli, chatId, sid);
    if (opts?.persist !== false) this.scheduleSave();
  }

  private loadAgentState(): Record<string, string> {
    if (!existsSync(this.statePath)) return {};
    try {
      const data: AgentState = JSON.parse(readFileSync(this.statePath, "utf8"));
      const loadedSessions = data?.sessions ?? {};
      if (data?.sessions) {
        for (const [k, v] of Object.entries(data.sessions)) this.sessions.set(k, v);
      }
      if (data?.models) {
        for (const [k, v] of Object.entries(data.models)) this.models.set(k, v);
      }
      if (data?.tokens) {
        for (const [k, v] of Object.entries(data.tokens)) this.cumUsage.set(k, v);
      }
      console.log(`[state] ${this.statePath.split("/").pop()} loaded ${Object.keys(loadedSessions).length} sessions, ${this.models.size} models, ${this.cumUsage.size} usage records`);
      return loadedSessions;
    } catch (e) {
      console.error(`[state] failed to load ${this.statePath}:`, e);
      return {};
    }
  }

  private scheduleSave(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.writeStateNow();
    }, 300);
  }

  private writeStateNow(): void {
    const payload: AgentState = {
      sessions: Object.fromEntries(this.sessions),
      models: Object.fromEntries(this.models),
      tokens: Object.fromEntries(this.cumUsage),
      savedAt: new Date().toISOString(),
    };
    const tmp = this.statePath + ".tmp";
    try {
      writeFileSync(tmp, JSON.stringify(payload, null, 2), "utf8");
      renameSync(tmp, this.statePath);
    } catch (e) {
      console.error(`[state] failed to write ${this.statePath}:`, e);
    }
  }

  private flushState(): void {
    if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = null; }
    this.writeStateNow();
  }

  // -----------------------------------------------------------------------
  // Message handler — enters serial queue
  // -----------------------------------------------------------------------

  private handleMessage(ev: ChatEvent): void {
    const cmdEv = this.commandEvent(ev);
    if (isStopCommand(cmdEv.text)) {
      this.handleStop(cmdEv);
      return;
    }
    enqueue(ev.chatId, () => this.processMessage(ev));
  }

  /** Command prefix shown to users: Slack uses `!` (Slack intercepts `/`), others `/`. */
  private get commandPrefix(): string {
    return this.config.platform === "slack" ? "!" : "/";
  }

  /** Slack turns a leading `!cmd` into `/cmd` before the shared handlers; original text is kept for non-commands. */
  private commandEvent(ev: ChatEvent): ChatEvent {
    if (this.config.platform !== "slack") return ev;
    const text = slackCommandText(ev.text);
    return text === ev.text ? ev : { ...ev, text };
  }

  /** {device}-{harness}-{project} for Slack private channels. */
  private slackChannelName(project: string): string {
    const device = this.config.device || hostname().split(".")[0] || "device";
    return buildSessionChannelName(device, this.config.aiCli, project);
  }

  private slackProjectArgError(raw: string): string {
    const token = raw.trim().split(/\s+/)[0]?.replace(/[:：]+$/, "") || raw.trim();
    const names = Object.keys(getProjects().projects);
    const p = this.commandPrefix;
    return [
      token ? `未知项目「${token}」。` : "",
      `用法：\`${p}new <项目>\`（可选 \`<项目>:首条指令\`），频道名会自动生成 {device}-{harness}-{project}。`,
      names.length ? `可用项目：${names.map((n) => `\`${n}\``).join(" ")}` : "（projects.json 里还没有配置项目）",
    ].filter(Boolean).join("\n");
  }

  private async processMessage(ev: ChatEvent): Promise<void> {
    const supported = new Set(["text", "post", "file", "image"]);
    if (!supported.has(ev.messageType)) {
      console.warn(`[跳过] 不支持的消息类型 type=${ev.messageType} chat=${ev.chatId.slice(0, 8)}`);
      await this.im?.sendToChat(
        ev.chatId,
        `暂不支持该消息类型（${ev.messageType}）。请发文字 / 富文本 / 图片 / 文件。`,
      );
      return;
    }
    const text = ev.text.trim();
    if (!text && ev.attachments.length === 0) {
      console.warn(
        `[跳过] 空内容 type=${ev.messageType} chat=${ev.chatId.slice(0, 8)} raw=${ev.content?.slice(0, 200) || ""}`,
      );
      await this.im?.sendToChat(
        ev.chatId,
        "收到消息但未能解析出文字内容。请改发纯文本，或把链接/正文直接粘贴发送。",
      );
      return;
    }

    if (this.config.allowlist.size > 0 && !this.config.allowlist.has(ev.senderOpenId)) {
      await this.im?.sendToChat(ev.chatId, "⛔ Not authorized.");
      return;
    }

    // Admin console mode: p2p = management only
    if (this.config.adminMode) {
      const isP2p = ev.chatType === "p2p" || this.tasks.isAdminChat(ev.chatId, this.config.adminChatId);
      if (isP2p) {
        await this.handleAdminMessage(ev);
        return;
      }
      // Group must be a registered task
      const task = this.tasks.getTaskByChatId(ev.chatId);
      if (!task) {
        const p = this.commandPrefix;
        await this.im?.sendToChat(
          ev.chatId,
          this.config.platform === "slack"
            ? `此频道未注册或已归档。请在 Bot 私聊（DM）发 \`${p}new <项目>\` 创建。`
            : "此群未注册或已归档。请在 Bot 私聊发 `/新任务` 创建。",
        );
        return;
      }
    }

    const handled = await this.handleCommand(ev);
    if (handled) return;

    // 「把工作目录切到 …」/ `项目名:指令`: switched by code (persisted); a trailing instruction goes on as the message
    if (ev.attachments.length === 0) {
      const rest = await this.switchWorkspaceByWords(ev);
      if (rest === null) return;
      if (rest !== undefined) ev = { ...ev, text: rest };
    }

    // 「停掉监控」「别盯了」: short, unambiguous → handled by code, no model turn
    if (ev.attachments.length === 0 && await this.stopWatchesByWords(ev)) return;

    await this.runAiAndReply(ev);
  }

  // -----------------------------------------------------------------------
  // Admin console (feishu-cursor style)
  // -----------------------------------------------------------------------

  private async handleAdminMessage(ev: ChatEvent): Promise<void> {
    ev = this.commandEvent(ev);
    const im = this.im!;
    const trimmed = ev.text.trim();
    this.tasks.setAdminChat(ev.chatId);
    if (ev.senderOpenId) this.tasks.setAdminOpenId(ev.senderOpenId);

    if (!trimmed) return;

    const slack = this.config.platform === "slack";
    const p = this.commandPrefix;

    if (/^\/(help|帮助)\s*$/i.test(trimmed)) {
      const projects = Object.keys(getProjects().projects);
      const cmdRows = slack
        ? [
            `- \`${p}new <项目>\` — 建私有频道并开始新 session（频道名 {device}-{harness}-{project}）`,
            `- \`${p}new <项目>:首条指令\` — 建频道并立即执行`,
            `- \`${p}list\` — 活跃任务频道`,
            `- \`${p}archive 编号\` — 归档任务（频道保留，不再响应）`,
            `- \`${p}status\` — 服务状态`,
            `- \`${p}help\` — 本帮助`,
          ]
        : [
            "- `/新任务 标题` — 建群并开始新 session",
            "- `/新任务 finch:首条指令` — 建群并立即执行",
            "- `/列表` — 活跃任务群",
            "- `/归档 编号` — 归档任务（群保留，不再响应）",
            "- `/状态` — 服务状态",
            "- `/help` — 本帮助",
          ];
      await im.sendMarkdown(ev.chatId, [
        `**${this.config.name} 管理台**（私聊专用）`,
        "",
        ...cmdRows,
        "",
        slack
          ? `**工作频道内**直接发消息即可与 AI 对话（支持 \`项目名:指令\`；命令前缀用 \`${p}\`，如 \`${p}stop\`、\`${p}review\`）`
          : "**工作群内**直接发消息即可与 AI 对话（支持 `项目名:指令`）",
        slack ? "" : "工作群内 `/stop` 终止；`/review` 审视上一轮回复",
        "",
        projects.length ? `项目: ${projects.join("、")}` : "（未配置 projects.json）",
      ].join("\n"));
      return;
    }

    const newTask = trimmed.match(/^\/(新任务|new|task)\s+(.+)/is);
    if (newTask) {
      const rest = newTask[2].trim();
      if (slack) {
        const parsed = parseProjectArg(rest);
        if (!parsed) {
          await im.sendToChat(ev.chatId, this.slackProjectArgError(rest));
          return;
        }
        const target = resolveWorkspaceTarget(parsed.key);
        if (!target.ok) {
          await im.sendToChat(ev.chatId, target.reason);
          return;
        }
        const title = parsed.prompt ? titleFromPrompt(parsed.prompt) : parsed.key;
        await this.createNewTask(ev, title, parsed.prompt || undefined, {
          channelName: this.slackChannelName(parsed.key),
          project: parsed.key,
          workspace: target.ws.workspace,
        });
        return;
      }
      const projectRoute = rest.match(/^(\S+?)[:\uff1a]\s*(.+)/s);
      if (projectRoute && getProjects().projects[projectRoute[1].toLowerCase()]) {
        await this.createNewTask(ev, titleFromPrompt(projectRoute[2]), rest);
      } else {
        await this.createNewTask(ev, titleFromPrompt(rest));
      }
      return;
    }

    if (/^\/(新任务|new|task)\s*$/i.test(trimmed)) {
      await im.sendToChat(
        ev.chatId,
        slack
          ? `请提供项目名，例如：\`${p}new ${Object.keys(getProjects().projects)[0] || "whisper-cli"}\``
          : "请提供任务标题，例如：`/新任务 重构 auth`",
      );
      return;
    }

    if (/^\/(列表|list|任务)\s*$/i.test(trimmed)) {
      const tasks = this.tasks.listTasks(true);
      if (tasks.length === 0) {
        await im.sendToChat(
          ev.chatId,
          slack ? `暂无活跃任务。发送 \`${p}new <项目>\` 创建。` : "暂无活跃任务。发送 `/新任务 标题` 创建。",
        );
        return;
      }
      const lines = tasks.map((t, i) => {
        const sess = t.cursorSessionId ? `\`${t.cursorSessionId.slice(0, 8)}\`` : "（未开始）";
        return `**${i + 1}. ${t.title}** [${t.projectLabel}]\n   ${formatRelativeTime(t.lastActiveAt)} · session ${sess}\n   \`${t.chatId}\``;
      });
      await im.sendMarkdown(
        ev.chatId,
        `**活跃任务 (${tasks.length})**\n\n${lines.join("\n\n")}\n\n归档: \`${slack ? `${p}archive` : "/归档"} 编号\``,
      );
      return;
    }

    const archiveCmd = trimmed.match(/^\/(归档|archive)\s+(.+)/i);
    if (archiveCmd) {
      const arg = archiveCmd[2].trim();
      const tasks = this.tasks.listTasks(true);
      let task = this.tasks.findTask(arg);
      const num = Number.parseInt(arg, 10);
      if (!task && !Number.isNaN(num) && num >= 1 && num <= tasks.length) {
        task = tasks[num - 1];
      }
      if (!task) {
        await im.sendToChat(ev.chatId, `未找到任务「${arg}」。发送 \`${slack ? `${p}list` : "/列表"}\` 查看。`);
        return;
      }
      this.tasks.archiveTask(task.chatId);
      await im.sendToChat(
        task.chatId,
        slack ? "📦 此任务已由管理台归档，频道内消息不再触发 AI。" : "📦 此任务已由管理台归档，群内消息不再触发 AI。",
      );
      await im.sendMarkdown(
        ev.chatId,
        `已归档: **${task.title}**\n${slack ? "频道" : "群"} \`${task.chatId}\` 仍保留。`,
      );
      return;
    }

    if (/^\/(status|状态)\s*$/i.test(trimmed)) {
      const tasks = this.tasks.listTasks(true);
      const projects = getProjects();
      await im.sendMarkdown(ev.chatId, [
        `**${this.config.name}**`,
        `AI CLI: \`${this.config.aiCli}\``,
        `默认项目: ${projects.default_project || "(无)"}`,
        `活跃任务: ${tasks.length} 个`,
        `管理私聊: \`${this.tasks.getStore().adminChatId || ev.chatId}\``,
      ].join("\n"));
      return;
    }

    if (trimmed.startsWith("/")) {
      await im.sendToChat(ev.chatId, `未知管理指令。发送 \`${p}help\` 查看。\n普通指令请在工作${slack ? "频道" : "群"}内发送。`);
      return;
    }

    await im.sendMarkdown(ev.chatId, slack
      ? [
          "这是 **管理私聊**，不直接执行 AI。",
          "",
          `- \`${p}new <项目>\` — 建私有频道开新 session`,
          `- \`${p}new <项目>:首条指令\` — 建频道并立即执行`,
          `- \`${p}list\` — 查看任务频道`,
          "",
          "已有任务频道？进频道直接对话即可。",
        ].join("\n")
      : [
          "这是 **管理私聊**，不直接执行 AI。",
          "",
          "- `/新任务 重构 auth` — 建群开新 session",
          "- `/列表` — 查看任务群",
          "",
          "已有任务群？进群直接对话即可。",
        ].join("\n"));
  }

  private async createNewTask(
    ev: ChatEvent,
    title: string,
    firstPrompt?: string,
    opts?: { channelName?: string; project?: string; workspace?: string },
  ): Promise<void> {
    const im = this.im!;
    if (!im.createSessionChat) {
      await im.sendToChat(ev.chatId, `${PLATFORM_LABEL[im.platform]}机器人不能自己建群；请手动拉群后把机器人加进来。`);
      return;
    }
    const routed = opts?.workspace
      ? { workspace: opts.workspace, label: opts.project || getProjects().default_project || "default", prompt: firstPrompt || "" }
      : firstPrompt
        ? routePrompt(firstPrompt)
        : routePrompt("", { workspace: this.workdir, label: getProjects().default_project || "default" });
    const groupName = opts?.channelName || `🤖 ${this.config.aiCli} · ${title}`.slice(0, 50);
    const slack = this.config.platform === "slack";
    const p = this.commandPrefix;

    try {
      await im.sendToChat(ev.chatId, `${slack ? "正在创建频道" : "正在创建群"}「${groupName}」…`);
      const openId = ev.senderOpenId || this.tasks.getStore().adminOpenId;
      if (!openId) {
        await im.sendToChat(ev.chatId, slack ? "未知 Slack 用户 id，请先在私聊发一条消息。" : "未知用户 open_id，请先在私聊发一条消息。");
        return;
      }

      const { chatId, message } = await im.createSessionChat!(groupName, openId);
      if (!chatId) {
        await im.sendToChat(ev.chatId, `❌ 创建失败\n${message}`);
        return;
      }

      this.tasks.addTask({
        chatId,
        title,
        workspace: routed.workspace,
        projectLabel: routed.label,
      });
      chatWorkspace.set(chatId, { workspace: routed.workspace, label: routed.label });

      await im.sendMarkdown(chatId, [
        `**${groupName}** 已就绪`,
        `- 工作区: \`${routed.label}\` → ${routed.workspace}`,
        `- 在此${slack ? "频道" : "群"}对话即与 ${this.config.aiCli} 交互`,
        `- \`${p}stop\` 终止；\`${p}review\` 审视上一轮；每轮末尾附 token 用量`,
        `- 管理请回 Bot 私聊发 \`${p}list\` \`${p}archive\``,
      ].join("\n"));

      await im.sendMarkdown(ev.chatId, [
        `✅ 已创建任务${slack ? "频道" : "群"}`,
        `- 标题: **${title}**`,
        `- chat_id: \`${chatId}\``,
        firstPrompt ? `- 正在${slack ? "频道" : "群"}内执行首条指令…` : `- 请进${slack ? "频道" : "群"}发送第一条指令`,
      ].join("\n"));

      if (firstPrompt) {
        await this.runAiAndReply({
          ...ev,
          chatId,
          chatType: "group",
          text: routed.prompt,
          attachments: [],
          messageType: "text",
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await im.sendToChat(ev.chatId, `❌ 创建任务群失败\n\n${msg.slice(0, 1500)}`);
    }
  }

  // -----------------------------------------------------------------------
  // /stop handler — bypasses queue
  // -----------------------------------------------------------------------

  private handleStop(ev: ChatEvent): void {
    const stopped = this.stopRunByKey(ev.chatId);
    if (stopped) {
      this.im?.sendToChat(ev.chatId, "⏹️ 正在停止…");
    } else {
      this.im?.sendToChat(ev.chatId, "当前没有运行中的任务。");
    }
  }

  /** Kill a running task for an arbitrary session key */
  private stopRunByKey(key: string): boolean {
    const { aiCli } = this.config;
    if (aiCli === "codebuddy") return stopCodebuddyRun(key);
    if (aiCli === "cursor") return stopCursorRun(key);
    if (aiCli === "codex") return stopCodexRun(key);
    if (aiCli === "claude") return stopClaudeRun(key);
    if (aiCli === "gemini") return stopGeminiRun(key);
    if (aiCli === "pi") return stopPiRun(key);
    if (aiCli === "dsh") return stopDshRun(key);
    return false;
  }

  // -----------------------------------------------------------------------
  // Commands (work groups + non-admin mode)
  // -----------------------------------------------------------------------

  private async handleCommand(ev: ChatEvent): Promise<boolean> {
    ev = this.commandEvent(ev);
    const text = ev.text.trim();
    const im = this.im!;
    const chatId = ev.chatId;
    const p = this.commandPrefix;

    // /记住 /记忆 — per-chat memory (src/memory.ts)
    const memReply = memoryCommand(chatId, text);
    if (memReply) {
      await im.sendMarkdown(chatId, memReply);
      return true;
    }

    // /工作区 — per-chat workspace (src/workspace.ts)
    const wsArg = workspaceCommandArg(text);
    if (wsArg !== undefined) {
      await im.sendMarkdown(chatId, this.handleWorkspaceCommand(chatId, wsArg));
      return true;
    }

    // /watch — long-running job monitors (src/watch.ts)
    const wc = watchCommandKind(text);
    if (wc) {
      await im.sendMarkdown(chatId, await this.handleWatchCommand(chatId, wc));
      return true;
    }

    // /review — critique previous reply (feishu-cursor)
    const reviewCmd = parseReviewCommand(text);
    if (reviewCmd) {
      const sid = this.getSessionId(chatId);
      if (!sid) {
        await im.sendToChat(chatId, `还没有可审视的上一条回复。请先发送一条指令并等待回复后再 \`${p}review\`。`);
        return true;
      }
      const prompt = buildReviewPrompt(reviewCmd.focus || undefined);
      await this.runAiAndReply({ ...ev, text: prompt, attachments: [] }, { kind: "review", rawPrompt: true });
      return true;
    }

    if (text === "/reset" || text === "/重置") {
      this.clearSession(chatId);
      await im.sendToChat(chatId, "🔄 会话已重置。Token 累计清零。");
      return true;
    }

    if (text === "/help" || text === "/帮助") {
      const p = this.commandPrefix;
      const slack = this.config.platform === "slack";
      const extra = this.config.adminMode
        ? [
            "",
            slack
              ? `**管理台（私聊）:** \`${p}new <项目>\` \`${p}list\` \`${p}archive\``
              : `**管理台（私聊）:** \`/新任务\` \`/列表\` \`/归档\``,
            slack
              ? `**工作频道:** 直接对话；\`项目名:指令\` 路由；\`${p}review\` 审视`
              : `**工作群:** 直接对话；\`项目名:指令\` 路由；\`/review\` 审视`,
          ]
        : [];
      await im.sendMarkdown(chatId, [
        `**${this.config.name}** | \`${this.config.aiCli}\` → \`${this.config.platform}\``,
        "",
        "**直接说话就行**，例如：",
        "• 「画一下 loss 曲线发群里」「把报告整理成 html 发我」",
        "• 「后台跑这个训练，跑完或出错叫我」「停掉监控」「别盯了」",
        "• 「记住：GPU 机器只有 2 张卡」",
        "",
        `**兜底命令**${slack ? "（Slack 前缀用 `!`，因为 `/` 会被 Slack 拦截）" : ""}：`,
        `• \`${p}stop\`（\`${p}cancel\` \`${p}停止\`）— 立即终止当前运行`,
        `• \`${p}reset\` — 重置会话 + 清零累计 token`,
        `• \`${p}model [id]\` — 查看/切换模型（\`${p}model default\` 恢复默认）`,
        ...(this.config.platform === "feishu"
          ? ["• `/new [name]` — 创建新飞书群 = 全新独立会话"]
          : slack
            ? [`• \`${p}new <项目>\` — 创建新 Slack 私有频道 = 全新独立会话`]
            : []),
        `• \`${p}review [焦点]\` — 审视上一轮回复`,
        `• \`${p}status\` — 当前状态 + 机器资源`,
        `• \`${p}工作区 [路径|项目名|默认]\` — 查看/切换本群工作区（也可以说「把工作目录切到 …」）`,
        `• \`${p}watch\` \`${p}记忆\` — 查看监控 / 本群记忆`,
        ...extra,
      ].join("\n"));
      return true;
    }

    if (text === "/status" || text === "/状态" || text === "/sys") {
      const model = this.getEffectiveModel(chatId);
      const ws = this.workspaceOf(chatId);
      await im.sendMarkdown(chatId, [
        `**${this.config.name}**`,
        `平台: \`${this.config.platform}\``,
        `AI CLI: \`${this.config.aiCli}\``,
        `当前模型: \`${model}\``,
        `工作区: \`${ws.label}\` → ${ws.workspace}`,
        "",
        "---",
        "",
        collectSysStatus(),
      ].join("\n"));
      return true;
    }

    if (text === "/model" || text.startsWith("/model ")) {
      return this.handleModelCommand(ev);
    }

    // In admin mode, /new is only for p2p (handled above); keep /new for non-admin
    if (!this.config.adminMode && (text === "/new" || text.startsWith("/new "))) {
      return this.handleNewCommand(ev);
    }

    return false;
  }

  // -----------------------------------------------------------------------
  // Workspace (src/workspace.ts)
  // -----------------------------------------------------------------------

  private workspaceOf(chatId: string): ChatWorkspace {
    return chatWorkspace.get(chatId) || { workspace: this.workdir, label: getProjects().default_project || "default" };
  }

  /**
   * Set (or reset to WORKDIR with `undefined`) a chat's workspace, persisted.
   * A real change drops the single-agent session (CLI transcripts are cwd-bound);
   * memory items claiming a workdir are removed either way.
   */
  private setWorkspace(chatId: string, next: ChatWorkspace | undefined): { changed: boolean; forgot: number[] } {
    const before = this.workspaceOf(chatId).workspace;
    if (next) chatWorkspace.set(chatId, next);
    else chatWorkspace.delete(chatId);
    saveWorkspace(chatId, next);
    const now = this.workspaceOf(chatId);
    const task = this.tasks.getTaskByChatId(chatId);
    if (task) { task.workspace = now.workspace; task.projectLabel = now.label; this.tasks.save(); }
    const changed = before !== now.workspace;
    if (changed) { this.clearAiKey(chatId); this.scheduleSave(); }
    const stale = listMemory(chatId).filter((i) => isWorkspaceMemory(i.text)).map((i) => i.id);
    const forgot = stale.length ? forgetMemory(chatId, stale) : [];
    return { changed, forgot };
  }

  private describeWorkspace(ws: ChatWorkspace): string {
    const repo = repoRoot(ws.workspace);
    return repo
      ? `是 git 仓库${repo !== ws.workspace ? `（仓库根 ${repo}）` : ""}`
      : "不是 git 仓库";
  }

  private switchReply(ws: ChatWorkspace, r: { changed: boolean; forgot: number[] }): string {
    return [
      r.changed ? `📂 本群工作区已切到 \`${ws.label}\` → ${ws.workspace}` : `📂 本群工作区本来就是 \`${ws.label}\` → ${ws.workspace}`,
      `- ${this.describeWorkspace(ws)}`,
      r.changed ? "- 对话上下文从头开始（token 累计保留）" : "",
      r.forgot.length ? `- 记忆里旧的工作目录说法已删掉：${r.forgot.map((i) => `[${i}]`).join(" ")}` : "",
    ].filter(Boolean).join("\n");
  }

  /** `/工作区` (show) · `/工作区 <路径|项目名>` · `/工作区 默认` */
  private handleWorkspaceCommand(chatId: string, arg: string): string {
    if (!arg) {
      const ws = this.workspaceOf(chatId);
      const saved = getSavedWorkspace(chatId);
      const names = Object.keys(getProjects().projects);
      return [
        `**本群工作区**：\`${ws.label}\` → ${ws.workspace}${saved ? "" : "（默认）"}`,
        `- ${this.describeWorkspace(ws)}`,
        "",
        `切换：\`${this.commandPrefix}工作区 <绝对路径或项目名>\`，或直接说「把工作目录切到 …」；\`${this.commandPrefix}工作区 默认\` 恢复默认。`,
        names.length ? `项目：${names.map((n) => `\`${n}\``).join(" ")}` : "（projects.json 里还没有配置项目，只能给绝对路径）",
      ].join("\n");
    }
    if (RESET_ARGS.test(arg)) {
      const r = this.setWorkspace(chatId, undefined);
      return this.switchReply(this.workspaceOf(chatId), r);
    }
    const res = resolveWorkspaceTarget(arg);
    if (!res.ok) return `❌ ${res.reason}`;
    return this.switchReply(res.ws, this.setWorkspace(chatId, res.ws));
  }

  /**
   * 「把工作目录切到 X」「切到 worldout 项目」「worldout: 跑测试」.
   * undefined = not a switch; null = fully handled; string = switched, continue with this text.
   */
  private async switchWorkspaceByWords(ev: ChatEvent): Promise<string | null | undefined> {
    const chatId = ev.chatId;
    const pre = matchProjectPrefix(ev.text);
    if (pre) {
      const res = resolveWorkspaceTarget(pre.key);
      if (!res.ok) { await this.im!.sendMarkdown(chatId, `❌ ${res.reason}`); return null; }
      const r = this.setWorkspace(chatId, res.ws);
      if (r.changed || r.forgot.length) await this.im!.sendMarkdown(chatId, this.switchReply(res.ws, r));
      return pre.prompt;
    }
    const intent = parseSwitchWorkspaceIntent(ev.text);
    if (!intent) return undefined;
    const res = resolveWorkspaceTarget(intent.target);
    if (!res.ok) {
      if (!intent.explicit) return undefined;
      await this.im!.sendMarkdown(chatId, `❌ ${res.reason}\n\n工作区没有变，还是 \`${this.workspaceOf(chatId).workspace}\`。`);
      return null;
    }
    await this.im!.sendMarkdown(chatId, this.switchReply(res.ws, this.setWorkspace(chatId, res.ws)));
    return intent.rest ? intent.rest : null;
  }

  // -----------------------------------------------------------------------
  // Watches (src/watch.ts)
  // -----------------------------------------------------------------------

  private async handleWatchCommand(chatId: string, c: NonNullable<ReturnType<typeof watchCommandKind>>): Promise<string> {
    const mine = (id: number) => { const w = getWatch(id); return w && w.chatId === chatId ? w : undefined; };
    if (c.kind === "usage") {
      const p = this.commandPrefix;
      return `用法：\`${p}watch\` 列出；\`${p}watch stop <编号…>\` 停止（也可以直接说「停掉监控 #编号」）；\`${p}watch check <编号>\` 立即检查一次`;
    }
    if (c.kind === "stop") {
      return c.ids.map((id) => {
        if (!this.cancelAndRefresh(id, chatId)) return `监控 #${id} 不存在或已结束`;
        return `🛑 已停止监控 #${id}（被监控的进程不受影响）`;
      }).join("\n");
    }
    if (c.kind === "check") {
      const out: string[] = [];
      for (const id of c.ids) {
        const w = mine(id);
        if (!w) { out.push(`没有监控 #${id}`); continue; }
        if (w.status === "active") await tickWatches(Date.now(), id);
        out.push(renderWatchCard(getWatch(id)!));
      }
      return out.join("\n\n---\n\n");
    }
    const active = listWatches({ chatId, status: ["active"] });
    const done = listWatches({ chatId }).filter((w) => w.status !== "active").slice(-5);
    if (!active.length && !done.length) return "本群没有监控。让 agent「后台跑起来，跑完或出错叫我」，它会自己登记。";
    return [...active, ...done].map((w) => renderWatchCard(w)).join("\n\n---\n\n");
  }

  /** Cancel a watch and turn its progress card into the final "stopped" state */
  private cancelAndRefresh(id: number, chatId: string): boolean {
    if (!cancelWatch(id, chatId)) return false;
    const w = getWatch(id)!;
    if (w.cardId) void this.im?.updateCardMessage(w.cardId, renderWatchCard(w)).catch(() => {});
    return true;
  }

  /** Natural-language stop (src/watch.ts parseStopWatchIntent); false = not a stop request */
  private async stopWatchesByWords(ev: ChatEvent): Promise<boolean> {
    const intent = parseStopWatchIntent(ev.text);
    if (!intent) return false;
    const chatId = ev.chatId;
    const active = listWatches({ chatId, status: ["active"] });
    const say = (md: string) => this.im!.sendMarkdown(chatId, md);
    if (!active.length) { await say("本群没有进行中的监控。"); return true; }
    const plan = planStopWatches(ev.text, intent, active);
    const lines: string[] = [];
    for (const w of plan.stop) {
      if (this.cancelAndRefresh(w.id, chatId)) lines.push(`🛑 已停止监控 #${w.id}「${w.spec.title}」`);
    }
    if (plan.stop.length) lines.push("被监控的进程还在跑；要停进程请直接说。");
    for (const id of plan.missing) lines.push(`监控 #${id} 不存在或已经结束了。`);
    if (plan.ambiguous.length) {
      lines.push(
        `本群有 ${plan.ambiguous.length} 个监控，要停哪个？`,
        ...plan.ambiguous.map((w) => `- #${w.id} ${w.spec.title}：${w.summary}`),
        "说「停掉监控 #编号」，或者「监控全停了」。",
      );
    }
    console.log(`[${this.label}] watch stop by words: stop=${plan.stop.map((w) => w.id)} ambiguous=${plan.ambiguous.length}`);
    await say(lines.join("\n"));
    return true;
  }

  /**
   * A watch hit its condition. Do NOT paste probe dumps into the chat — that was the
   * unreadable "监控更新". Evidence stays internal for the agent; humans only see
   * what the agent later writes (note / report).
   */
  private async onWatchFire(w: Watch, r: CheckResult): Promise<void> {
    if (!w.spec.onWake) {
      // notify-only: one short line, no log/metrics dump
      await this.im?.sendMarkdown(w.chatId, `监控 #${w.id} ${w.spec.title}：${w.fired?.reason ?? r.fire?.reason ?? "已触发"}`).catch(() => {});
      return;
    }
    const ev: ChatEvent = {
      messageId: `watch-${w.id}`, chatId: w.chatId, chatType: "group", messageType: "text",
      text: buildWakePrompt(w, r), senderOpenId: "", content: "", attachments: [],
    };
    // through the chat's serial queue: never overlaps a turn the user started
    enqueue(w.chatId, () => this.runAiAndReply(ev, { kind: "wake" }));
  }

  /** Soft wake: agent refreshes the card note; watch stays active */
  private async onWatchReport(w: Watch, r: CheckResult): Promise<void> {
    const ev: ChatEvent = {
      messageId: `watch-report-${w.id}-${Date.now()}`, chatId: w.chatId, chatType: "group", messageType: "text",
      text: buildReportPrompt(w, r), senderOpenId: "", content: "", attachments: [],
    };
    // kind=report: no streaming placeholder card; [[watch]] note updates stay on the watch card only
    enqueue(w.chatId, () => this.runAiAndReply(ev, { kind: "report" }));
  }

  private async handleModelCommand(ev: ChatEvent): Promise<boolean> {
    const arg = ev.text.trim().slice("/model".length).trim();
    const im = this.im!;
    const chatId = ev.chatId;
    const { aiCli } = this.config;

    // dsh headless has no --model flag; the model is part of the dsh profile.
    if (aiCli === "dsh") {
      await im.sendMarkdown(chatId, [
        "dsh headless 没有 `--model` 参数，模型由 dsh profile 的 `agent-default-model` 决定（`~/.dsh/profiles/<profile>/cordis.patch.yml`）。",
        "",
        `改完设置后发 \`${this.commandPrefix}reset\` 重开会话即可生效。`,
      ].join("\n"));
      return true;
    }

    if (!arg) {
      const effective = this.getEffectiveModel(chatId);
      const listed = this.listKnownModels();
      if (listed.length) {
        await im.sendMarkdown(chatId, [
          `当前模型: \`${effective}\``,
          `用法: /model <id>  （/model default 恢复默认）`,
          "",
          `**可用模型:**`,
          ...listed.map((s) => `• \`${s}\``),
        ].join("\n"));
      } else {
        await im.sendMarkdown(chatId, [
          `当前模型: \`${effective}\``,
          `用法: /model <id>  （/model default 恢复默认）`,
          "",
          `可用模型请参考 CLI 文档。`,
        ].join("\n"));
      }
      return true;
    }

    if (arg === "default" || arg === "reset") {
      this.models.delete(chatId);
      this.clearSession(chatId);
      this.scheduleSave();
      await im.sendToChat(chatId, "✅ 已恢复默认模型，会话已重置。");
      return true;
    }

    // No whitelist gate: the curated list is just a convenience, and a stale or
    // incomplete one must not block a valid id. The CLI reports an unknown model
    // itself on the next run, so pass anything through and only hint if the id
    // is not in the list.
    const unlisted = aiCli === "codebuddy" && !this.listKnownModels().includes(arg);

    this.models.set(chatId, arg);
    this.clearSession(chatId);
    this.scheduleSave();
    await im.sendToChat(
      chatId,
      unlisted
        ? `✅ 模型已切换至: \`${arg}\`，会话已重置。\n\n（该 id 不在 /model 列表中；若模型不存在，CLI 会在下次执行时报错）`
        : `✅ 模型已切换至: \`${arg}\`，会话已重置。`,
    );
    return true;
  }

  private async handleNewCommand(ev: ChatEvent): Promise<boolean> {
    const arg = ev.text.trim().slice("/new".length).trim();
    const im = this.im!;
    const slack = this.config.platform === "slack";
    const p = this.commandPrefix;
    if (!im.createSessionChat) {
      await im.sendToChat(
        ev.chatId,
        `${PLATFORM_LABEL[im.platform]}机器人不能自己建群。要一个全新会话就发 \`${p}reset\`；要并行的独立会话，手动拉个新群把机器人加进去。`,
      );
      return true;
    }

    let name: string;
    let ws: ChatWorkspace | undefined;
    let firstPrompt: string | undefined;
    if (slack) {
      const parsed = parseProjectArg(arg);
      if (!parsed) {
        await im.sendToChat(ev.chatId, this.slackProjectArgError(arg));
        return true;
      }
      const target = resolveWorkspaceTarget(parsed.key);
      if (!target.ok) {
        await im.sendToChat(ev.chatId, target.reason);
        return true;
      }
      ws = target.ws;
      firstPrompt = parsed.prompt || undefined;
      name = this.slackChannelName(parsed.key);
    } else {
      const stamp = new Date().toISOString().slice(5, 16).replace("T", " ");
      name = arg || `${this.config.aiCli} ${stamp}`;
    }

    await im.sendToChat(ev.chatId, `🆕 创建新${slack ? "频道" : "群组"}「${name}」…`);
    const { chatId, message } = await im.createSessionChat(name, ev.senderOpenId);
    await im.sendToChat(ev.chatId, message);
    if (chatId) {
      if (ws) {
        chatWorkspace.set(chatId, ws);
        saveWorkspace(chatId, ws);
      }
      await im.sendMarkdown(
        chatId,
        `🤖 这是独立的 ${this.config.aiCli} 会话「${name}」。\n` +
          (ws ? `工作区: \`${ws.label}\` → ${ws.workspace}\n` : "") +
          `本${slack ? "频道" : "群"}消息独立运行，不与其他${slack ? "频道" : "群"}共享上下文。`,
      );
      if (firstPrompt) {
        await this.runAiAndReply({
          ...ev,
          chatId,
          chatType: "group",
          text: firstPrompt,
          attachments: [],
          messageType: "text",
        });
      }
    }
    return true;
  }

  // -----------------------------------------------------------------------
  // Interrupted-turn journal — a restart must not leave a card spinning
  // "正在生成" / "审视中" forever.
  // -----------------------------------------------------------------------

  private inflightPath(): string {
    return resolve(this.statePath, "..", `inflight_${this.config.index}.json`);
  }

  private journalInflight(chatId: string, cardId: string): void {
    try {
      const p = this.inflightPath();
      let m: Record<string, string> = {};
      if (existsSync(p)) m = JSON.parse(readFileSync(p, "utf8"));
      m[chatId] = cardId;
      writeFileSync(p, JSON.stringify(m));
    } catch { /* best effort */ }
  }

  private settleInflight(chatId: string): void {
    try {
      const p = this.inflightPath();
      if (!existsSync(p)) return;
      const m: Record<string, string> = JSON.parse(readFileSync(p, "utf8"));
      if (!(chatId in m)) return;
      delete m[chatId];
      writeFileSync(p, JSON.stringify(m));
    } catch { /* best effort */ }
  }

  private async recoverInflight(im: ImClient): Promise<void> {
    const p = this.inflightPath();
    if (!existsSync(p)) return;
    let m: Record<string, string> = {};
    try { m = JSON.parse(readFileSync(p, "utf8")); } catch { return; }
    const entries = Object.entries(m);
    if (!entries.length) return;
    for (const [chatId, cardId] of entries) {
      const text = "⚠️ 服务已重启，上一轮对话被中断，请重新发送。";
      const ok = cardId ? await im.updateCardMessage(cardId, text).catch(() => false) : false;
      if (!ok) await im.sendToChat(chatId, text).catch(() => {});
      console.log(`[recover] interrupted turn chat=${chatId.slice(0, 8)} via=${ok ? "card" : "message"}`);
    }
    try { writeFileSync(p, "{}"); } catch { /* ignore */ }
  }

  // -----------------------------------------------------------------------
  // Run AI with streaming card
  // -----------------------------------------------------------------------

  private async runAiAndReply(
    ev: ChatEvent,
    opts?: { kind?: "normal" | "review" | "wake" | "report"; rawPrompt?: boolean },
  ): Promise<void> {
    const im = this.im!;
    const chatId = ev.chatId;
    const isReview = opts?.kind === "review";
    const isReport = opts?.kind === "report";
    const isWakeLike = opts?.kind === "wake" || isReport;

    // Resolve workspace via projects.json routing
    const fallback = this.workspaceOf(chatId);
    let promptText = ev.text;
    let workspace = fallback.workspace;
    let label = fallback.label;

    if (!opts?.rawPrompt) {
      // Download attachments first
      let localPaths: string[] = [];
      if (ev.attachments.length > 0) {
        try {
          localPaths = await im.downloadAttachments(ev.messageId, fallback.workspace, ev.attachments);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          await im.sendToChat(chatId, `❌ 附件下载失败\n\n${msg.slice(0, 1500)}`);
          return;
        }
      }

      const routed = routePrompt(ev.text || "", fallback);
      workspace = routed.workspace;
      label = routed.label;
      promptText = buildPromptWithAttachments(routed.prompt, localPaths);
      if (!promptText) return;

      // A `项目名:` prefix that reached here (wake/new-task paths) switches the chat, persisted
      if (workspace !== fallback.workspace) this.setWorkspace(chatId, { workspace, label });

      // Wrap with project system prompt (unless review)
      if (!isReview) {
        const project = getProjects().projects[label];
        promptText = wrapWithProjectPrompt(workspace, project?.systemPromptFile, promptText);
        promptText = wrapWithWorkspaceHint(workspace, promptText);
      }
    }

    // Streaming card — skip for soft report refreshes (they only update the watch card).
    let cardId: string | undefined;
    if (!isReport) {
      try {
        const init = isReview ? `🔍 审视中 [${label}]…` : `⚙️ 正在生成 [${label}]…`;
        cardId = await im.sendCardAndGetId(chatId, init, { replyTo: ev.messageId, placeholder: true });
      } catch { /* fallback */ }
      if (cardId) this.journalInflight(chatId, cardId);
    }

    // Telegram rate-limits edits (≈20/min in groups); others take 2/s fine
    const streamEveryMs = im.platform === "telegram" ? 3000 : im.platform === "slack" ? 1200 : 500;
    let pendingText = "";
    let updateTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleUpdate = () => {
      if (!cardId) return;
      if (updateTimer) return;
      updateTimer = setTimeout(() => {
        updateTimer = null;
        // Never stream raw [[watch]] / [[image]] / … protocol lines into the group card.
        const shown = stripProtocolForDisplay(pendingText);
        if (shown) void im.updateCardMessage(cardId!, shown).catch(() => false);
      }, streamEveryMs);
    };

    const onStreamUpdate = (text: string) => {
      pendingText = text;
      scheduleUpdate();
    };

    let result: AiResult;
    try {
      result = await this.dispatchAi(promptText, chatId, workspace, label, onStreamUpdate, isReview ? "ro" : "rw");
    } catch (err) {
      result = { text: `⚠️ Error: ${(err as Error).message}` };
    }

    // `[[remember]]` / `[[forget]]` lines → per-chat memory (stripped; apply silently)
    if (!isReview) {
      const ops = extractMemoryOps(result.text || "");
      if (ops.remember.length || ops.forget.length) {
        result = { ...result, text: ops.text };
        // Apply in code; do NOT echo "已记入本群记忆" back into the chat —
        // that footer was noisy, and session context already covers the turn.
        const note = applyMemoryOps(chatId, ops, "agent");
        if (note) console.log(`[memory] chat=${chatId.slice(0, 8)} ${note.replace(/\n/g, " | ")}`);
      }
    }

    // `[[watch]]` / `[[unwatch]]` lines → durable monitors (src/watch.ts)
    const watchNotes: string[] = [];
    const newWatches: Watch[] = [];
    let silentWatchUpdates = 0;
    if (!isReview) {
      const wops = extractWatchOps(result.text || "");
      if (wops.add.length || wops.remove.length) {
        result = { ...result, text: wops.text };
        for (const a of wops.add) {
          try {
            if (a.error) throw new Error(a.error);
            if (isWatchNoteUpdate(a.raw)) {
              const id = Number(a.raw.id);
              const note = parseWatchNote(a.raw);
              if (!note) throw new Error("note must be non-empty");
              const w = setWatchNote(id, note, chatId);
              if (!w) throw new Error(`监控 #${id} 不存在或不属于本群`);
              if (w.cardId) void this.im?.updateCardMessage(w.cardId, renderWatchCard(w)).catch(() => {});
              // Note refresh belongs on the watch card only — never echo [[watch]] / "已更新" into the chat.
              silentWatchUpdates++;
              console.log(`[watch] #${id} note updated (${note.length} chars)`);
              continue;
            }
            const note = parseWatchNote(a.raw);
            const w = addWatch({ chatId, bot: this.config.name, sessionKey: chatId, cwd: workspace, spec: parseWatchSpec(a.raw, workspace), note });
            newWatches.push(w);
            watchNotes.push(`👀 已登记监控 #${w.id}「${w.spec.title}」：${describeSpec(w.spec)}`);
          } catch (e) {
            watchNotes.push(`⚠️ 监控没有登记成功：${(e as Error).message}`);
          }
        }
        for (const id of wops.remove) {
          watchNotes.push(this.cancelAndRefresh(id, chatId) ? `🛑 已停止监控 #${id}` : `监控 #${id} 不存在或已结束`);
        }
      }
    }

    // Drop leftover [[task]] lines (orc removed; do not surface them in chat)
    if (!isReview) {
      const stripped = stripTaskProtocol(result.text || "");
      if (stripped !== (result.text || "").trim()) result = { ...result, text: stripped };
    }

    // `[[image]]` / `[[file]]` lines (+ bare image paths) → attachments sent by code (src/outgoing.ts)
    const sendOps = extractSendOps(result.text || "");
    if (sendOps.ops.length) result = { ...result, text: sendOps.text };
    const project = getProjects().projects[label];
    const outgoing = resolveOutgoing(sendOps.ops, {
      cwd: workspace,
      roots: sendRoots([workspace, this.workdir, project?.path, ...(project?.addDirs ?? []), ...Object.values(getProjects().projects).map((p) => p.path)]),
      fallbackText: result.text,
    });

    // shared short transcript after protocol lines are stripped
    if (!isReview) {
      recordTurn(chatId, "user", isWakeLike ? `（监控唤醒）${ev.text.split("\n")[0]}` : ev.text);
      recordTurn(chatId, "agent", result.text || (silentWatchUpdates ? `（已更新 ${silentWatchUpdates} 条监控说明）` : ""));
    }

    if (updateTimer) { clearTimeout(updateTimer); updateTimer = null; }

    // Persist session: agent-runner Map (state file) + AI module Map + task store
    if (result.sessionId) {
      this.rememberSession(chatId, result.sessionId);
      this.tasks.updateTaskSession(chatId, result.sessionId, titleFromPrompt(ev.text || promptText));
    }

    const usage = result.usage && result.usage.totalTokens > 0 ? result.usage : undefined;
    const header = isReview ? `**🔍 审视 [${label}]**\n\n` : "";
    const nOut = outgoing.images.length + outgoing.files.length;
    const mainText = (result.text || "").trim();
    const extras = [
      ...watchNotes,
      ...outgoing.notes,
    ];
    // Protocol-only turns (soft report [[watch]] note refresh): update the watch card, post nothing.
    const hasVisible = !!(mainText || nOut || extras.length);
    if (!hasVisible) {
      if (cardId) {
        await im.finalizeCard(cardId, silentWatchUpdates ? "👀 监控卡片已更新" : "✅ 完成").catch(() => false);
      }
      this.settleInflight(chatId);
      return;
    }

    let body = header + (mainText || (nOut || sendOps.ops.length ? `📎 附件 ×${nOut || sendOps.ops.length}` : extras.join("\n")));
    if (mainText && extras.length) body += `\n\n${extras.join("\n")}`;
    else if (!mainText && extras.length && (nOut || sendOps.ops.length)) body += `\n\n${extras.join("\n")}`;
    if (usage) {
      const displayModel = result.model || this.getDefaultModelName() || null;
      body += formatUsageFooter(chatId, displayModel, usage, this.cumUsage, () => this.scheduleSave());
    }

    // Feishu cards reject some markdown (e.g. too many tables → ErrCode 11310) and truncate
    // poorly when oversized. Never put the full reply on both card and post. Other platforms
    // decide in finalizeCard (false = too long / stream gone → post it).
    const tableHeavy = (body.match(/^\|/gm) || []).length >= 4 || body.includes("|---");
    const preferPost = !cardId || (im.platform === "feishu" && (body.length > 3000 || tableHeavy));
    if (!preferPost) {
      const ok = await im.finalizeCard(cardId!, body).catch(() => false);
      if (!ok) await im.sendPostMarkdown(chatId, body);
    } else {
      if (cardId) {
        const tip = isReview ? "🔍 审视完成，见下方。" : "✅ 生成完成，见下方。";
        await im.finalizeCard(cardId, tip).catch(() => false);
      }
      await im.sendPostMarkdown(chatId, body);
    }
    this.settleInflight(chatId);

    // one in-place progress card per new watch
    for (const w of newWatches) {
      const id = await im.sendCardAndGetId(chatId, renderWatchCard(w)).catch(() => undefined);
      if (id) updateWatch(w.id, { cardId: id });
    }

    // Cursor generateImage tool results + [[image]]/[[file]] protocol paths
    const images = [...(result.images ?? []), ...outgoing.images];
    const files = [...(result.files ?? []), ...outgoing.files];
    if (images.length) {
      console.log(`[outgoing] chat=${chatId.slice(0, 8)} images=${images.length}`);
      await im.sendAgentImages(chatId, images);
    }
    if (files.length) {
      console.log(`[outgoing] chat=${chatId.slice(0, 8)} files=${files.length}`);
      await im.sendAgentFiles(chatId, files);
    }
  }

  // -----------------------------------------------------------------------
  // Dispatch to AI CLI
  // -----------------------------------------------------------------------

  private async dispatchAi(
    prompt: string,
    chatId: string,
    workspace: string,
    label: string,
    onStreamUpdate?: (text: string) => void,
    /** "rw": the agent may emit [[remember]] lines */
    memoryMode: "rw" | "ro" = "ro",
  ): Promise<AiResult> {
    const { aiCli, codebuddy: cbConfig, cursor: curConfig, codex: codexConfig, claude: claudeConfig, gemini: geminiConfig, pi: piConfig, dsh: dshConfig } = this.config;
    // Per-chat override → this CLI's pinned default → let the CLI decide.
    // Without the middle step CodeBuddy silently falls back to its own (old) default
    // even though /model already reports the pinned one.
    const model = this.models.get(chatId) || this.getDefaultModelName();
    const addDirs = this.resolveAddDirs(workspace, label);

    // Group announcement (= this chat's rules) + per-chat memory, every turn.
    // Instructions are a platform capability (Feishu docx / Slack pinned message);
    // platforms without one (WeCom / Telegram) fall back to chat memory only.
    const chat = chatOf(chatId);
    const announcement = this.im?.getInstructions ? await this.im.getInstructions(chat) : undefined;
    const instructions = joinInstructions(
      announcement,
      isChatKey(chat) ? formatWorkspaceHint({ workspace, label }) : undefined,
      isChatKey(chat) ? formatMemory(chat, { writable: memoryMode === "rw" }) : undefined,
      memoryMode === "rw" && process.env.WHISPER_WATCH_HINT !== "0" ? formatWatchContext(chat) : undefined,
      memoryMode === "rw" ? formatSendHint() : undefined,
    );
    // CLIs without an append-system-prompt flag get it as a prompt prefix
    const prefixed = instructions ? `${instructions}\n\n---\n\n${prompt}` : prompt;

    if (aiCli === "codebuddy" && cbConfig) {
      const result = await runCodebuddy({
        prompt,
        chatId,
        config: cbConfig,
        workdir: workspace,
        codebuddyBin: this.bins.codebuddyBin,
        model,
        onStreamUpdate,
        appendSystemPrompt: instructions,
        // per-chat memory replaces the cwd-keyed Auto Memory; WHISPER_CB_AUTO_MEMORY=1 keeps it on
        disableAutoMemory: process.env.WHISPER_CB_AUTO_MEMORY !== "1",
      });
      return result;
    }

    if (aiCli === "cursor" && curConfig) {
      const result = await runCursor({
        prompt: prefixed,
        chatId,
        config: curConfig,
        workspace,
        addDirs,
        agentBin: this.bins.cursorAgentBin,
        model,
        onStreamUpdate,
      });
      return result;
    }

    if (aiCli === "codex" && codexConfig && this.bins.codexBin) {
      const result = await runCodex({
        prompt,
        chatId,
        config: codexConfig,
        workdir: workspace,
        addDirs,
        codexBin: this.bins.codexBin,
        model,
        onStreamUpdate,
        appendSystemPrompt: instructions,
      });
      return result;
    }

    if (aiCli === "claude" && claudeConfig) {
      const result = await runClaude({
        prompt,
        chatId,
        config: claudeConfig,
        workspace,
        addDirs,
        claudeBin: this.bins.claudeBin,
        model,
        onStreamUpdate,
        appendSystemPrompt: instructions,
      });
      return result;
    }

    if (aiCli === "gemini" && geminiConfig) {
      const result = await runGemini({
        prompt: prefixed,
        chatId,
        config: geminiConfig,
        workspace,
        addDirs,
        geminiBin: this.bins.geminiBin,
        model,
        onStreamUpdate,
      });
      return result;
    }

    if (aiCli === "pi" && piConfig && this.bins.piBin) {
      const result = await runPi({
        prompt: prefixed,
        chatId,
        config: piConfig,
        workdir: workspace,
        piBin: this.bins.piBin,
        model,
        onStreamUpdate,
      });
      return result;
    }

    if (aiCli === "dsh" && dshConfig) {
      const result = await runDsh({
        prompt: prefixed,
        chatId,
        config: dshConfig,
        workspace,
        dshBin: this.bins.dshBin,
        addDirs,
        // no --model in dsh headless: the model lives in ~/.dsh/settings.yaml
        onStreamUpdate,
      });
      return result;
    }

    throw new Error(`Cannot dispatch: no config for "${aiCli}"`);
  }

  private resolveAddDirs(workspace: string, label: string): string[] {
    const project = getProjects().projects[label];
    let addDirs = project?.addDirs ? [...project.addDirs] : [];
    const trialsMarker = "/trials/";
    const trialsIdx = workspace.indexOf(trialsMarker);
    if (trialsIdx > 0) {
      const finchRoot = workspace.slice(0, trialsIdx);
      if (!addDirs.includes(finchRoot)) addDirs.push(finchRoot);
    }
    return addDirs.filter((d) => d && d !== workspace && existsSync(d));
  }

  // -----------------------------------------------------------------------
  // Model helpers
  // -----------------------------------------------------------------------

  private getEffectiveModel(chatId: string): string {
    const override = this.models.get(chatId);
    if (override) return override;
    if (this.config.aiCli === "dsh") return "dsh 配置默认";
    return this.getDefaultModelName() || "default";
  }

  private getDefaultModelName(): string | undefined {
    if (this.config.aiCli === "codex") return getCodexDefaultModel();
    // CodeBuddy's own fallback is claude-sonnet-4.6 — old and slow for this workload.
    // Pin it so a chat never silently lands on the CLI default.
    if (this.config.aiCli === "codebuddy") return "deepseek-v4.1-flash";
    if (this.config.aiCli === "cursor") return "auto";
    if (this.config.aiCli === "gemini") return "auto";
    return undefined;
  }

  private listKnownModels(): string[] {
    const { aiCli } = this.config;
    if (aiCli === "codebuddy") {
      // Under API-key auth the CLI reports only its fallback catalog (no
      // enterpriseId → enterprise models API skipped), so a configured list
      // overrides it with a short, curated "latest per family" set.
      const configured = this.config.codebuddy?.models ?? [];
      if (configured.length) return ["default-model", ...configured];
      return queryCodebuddyModels(this.bins.codebuddyBin || "codebuddy");
    }
    if (aiCli === "gemini") return GEMINI_MODEL_ALIASES;
    return [];
  }

  // -----------------------------------------------------------------------
  // Session helpers
  // -----------------------------------------------------------------------

  private clearSession(chatId: string): void {
    this.clearAiKey(chatId);
    this.cumUsage.delete(chatId);
    this.scheduleSave();
  }

  /** Drop a session in both the AI adapter and the persisted state Map */
  private clearAiKey(key: string): void {
    const { aiCli } = this.config;
    if (aiCli === "codebuddy") clearCodebuddySession(key);
    if (aiCli === "cursor") clearCursorSession(key);
    if (aiCli === "codex") clearCodexSession(key);
    if (aiCli === "claude") clearClaudeSession(key);
    if (aiCli === "gemini") clearGeminiSession(key);
    if (aiCli === "pi") clearPiSession(key);
    if (aiCli === "dsh") clearDshSession(key);
    this.sessions.delete(key);
  }

  /** Prefer AI module Map (source of truth at runtime), fall back to persisted Map */
  private getSessionId(chatId: string): string | undefined {
    if (this.config.aiCli === "cursor") return getCursorSession(chatId) || this.sessions.get(chatId);
    if (this.config.aiCli === "codebuddy") return getCodebuddySession(chatId) || this.sessions.get(chatId);
    if (this.config.aiCli === "codex") return getCodexSession(chatId) || this.sessions.get(chatId);
    if (this.config.aiCli === "claude") return getClaudeSession(chatId) || this.sessions.get(chatId);
    if (this.config.aiCli === "gemini") return getGeminiSession(chatId) || this.sessions.get(chatId);
    if (this.config.aiCli === "pi") return getPiSession(chatId) || this.sessions.get(chatId);
    if (this.config.aiCli === "dsh") return getDshSession(chatId) || this.sessions.get(chatId);
    return this.sessions.get(chatId);
  }

  private get label(): string {
    return `${this.config.name} (${this.config.platform}→${this.config.aiCli})`;
  }
}
