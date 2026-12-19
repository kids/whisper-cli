本项目是一个 ChatOps 开发自动化工具。解除了开发环境的地理限制，把飞书群（也支持企业微信、Telegram、Slack）变成移动端/远程的"命令行终端"。

通过本项目，你只需在聊天框中发送自然语言或特定指令，背后的机器人就能自动调用、驱动本地或云端的 Codex、Claude Code、Gemini、Cursor、CodeBuddy、Pi 等 AI 辅助编程 CLI 工具。无论是出门在外通过手机紧急修复 Bug、触发代码审查，还是在工位上实现多端联动，它都能让你随时随地，触手可得。

核心特性：

💬 多组并发转发：在 `.env` 中配置多组「IM 平台 + AI CLI」token 组合，所有组同时启动转发服务。

🤖 AI CLI 驱动：对接 Codex、Claude Code、Gemini、Cursor、CodeBuddy、Pi 等 AI 编程助手的命令行接口。

🔒 安全远程控制：支持用户白名单（`AGENT_<N>_ALLOWLIST`），确保你的开发环境安全无虞。

📌 群公告即指令：群公告的内容每轮注入给 agent，作为本群的长期约束；改公告就是改规则。

🧠 群记忆：按群保存事实和偏好，对 agent 说「记住…」即可，所有 CLI 通用。

⏱ 长任务监控：训练、批处理放后台跑，由代码定时检查进程、日志、指标，跑完或出错再叫 agent，等待期间不耗 token。

📎 附件往返：群内发图片/文件自动下载到工作区；说「画个图发群里」「整理成 html 发我」，agent 会把图片、html、md、pdf 等发回群里（只发工作区和 /tmp 下的文件，`.env`、密钥类文件不会发送）。

从 feishu-cursor 合并的特性：

📋 管理台模式：私聊 = `/新任务` `/列表` `/归档`；每个工作群 = 独立 AI session

🗂 工作区：每个群单独设置、重启不丢（`/工作区 <路径或项目名>`，或说「把工作目录切到 …」）；`projects.json` 登记项目名后可用 `项目名:指令`，可配 `systemPromptFile`

🔍 `/review`：以 reviewer 视角审视上一轮回复（别名 `/审视` `/critique`）

整体设计见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

---

## 快速开始

### 1. 配置
```bash
cp .env.example .env
# 编辑 .env，填入各组 Agent 的令牌
# 工作区路由：编辑 projects.json
```

每组 Agent 按 `AGENT_<N>_*` 格式配置，例如：
```env
# 第 1 组：飞书 ↔ CodeBuddy
AGENT_1_NAME=CodeBuddy Bot
AGENT_1_PLATFORM=feishu
AGENT_1_AI_CLI=codebuddy
AGENT_1_FEISHU_APP_ID=cli_xxx
AGENT_1_FEISHU_APP_SECRET=xxx
AGENT_1_CODEBUDDY_API_KEY=ck_xxx

# 第 2 组：飞书 ↔ Cursor（管理台模式）
AGENT_2_NAME=Cursor Bot
AGENT_2_PLATFORM=feishu
AGENT_2_AI_CLI=cursor
AGENT_2_ADMIN_MODE=true
AGENT_2_FEISHU_APP_ID=cli_yyy
AGENT_2_FEISHU_APP_SECRET=yyy
AGENT_2_FEISHU_CHAT_ID=oc_xxx
AGENT_2_CURSOR_API_KEY=crsr_xxx
AGENT_2_WORKDIR=/path/to/project

# 第 3 组：飞书 ↔ Codex（无需 API Key，先执行 codex login）
AGENT_3_NAME=Codex Bot
AGENT_3_PLATFORM=feishu
AGENT_3_AI_CLI=codex
AGENT_3_FEISHU_APP_ID=cli_zzz
AGENT_3_FEISHU_APP_SECRET=zzz

# 第 4 组：飞书 ↔ Claude Code（无需 API Key，先执行 claude /login）
AGENT_4_NAME=Claude Bot
AGENT_4_PLATFORM=feishu
AGENT_4_AI_CLI=claude
AGENT_4_FEISHU_APP_ID=cli_aaa
AGENT_4_FEISHU_APP_SECRET=aaa

# 第 5 组：飞书 ↔ Gemini CLI（无需 API Key，先交互登录 gemini）
AGENT_5_NAME=Gemini Bot
AGENT_5_PLATFORM=feishu
AGENT_5_AI_CLI=gemini
AGENT_5_FEISHU_APP_ID=cli_bbb
AGENT_5_FEISHU_APP_SECRET=bbb

# 第 6 组：飞书 ↔ Pi（无需 API Key，先在 pi 交互里 /login）
AGENT_6_NAME=Pi Bot
AGENT_6_PLATFORM=feishu
AGENT_6_AI_CLI=pi
AGENT_6_FEISHU_APP_ID=cli_ccc
AGENT_6_FEISHU_APP_SECRET=ccc

# 第 7 组：企业微信智能机器人（长连接）↔ CodeBuddy
AGENT_7_PLATFORM=wecom
AGENT_7_AI_CLI=codebuddy
AGENT_7_WECOM_BOT_ID=aibxxx
AGENT_7_WECOM_BOT_SECRET=xxx
AGENT_7_CODEBUDDY_API_KEY=ck_xxx

# 第 8 组：Telegram ↔ Claude Code
AGENT_8_PLATFORM=telegram
AGENT_8_AI_CLI=claude
AGENT_8_TELEGRAM_BOT_TOKEN=123456:ABC-xxx

# 第 9 组：Slack（Socket Mode）↔ CodeBuddy
AGENT_9_PLATFORM=slack
AGENT_9_AI_CLI=codebuddy
AGENT_9_ADMIN_MODE=true            # 私聊管理台；Slack 命令用 ! 前缀，如 !new <项目>
# AGENT_9_DEVICE=mybox             # 可选：频道名 {device}-{harness}-{project} 的 device，默认 hostname
AGENT_9_CODEBUDDY_API_KEY=ck_xxx
AGENT_9_SLACK_BOT_TOKEN=xoxb-xxx
AGENT_9_SLACK_APP_TOKEN=xapp-xxx

# 第 10 组：飞书 ↔ DeepSeek Harness（dsh --profile headless --json）
AGENT_10_NAME=DeepSeek Bot
AGENT_10_PLATFORM=feishu
AGENT_10_AI_CLI=dsh
AGENT_10_FEISHU_APP_ID=cli_ddd
AGENT_10_FEISHU_APP_SECRET=ddd
AGENT_10_DEEPSEEK_API_KEY=sk-xxx
# AGENT_10_DSH_PROFILE=headless
```

> 每组 Bot 必须使用**独立的机器人凭证**（不同飞书 `APP_ID` / 企微 Bot ID / Telegram token），否则长连接会互相抢事件。`AI_CLI` 也接受别名：`codex-cli`、`claude-code` / `claude-code-cli`、`gemini-cli`、`deepseek` / `deepseek-harness` / `dsh-cli`。完整的可选项（白名单、工作目录、Pi 的 provider 等）见 `.env.example`。

> **dsh 说明：** 适配 `dsh --profile headless --json`，prompt 走 stdin、事件走 NDJSON、`--session-id` 续接。两点限制来自 dsh 本身：headless 没有 `--model` 参数（模型在 dsh profile 的 `agent-default-model`（`~/.dsh/profiles/<profile>/cordis.patch.yml`），所以 `/model` 对 dsh 组不生效）；`--session-id` 只在同一 cwd 下有效（换工作区后首轮自动重开会话）。

> **Codex 认证说明：** Codex 使用的是 OAuth 持久化认证（`codex login`），与 OpenAI API Key（`sk-xxx`）**不是同一回事**：
>
> | | OAuth 登录（推荐） | API Key |
> |---|---|---|
> | 方式 | `codex login` 网页 OAuth | `codex login --with-api-key` |
> | 计费 | 走 ChatGPT Pro/Lite **订阅额度** | 走 OpenAI Platform **按量付费** |
> | 凭据 | 持久化在 `~/.codex/auth.json` | `sk-xxx` 静态字符串 |
> | `.env` 中需要配置 | ❌ 无需任何 API Key | 需传 stdin |
>
> ⚠️ **不建议** 对 Codex 使用 API Key 方式——Pro 订阅已包含 Codex 调用额度，换成 API Key 会重复计费。

### 2. CLI 登录（Codex / Claude / Gemini / Pi 需要）

```bash
# Codex — 浏览器 OAuth（推荐，走 ChatGPT 订阅额度）
codex login
codex login status

# Claude Code — Claude.ai 订阅（推荐）
claude /login

# Gemini CLI — 首次交互运行完成 Google OAuth
gemini

# Pi — 交互里 /login 选 "ChatGPT Plus/Pro (Codex)"；验证：
pi auth check --provider openai-codex --json
```

不建议把订阅类 CLI 换成 API Key（会变成按量付费，和订阅重复计费）。若必须使用 API Key：

```bash
# Codex（不推荐）
echo "sk-xxx" | codex login --with-api-key

# Claude：在 .env 里设 AGENT_N_ANTHROPIC_API_KEY
# Gemini：在 .env 里设 AGENT_N_GEMINI_API_KEY 或 AGENT_N_GOOGLE_API_KEY
```

### 3. 启动
```bash
npm install
npm start
```

systemd（Linux）：
```bash
cp whisper-feishu.service.example whisper-feishu.service   # 按本机改 PATH / 路径
sudo cp whisper-feishu.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now whisper-feishu
```

> 服务直接运行工作目录里的代码；更新代码后 `systemctl restart whisper-feishu` 生效。真正的 unit 文件是本机本地的（已 gitignore），仓库只保留 `.example`。

### 4. 使用
在群里直接说话即可（企微群里要 @ 机器人），所有配置的 Agent 组同时在线。不需要记命令：

| 你说 | 会发生什么 |
|------|------|
| 「令牌桶和漏桶有什么区别」「修一下 app.ts 第 30 行的报错」 | 单 agent 直接回答或动手改 |
| 「画一下 loss 曲线发群里」「把报告整理成 html 发我」 | agent 生成文件并发到群里 |
| 「后台跑这个训练，跑完或出错叫我」 | 登记监控，等待期间不耗 token，跑完通知你 |
| 「停掉监控」「别盯了」「训练那个监控关了」「监控全停了」 | 停止监控（被监控的进程不受影响）；有多个时会问你停哪个 |
| 「记住：GPU 机器只有 2 张卡」 | 记入本群记忆，之后每轮都会带上 |

**兜底命令**（一般用不到）：
| 指令 | 说明 |
|------|------|
| `/stop` `/cancel` `/停止` | 立即终止当前运行（绕过排队） |
| `/reset` `/重置` | 重置会话，清零累计 token |
| `/model [id]` | 查看 / 切换模型（`/model default` 恢复默认） |
| `/new [name]` | 创建新飞书群 = 全新独立会话（非管理台）；Slack 用 `!new <项目>` 建私有频道 |
| `/review [焦点]` | 审视上一轮 bot 回复 |
| `/status` `/sys` | 当前状态（CLI、模型、工作区）+ 机器资源 |
| `/工作区 [路径\|项目名\|默认]` | 查看 / 切换本群工作区（也可以说「把工作目录切到 …」）；持久化，切换后对话上下文重开 |
| `/watch` `/记忆` | 查看监控 / 本群记忆 |
| `/help` | 帮助 |

完整说明见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

**管理台模式（`ADMIN_MODE=true`，Cursor 默认开启）：**

私聊专用（飞书用 `/` 前缀；Slack 因客户端会拦截 `/`，统一用 `!` 前缀）：

| 指令 | 说明 |
|------|------|
| `/新任务 标题` | 建群，开新 AI session |
| `/新任务 finch:首条指令` | 建群并立即执行 |
| `/列表` | 活跃任务群 |
| `/归档 编号` | 归档任务 |
| Slack：`!new <项目>[:首条指令]` | 建私有频道 `{device}-{harness}-{project}` 并绑定项目工作区；`!list` `!archive` `!help` 同理 |

工作群内直接发自然语言；支持 `项目名:指令` 路由（见 `projects.json`），路由后本群工作区随之切换并保存。

**特性：**
- 📡 **流式输出** — 回复以卡片形式实时逐字更新，不用等完成
- 💾 **会话持久化** — 重启 bot 不丢会话历史（存储在 `state/state_<N>.json`）
- 📊 **Token 统计** — 每次回复显示本轮 + 会话累计 token 用量

**各平台差异：** 对话、群记忆、长任务监控、附件收发在各平台都能用；下面这些受平台限制：

| | 飞书 | 企业微信（智能机器人） | Telegram |
|---|---|---|---|
| 群里收哪些消息 | 全部 | 只收 @ 机器人的 | 关闭隐私模式后全部，否则只收 @、回复和 /命令 |
| 回复实时刷新 | ✅ 卡片 | ✅ 流式消息，约 5 分钟后收尾，结果另发 | ✅ 编辑消息（约 3 秒一刷） |
| 监控卡片原地刷新 | ✅ | ❌ 只发一次，结束时另发通知 | ✅ |
| 群公告当规则 | ✅ | ❌（用「记住…」代替） | ❌（用「记住…」代替） |
| 建群：`/new`、管理台 `/新任务` | ✅ | ❌ | ❌ |
| 收图片 / 文件 | ✅ | ✅（链接 5 分钟失效，收到即下载） | ✅（20MB 以内） |
| 发图片 / 文件 | ✅ | ✅ | ✅ |
- 🗂 **多工作区** — `projects.json` 路由 + 可选系统提示文件
- 📎 **附件往返** — 下载用户发的图片/文件；agent 产出的图片和文件发回群里

### 辅助脚本

```bash
# 抓取 chat_id（勿与 start 同时跑）
npm run capture-chat-id

# 主动发一条消息
python scripts/send.py "hello"
```

### 开发与检查

```bash
npx tsc --noEmit                     # 类型检查
npx tsx scripts/watch_check.ts       # 离线检查；另有 memory_check / outgoing_check / workspace_check / marker_check 等
```

`scripts/` 下带 `live` / `agent` 的脚本会调用真实模型或真实飞书（临时建群，测完解散），说明见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。
