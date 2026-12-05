// Offline checks for the remaining `[[...]]` protocol markers (no orc/L2/L3):
//   remember / forget / watch / unwatch / image / file
//   npx tsx scripts/marker_check.ts
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

let passed = 0, failed = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  if (ok) passed++; else { failed++; console.log(`FAIL ${name}`, detail ?? ""); }
}

const ROOT = resolve(import.meta.dirname, "..");
const DOC = join(ROOT, "docs/ARCHITECTURE.md");
const MARK = /\[\[([a-z_]+)\]\]/g;

function markersIn(text: string): string[] {
  return [...text.matchAll(MARK)].map((m) => m[1]);
}

const EXPECTED = new Set(["remember", "forget", "watch", "unwatch", "image", "file"]);

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|md)$/.test(name)) out.push(p);
  }
  return out;
}

const sourceFiles = walk(join(ROOT, "src"));
const inSource = new Set<string>();
for (const f of sourceFiles) for (const m of markersIn(readFileSync(f, "utf8"))) inSource.add(m);

// leftover [[task]] stripper may mention task/团队/任务 as regex only — those are not live protocol
const live = [...inSource].filter((m) => EXPECTED.has(m) || !["task"].includes(m));
check("核心协议标记都在源码里", [...EXPECTED].every((m) => inSource.has(m)), [...EXPECTED].filter((m) => !inSource.has(m)));
check("没有意外的新协议标记", live.every((m) => EXPECTED.has(m) || m === "task"), live.filter((m) => !EXPECTED.has(m) && m !== "task"));

const doc = readFileSync(DOC, "utf8");
for (const m of EXPECTED) {
  check(`文档提到 [[${m}]]`, doc.includes(`[[${m}]]`) || doc.includes(`\`${m}\``) || new RegExp(`\\b${m}\\b`).test(doc));
}

const { extractSendOps } = await import("../src/outgoing");
const { extractMemoryOps } = await import("../src/memory");
const { extractWatchOps } = await import("../src/watch");

const foreign = "[[instruct]]\n把 X 改成 Y";
check("发包不吞陌生标记", (() => { const r = extractSendOps(foreign); return !r.ops.length && r.text.includes("[[instruct]]"); })(), extractSendOps(foreign));
check("记忆不吞陌生标记", (() => { const r = extractMemoryOps(foreign); return !r.remember.length && !r.forget.length && r.text.includes("[[instruct]]"); })(), extractMemoryOps(foreign));
check("监控不吞陌生标记", (() => { const r = extractWatchOps(foreign); return !r.add.length && !r.remove.length && r.text.includes("[[instruct]]"); })(), extractWatchOps(foreign));
check("发包认自己的标记", extractSendOps("[[image]] /tmp/a.png").ops.length === 1);
check("记忆认自己的标记", extractMemoryOps("[[remember]] hello").remember[0] === "hello");
check("监控认自己的标记", extractWatchOps('[[watch]] {"pid":1}').add.length === 1);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
