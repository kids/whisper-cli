# whisper-cli 整体设计

> 更新：2026-12-05　对应代码：`main`（已移除 orc 多 agent 编排）

## 0. 定位

把飞书群（也支持企业微信智能机器人、Telegram、Slack）里的消息转给本机的 AI CLI（codebuddy / codex / claude / cursor / gemini / pi / dsh），把回复发回群里。在此之上提供：

- **群级上下文**：群公告当指令、群记忆，按群隔离，CLI 无关。
- **长任务监控**：后台训练等作业由代码定时探测，不占 CLI 进程、不耗 token。
- **附件发送**：agent 在回复里声明要发的图片 / 文件，由代码上传发送。

贯穿全局的三条原则：

1. **LLM 提议，代码执行。** 模型写好内容，要做的事写成一行 `[[...]]` 标记，代码照着做并从回复里去掉。
2. **凭证不进提示词。** agent 不直接调 IM 接口，不拿 token 或 chat_id；发消息、发附件、建监控都由 bot 进程代办。
3. **IM 只负责投递，状态在本地。** 长连接只用来收消息；会话、记忆、监控都持久化，进程重启后继续。

## 1. 分层

```
入口层   ImClient（src/platform/types.ts）：飞书 · 企微 · Telegram · Slack
          │
路由层   AgentRunner（src/agent-runner.ts）：一个 bot 一个实例
          ├─ 斜杠命令：/help /reset /model /new /status /记住 /记忆 /watch /工作区 /stop …
          └─ 普通消息 → 单 agent：直接跑本 bot 的 AI CLI
          │
上下文层 群公告（announcement.ts）· 群记忆（memory.ts）· 最近对话（recent.ts）· 监控 / 发送提示
          │
执行层   各 CLI 适配（src/ai/*.ts）：每轮一个子进程，可续接会话
          │
后处理   回复里的 [[remember]] / [[forget]] / [[watch]] / [[unwatch]] / [[image]] / [[file]]
          → 由代码执行并从回复中去掉
          │
持久层   state/*.json · state/chat-memory/ · state/watches.json …
```

### 1.1 平台适配

`AgentRunner` 只依赖 `ImClient` 接口；群 id 带前缀区分平台：飞书 `oc_…`、企微 `wc_…`、Telegram `tg_…`、Slack `sl_…`，`isChatKey()` 用它区分真实会话和内部 key。

| 能力 | 飞书 | 企微 | Telegram | Slack |
|---|---|---|---|---|
| 群里收哪些消息 | 全部 | 只收 @ 机器人的 | 隐私模式关闭后全部 | 频道事件 |
| 回复实时刷新 | ✅ 卡片 | ✅ 流式，约 5 分钟后收尾 | ✅ 编辑消息 | ✅ |
| 监控卡片原地刷新 | ✅ | ❌ 只发一次 | ✅ | ✅ |
| 群公告当规则 | ✅ | ❌（用「记住…」） | ❌（用「记住…」） | 钉选消息（若实现） |
| 建群 `/new`、管理台 | ✅ | ❌ | ❌ | ✅ 私有频道 `{device}-{harness}-{project}`（`conversations.create` + invite，`name_taken` 加后缀重试）；Slack 用 `!` 前缀（`!new <项目>`、`!list`、`!archive`） |
| 收/发图片与文件 | ✅ | ✅ | ✅（≤20MB） | ✅ |

## 2. 一条消息的路径

1. 平台事件进入 `AgentRunner`，按群串行排队；`/stop` 绕过队列直接终止当前运行。
2. 斜杠命令直接处理；「把工作目录切到 …」/ `项目名:指令` 由代码切换本群工作区；「停掉监控」等短句由代码直接停。
3. 其余消息交给单 agent：组装系统提示（群公告、工作区提示、群记忆、监控/发送协议），跑本 bot 的 CLI。
4. 后处理回复：抽出 `[[...]]` 行交给对应模块，余下文本发回群里。
5. 记录到最近对话（`state/recent-turns.json`）。

### 2.1 工作区

每个群的工作区：显式设置（`state/chat-workspace.json`）→ 管理台任务群登记 → `WORKDIR`。

- `/工作区 <绝对路径或项目名>`（`/workspace` `/ws` `/cd` 同义，`/工作区 默认` 恢复）
- 自然语言：「把工作目录切到 X」「切到 X 项目」；或 `项目名:指令`
- 切换真的改变目录时，丢弃本群会话（CLI 按 cwd 存 transcript），token 累计保留

## 3. 群级上下文

| 内容 | 存储 | 谁读 | 谁写 |
|---|---|---|---|
| 群公告 | 飞书群公告（docx）等 | 每轮注入 | 人直接改 |
| 群记忆 | `state/chat-memory/` | 每轮注入 | `/记住`、`/记忆`；回复里的 `[[remember]]` / `[[forget]]` |
| 最近对话 | `state/recent-turns.json` | 可选上下文 | 每轮自动记录 |

不用 CodeBuddy 自带的 Auto Memory：它按 cwd 区分，共用仓库的群会串，其他 CLI 也看不到。

## 4. 长任务监控

一次 CLI 运行有时长上限，不能干等几个小时的训练。做法是 agent 把作业放后台、登记监控、结束本轮；之后由代码定时探测。

- 登记：`[[watch]] {"title":…,"pid":…,"log":…,"done":…,"wake_on":[…],…}`
- 取消：`[[unwatch]] <编号>`，或说「停掉监控」「别盯了」
- 探测：进程、日志正则、文件、指标等；到点唤醒 agent 写人话，不把原始探测日志贴进群

## 5. 附件

- 入站：群内图片/文件下载到工作区
- 出站：`[[image]]` / `[[file]]`（及 Cursor 画图结果）；只发工作区和 `/tmp` 下文件，拒绝 `.env`、密钥类路径

## 6. 协议标记

| 标记 | 谁产出 | 干了什么 |
|---|---|---|
| `[[image]]` `[[file]]` | agent | 发附件 |
| `[[watch]]` `[[unwatch]]` | agent | 建 / 停监控 |
| `[[remember]]` `[[forget]]` | agent | 写 / 删群记忆 |

规则：协议行由代码消费并从给人看的正文里去掉；陌生标记原样留在正文。

## 7. 主要环境变量

| 变量 | 默认 / 说明 |
|---|---|
| `AGENT_<N>_*` | 各组 bot 配置（见 `.env.example`） |
| `WORKDIR` | 默认工作目录 |
| `AGENT_STALL_MS` / `AGENT_MAX_MS` | 无输出超时 / 单轮总时长 |
| `CHAT_MEMORY_DIR` / `RECENT_TURNS_PATH` / `WATCHES_PATH` | 群记忆 / 最近对话 / 监控 |
| `WHISPER_WATCH_HINT` | 设为 `0` 不注入监控协议提示 |

## 8. 检查脚本

| 脚本 | 说明 |
|---|---|
| `marker_check.ts` | 协议标记离线一致性 |
| `watch_check.ts` / `memory_check.ts` / `outgoing_check.ts` / `workspace_check.ts` | 对应模块离线检查 |
| `runner_wiring_check.ts` | AgentRunner 接线冒烟 |
| `im_check.ts` / `slack_check.ts` | 平台适配（Slack 含 `!` 命令前缀、频道命名/项目参数、`conversations.create` + invite） |
| `*live*` / `*agent*` | 真实模型或真实飞书（慎用） |
