// =============================================================================
// projects.json — workspace routing (from feishu-cursor)
// =============================================================================
import { readFileSync, existsSync, watchFile } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");

export interface ProjectEntry {
  path: string;
  description: string;
  systemPromptFile?: string;
  /** Extra roots (`--add-dir` / `--include-directories`) readable beyond primary workspace */
  addDirs?: string[];
}

export interface ProjectsConfig {
  projects: Record<string, ProjectEntry>;
  default_project: string;
}

export const PROJECTS_PATH = resolve(ROOT, "projects.json");

let cached: ProjectsConfig | null = null;

export function loadProjects(path = PROJECTS_PATH): ProjectsConfig {
  if (!existsSync(path)) {
    return { projects: {}, default_project: "" };
  }
  cached = JSON.parse(readFileSync(path, "utf-8")) as ProjectsConfig;
  return cached;
}

export function getProjects(): ProjectsConfig {
  return cached ?? loadProjects();
}

/** `worldout: 跑一下测试` → project key + the rest; undefined if the prefix is not a known project */
export function matchProjectPrefix(text: string): { key: string; project: ProjectEntry; prompt: string } | undefined {
  const m = text.trim().match(/^(\S+?)[:\uff1a]\s*(.+)/s);
  if (!m) return undefined;
  const projects = getProjects().projects;
  const key = projects[m[1].toLowerCase()] ? m[1].toLowerCase() : projects[m[1]] ? m[1] : undefined;
  return key ? { key, project: projects[key], prompt: m[2].trim() } : undefined;
}

/**
 * `project` / `project:prompt` / `project prompt` → canonical project key + rest.
 * Used by Slack `!new <project>` (first token must be a known project key).
 */
export function parseProjectArg(text: string): { key: string; project: ProjectEntry; prompt: string } | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  const m = trimmed.match(/^(\S+?)(?:\s*[:：]\s*|\s+)([\s\S]*)$/);
  const token = (m ? m[1] : trimmed).replace(/[:：]+$/, "").toLowerCase();
  const projects = getProjects().projects;
  const key = projects[token] ? token : Object.keys(projects).find((k) => k.toLowerCase() === token);
  if (!key) return undefined;
  return { key, project: projects[key], prompt: m ? m[2].trim() : "" };
}

/** Route `project:prompt` or fall back to default / provided fallback */
export function routePrompt(
  text: string,
  fallback?: { workspace: string; label: string },
): { workspace: string; prompt: string; label: string; project?: ProjectEntry } {
  const cfg = getProjects();
  const m = text.match(/^(\S+?)[:\uff1a]\s*(.+)/s);
  if (m) {
    const key = m[1].toLowerCase();
    const project = cfg.projects[key] || cfg.projects[m[1]];
    if (project) {
      return {
        workspace: project.path,
        prompt: m[2].trim(),
        label: key,
        project,
      };
    }
  }
  if (fallback) {
    return {
      workspace: fallback.workspace,
      prompt: text.trim(),
      label: fallback.label,
      project: cfg.projects[fallback.label],
    };
  }
  const def = cfg.default_project;
  const project = cfg.projects[def];
  return {
    workspace: project?.path || ROOT,
    prompt: text.trim(),
    label: def || "default",
    project,
  };
}

export function watchProjects(onChange: () => void): void {
  if (!existsSync(PROJECTS_PATH)) return;
  watchFile(PROJECTS_PATH, { interval: 5000 }, () => {
    loadProjects();
    onChange();
  });
}
