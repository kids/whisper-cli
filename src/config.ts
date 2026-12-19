// =============================================================================
// .env config parser — reads multi-group agent configurations
// =============================================================================
import { readFileSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execSync } from "node:child_process";
import { hostname } from "node:os";
import type { AgentConfig, AiCli, Platform } from "./types";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");

// ---------------------------------------------------------------------------
// Raw .env reader
// ---------------------------------------------------------------------------
export function parseEnvFile(path: string): Record<string, string> {
  const env: Record<string, string> = {};
  if (!existsSync(path)) return env;
  for (const line of readFileSync(path, "utf-8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || !trimmed.includes("=")) continue;
    const eq = trimmed.indexOf("=");
    const k = trimmed.slice(0, eq).trim();
    const v = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    if (v) env[k] = v;
  }
  return env;
}

// ---------------------------------------------------------------------------
// Multi-group agent config parser
// ---------------------------------------------------------------------------

interface RawGroup {
  index: number;
  prefix: string;
  env: Record<string, string>;
}

function collectGroups(env: Record<string, string>): RawGroup[] {
  const groups: RawGroup[] = [];
  const seen = new Set<number>();

  for (const key of Object.keys(env)) {
    const m = key.match(/^AGENT_(\d+)_/);
    if (!m) continue;
    const idx = parseInt(m[1], 10);
    if (seen.has(idx)) continue;
    seen.add(idx);

    const prefix = `AGENT_${idx}_`;
    const groupEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(env)) {
      if (k.startsWith(prefix)) {
        groupEnv[k.slice(prefix.length)] = v;
      }
    }
    groups.push({ index: idx, prefix, env: groupEnv });
  }

  groups.sort((a, b) => a.index - b.index);
  return groups;
}

function validatePlatform(p: string): Platform {
  if (p === "feishu" || p === "wecom" || p === "telegram" || p === "slack") return p;
  if (p === "tg") return "telegram";
  throw new Error(`Unsupported platform: "${p}". Supported: feishu, wecom, telegram, slack`);
}

const AI_CLI_ALIASES: Record<string, AiCli> = {
  codebuddy: "codebuddy",
  cursor: "cursor",
  "cursor-cli": "cursor",
  "cursor-agent": "cursor",
  codex: "codex",
  "codex-cli": "codex",
  claude: "claude",
  "claude-code": "claude",
  "claude-code-cli": "claude",
  gemini: "gemini",
  "gemini-cli": "gemini",
  pi: "pi",
  dsh: "dsh",
  "dsh-cli": "dsh",
  deepseek: "dsh",
  "deepseek-harness": "dsh",
};

function validateAiCli(c: string): AiCli {
  const canonical = AI_CLI_ALIASES[c];
  if (canonical) return canonical;
  throw new Error(
    `Unsupported AI CLI: "${c}". Supported: codebuddy, cursor, codex, claude (claude-code / claude-code-cli), gemini (gemini-cli), pi, dsh (deepseek / deepseek-harness)`,
  );
}

function parseGroup(raw: RawGroup): AgentConfig | null {
  const e = raw.env;
  const platformRaw = e.PLATFORM?.toLowerCase();
  const aiCliRaw = e.AI_CLI?.toLowerCase();

  // Skip groups that are commented out or missing required fields
  if (!platformRaw || !aiCliRaw) return null;

  let platform: Platform;
  let aiCli: AiCli;
  try {
    platform = validatePlatform(platformRaw);
    aiCli = validateAiCli(aiCliRaw);
  } catch (err) {
    console.warn(`[config] Skipping AGENT_${raw.index}:`, (err as Error).message);
    return null;
  }

  const adminModeRaw = (e.ADMIN_MODE || "").toLowerCase();
  const adminMode =
    adminModeRaw === "1" ||
    adminModeRaw === "true" ||
    adminModeRaw === "yes" ||
    // Cursor groups default to admin-console mode (feishu-cursor UX)
    (aiCli === "cursor" && adminModeRaw !== "0" && adminModeRaw !== "false" && adminModeRaw !== "no");

  const config: AgentConfig = {
    name: e.NAME || `Agent #${raw.index}`,
    index: raw.index,
    platform,
    aiCli,
    workdir: e.WORKDIR,
    allowlist: new Set(
      (e.ALLOWLIST || e.FEISHU_ALLOWLIST || "").split(",").map((s) => s.trim()).filter(Boolean),
    ),
    adminMode,
    adminChatId: e.FEISHU_ADMIN_CHAT_ID || e.FEISHU_CHAT_ID || e.SLACK_ADMIN_CHAT_ID || e.ADMIN_CHAT_ID || undefined,
    device: e.DEVICE || hostname().split(".")[0] || "device",
  };

  // Platform-specific
  if (platform === "feishu") {
    const appId = e.FEISHU_APP_ID;
    const appSecret = e.FEISHU_APP_SECRET;
    if (!appId || !appSecret) {
      console.warn(`[config] Skipping AGENT_${raw.index}: missing FEISHU_APP_ID or FEISHU_APP_SECRET`);
      return null;
    }
    config.feishu = { appId, appSecret };
  }
  if (platform === "wecom") {
    // 智能机器人 (aibot) long connection: bot id + secret from the WeCom admin console
    const botId = e.WECOM_BOT_ID;
    const secret = e.WECOM_BOT_SECRET || e.WECOM_SECRET;
    if (!botId || !secret) {
      console.warn(`[config] Skipping AGENT_${raw.index}: missing WECOM_BOT_ID or WECOM_BOT_SECRET`);
      return null;
    }
    config.wecom = { botId, secret };
  }
  if (platform === "telegram") {
    const botToken = e.TELEGRAM_BOT_TOKEN;
    if (!botToken) {
      console.warn(`[config] Skipping AGENT_${raw.index}: missing TELEGRAM_BOT_TOKEN`);
      return null;
    }
    config.telegram = { botToken, apiBase: e.TELEGRAM_API_BASE || undefined };
  }
  if (platform === "slack") {
    // Socket Mode: bot token (xoxb-) for the Web API, app-level token (xapp-) for the socket.
    // Without the app token there is no inbound path (Events API is not implemented).
    const botToken = e.SLACK_BOT_TOKEN;
    const appToken = e.SLACK_APP_TOKEN;
    if (!botToken || !appToken) {
      console.warn(`[config] Skipping AGENT_${raw.index}: missing SLACK_BOT_TOKEN or SLACK_APP_TOKEN (Socket Mode)`);
      return null;
    }
    config.slack = { botToken, appToken, apiBase: e.SLACK_API_BASE || undefined };
  }
  // ADMIN_MODE is no longer Feishu-only: Slack supports creating private channels
  // too. WeCom / Telegram cannot create chats, so warn but leave the choice to the user.
  if (config.adminMode && platform !== "feishu" && platform !== "slack") {
    console.warn(`[config] AGENT_${raw.index}: ADMIN_MODE on ${platform} cannot create new chats; /新任务 will fail`);
  }

  // CLI-specific
  if (aiCli === "codebuddy") {
    const apiKey = e.CODEBUDDY_API_KEY;
    if (!apiKey) {
      console.warn(`[config] Skipping AGENT_${raw.index}: missing CODEBUDDY_API_KEY`);
      return null;
    }
    config.codebuddy = {
      apiKey,
      internetEnvironment: e.CODEBUDDY_INTERNET_ENVIRONMENT,
      models: (e.CODEBUDDY_MODELS || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
      effort: e.CODEBUDDY_EFFORT || undefined,
      autocompact: e.CODEBUDDY_AUTOCOMPACT || undefined,
    };
  }
  if (aiCli === "cursor") {
    const apiKey = e.CURSOR_API_KEY;
    if (!apiKey) {
      console.warn(`[config] Skipping AGENT_${raw.index}: missing CURSOR_API_KEY`);
      return null;
    }
    config.cursor = { apiKey };
  }
  if (aiCli === "codex") {
    // Codex uses persistent auth via `codex login` — no API key needed.
    config.codex = {};
  }
  if (aiCli === "claude") {
    // Claude Code uses `claude login` (Claude.ai 订阅) or optional ANTHROPIC_API_KEY.
    config.claude = {
      apiKey: e.ANTHROPIC_API_KEY || e.CLAUDE_API_KEY,
    };
  }
  if (aiCli === "gemini") {
    // Gemini CLI uses OAuth login or optional GEMINI_API_KEY / GOOGLE_API_KEY.
    config.gemini = {
      apiKey: e.GEMINI_API_KEY || e.GOOGLE_API_KEY,
    };
  }
  if (aiCli === "pi") {
    // Pi uses persistent auth via `pi login` — no API key needed.
    // Provider defaults to openai-codex; override via AGENT_<N>_PI_PROVIDER.
    config.pi = { provider: e.PI_PROVIDER || undefined };
  }
  if (aiCli === "dsh") {
    // DeepSeek Harness reads DEEPSEEK_API_KEY; without one it falls back to
    // ~/.dsh/.credentials.yaml or ~/.dsh/.env, so the key is optional here.
    // AGENT_<N>_DSH_BASE_URL / DSH_MODEL 可指向 TokenHub 等 Anthropic-Messages
    // 兼容端点；不填则用 dsh 默认（api.deepseek.com）。
    config.dsh = {
      apiKey: e.DSH_API_KEY || e.DEEPSEEK_API_KEY || undefined,
      baseUrl: e.DSH_BASE_URL || e.DEEPSEEK_BASE_URL || undefined,
      model: e.DSH_MODEL || e.DEEPSEEK_MODEL || undefined,
      profile: e.DSH_PROFILE || undefined,
    };
  }

  return config;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export function loadAllAgents(envPath?: string): AgentConfig[] {
  const path = envPath || resolve(ROOT, ".env");
  if (!existsSync(path)) {
    console.error(`[config] .env not found at ${path}. Copy .env.example to .env and fill in tokens.`);
    process.exit(1);
  }
  const env = parseEnvFile(path);
  const groups = collectGroups(env);

  if (groups.length === 0) {
    console.error("[config] No AGENT_<N>_* groups found in .env. See .env.example for format.");
    process.exit(1);
  }

  const agents: AgentConfig[] = [];
  for (const raw of groups) {
    const cfg = parseGroup(raw);
    if (cfg) agents.push(cfg);
  }

  if (agents.length === 0) {
    console.error("[config] No valid agent configurations. Check .env against .env.example.");
    process.exit(1);
  }

  return agents;
}

// ---------------------------------------------------------------------------
// Binary discovery — search common paths, fallback to `command -v`
// ---------------------------------------------------------------------------

export function findBinary(name: string, candidates: string[]): string {
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  // Last resort: let the shell find it
  try {
    const found = execSync(`command -v ${name}`, {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (found && existsSync(found)) return found;
  } catch { /* noop */ }
  // Return first candidate as default (spawn will fail clearly if missing)
  return candidates[0];
}

// ---------------------------------------------------------------------------
// Global config (not per-agent)
// ---------------------------------------------------------------------------

export interface GlobalConfig {
  workdir: string;
  codebuddyBin: string;
  cursorAgentBin: string;
  codexBin: string;
  claudeBin: string;
  geminiBin: string;
  piBin: string;
  dshBin: string;
  logLevel: string;
  /** Agent stall timeout (ms); 0 = disabled. Default 45min (feishu-cursor) */
  agentStallMs: number;
  /** Agent hard max duration (ms); 0 = unlimited */
  agentMaxMs: number;
}

export function loadGlobalConfig(env: Record<string, string>): GlobalConfig {
  const home = process.env.HOME || "/root";

  return {
    workdir: env.WORKDIR || ROOT,
    codebuddyBin: env.CODEBUDDY_BIN || findBinary("codebuddy", [
      "/opt/homebrew/bin/codebuddy",
      "/usr/local/bin/codebuddy",
      "/home/linuxbrew/.linuxbrew/bin/codebuddy",
      resolve(home, ".local/bin/codebuddy"),
      "/usr/bin/codebuddy",
    ]),
    cursorAgentBin: env.CURSOR_AGENT_BIN || findBinary("agent", [
      resolve(home, ".local/bin/agent"),
      "/opt/homebrew/bin/agent",
      "/usr/local/bin/agent",
    ]),
    codexBin: env.CODEX_BIN || findBinary("codex", [
      resolve(home, ".local/bin/codex"),
      "/opt/homebrew/bin/codex",
      "/usr/local/bin/codex",
    ]),
    claudeBin: env.CLAUDE_BIN || findBinary("claude", [
      resolve(home, ".local/bin/claude"),
      resolve(home, ".claude/local/claude"),
      "/opt/homebrew/bin/claude",
      "/usr/local/bin/claude",
    ]),
    geminiBin: env.GEMINI_BIN || findBinary("gemini", [
      resolve(home, ".local/bin/gemini"),
      "/opt/homebrew/bin/gemini",
      "/usr/local/bin/gemini",
      resolve(home, ".npm-global/bin/gemini"),
    ]),
    piBin: env.PI_BIN || findBinary("pi", [
      resolve(home, ".local/bin/pi"),
      "/opt/homebrew/bin/pi",
      "/usr/local/bin/pi",
      "/usr/bin/pi",
    ]),
    dshBin: env.DSH_BIN || findBinary("dsh", [
      resolve(home, ".local/bin/dsh"),
      resolve(home, ".npm-global/bin/dsh"),
      "/opt/homebrew/bin/dsh",
      "/usr/local/bin/dsh",
    ]),
    logLevel: env.LOG_LEVEL || "info",
    agentStallMs: Number(env.AGENT_STALL_MS || 45 * 60 * 1000),
    agentMaxMs: Number(env.AGENT_MAX_MS || 0),
  };
}
