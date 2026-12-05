// Tiny git helpers used by the chat agent (workspace description etc.).
import { execFileSync } from "node:child_process";

/** Absolute repo root, or undefined if `path` is not inside a git work tree. */
export function repoRoot(path: string): string | undefined {
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: path,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim() || undefined;
  } catch {
    return undefined;
  }
}
