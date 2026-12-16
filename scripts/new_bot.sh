#!/bin/bash
# 新建一个机器人：
#   bash scripts/new_bot.sh <名字> [端口] [--role admin|user] [--default-brain <id>] [--allow-brains <csv>]
# 内部委托给统一 CLI（bin/clawbot.js bot add），已有的配置文件和人设不会覆盖，可以放心重复运行。
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NAME="${1:-}"
if [ -z "$NAME" ] || [[ "$NAME" == -* ]] || ! [[ "$NAME" =~ ^[A-Za-z0-9_-]+$ ]]; then
  echo "用法：bash scripts/new_bot.sh <名字> [端口] [--role admin|user] [--allow-brains <csv>]（名字只能用字母、数字、- 和 _）"
  exit 1
fi
shift

ARGS=("bot" "add" "$NAME")
if [ $# -gt 0 ] && [[ "${1:-}" =~ ^[0-9]+$ ]]; then
  ARGS+=("--port" "$1")
  shift
fi
if [ $# -gt 0 ]; then
  ARGS+=("$@")
fi

exec node "$ROOT/bin/clawbot.js" "${ARGS[@]}"
