// =============================================================================
// Session channel naming — Slack channel = {device}-{harness}-{project}
// =============================================================================
import type { AiCli } from "./types";

/** Short harness label used in channel names (`codebuddy` → `cb`). */
export const HARNESS_SHORT: Record<AiCli, string> = {
  codebuddy: "cb",
  cursor: "cursor",
  codex: "codex",
  claude: "claude",
  gemini: "gemini",
  pi: "pi",
  dsh: "dsh",
};

export function harnessShortName(aiCli: AiCli): string {
  return HARNESS_SHORT[aiCli] || aiCli;
}

/**
 * Slack channel names: lowercase letters, digits, `-` and `_` only, ≤80 chars,
 * no leading/trailing separators. Everything else becomes `-` (and runs collapse).
 */
export function sanitizeSlackChannelName(raw: string, max = 80): string {
  let s = String(raw || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "");
  if (!s) s = "whisper";
  if (s.length > max) s = s.slice(0, max).replace(/[-_]+$/g, "");
  return s || "whisper";
}

/** Slack 私有频道名：{device}-{harness}-{project}，规范化后 ≤80 字符 */
export function buildSessionChannelName(device: string, aiCli: AiCli, project: string): string {
  return sanitizeSlackChannelName(`${device || "device"}-${harnessShortName(aiCli)}-${project}`);
}
