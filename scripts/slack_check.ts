// Offline checks for src/platform/slack.ts — no network, no Slack app needed:
// wire text → plain text, markdown block payload, chunking, id parsing, event mapping
// (mentions, threads, attachments, dedupe, bot echo), and chat.update wiring.
//   npx tsx scripts/slack_check.ts
import { SlackClient, chunkSlackText, parseSlackMsgKey, slChatKey, slackCommandText, slackMarkdownPayload, slackToPlain } from "../src/platform/slack";
import { buildSessionChannelName, harnessShortName, sanitizeSlackChannelName } from "../src/channel-name";
import { parseProjectArg } from "../src/projects";
import { PLATFORM_LABEL, isChatKey } from "../src/platform/types";

let passed = 0, failed = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  if (ok) passed++; else { failed++; console.log(`FAIL ${name}`, detail ?? ""); }
}
const eq = (name: string, got: unknown, want: unknown) => check(name, JSON.stringify(got) === JSON.stringify(want), { got, want });

// ---- inbound text -----------------------------------------------------------
eq("plain: entities", slackToPlain("a &amp; b &lt;c&gt;"), "a & b <c>");
eq("plain: mention dropped", slackToPlain("<@U123> 部署一下"), "部署一下");
eq("plain: named mention kept", slackToPlain("问 <@U123|roi> 吧"), "问 @roi 吧");
eq("plain: channel ref", slackToPlain("去 <#C9|ops> 说"), "去 #ops 说");
eq("plain: link → markdown", slackToPlain("见 <https://x.dev|文档>"), "见 [文档](https://x.dev)");
eq("plain: bare link", slackToPlain("<https://x.dev/a?b=1>"), "https://x.dev/a?b=1");
eq("plain: @channel", slackToPlain("<!channel> 注意"), "@channel 注意");

// ---- markdown block payload -------------------------------------------------
{
  const payload = slackMarkdownPayload("**重要**\n\n| a | b |\n|---|---|\n| 1 | 2 |");
  check("md: fallback keeps source", payload.text.includes("**重要**") && payload.text.includes("| a | b |"), payload);
  eq("md: one markdown block", payload.blocks, [{ type: "markdown", text: payload.text }]);
}

// ---- chunking ---------------------------------------------------------------
{
  const parts = chunkSlackText("x".repeat(9000), 3900);
  check("chunk: within limit", parts.every((p) => p.length <= 3905), parts.map((p) => p.length));
  const fenced = chunkSlackText("```\n" + "y".repeat(5000) + "\n```", 3900);
  check("chunk: fences balanced", fenced.every((p) => (p.match(/```/g) || []).length % 2 === 0), fenced.map((p) => (p.match(/```/g) || []).length));
}

// ---- ids --------------------------------------------------------------------
eq("id: chat key", slChatKey("C123"), "sl_C123");
eq("id: msg key parse", parseSlackMsgKey("sl_C123:1712345678.123456"), { channel: "C123", ts: "1712345678.123456" });
check("id: bad key", parseSlackMsgKey("sl_C:abc") === undefined);
check("id: isChatKey + label", isChatKey("sl_C1") && PLATFORM_LABEL.slack === "Slack");

// ---- command prefix, channel naming, project arg ----------------------------
eq("cmd: !new → /new", slackCommandText("!new whisper-cli"), "/new whisper-cli");
eq("cmd: plain untouched", slackCommandText("hello"), "hello");
eq("cmd: !! untouched", slackCommandText("!!x"), "!!x");
eq("name: harness cb", harnessShortName("codebuddy"), "cb");
eq("name: slack sanitize", sanitizeSlackChannelName("VM-7-49-tencentos-cb-kids.github.io"), "vm-7-49-tencentos-cb-kids-github-io");
eq("name: device-harness-project", buildSessionChannelName("VM-1", "codebuddy", "whisper-cli"), "vm-1-cb-whisper-cli");
check("name: <=80 chars", sanitizeSlackChannelName("a".repeat(100)).length === 80);
eq("name: non-ascii fallback", sanitizeSlackChannelName("🤖 · 中文"), "whisper");
{
  const p1 = parseProjectArg("whisper-cli");
  const p2 = parseProjectArg("kids.github.io:跑测试");
  const p3 = parseProjectArg("Whisper-CLI 看下日志");
  check("project arg: bare", p1?.key === "whisper-cli" && p1.prompt === "", p1);
  check("project arg: colon prompt", p2?.key === "kids.github.io" && p2.prompt === "跑测试", p2);
  check("project arg: whitespace prompt / case-insensitive", p3?.key === "whisper-cli" && p3.prompt === "看下日志", p3);
  check("project arg: unknown rejected", parseProjectArg("重构 auth") === undefined);
}

// ---- event mapping ----------------------------------------------------------
async function events(): Promise<void> {
  const c: any = new SlackClient({ botToken: "xoxb-test", appToken: "xapp-test" });
  const got: any[] = [];
  c.onMessage((ev: any) => { got.push(ev); });
  c.botUserId = "U0BOT123";

  await c.onMessageEvent({ type: "message", channel: "C1", ts: "111.1", text: "<@U0BOT123> 跑一下测试", user: "U1", channel_type: "channel" }, "Ev1");
  const first = got[0];
  check("event: mapped", !!first && first.chatId === "sl_C1" && first.messageId === "sl_C1:111.1"
    && first.text === "跑一下测试" && first.chatType === "group" && first.senderOpenId === "U1", first);

  await c.onMessageEvent({ type: "message", channel: "D1", ts: "2.2", text: "hi", user: "U1", channel_type: "im" }, "Ev2");
  check("event: dm is p2p", got[1]?.chatType === "p2p", got[1]);

  await c.onMessageEvent({ type: "message", channel: "C1", ts: "3.3", text: "thread reply", user: "U1", thread_ts: "111.1" }, "Ev3");
  check("event: thread root", got[2]?.rootId === "sl_C1:111.1", got[2]);

  const before = got.length;
  await c.onMessageEvent({ type: "message", channel: "C1", ts: "4.4", text: "echo", user: "U9", bot_id: "B1" }, "Ev4");
  await c.onMessageEvent({ type: "message", channel: "C1", ts: "5.5", text: "self", user: "U0BOT123" }, "Ev5");
  await c.onMessageEvent({ type: "message", channel: "C1", ts: "6.6", text: "edit", subtype: "message_changed", user: "U1" }, "Ev6");
  check("event: bot / self / edit ignored", got.length === before, got.slice(before));

  await c.onMessageEvent({ type: "message", channel: "C1", ts: "111.1", text: "<@U0BOT123> 跑一下测试", user: "U1" }, "Ev1");
  check("event: duplicate event_id ignored", got.length === before, got.length);

  await c.onMessageEvent({
    type: "message", subtype: "file_share", channel: "C1", ts: "7.7", text: "", user: "U1",
    files: [{ mimetype: "image/png", url_private: "https://files/x.png", name: "x.png" }],
  }, "Ev7");
  const withFile = got.at(-1);
  check("event: attachment", withFile?.messageType === "image"
    && withFile?.attachments?.[0]?.fileKey === "https://files/x.png"
    && withFile?.attachments?.[0]?.type === "image", withFile);
}

// ---- chat.update wiring -----------------------------------------------------
async function update(): Promise<void> {
  const c: any = new SlackClient({ botToken: "xoxb-test", appToken: "xapp-test", apiBase: "https://slack.test/api" });
  process.env.SLACK_UPDATE_MIN_MS = "0";
  const calls: any[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: any, init: any) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body ?? "{}")) });
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
  }) as any;
  try {
    const ok = await c.updateCardMessage("sl_C9:1700000000.000100", "**hi**");
    check("update: ok", ok === true);
    check("update: chat.update with markdown block",
      calls[0]?.url === "https://slack.test/api/chat.update"
      && calls[0]?.body.channel === "C9"
      && calls[0]?.body.ts === "1700000000.000100"
      && calls[0]?.body.text === "**hi**"
      && calls[0]?.body.blocks?.[0]?.type === "markdown"
      && calls[0]?.body.blocks?.[0]?.text === "**hi**"
      && calls[0]?.body.mrkdwn === undefined, calls[0]);
    check("update: bad id → false", (await c.updateCardMessage("nonsense", "x")) === false);
    check("finalize: oversized → false", (await c.finalizeCard("sl_C9:1700000000.000100", "x".repeat(12_001))) === false);
  } finally {
    globalThis.fetch = real;
  }
}

// ---- conversations.create + invite wiring -----------------------------------
async function createChat(): Promise<void> {
  const c: any = new SlackClient({ botToken: "xoxb-test", appToken: "xapp-test", apiBase: "https://slack.test/api" });
  const calls: any[] = [];
  let creates = 0;
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: any, init: any) => {
    const path = String(url).slice("https://slack.test/api/".length);
    const body = JSON.parse(String(init?.body ?? "{}"));
    calls.push({ path, body });
    if (path === "conversations.create") {
      creates++;
      if (creates === 1) return new Response(JSON.stringify({ ok: false, error: "name_taken" }), { status: 200 });
      return new Response(JSON.stringify({ ok: true, channel: { id: "C123", name: body.name } }), { status: 200 });
    }
    if (path === "conversations.invite") {
      return new Response(JSON.stringify({ ok: false, error: "missing_scope" }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as any;
  try {
    const r = await c.createSessionChat("VM-1 cb whisper-cli", "U1");
    const creates2 = calls.filter((x) => x.path === "conversations.create");
    const invite = calls.find((x) => x.path === "conversations.invite");
    check("create: sanitized + private", creates2[0]?.body.name === "vm-1-cb-whisper-cli" && creates2[0]?.body.is_private === true, creates2[0]);
    check("create: name_taken retries with suffix", creates2[1]?.body.name === "vm-1-cb-whisper-cli-2", creates2[1]);
    check("create: invite owner", invite?.body.channel === "C123" && invite?.body.users === "U1", invite);
    check("create: returns sl_ id + surfaces invite error",
      r.chatId === "sl_C123" && r.message.includes("#vm-1-cb-whisper-cli-2") && r.message.includes("missing_scope"), r);
  } finally {
    globalThis.fetch = real;
  }
}

// ---- file upload uses POST of raw bytes ------------------------------------
async function upload(): Promise<void> {
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "slack-upload-"));
  const path = join(dir, "note.md");
  writeFileSync(path, "# hi\n");
  const c: any = new SlackClient({ botToken: "xoxb-test", appToken: "xapp-test", apiBase: "https://slack.test/api" });
  const calls: any[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: any, init: any) => {
    const href = String(url);
    calls.push({ href, method: init?.method, contentType: init?.headers?.["content-type"] || init?.headers?.get?.("content-type") });
    if (href.endsWith("/files.getUploadURLExternal")) {
      return new Response(JSON.stringify({ ok: true, upload_url: "https://files.slack.test/upload/v1/abc", file_id: "F1" }), { status: 200 });
    }
    if (href.startsWith("https://files.slack.test/upload/")) {
      return new Response("OK - 5", { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as any;
  try {
    await c.sendAgentFiles("sl_C9", [{ filePath: path, fileName: "note.md" }]);
    const up = calls.find((x) => x.href.startsWith("https://files.slack.test/upload/"));
    check("upload: POST raw bytes", up?.method === "POST", up);
    check("upload: completes external file", calls.some((x) => x.href.endsWith("/files.completeUploadExternal")), calls.map((x) => x.href));
  } finally {
    globalThis.fetch = real;
  }
}

await events();
await update();
await createChat();
await upload();
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
