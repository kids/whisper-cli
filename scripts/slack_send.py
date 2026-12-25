#!/usr/bin/env python3
"""通过 Slack Bot 向私聊发消息。CLI 对齐 whisper-cli send.py，供 FEISHU_SEND 复用。

用法:
    python scripts/slack_send.py [--post] [--title T] "消息内容"

环境变量:
    SLACK_ENV / FEISHU_ENV   配置文件，默认 whisper-cli/.env
    SLACK_BOT_TOKEN          也可回落到 AGENT_9_SLACK_BOT_TOKEN
    SLACK_CHANNEL_ID         目标会话，默认管理私聊
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
ENV_PATH = Path(
    os.environ.get("SLACK_ENV")
    or os.environ.get("FEISHU_ENV")
    or (ROOT / ".env")
)
POST_URL = "https://slack.com/api/chat.postMessage"
MAX_MD = 12_000
DEFAULT_CHANNEL = "D0CUGPTV99Q"


def load_env(path: Path) -> dict[str, str]:
    env: dict[str, str] = {}
    if not path.is_file():
        return env
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        env[key.strip()] = value.strip().strip('"').strip("'")
    return env


def _first(*values: str) -> str:
    for value in values:
        if value and value.strip():
            return value.strip()
    return ""


def chunk_text(text: str, max_len: int = MAX_MD) -> list[str]:
    if len(text) <= max_len:
        return [text]
    chunks: list[str] = []
    buf = ""
    for line in text.splitlines(keepends=True):
        if buf and len(buf) + len(line) > max_len:
            chunks.append(buf.rstrip("\n"))
            buf = ""
        if len(line) > max_len:
            if buf:
                chunks.append(buf.rstrip("\n"))
                buf = ""
            for i in range(0, len(line), max_len):
                chunks.append(line[i : i + max_len].rstrip("\n"))
            continue
        buf += line
    if buf.strip():
        chunks.append(buf.rstrip("\n"))
    out = chunks or [text[:max_len]]
    return [c if (c.count("```") % 2 == 0) else f"{c}\n```" for c in out]


def post_message(*, token: str, channel: str, text: str) -> dict:
    body = json.dumps(
        {
            "channel": channel,
            "text": text,
            "blocks": [{"type": "markdown", "text": text}],
            "unfurl_links": False,
            "unfurl_media": False,
        },
        ensure_ascii=False,
    ).encode("utf-8")
    req = urllib.request.Request(POST_URL, data=body, method="POST")
    req.add_header("Authorization", "Bearer " + token)
    req.add_header("Content-Type", "application/json; charset=utf-8")
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            data = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"slack http {exc.code}: {raw}") from exc
    if not data.get("ok"):
        raise RuntimeError(json.dumps(data, ensure_ascii=False))
    return data


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description="Slack IM 发消息")
    parser.add_argument("text", nargs="?", default="")
    parser.add_argument("--post", action="store_true", help="兼容飞书 post（仍发 markdown block）")
    parser.add_argument("--text", action="store_true", help="兼容旧参数（正文按原样放入 markdown block）")
    parser.add_argument("--title", default="", help="标题，置于正文前")
    args = parser.parse_args(argv[1:])

    text = args.text
    if not text and not sys.stdin.isatty():
        text = sys.stdin.read()
    if args.title:
        text = f"**{args.title}**\n\n{text}" if text else f"**{args.title}**"
    text = (text or "").strip() or "(空)"

    file_env = load_env(ENV_PATH)
    token = _first(
        os.environ.get("SLACK_BOT_TOKEN", ""),
        os.environ.get("AGENT_9_SLACK_BOT_TOKEN", ""),
        file_env.get("SLACK_BOT_TOKEN", ""),
        file_env.get("AGENT_9_SLACK_BOT_TOKEN", ""),
    )
    channel = _first(
        os.environ.get("SLACK_CHANNEL_ID", ""),
        file_env.get("SLACK_CHANNEL_ID", ""),
        DEFAULT_CHANNEL,
    )
    if not token:
        print("SLACK_BOT_TOKEN / AGENT_9_SLACK_BOT_TOKEN 未配置", file=sys.stderr)
        return 1
    if not channel:
        print("缺少 SLACK_CHANNEL_ID", file=sys.stderr)
        return 1

    last: dict = {}
    try:
        for chunk in chunk_text(text):
            last = post_message(token=token, channel=channel, text=chunk)
    except Exception as exc:
        print(f"发送失败: {exc}", file=sys.stderr)
        return 1

    print(
        json.dumps(
            {"ok": True, "channel": last.get("channel"), "ts": last.get("ts")},
            ensure_ascii=False,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
