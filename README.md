This project is a ChatOps automation tool for developers. It turns a Feishu (Lark) group — or a WeCom / Telegram / Slack chat — into a mobile/remote "command-line terminal".

With this tool, you can simply send natural language or specific commands in a chat window. The underlying bot will automatically invoke and drive AI-powered programming CLI tools like Codex, Claude Code, Gemini, Cursor, CodeBuddy and Pi on your local or cloud environment. Whether you are on the go fixing an emergency bug via your phone, triggering a code review, or multi-tasking at your desk, it puts your development workflow right at your fingertips.

Key Features:

💬 Multi-Agent Concurrent: Configure multiple "IM Platform + AI CLI" groups in `.env` — all running simultaneously.

🤖 AI CLI Driven: Supports Codex, Claude Code, Gemini, Cursor, CodeBuddy and Pi.

🔒 Secure Remote Control: User allowlist (`AGENT_<N>_ALLOWLIST`) keeps your development environment safe.

📌 Group announcement = instructions: the group announcement is injected into every agent turn as the chat's standing rules.

🧠 Group memory: per-chat facts and preferences — just tell the agent "remember …"; works for every CLI.

⏱ Long-job watches: training / batch jobs run in the background; code checks process, logs and metrics on a timer and wakes the agent when done or failed — zero tokens while waiting.

📎 Attachments both ways: images/files posted in the chat are downloaded into the workspace; say "plot it and post it here" or "send me the report as html" and the agent sends images, html, md, pdf … back (only from the workspace / tmp; `.env` and key files are never sent).

Merged from feishu-cursor:

📋 Admin mode: DM = `/新任务` `/列表` `/归档`; each work group = its own AI session

🗂 Workspace routing: `projects.json` routes `project:instruction` to different workspaces, optional `systemPromptFile`

🔍 `/review`: critique the previous reply as a reviewer (aliases `/审视` `/critique`)

Design overview: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) (Chinese).

---

## Quick Start

### 1. Configure
```bash
cp .env.example .env
# Edit .env and fill in tokens for each agent group
# Workspace routing: edit projects.json
```

Each agent group follows the `AGENT_<N>_*` format:

```env
# Group 1: Feishu ↔ CodeBuddy
AGENT_1_NAME=CodeBuddy Bot
AGENT_1_PLATFORM=feishu
AGENT_1_AI_CLI=codebuddy
AGENT_1_FEISHU_APP_ID=cli_xxx
AGENT_1_FEISHU_APP_SECRET=xxx
AGENT_1_CODEBUDDY_API_KEY=ck_xxx

# Group 2: Feishu ↔ Cursor (admin mode)
AGENT_2_NAME=Cursor Bot
AGENT_2_PLATFORM=feishu
AGENT_2_AI_CLI=cursor
AGENT_2_ADMIN_MODE=true
AGENT_2_FEISHU_APP_ID=cli_yyy
AGENT_2_FEISHU_APP_SECRET=yyy
AGENT_2_FEISHU_CHAT_ID=oc_xxx
AGENT_2_CURSOR_API_KEY=crsr_xxx
AGENT_2_WORKDIR=/path/to/project

# Group 3: Feishu ↔ Codex (no API key needed — run `codex login` first)
AGENT_3_NAME=Codex Bot
AGENT_3_PLATFORM=feishu
AGENT_3_AI_CLI=codex
AGENT_3_FEISHU_APP_ID=cli_zzz
AGENT_3_FEISHU_APP_SECRET=zzz

# Group 4: Feishu ↔ Claude Code (no API key — run `claude /login` first)
AGENT_4_NAME=Claude Bot
AGENT_4_PLATFORM=feishu
AGENT_4_AI_CLI=claude
AGENT_4_FEISHU_APP_ID=cli_aaa
AGENT_4_FEISHU_APP_SECRET=aaa

# Group 5: Feishu ↔ Gemini CLI (no API key — complete `gemini` OAuth first)
AGENT_5_NAME=Gemini Bot
AGENT_5_PLATFORM=feishu
AGENT_5_AI_CLI=gemini
AGENT_5_FEISHU_APP_ID=cli_bbb
AGENT_5_FEISHU_APP_SECRET=bbb

# Group 6: Feishu ↔ Pi (no API key — `/login` inside an interactive `pi` first)
AGENT_6_NAME=Pi Bot
AGENT_6_PLATFORM=feishu
AGENT_6_AI_CLI=pi
AGENT_6_FEISHU_APP_ID=cli_ccc
AGENT_6_FEISHU_APP_SECRET=ccc

# Group 7: WeCom AI bot (long connection) ↔ CodeBuddy
AGENT_7_PLATFORM=wecom
AGENT_7_AI_CLI=codebuddy
AGENT_7_WECOM_BOT_ID=aibxxx
AGENT_7_WECOM_BOT_SECRET=xxx
AGENT_7_CODEBUDDY_API_KEY=ck_xxx

# Group 8: Telegram ↔ Claude Code
AGENT_8_PLATFORM=telegram
AGENT_8_AI_CLI=claude
AGENT_8_TELEGRAM_BOT_TOKEN=123456:ABC-xxx

# Group 9: Slack (Socket Mode) ↔ CodeBuddy
AGENT_9_PLATFORM=slack
AGENT_9_AI_CLI=codebuddy
AGENT_9_ADMIN_MODE=true            # DM admin console; Slack commands use ! prefix, e.g. !new <project>
# AGENT_9_DEVICE=mybox             # optional: device in channel name {device}-{harness}-{project}
AGENT_9_CODEBUDDY_API_KEY=ck_xxx
AGENT_9_SLACK_BOT_TOKEN=xoxb-xxx
AGENT_9_SLACK_APP_TOKEN=xapp-xxx

# Group 10: Feishu ↔ DeepSeek Harness (dsh --profile headless --json)
AGENT_10_NAME=DeepSeek Bot
AGENT_10_PLATFORM=feishu
AGENT_10_AI_CLI=dsh
AGENT_10_FEISHU_APP_ID=cli_ddd
AGENT_10_FEISHU_APP_SECRET=ddd
AGENT_10_DEEPSEEK_API_KEY=sk-xxx
# AGENT_10_DSH_PROFILE=headless
```

> Each bot group needs its **own bot credentials** (different Feishu `APP_ID` / WeCom bot id / Telegram token); long-connection events cannot be shared. `AI_CLI` aliases: `codex-cli`, `claude-code` / `claude-code-cli`, `gemini-cli`, `deepseek` / `deepseek-harness` / `dsh-cli`. All optional keys (allowlist, workdir, Pi provider …) are listed in `.env.example`.

> **dsh notes:** runs `dsh --profile headless --json` with the prompt on stdin, NDJSON events on stdout and `--session-id` for continuation. Two limits come from dsh itself: headless has no `--model` flag (the model lives in the dsh profile's `agent-default-model` (`~/.dsh/profiles/<profile>/cordis.patch.yml`), so `/model` is a no-op for dsh groups), and `--session-id` is only valid in the same cwd (a workspace switch starts a fresh session on the next turn).

> **Codex Auth:** Codex uses OAuth persistent login (`codex login`) — this is **not** the same as an OpenAI API Key (`sk-xxx`):
>
> | | OAuth Login (recommended) | API Key |
> |---|---|---|
> | Method | `codex login` via browser OAuth | `codex login --with-api-key` |
> | Billing | Charged against ChatGPT Pro/Lite **subscription** | Charged via OpenAI Platform **pay-as-you-go** |
> | Credential | Persisted in `~/.codex/auth.json` | `sk-xxx` static string |
> | Config in `.env` | ❌ No API key required | Pass via stdin |
>
> ⚠️ **Not recommended** to use API Key with Codex — your Pro subscription already includes Codex usage. Switching to API Key would result in double billing.

### 2. CLI Login (Codex / Claude / Gemini / Pi)

```bash
# Codex — browser OAuth (recommended; billed to ChatGPT subscription)
codex login
codex login status

# Claude Code — Claude.ai subscription (recommended)
claude /login

# Gemini CLI — first interactive run completes Google OAuth
gemini

# Pi — `/login` inside interactive pi, pick "ChatGPT Plus/Pro (Codex)"; verify:
pi auth check --provider openai-codex --json
```

Avoid swapping subscription CLIs to API keys (pay-as-you-go would double-bill). If you must:

```bash
# Codex (not recommended)
echo "sk-xxx" | codex login --with-api-key

# Claude: AGENT_N_ANTHROPIC_API_KEY in .env
# Gemini: AGENT_N_GEMINI_API_KEY or AGENT_N_GOOGLE_API_KEY in .env
```

### 3. Start
```bash
npm install
npm start
```

systemd (Linux):
```bash
cp whisper-feishu.service.example whisper-feishu.service   # edit PATH / paths for this host
sudo cp whisper-feishu.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now whisper-feishu
```

> The service runs the code in its working directory; after updating, `systemctl restart whisper-feishu`. The real unit file is machine-local (gitignored); only the `.example` is in the repo.

### 4. Usage
Just talk in the group (in WeCom groups, @ the bot) — all configured agent groups run simultaneously. No commands to learn:

| You say | What happens |
|---------|--------------|
| "what's the difference between token bucket and leaky bucket", "fix the error on app.ts line 30" | the single agent answers or edits |
| "plot the loss curve and post it here", "send me the report as html" | the agent creates the file and posts it |
| "run this training in the background, ping me when done or failed" | a watch is registered; zero tokens while waiting |
| 「停掉监控」「别盯了」「训练那个监控关了」 ("stop the watch") | the watch stops (the process keeps running); asks which one if several |
| "remember: the GPU box only has 2 cards" | stored in this group's memory, included every turn |

**Fallback commands** (rarely needed):

| Command | Description |
|---------|-------------|
| `/stop` `/cancel` | Stop the current run immediately (bypasses the queue) |
| `/reset` | Reset session + clear cumulative tokens |
| `/model [id]` | List / switch models (`/model default` to reset) |
| `/new [name]` | Create a new Feishu group = fresh session (non-admin); Slack uses `!new <project>` for a private channel |
| `/review [focus]` | Critique the previous bot reply |
| `/status` `/sys` | Agent status (CLI, model, workspace) + host resources |
| `/workspace [path\|project\|default]` | Show / switch this chat's workspace (also 「把工作目录切到 …」); persisted, starts a fresh session |
| `/watch` `/记忆` | List watches / group memory |
| `/help` | Help |

Full details in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

**Admin mode (`ADMIN_MODE=true`, on by default for Cursor):**

DM only (Feishu uses `/`; Slack intercepts `/` in the composer, so Slack uses `!`):

| Command | Description |
|---------|-------------|
| `/新任务 <title>` | Create a group with a new AI session |
| `/新任务 finch:<instruction>` | Create the group and run immediately |
| `/列表` | Active task groups |
| `/归档 <n>` | Archive a task |
| Slack: `!new <project>[:<first prompt>]` | Create private channel `{device}-{harness}-{project}`, bound to the project workspace; `!list` `!archive` `!help` likewise |

In work groups just send natural language; `project:instruction` routing via `projects.json`.

**Features:**
- 📡 **Streaming output** — replies update in real-time as text is generated
- 💾 **Session persistence** — survives restarts (stored in `state/state_<N>.json`)
- 📊 **Token tracking** — per-turn + cumulative token usage in every reply
- 🗂 **Multi-workspace** — `projects.json` routing + optional system prompt file
- 📎 **Attachments** — user images/files are downloaded; images/files the agent produces are posted back

**Platform differences:** chat, group memory, watches and attachments work on all three; these depend on the platform:

| | Feishu | WeCom (AI bot) | Telegram |
|---|---|---|---|
| Messages seen in groups | all | only @bot | all with privacy mode off, else @bot / replies / commands |
| Live-updating reply | ✅ card | ✅ stream reply, closed after ~5 min, result posted separately | ✅ message edits (~every 3 s) |
| Watch cards refresh in place | ✅ | ❌ posted once, final notice posted | ✅ |
| Group announcement as rules | ✅ | ❌ (use "remember …") | ❌ (use "remember …") |
| Group creation (`/new`, admin `/新任务`) | ✅ | ❌ | ❌ |
| Receive images / files | ✅ | ✅ (URLs expire in 5 min; downloaded on receipt) | ✅ (≤ 20 MB) |
| Send images / files | ✅ | ✅ | ✅ |

### Helper scripts

```bash
# Capture a chat_id (don't run alongside `npm start`)
npm run capture-chat-id

# Send a message
python scripts/send.py "hello"
```

### Development & checks

```bash
npx tsc --noEmit                     # type check
npx tsx scripts/watch_check.ts       # offline checks; also memory_check / outgoing_check / workspace_check / marker_check …
```

`*live*` / `*agent*` scripts in `scripts/` call real models or real Feishu (temporary groups, dissolved afterwards); see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
