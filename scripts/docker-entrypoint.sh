#!/usr/bin/env bash
set -euo pipefail

if [ "$#" -gt 0 ] && [ "$1" != "run" ]; then
  exec "$@"
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="${CLAWBOT_REPO_DIR:-$(cd "$SCRIPT_DIR/.." && pwd)}"
BOTS_DIR="${CLAWBOT_BOTS_DIR:-$REPO_DIR/bots}"
BOT_NAME="${BOT_NAME:-starter-bot}"
BOT_DIR="$BOTS_DIR/$BOT_NAME"
POLL_SEC="${CLAWBOT_LOGIN_POLL_SEC:-5}"

if [[ ! "$BOT_NAME" =~ ^[A-Za-z0-9_-]+$ ]]; then
  echo "[docker-entrypoint] Error: invalid BOT_NAME \"$BOT_NAME\"." >&2
  exit 1
fi

check_shared_uid_guard() {
  ENTRY_REPO_DIR="$REPO_DIR" ENTRY_BOTS_DIR="$BOTS_DIR" ENTRY_TARGET_BOT="$BOT_NAME" \
    node --input-type=module <<'NODE'
import fs from 'node:fs';
import path from 'node:path';

const repoDir = process.env.ENTRY_REPO_DIR;
const botsDir = process.env.ENTRY_BOTS_DIR;
const targetBot = process.env.ENTRY_TARGET_BOT;
const allowShared = process.env.CLAWBOT_ALLOW_SHARED_UID === '1';
const uid = typeof process.getuid === 'function' ? process.getuid() : 1000;

function readJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

const alertCandidates = [
  process.env.CLAWBOT_ALERT_CONFIG || '',
  fs.existsSync('/etc/clawbot/alert.json') ? '/etc/clawbot/alert.json' : '',
  path.join(repoDir, 'alert.json'),
].filter(Boolean);

let alertCfg = null;
for (const candidate of alertCandidates) {
  alertCfg = readJson(candidate);
  if (alertCfg) break;
}
const ownerBot = alertCfg && typeof alertCfg.owner_bot === 'string' ? alertCfg.owner_bot : null;

let entries = [];
try {
  entries = fs.readdirSync(botsDir, { withFileTypes: true });
} catch {
  entries = [];
}

const bots = [];
for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
  if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
  const cfgPath = path.join(botsDir, entry.name, 'config.json');
  if (!fs.existsSync(cfgPath)) continue;
  const cfg = readJson(cfgPath) || {};
  const role = cfg.role === 'admin' || cfg.role === 'user'
    ? cfg.role
    : (ownerBot && entry.name === ownerBot ? 'admin' : 'user');
  bots.push({ name: entry.name, role });
}

if (bots.length >= 1 && !bots.some((b) => b.name === targetBot)) {
  const prospectiveRole = process.env.BOT_ROLE === 'admin' ? 'admin' : 'user';
  bots.push({ name: targetBot, role: prospectiveRole });
}

if (bots.length <= 1) {
  process.exit(0);
}

const summary = bots.map((b) => `${b.name}:${b.role}`).join(', ');
if (allowShared) {
  process.stderr.write(
    `[docker-entrypoint] Warning: CLAWBOT_ALLOW_SHARED_UID=1 set; sharing UID ${uid} across bots (${summary}).\n`,
  );
  process.exit(0);
}

const roles = new Set(bots.map((b) => b.role));
const reason = roles.has('admin') && roles.has('user')
  ? `multiple bots with mixed admin/user roles (${summary})`
  : `multiple unisolated bots (${summary})`;

process.stderr.write(
  `[docker-entrypoint] Error: refusing to start because ${reason} share ${botsDir} under one container UID (${uid}). ` +
  'Mount one bot per container (./bots/<name>:/app/bots/<name>), or set CLAWBOT_ALLOW_SHARED_UID=1 to override.\n',
);
process.exit(1);
NODE
}

has_bot_token() {
  ENTRY_BOT_CONFIG="$BOT_DIR/config.json" node --input-type=module <<'NODE'
import fs from 'node:fs';
try {
  const cfg = JSON.parse(fs.readFileSync(process.env.ENTRY_BOT_CONFIG, 'utf8'));
  process.exit(typeof cfg.bot_token === 'string' && cfg.bot_token.trim().length > 0 ? 0 : 1);
} catch {
  process.exit(1);
}
NODE
}

check_shared_uid_guard

mkdir -p "$BOTS_DIR"
if [ ! -f "$BOT_DIR/config.json" ]; then
  echo "[docker-entrypoint] Bootstrapping bot \"$BOT_NAME\" in $BOT_DIR..."
  add_args=("$BOT_NAME")
  if [ -n "${BOT_PORT:-}" ]; then
    add_args+=(--port "$BOT_PORT")
  fi
  if [ -n "${BOT_ROLE:-}" ]; then
    add_args+=(--role "$BOT_ROLE")
  fi
  if [ -n "${BOT_DEFAULT_BRAIN:-}" ]; then
    add_args+=(--default-brain "$BOT_DEFAULT_BRAIN")
  fi
  if [ -n "${BOT_ALLOW_BRAINS:-}" ]; then
    add_args+=(--allow-brains "$BOT_ALLOW_BRAINS")
  fi
  node "$REPO_DIR/bin/clawbot.js" bot add "${add_args[@]}"
fi

check_shared_uid_guard

if [ "${CLAWBOT_CONTAINER:-0}" = "1" ] \
  && [ -z "${CLAWBOT_HOMEBASE:-}" ] \
  && [ -d /var/lib/clawbot/home ] \
  && [ -w /var/lib/clawbot/home ] \
  && [ -n "${HOME:-}" ]; then
  ln -sfn "$HOME" "/var/lib/clawbot/home/$BOT_NAME"
fi

SHUTTING_DOWN=0
ROUTINE_PID=""
SCHEDULER_PID=""
FORWARDER_PID=""
SLEEP_PID=""

start_routine() {
  (
    cd "$BOT_DIR"
    exec node "$REPO_DIR/core/routine_server.js"
  ) &
  ROUTINE_PID=$!
}

start_scheduler() {
  (
    cd "$BOT_DIR"
    exec node "$REPO_DIR/core/scheduler.js"
  ) &
  SCHEDULER_PID=$!
}

start_forwarder() {
  (
    cd "$BOT_DIR"
    exec node "$REPO_DIR/core/wechat_forwarder.js"
  ) &
  FORWARDER_PID=$!
}

shutdown_supervisor() {
  if [ "$SHUTTING_DOWN" -eq 1 ]; then
    return
  fi
  SHUTTING_DOWN=1

  if [ -n "$SLEEP_PID" ] && kill -0 "$SLEEP_PID" 2>/dev/null; then
    kill -TERM "$SLEEP_PID" 2>/dev/null || true
  fi

  for pid in $FORWARDER_PID $SCHEDULER_PID $ROUTINE_PID; do
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
      kill -TERM "$pid" 2>/dev/null || true
    fi
  done

  for pid in $FORWARDER_PID $SCHEDULER_PID $ROUTINE_PID; do
    if [ -n "$pid" ]; then
      wait "$pid" 2>/dev/null || true
    fi
  done

  if [ -n "$SLEEP_PID" ]; then
    wait "$SLEEP_PID" 2>/dev/null || true
  fi

  exit 0
}

trap 'shutdown_supervisor' TERM INT

start_routine
start_scheduler

WAITING_LOGGED=0
if has_bot_token; then
  start_forwarder
else
  echo "[docker-entrypoint] Waiting for WeChat login on \"$BOT_NAME\" (run \"clawbot login $BOT_NAME\"); polling every ${POLL_SEC}s..."
  WAITING_LOGGED=1
fi

POLL_TICKS=0
while [ "$SHUTTING_DOWN" -eq 0 ]; do
  sleep 1 &
  SLEEP_PID=$!
  wait "$SLEEP_PID" 2>/dev/null || true
  SLEEP_PID=""

  if [ "$SHUTTING_DOWN" -eq 1 ]; then
    break
  fi

  if [ -n "$ROUTINE_PID" ] && ! kill -0 "$ROUTINE_PID" 2>/dev/null; then
    wait "$ROUTINE_PID" 2>/dev/null || true
    if [ "$SHUTTING_DOWN" -eq 0 ]; then
      echo "[docker-entrypoint] routine_server.js exited; restarting..." >&2
      start_routine
    fi
  fi

  if [ -n "$SCHEDULER_PID" ] && ! kill -0 "$SCHEDULER_PID" 2>/dev/null; then
    wait "$SCHEDULER_PID" 2>/dev/null || true
    if [ "$SHUTTING_DOWN" -eq 0 ]; then
      echo "[docker-entrypoint] scheduler.js exited; restarting..." >&2
      start_scheduler
    fi
  fi

  if [ -n "$FORWARDER_PID" ]; then
    if ! kill -0 "$FORWARDER_PID" 2>/dev/null; then
      wait "$FORWARDER_PID" 2>/dev/null || true
      FORWARDER_PID=""
      if [ "$SHUTTING_DOWN" -eq 0 ] && has_bot_token; then
        echo "[docker-entrypoint] wechat_forwarder.js exited; restarting..." >&2
        start_forwarder
      fi
    fi
  else
    POLL_TICKS=$((POLL_TICKS + 1))
    if [ "$POLL_TICKS" -ge "$POLL_SEC" ]; then
      POLL_TICKS=0
      if has_bot_token; then
        echo "[docker-entrypoint] Detected bot_token for \"$BOT_NAME\"; starting wechat_forwarder.js..."
        WAITING_LOGGED=0
        start_forwarder
      elif [ "$WAITING_LOGGED" -eq 0 ]; then
        echo "[docker-entrypoint] Waiting for WeChat login on \"$BOT_NAME\"; polling every ${POLL_SEC}s..."
        WAITING_LOGGED=1
      fi
    fi
  fi
done
