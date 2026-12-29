#!/bin/bash
# 沙箱运行（推荐，prepare/switch 需要 root）：
#   - role=user 机器人：每个机器人一个低权限系统账号 clawbot-<bot>，加入共享凭证组 clawbot-auth，由 systemd 沙箱托管（1G slice、InaccessiblePaths 隐藏管理员目录、config.json 0640 root:clawbot-<bot>）。
#   - role=admin 机器人：安装 10-root.conf（由 deploy/sandbox/root-override.conf 渲染），运行在 root 下，代码目录只读、bots 目录可写，不受 1G slice 限制；与 user 机器人并存时启用 clawbot-manager.service（CLAWBOT_MEMORY_MODE=managed）。
#   - CLI 凭证零副本共享：agy / codex / claude / gemini 的 OAuth token 存放在 SHARED_AUTH/<brain>/（2770 root:clawbot-auth，文件 0660），静态配置存放在 SHARED_AUTH/<brain>/ro/（0750 root:clawbot-auth，文件 0640），/root 与各沙箱家目录全部使用软链接指向同一物理文件。
#
# 用法（在程序目录里）：
#   bash deploy/sandbox/install_sandbox.sh plan [机器人...]      只检查、列出每一步要做什么，什么都不改（默认）
#   bash deploy/sandbox/install_sandbox.sh prepare               一次性准备，可以重复跑
#   bash deploy/sandbox/install_sandbox.sh switch <机器人>...     等它空闲，从 PM2 切到 systemd（按 admin/user 分层）
#   bash deploy/sandbox/install_sandbox.sh check <机器人>...      在运行中的服务/沙箱里验证，什么都不改
#   bash deploy/sandbox/install_sandbox.sh rollback <机器人>...   退回原来的跑法（PM2，原来的账号）
#   bash deploy/sandbox/install_sandbox.sh sync-login [机器人...] agy 重新登录后，更新共享凭证库并确保各家目录软链接一致
#
# 本机设置写在 /etc/clawbot/sandbox.conf（可选，shell 变量格式），比如：
#   ADMIN_BOTS="admin-bot"                               # 显式指定管理员实例（也会自动识别 config.json role=admin 与 alert.json owner_bot）
#   SHARED_AUTH=/var/lib/clawbot/auth                    # CLI 唯一共享凭证目录（agy / codex / claude / gemini）
#   AUTH_GROUP=clawbot-auth                              # 共享凭证系统组（各沙箱账号通过 SupplementaryGroups 访问）
#   HIDE="-/var/lib/docker -/www -/srv/other-project"    # 这台服务器上别的项目：沙箱里完全看不到（- 开头表示不存在就跳过）
#   MEM=1G  CPU=100%  TASKS=300                          # 每个 user 机器人（3 个服务加它调用的智能体、脚本）合计的上限
#   AGY_FROM=/root                                       # 从哪个家目录读取 agy 程序和初始登录（默认：现在跑 PM2 的账号）
#   TARGET=/opt/wechat-clawbot                           # 程序在 /root 或 /home 下面时，搬到哪里（旧路径留软链接）
set -uo pipefail

MODE=${1:-plan}; shift || true
if [ "$MODE" != plan ] && [ "$MODE" != unit ] && [ "$(id -u)" != 0 ]; then
  echo "要用 root 运行"
  exit 1
fi

_ENV_CONF=${CONF:-}
_ENV_REPO=${REPO:-}
_ENV_SELF_REPO=${SELF_REPO_OVERRIDE:-}
_ENV_TARGET=${TARGET:-}
_ENV_HOMEBASE=${HOMEBASE:-}
_ENV_SHARED_AUTH=${SHARED_AUTH:-}
_ENV_AUTH_GROUP=${AUTH_GROUP:-}
_ENV_CACHE=${CACHE:-}
_ENV_BACKUP=${BACKUP:-}
_ENV_HIDE=${HIDE:-}
_ENV_MEM=${MEM:-}
_ENV_CPU=${CPU:-}
_ENV_TASKS=${TASKS:-}
_ENV_AGY_FROM=${AGY_FROM:-}
_ENV_ALERT_CONF=${ALERT_CONF:-}
_ENV_ADMIN_BOTS=${ADMIN_BOTS:-}
_ENV_SYSTEMD_DIR=${SYSTEMD_DIR:-}

CONF=${_ENV_CONF:-/etc/clawbot/sandbox.conf}
# shellcheck disable=SC1090
[ -f "$CONF" ] && . "$CONF"

[ -n "$_ENV_TARGET" ] && TARGET=$_ENV_TARGET
[ -n "$_ENV_HOMEBASE" ] && HOMEBASE=$_ENV_HOMEBASE
[ -n "$_ENV_SHARED_AUTH" ] && SHARED_AUTH=$_ENV_SHARED_AUTH
[ -n "$_ENV_AUTH_GROUP" ] && AUTH_GROUP=$_ENV_AUTH_GROUP
[ -n "$_ENV_CACHE" ] && CACHE=$_ENV_CACHE
[ -n "$_ENV_BACKUP" ] && BACKUP=$_ENV_BACKUP
[ -n "$_ENV_HIDE" ] && HIDE=$_ENV_HIDE
[ -n "$_ENV_MEM" ] && MEM=$_ENV_MEM
[ -n "$_ENV_CPU" ] && CPU=$_ENV_CPU
[ -n "$_ENV_TASKS" ] && TASKS=$_ENV_TASKS
[ -n "$_ENV_AGY_FROM" ] && AGY_FROM=$_ENV_AGY_FROM
[ -n "$_ENV_ADMIN_BOTS" ] && ADMIN_BOTS=$_ENV_ADMIN_BOTS
[ -n "$_ENV_SYSTEMD_DIR" ] && SYSTEMD_DIR=$_ENV_SYSTEMD_DIR

TARGET=${TARGET:-/opt/wechat-clawbot}
HOMEBASE=${HOMEBASE:-/var/lib/clawbot/home}
SHARED_AUTH=${_ENV_SHARED_AUTH:-${SHARED_AUTH:-/var/lib/clawbot/auth}}
AUTH_GROUP=${_ENV_AUTH_GROUP:-${AUTH_GROUP:-clawbot-auth}}
CACHE=${CACHE:-/var/cache/clawbot}
BACKUP=${BACKUP:-/var/backups/clawbot-sandbox}
HIDE=${HIDE:--/var/lib/docker}
MEM=${MEM:-1G}; CPU=${CPU:-100%}; TASKS=${TASKS:-300}
ADMIN_BOTS=${ADMIN_BOTS:-}
SYSTEMD_DIR=${SYSTEMD_DIR:-/etc/systemd/system}
ROLES="routine forwarder scheduler"
NODE=$(command -v node)

SCRIPT_REPO=$(cd "$(dirname "$(readlink -f "$0")")/../.." && pwd -P)
HAS_REPO_OVERRIDE=0
if [ -n "$_ENV_SELF_REPO" ] || [ -n "$_ENV_REPO" ]; then
  HAS_REPO_OVERRIDE=1
fi
RAW_SELF_REPO=${_ENV_SELF_REPO:-${_ENV_REPO:-$SCRIPT_REPO}}
SELF_REPO=$(cd "$RAW_SELF_REPO" && pwd -P)

needs_move() {
  [ -n "$_ENV_REPO" ] && return 1
  case "$SELF_REPO" in /root | /root/* | /home/*) return 0 ;; esac
  local p=$SELF_REPO
  while [ "$p" != / ]; do
    [ $((0$(stat -c %a "$p") & 1)) -eq 1 ] || return 0
    p=$(dirname "$p")
  done
  return 1
}

if [ -n "$_ENV_REPO" ]; then
  REPO=$(cd "$_ENV_REPO" && pwd -P)
elif needs_move; then
  REPO=$TARGET
else
  REPO=$SELF_REPO
fi

here() { [ -d "$REPO/bots" ] && echo "$REPO" || echo "$SELF_REPO"; }

if [ -n "$_ENV_ALERT_CONF" ]; then
  ALERT_CONF=$_ENV_ALERT_CONF
elif [ -n "${ALERT_CONF:-}" ]; then
  ALERT_CONF=$ALERT_CONF
elif [ "$HAS_REPO_OVERRIDE" = 1 ]; then
  ALERT_CONF="$(here)/alert.json"
else
  ALERT_CONF=/etc/clawbot/alert.json
fi

ROOT_OVERRIDE_TPL="$SELF_REPO/deploy/sandbox/root-override.conf"
[ -f "$ROOT_OVERRIDE_TPL" ] || ROOT_OVERRIDE_TPL="$SCRIPT_REPO/deploy/sandbox/root-override.conf"

json_field() {
  local file=$1 key=$2
  [ -f "$file" ] || return 0
  if [ -n "$NODE" ]; then
    "$NODE" -e 'try{const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const v=d[process.argv[2]];if(v!==undefined&&v!==null)process.stdout.write(String(v));}catch{}' "$file" "$key" 2>/dev/null
  else
    python3 -c 'import json,sys
try:
 v=json.load(open(sys.argv[1])).get(sys.argv[2],"")
 if v is not None: sys.stdout.write(str(v))
except Exception: pass' "$file" "$key" 2>/dev/null
  fi
}

all_bots() {
  [ -d "$(here)/bots" ] || return 0
  (cd "$(here)/bots" && for d in */; do [ -f "$d/config.json" ] && printf '%s ' "${d%/}"; done)
}

owner_bot() {
  local o
  o=$(json_field "$ALERT_CONF" owner_bot)
  if [ -z "$o" ] && [ -f "$(here)/alert.json" ] && [ "$ALERT_CONF" != "$(here)/alert.json" ]; then
    o=$(json_field "$(here)/alert.json" owner_bot)
  fi
  printf '%s' "$o"
}

cfg_role_of() {
  json_field "$(here)/bots/$1/config.json" role
}

is_admin_bot() {
  local bot=$1 item role owner
  for item in ${ADMIN_BOTS//,/ }; do
    [ "$item" = "$bot" ] && return 0
  done
  role=$(cfg_role_of "$bot")
  [ "$role" = "admin" ] && return 0
  [ "$role" = "user" ] && return 1
  owner=$(owner_bot)
  [ -n "$owner" ] && [ "$owner" = "$bot" ] && return 0
  return 1
}

role_of() {
  if is_admin_bot "$1"; then echo admin; else echo user; fi
}

ALL_BOTS=$(all_bots)
BOTS=${*:-$ALL_BOTS}

ALL_ADMIN_BOTS=""
ALL_USER_BOTS=""
FIRST_ADMIN_BOT=""
for _b in $ALL_BOTS; do
  if is_admin_bot "$_b"; then
    ALL_ADMIN_BOTS="${ALL_ADMIN_BOTS:+$ALL_ADMIN_BOTS }$_b"
    [ -z "$FIRST_ADMIN_BOT" ] && FIRST_ADMIN_BOT=$_b
  else
    ALL_USER_BOTS="${ALL_USER_BOTS:+$ALL_USER_BOTS }$_b"
  fi
done

MANAGED_MEMORY=0
if { [ -n "$ALL_ADMIN_BOTS" ] && [ -n "$ALL_USER_BOTS" ]; } || { [ -n "$(owner_bot)" ] && [ -n "$ALL_USER_BOTS" ]; }; then
  MANAGED_MEMORY=1
fi

EFFECTIVE_HIDE=$HIDE
for _ab in $ALL_ADMIN_BOTS; do
  case " $EFFECTIVE_HIDE " in
    *" -$REPO/bots/$_ab "* | *" $REPO/bots/$_ab "*) ;;
    *) EFFECTIVE_HIDE="$EFFECTIVE_HIDE -$REPO/bots/$_ab" ;;
  esac
done

user_of() { echo "clawbot-$1"; }
port_of() { json_field "$(here)/bots/$1/config.json" port; }
now() { TZ=Asia/Shanghai date '+%F %T'; }
switched() {
  if [ "$SYSTEMD_DIR" != "/etc/systemd/system" ] || [ "$HAS_REPO_OVERRIDE" = 1 ]; then
    [ -e "$SYSTEMD_DIR/multi-user.target.wants/clawbot-routine@$1.service" ]
    return $?
  fi
  systemctl is-enabled --quiet "clawbot-routine@$1" 2>/dev/null
}

pm2_user() {
  [ "$HAS_REPO_OVERRIDE" = 1 ] && return 1
  local p
  p=$(pgrep -f '^PM2 v' 2>/dev/null | head -1)
  [ -n "$p" ] && ps -o user= -p "$p" 2>/dev/null | tr -d ' '
}
pm2_as() {
  local u; u=$(pm2_user)
  [ -n "$u" ] || return 0
  if [ "$u" = root ]; then pm2 "$@"; else runuser -u "$u" -- bash -lc "pm2 $*"; fi
}
home_of() { getent passwd "$1" 2>/dev/null | cut -d: -f6; }
AGY_FROM=${AGY_FROM:-$( (u=$(pm2_user); [ -n "$u" ] && home_of "$u") || echo /root)}
AGY_CFG=$AGY_FROM/.gemini/antigravity-cli
agy_bin() {
  local f
  for f in "$AGY_FROM/.local/bin/agy-real" "$AGY_FROM/.local/bin/agy" "$(readlink -f "$(command -v agy 2>/dev/null)" 2>/dev/null)"; do
    [ -n "$f" ] && [ -x "$f" ] && ! head -c2 "$f" | grep -q '#!' && echo "$f" && return
  done
}

step() {
  local what=$1 detail=$2; shift 2
  echo "    · $what"
  if [ "$MODE" = plan ]; then
    [ -n "$detail" ] && echo "        $detail"
    return 0
  fi
  "$@" || { echo "    ✗ 失败：$what"; exit 1; }
}

SDV=$(systemctl --version 2>/dev/null | awk 'NR==1{print $2}')
case "$SDV" in ''|*[!0-9]*) SDV=239 ;; esac
CG=$([ "$(stat -fc %T /sys/fs/cgroup 2>/dev/null)" = cgroup2fs ] && echo v2 || echo v1)
MARK='# 由 install_sandbox.sh 生成'
extra_hardening() {
  [ "$SDV" -ge 242 ] && printf 'ProtectHostname=yes\nRestrictSUIDSGID=yes\n'
  [ "$SDV" -ge 244 ] && printf 'ProtectKernelLogs=yes\n'
  [ "$SDV" -ge 245 ] && printf 'ProtectClock=yes\n'
  [ "$SDV" -ge 247 ] && printf 'ProtectProc=invisible\n'
  return 0
}
extra_root_relax() {
  [ "$SDV" -ge 242 ] && printf 'ProtectHostname=no\nRestrictSUIDSGID=no\n'
  [ "$SDV" -ge 244 ] && printf 'ProtectKernelLogs=no\n'
  [ "$SDV" -ge 245 ] && printf 'ProtectClock=no\n'
  [ "$SDV" -ge 247 ] && printf 'ProtectProc=default\n'
  return 0
}
limits_text() {
  echo "$MARK：这个机器人 3 个服务加上它调用的智能体、脚本，合计的资源上限"
  echo "[Slice]"
  if [ "$CG" = v2 ]; then echo "MemoryHigh=$MEM"; echo "MemoryMax=$MEM"; else echo "MemoryLimit=$MEM"; fi
  echo "CPUQuota=$CPU"
  echo "TasksMax=$TASKS"
}
render_root_override() {
  sed "s|@@REPO@@|$REPO|g" "$ROOT_OVERRIDE_TPL"
  extra_root_relax
}
manager_unit_text() {
  cat <<EOF
$MARK：统一管理所有机器人的记忆版本历史与管理指令（root）
[Unit]
Description=ClawBot Manager - memory history and admin requests
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=root
Group=root
WorkingDirectory=$REPO
ExecStart=$NODE $REPO/core/manager.js
SyslogIdentifier=clawbot-manager
Environment=NODE_ENV=production LANG=en_US.UTF-8
Environment=CLAWBOT_BOTS_DIR=$REPO/bots
Environment=CLAWBOT_ALERT_CONFIG=$ALERT_CONF
StateDirectory=clawbot
StateDirectoryMode=0755
Restart=always
RestartSec=5
TimeoutStopSec=15
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
ReadWritePaths=$REPO/bots
PrivateTmp=yes
UMask=0077

[Install]
WantedBy=multi-user.target
EOF
}
auth_sync_service_text() {
  cat <<EOF
$MARK
[Unit]
Description=ClawBot shared CLI auth sync and refresh healer
StartLimitIntervalSec=0

[Service]
Type=oneshot
UMask=0077
ExecStart=/usr/bin/python3 -I $REPO/deploy/sandbox/clawbot-auth-sync.py
Environment=CLAWBOT_REPO_DIR=$REPO
Environment=CLAWBOT_ALERT_CONFIG=$ALERT_CONF
Environment=CLAWBOT_SYSTEMD_DIR=$SYSTEMD_DIR
Environment=CLAWBOT_ROOT_HOME=$AGY_FROM
Environment=CLAWBOT_HOMEBASE=$HOMEBASE
Environment=CLAWBOT_SHARED_AUTH_DIR=$SHARED_AUTH
Environment=CLAWBOT_AUTH_GROUP=$AUTH_GROUP
Environment=CLAWBOT_NODE_BIN=$NODE
EOF
}
auth_sync_path_text() {
  local b
  cat <<EOF
$MARK
[Unit]
Description=Watch ClawBot shared CLI auth directories for logins and token refreshes

[Path]
PathChanged=$AGY_FROM/.gemini/antigravity-cli
PathChanged=$AGY_FROM/.codex
PathChanged=$SHARED_AUTH/agy
PathChanged=$SHARED_AUTH/codex/auth.json
EOF
  for b in $ALL_USER_BOTS; do
    echo "PathChanged=$HOMEBASE/$b/.gemini/antigravity-cli"
    echo "PathChanged=$HOMEBASE/$b/.codex"
  done
  cat <<EOF

[Install]
WantedBy=multi-user.target
EOF
}
auth_sync_timer_text() {
  cat <<EOF
$MARK
[Unit]
Description=Periodically heal ClawBot shared CLI auth symlinks and permissions

[Timer]
OnBootSec=2min
OnUnitActiveSec=5min

[Install]
WantedBy=timers.target
EOF
}
script_of() { case $1 in routine) echo routine_server.js ;; forwarder) echo wechat_forwarder.js ;; scheduler) echo scheduler.js ;; esac; }
desc_of() { case $1 in routine) echo '消息处理（从收件箱取消息、调用 agy、回复微信）' ;; forwarder) echo '收微信消息（写进收件箱）' ;; scheduler) echo '定时任务、提醒、凌晨记忆整理' ;; esac; }
unit_text() {
  local mem_env=""
  [ "$MANAGED_MEMORY" = 1 ] && mem_env="Environment=CLAWBOT_MEMORY_MODE=managed"
  cat <<EOF
$MARK：机器人 %i 的$(desc_of "$1")，默认在低权限账号 clawbot-%i 和沙箱里运行（管理员实例由 10-root.conf 覆盖）
[Unit]
Description=ClawBot %i - $1
After=network-online.target
Wants=network-online.target

[Service]
Slice=clawbot-%i.slice
Type=simple
User=clawbot-%i
Group=clawbot-%i
SupplementaryGroups=$AUTH_GROUP
WorkingDirectory=$REPO/bots/%i
ExecStart=$NODE $REPO/core/$(script_of "$1")
SyslogIdentifier=clawbot-%i-$1
Environment=NODE_ENV=production LANG=en_US.UTF-8
Environment=HOME=$HOMEBASE/%i
Environment=PATH=$HOMEBASE/%i/.gemini/antigravity-cli/bin:$HOMEBASE/%i/.local/bin:/usr/local/bin:/usr/bin:/bin
Environment=HF_HOME=$CACHE/huggingface HF_HUB_OFFLINE=1 PLAYWRIGHT_BROWSERS_PATH=$CACHE/ms-playwright
${mem_env:+$mem_env
}Restart=always
RestartSec=3
TimeoutStopSec=15

NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
ReadWritePaths=$REPO/bots/%i $HOMEBASE/%i $SHARED_AUTH
InaccessiblePaths=$EFFECTIVE_HIDE
PrivateTmp=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
LockPersonality=yes
UMask=0027
$(extra_hardening)
[Install]
WantedBy=multi-user.target
EOF
}

busy_reason() {
  local bot=$1 d p c agents=0
  d=$(readlink -f "$(here)/bots/$bot")
  for p in $(pgrep -f 'agy' 2>/dev/null); do
    [ "$p" = "$$" ] && continue
    c=$(readlink -f "/proc/$p/cwd" 2>/dev/null) || continue
    case "$(tr '\0' ' ' < "/proc/$p/cmdline" 2>/dev/null)" in *agy*) ;; *) continue ;; esac
    case "$c" in "$d" | "$d"/*) agents=$((agents + 1)) ;; esac
  done
  [ "$agents" -gt 0 ] && { echo "有 $agents 个智能体在跑"; return; }
  local n; n=$(ls "$d/data/inbox/processing" 2>/dev/null | wc -l)
  [ "$n" -gt 0 ] && { echo "收件箱里有 $n 条正在处理"; return; }
  local consolidating
  consolidating=$(json_field "$d/data/state/memory_consolidation.json" running)
  [ "$consolidating" = "true" ] && echo "凌晨整理在跑"
  return 0
}
wait_idle() {
  local bot=$1 i r
  for i in $(seq 1 120); do
    r=$(busy_reason "$bot")
    [ -z "$r" ] && return 0
    [ $((i % 6)) -eq 1 ] && echo "    （$bot $r，等它空下来）"
    sleep 10
  done
  echo "    ✗ $bot 等了 20 分钟还不空闲，这次不切"
  return 1
}

do_backup() {
  install -d -m 700 "$BACKUP"
  local pm2_h
  pm2_h=$(home_of "$(pm2_user)" 2>/dev/null || true)
  [ -n "$pm2_h" ] && [ -f "$pm2_h/.pm2/dump.pm2" ] && cp -p "$pm2_h/.pm2/dump.pm2" "$BACKUP/dump.pm2.$(date +%Y%m%d%H%M%S)"
  find "$(here)/bots" -printf '%m %u %g %p\n' > "$BACKUP/perms.$(date +%Y%m%d%H%M%S).txt"
}
do_move() {
  [ -e "$TARGET" ] && { echo "    $TARGET 已经存在，不搬"; return 1; }
  mv "$SELF_REPO" "$TARGET" && ln -s "$TARGET" "$SELF_REPO" && echo "$SELF_REPO" > "$BACKUP/moved-from"
}
do_lock_repo() {
  chown root:root "$REPO" "$REPO/bots" && chmod 755 "$REPO" "$REPO/bots"
  local d b u
  for d in core skills-store scripts deploy bin; do [ -e "$REPO/$d" ] && chmod -R go-w,a+rX "$REPO/$d"; done
  for d in "$REPO"/bots/*/; do
    [ -f "$d/config.json" ] || continue
    b=$(basename "$d")
    if is_admin_bot "$b"; then
      chown root:root "$d" "$d/config.json"
      chmod 700 "$d" && chmod 600 "$d/config.json"
    else
      u=$(user_of "$b")
      if id "$u" >/dev/null 2>&1; then
        chown root:"$u" "$d" "$d/config.json"
        chmod 1770 "$d" && chmod 640 "$d/config.json"
      else
        chmod 700 "$d" && chmod 640 "$d/config.json"
      fi
    fi
  done
  return 0
}
do_cache() {
  install -d -m 755 "$CACHE"
  local c
  for c in ms-playwright huggingface; do
    [ -d "$CACHE/$c" ] && continue
    [ -d "$AGY_FROM/.cache/$c" ] && cp -a "$AGY_FROM/.cache/$c" "$CACHE/"
  done
  chown -R root:root "$CACHE" && chmod -R go-w,a+rX "$CACHE"
}
do_shared_auth() {
  getent group "$AUTH_GROUP" >/dev/null || groupadd --system "$AUTH_GROUP" || return 1
  install -d -m 755 "$(dirname "$SHARED_AUTH")"
  install -d -o root -g "$AUTH_GROUP" -m 2770 "$SHARED_AUTH" || return 1
  chmod 2770 "$SHARED_AUTH"
  local b
  for b in agy codex claude gemini; do
    install -d -o root -g "$AUTH_GROUP" -m 2770 "$SHARED_AUTH/$b" || return 1
    chmod 2770 "$SHARED_AUTH/$b"
    install -d -o root -g "$AUTH_GROUP" -m 0750 "$SHARED_AUTH/$b/ro" || return 1
    chmod 00750 "$SHARED_AUTH/$b/ro"
  done
}
consolidate_one_brain_auth() {
  local brain=$1 required=$2 rel_dir=$3 primary=$4
  shift 4
  local src_dir="$AGY_FROM/$rel_dir"
  local prim_dst="$SHARED_AUTH/$brain/$primary"
  if [ ! -f "$src_dir/$primary" ] && [ ! -f "$prim_dst" ]; then
    if [ "$required" = 1 ]; then
      echo "    ✗ $AGY_FROM 与 $SHARED_AUTH/$brain 都还没有 $brain 登录凭证：先运行一次 $brain 完成登录"
      return 1
    fi
    return 0
  fi
  case "$rel_dir" in
    */*) install -d -m 700 "$AGY_FROM/${rel_dir%%/*}" ;;
  esac
  install -d -m 700 "$src_dir"
  local tmp src_real dst_real comp comp_dst comp_legacy h hu
  if [ -f "$src_dir/$primary" ] && [ ! -L "$src_dir/$primary" ]; then
    tmp="$SHARED_AUTH/$brain/.$primary.tmp.$$"
    install -o root -g "$AUTH_GROUP" -m 0660 "$src_dir/$primary" "$tmp" || return 1
    mv -f "$tmp" "$prim_dst" || return 1
  elif [ -L "$src_dir/$primary" ] && [ -f "$src_dir/$primary" ]; then
    src_real=$(readlink -f "$src_dir/$primary" 2>/dev/null || true)
    dst_real=$(readlink -f "$prim_dst" 2>/dev/null || echo "$prim_dst")
    if [ -n "$src_real" ] && [ "$src_real" != "$dst_real" ]; then
      tmp="$SHARED_AUTH/$brain/.$primary.tmp.$$"
      install -o root -g "$AUTH_GROUP" -m 0660 "$src_real" "$tmp" || return 1
      mv -f "$tmp" "$prim_dst" || return 1
    fi
  fi
  if [ -f "$prim_dst" ] && [ ! -L "$prim_dst" ]; then
    chown root:"$AUTH_GROUP" "$prim_dst" && chmod 0660 "$prim_dst"
    ln -sfn "$prim_dst" "$src_dir/$primary"
  fi
  for comp in "$@"; do
    comp_dst="$SHARED_AUTH/$brain/ro/$comp"
    comp_legacy="$SHARED_AUTH/$brain/$comp"
    if [ -f "$src_dir/$comp" ] && [ ! -L "$src_dir/$comp" ]; then
      tmp="$SHARED_AUTH/$brain/ro/.$comp.tmp.$$"
      install -o root -g "$AUTH_GROUP" -m 0640 "$src_dir/$comp" "$tmp" || return 1
      mv -f "$tmp" "$comp_dst" || return 1
    elif [ -L "$src_dir/$comp" ] && [ -f "$src_dir/$comp" ]; then
      src_real=$(readlink -f "$src_dir/$comp" 2>/dev/null || true)
      dst_real=$(readlink -f "$comp_dst" 2>/dev/null || echo "$comp_dst")
      if [ -n "$src_real" ] && [ "$src_real" != "$dst_real" ]; then
        tmp="$SHARED_AUTH/$brain/ro/.$comp.tmp.$$"
        install -o root -g "$AUTH_GROUP" -m 0640 "$src_real" "$tmp" || return 1
        mv -f "$tmp" "$comp_dst" || return 1
      fi
    elif [ ! -f "$comp_dst" ] && [ -f "$comp_legacy" ] && [ ! -L "$comp_legacy" ]; then
      tmp="$SHARED_AUTH/$brain/ro/.$comp.tmp.$$"
      install -o root -g "$AUTH_GROUP" -m 0640 "$comp_legacy" "$tmp" || return 1
      mv -f "$tmp" "$comp_dst" || return 1
    fi
    if [ -f "$comp_dst" ] && [ ! -L "$comp_dst" ]; then
      chown root:"$AUTH_GROUP" "$comp_dst" && chmod 0640 "$comp_dst"
      ln -sfn "$comp_dst" "$src_dir/$comp"
      for h in "$HOMEBASE"/*; do
        [ -d "$h" ] || continue
        if [ -L "$h/$rel_dir/$comp" ]; then
          src_real=$(readlink "$h/$rel_dir/$comp" 2>/dev/null || true)
          if [ "$src_real" = "$comp_legacy" ] || [ "$(readlink -f "$h/$rel_dir/$comp" 2>/dev/null || true)" = "$(readlink -f "$comp_legacy" 2>/dev/null || echo "$comp_legacy")" ]; then
            ln -sfn "$comp_dst" "$h/$rel_dir/$comp"
            hu=$(user_of "$(basename "$h")")
            id "$hu" >/dev/null 2>&1 && chown -h "$hu:$hu" "$h/$rel_dir/$comp"
          fi
        fi
      done
      rm -f "$comp_legacy"
    fi
  done
  return 0
}
agy_primary_name() {
  if [ -f "$AGY_FROM/.gemini/antigravity-cli/antigravity-oauth-token-unified" ] && [ ! -L "$AGY_FROM/.gemini/antigravity-cli/antigravity-oauth-token-unified" ]; then
    echo "antigravity-oauth-token-unified"
  elif [ -f "$SHARED_AUTH/agy/antigravity-oauth-token-unified" ]; then
    echo "antigravity-oauth-token-unified"
  elif [ -f "$AGY_FROM/.gemini/antigravity-cli/antigravity-oauth-token" ] && [ ! -L "$AGY_FROM/.gemini/antigravity-cli/antigravity-oauth-token" ]; then
    echo "antigravity-oauth-token"
  elif [ -f "$SHARED_AUTH/agy/antigravity-oauth-token" ]; then
    echo "antigravity-oauth-token"
  elif [ -f "$AGY_FROM/.gemini/antigravity-cli/antigravity-oauth-token-unified" ]; then
    echo "antigravity-oauth-token-unified"
  else
    echo "antigravity-oauth-token"
  fi
}
agy_stale_primary_name() {
  if [ "$1" = "antigravity-oauth-token-unified" ]; then
    echo "antigravity-oauth-token"
  else
    echo "antigravity-oauth-token-unified"
  fi
}
consolidate_all_brains_auth() {
  do_shared_auth || return 1
  local agy_prim stale_prim h hu stale_target stale_real expected_stale_real
  agy_prim=$(agy_primary_name)
  stale_prim=$(agy_stale_primary_name "$agy_prim")
  consolidate_one_brain_auth agy 1 ".gemini/antigravity-cli" "$agy_prim" "settings.json" || return 1
  consolidate_one_brain_auth agy 0 ".gemini/antigravity-cli" "antigravity-oauth-token-unified-session" || return 1
  expected_stale_real=$(readlink -f "$SHARED_AUTH/agy/$stale_prim" 2>/dev/null || echo "$SHARED_AUTH/agy/$stale_prim")
  for h in "$HOMEBASE"/*; do
    [ -d "$h" ] || continue
    if [ -L "$h/.gemini/antigravity-cli/$stale_prim" ]; then
      stale_target=$(readlink "$h/.gemini/antigravity-cli/$stale_prim" 2>/dev/null || true)
      stale_real=$(readlink -f "$h/.gemini/antigravity-cli/$stale_prim" 2>/dev/null || true)
      if [ "$stale_target" = "$SHARED_AUTH/agy/$stale_prim" ] || [ "$stale_real" = "$expected_stale_real" ]; then
        ln -sfn "$SHARED_AUTH/agy/$agy_prim" "$h/.gemini/antigravity-cli/$agy_prim"
        hu=$(user_of "$(basename "$h")")
        id "$hu" >/dev/null 2>&1 && chown -h "$hu:$hu" "$h/.gemini/antigravity-cli/$agy_prim"
        if [ -f "$SHARED_AUTH/agy/antigravity-oauth-token-unified-session" ]; then
          ln -sfn "$SHARED_AUTH/agy/antigravity-oauth-token-unified-session" "$h/.gemini/antigravity-cli/antigravity-oauth-token-unified-session"
          id "$hu" >/dev/null 2>&1 && chown -h "$hu:$hu" "$h/.gemini/antigravity-cli/antigravity-oauth-token-unified-session"
        fi
        rm -f "$h/.gemini/antigravity-cli/$stale_prim"
      fi
    fi
  done
  rm -f "$AGY_FROM/.gemini/antigravity-cli/$stale_prim" "$SHARED_AUTH/agy/$stale_prim"
  consolidate_one_brain_auth codex 0 ".codex" "auth.json" "config.toml" || return 1
  consolidate_one_brain_auth claude 0 ".claude" ".credentials.json" "settings.json" "settings.local.json" || return 1
  consolidate_one_brain_auth gemini 0 ".gemini" "oauth_creds.json" "settings.json" || return 1
}
consolidate_agy_auth() {
  consolidate_all_brains_auth
}
link_one_brain_to_home() {
  local U=$1 H=$2 brain=$3 rel_dir=$4 primary=$5
  shift 5
  [ -f "$SHARED_AUTH/$brain/$primary" ] || return 0
  case "$rel_dir" in
    */*) install -d -o "$U" -g "$U" -m 700 "$H/${rel_dir%%/*}" ;;
  esac
  install -d -o "$U" -g "$U" -m 700 "$H/$rel_dir"
  ln -sfn "$SHARED_AUTH/$brain/$primary" "$H/$rel_dir/$primary"
  chown -h "$U:$U" "$H/$rel_dir/$primary"
  local comp
  for comp in "$@"; do
    if [ -f "$SHARED_AUTH/$brain/ro/$comp" ]; then
      ln -sfn "$SHARED_AUTH/$brain/ro/$comp" "$H/$rel_dir/$comp"
      chown -h "$U:$U" "$H/$rel_dir/$comp"
    fi
  done
}
link_all_brains_to_home() {
  local U=$1 H=$2 agy_prim stale_prim
  agy_prim=$(agy_primary_name)
  stale_prim=$(agy_stale_primary_name "$agy_prim")
  link_one_brain_to_home "$U" "$H" agy ".gemini/antigravity-cli" "$agy_prim" "settings.json"
  link_one_brain_to_home "$U" "$H" agy ".gemini/antigravity-cli" "antigravity-oauth-token-unified-session"
  rm -f "$H/.gemini/antigravity-cli/$stale_prim"
  link_one_brain_to_home "$U" "$H" codex ".codex" "auth.json" "config.toml"
  link_one_brain_to_home "$U" "$H" claude ".claude" ".credentials.json" "settings.json" "settings.local.json"
  link_one_brain_to_home "$U" "$H" gemini ".gemini" "oauth_creds.json" "settings.json"
}
do_ensure_owner_bot() {
  local admin_bot=$1
  [ -n "$admin_bot" ] || return 0
  [ -n "$(owner_bot)" ] && return 0
  install -d -m 700 "$(dirname "$ALERT_CONF")"
  "$NODE" -e '
    const fs = require("fs");
    const file = process.argv[1];
    const owner = process.argv[2];
    let cur = {};
    try { cur = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
    if (!cur.owner_bot) {
      const next = { dedupe_hours: 6, ...cur, owner_bot: owner };
      const tmp = `${file}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
      fs.chmodSync(tmp, 0o600);
      fs.renameSync(tmp, file);
    }
  ' "$ALERT_CONF" "$admin_bot"
}
do_units() {
  local role f
  install -d -m 755 "$SYSTEMD_DIR"
  for role in $ROLES; do
    f="$SYSTEMD_DIR/clawbot-$role@.service"
    if [ -f "$f" ] && ! grep -q "^$MARK" "$f"; then
      echo "    ✗ $f 是别的方式装的，不覆盖"
      return 1
    fi
  done
  for role in $ROLES; do unit_text "$role" > "$SYSTEMD_DIR/clawbot-$role@.service"; done
  install -d -m 755 "$(dirname "$HOMEBASE")" "$HOMEBASE"
  [ "$SYSTEMD_DIR" = "/etc/systemd/system" ] && systemctl daemon-reload
  return 0
}
do_manager_unit() {
  local f="$SYSTEMD_DIR/clawbot-manager.service"
  if [ -f "$f" ] && ! grep -q "^$MARK" "$f"; then
    echo "    ✗ $f 是别的方式装的，不覆盖"
    return 1
  fi
  install -d -m 700 /var/lib/clawbot/memory-history
  manager_unit_text > "$f"
  [ "$SYSTEMD_DIR" = "/etc/systemd/system" ] && systemctl daemon-reload
  return 0
}
do_enable_manager() {
  [ -f "$SYSTEMD_DIR/clawbot-manager.service" ] || do_manager_unit || return 1
  if [ "$SYSTEMD_DIR" = "/etc/systemd/system" ]; then
    systemctl enable --now clawbot-manager.service 2>&1 | grep -v '^Created symlink' || true
  fi
  return 0
}
do_auth_sync_units() {
  local ext f
  install -d -m 755 "$SYSTEMD_DIR"
  for ext in service path timer; do
    f="$SYSTEMD_DIR/clawbot-auth-sync.$ext"
    if [ -f "$f" ] && ! grep -q "^$MARK" "$f"; then
      echo "    ✗ $f 是别的方式装的，不覆盖"
      return 1
    fi
  done
  auth_sync_service_text > "$SYSTEMD_DIR/clawbot-auth-sync.service"
  auth_sync_path_text > "$SYSTEMD_DIR/clawbot-auth-sync.path"
  auth_sync_timer_text > "$SYSTEMD_DIR/clawbot-auth-sync.timer"
  [ "$SYSTEMD_DIR" = "/etc/systemd/system" ] && systemctl daemon-reload
  return 0
}
do_enable_auth_sync() {
  do_auth_sync_units || return 1
  if [ "$SYSTEMD_DIR" = "/etc/systemd/system" ]; then
    systemctl enable --now clawbot-auth-sync.path clawbot-auth-sync.timer 2>&1 | grep -v '^Created symlink' || true
    systemctl restart clawbot-auth-sync.path || true
  fi
  return 0
}

plan_prepare() {
  echo
  echo "== 一次性准备（prepare）"
  step "备份：PM2 进程清单、机器人目录的权限" "存到 $BACKUP" do_backup
  if needs_move && [ ! -d "$TARGET/bots" ]; then
    step "程序搬到 $TARGET，旧路径留软链接（还没切的机器人照常跑）" "mv $SELF_REPO $TARGET && ln -s $TARGET $SELF_REPO" do_move
  fi
  step "程序目录归 root、所有人只读；按角色锁定机器人目录与 config.json 权限" "" do_lock_repo
  step "创建共享凭证目录 $SHARED_AUTH（系统组 $AUTH_GROUP，token 2770/0660，静态配置 ro/ 0750/0640）" "$SHARED_AUTH/{agy,codex,claude,gemini}" do_shared_auth
  step "共享缓存：浏览器和语音模型复制到 $CACHE，只读" "从 $AGY_FROM/.cache 复制，已有的不重复复制" do_cache
  step "写 3 个服务模板到 $SYSTEMD_DIR/（别的方式装的不覆盖）" "clawbot-{routine,forwarder,scheduler}@.service" do_units
  step "写共享凭证自愈守卫 clawbot-auth-sync.{service,path,timer}" "$SYSTEMD_DIR/clawbot-auth-sync.{service,path,timer}" do_auth_sync_units
  if [ -n "$FIRST_ADMIN_BOT" ] && [ -z "$(owner_bot)" ]; then
    step "告警配置绑定 owner_bot=$FIRST_ADMIN_BOT（权限 0600）" "$ALERT_CONF" do_ensure_owner_bot "$FIRST_ADMIN_BOT"
  fi
  if [ "$MANAGED_MEMORY" = 1 ]; then
    step "写统一记忆管理服务 clawbot-manager.service（CLAWBOT_MEMORY_MODE=managed，StateDirectoryMode=0755）" "$SYSTEMD_DIR/clawbot-manager.service" do_manager_unit
  fi
}

do_account() {
  local U=$1 H=$2
  do_shared_auth || return 1
  install -d -m 755 "$(dirname "$HOMEBASE")" "$HOMEBASE"
  id "$U" >/dev/null 2>&1 || useradd --system --user-group --home-dir "$H" --create-home --shell /sbin/nologin "$U" || return 1
  usermod -aG "$AUTH_GROUP" "$U" || return 1
  chmod 700 "$H"
}
do_agy() {
  local U=$1 H=$2 bin; bin=$(agy_bin)
  [ -n "$bin" ] || { echo "    ✗ 在 $AGY_FROM 下面没找到 agy 程序"; return 1; }
  consolidate_all_brains_auth || return 1
  install -d -o "$U" -g "$U" -m 700 "$H/.local" "$H/.local/bin" "$H/.gemini" "$H/.gemini/antigravity-cli"
  install -o "$U" -g "$U" -m 755 "$bin" "$H/.local/bin/agy-real"
  printf '#!/bin/bash\nexec "$HOME/.local/bin/agy-real" "$@"\n' > "$H/.local/bin/agy"
  chown "$U:$U" "$H/.local/bin/agy" && chmod 755 "$H/.local/bin/agy"
  link_all_brains_to_home "$U" "$H"
  return 0
}
do_pm2_off() {
  local bot=$1 r
  for r in $ROLES; do pm2_as delete "$bot-$r" >/dev/null 2>&1; done
  pm2_as save >/dev/null 2>&1
  return 0
}
do_fix_paths() {
  local bot=$1 D=$2 l t old
  for l in $(find "$D/.agents/skills" -maxdepth 1 -type l 2>/dev/null); do
    t=$(readlink "$l")
    case "$t" in "$REPO/skills-store/"*) continue ;; esac
    [ -d "$REPO/skills-store/$(basename "$t")" ] && ln -sfn "$REPO/skills-store/$(basename "$t")" "$l"
  done
  old=$(cat "$BACKUP/moved-from" 2>/dev/null)
  if [ -n "$old" ]; then
    local f bk="$BACKUP/memory-paths-$bot"
    for f in $(grep -rlF "$old/" "$D/MEMORY.md" "$D/data/memory" 2>/dev/null); do
      mkdir -p "$bk" && cp -p --parents "$f" "$bk/" && sed -i "s|$old/|$REPO/|g" "$f"
    done
  fi
  return 0
}
do_own_admin() {
  local D=$1
  install -d -m 700 "$BACKUP"
  stat -c %U "$D" > "$BACKUP/owner-$(basename "$D")"
  chown -hR root:root "$D" && chmod 700 "$D" && chmod 600 "$D/config.json"
}
do_own_user() {
  local U=$1 D=$2
  install -d -m 700 "$BACKUP"
  stat -c %U "$D" > "$BACKUP/owner-$(basename "$D")"
  chown -hR "$U:$U" "$D"
  chown root:"$U" "$D" && chmod 1770 "$D"
  chown root:"$U" "$D/config.json" && chmod 0640 "$D/config.json"
}
do_root_override() {
  local bot=$1 r dir
  for r in $ROLES; do
    dir="$SYSTEMD_DIR/clawbot-$r@$bot.service.d"
    install -d -m 755 "$dir"
    render_root_override > "$dir/10-root.conf"
  done
  rm -rf "$SYSTEMD_DIR/clawbot-$bot.slice.d"
  [ "$SYSTEMD_DIR" = "/etc/systemd/system" ] && systemctl daemon-reload
  return 0
}
do_slice() {
  local bot=$1 r
  for r in $ROLES; do
    rm -f "$SYSTEMD_DIR/clawbot-$r@$bot.service.d/10-root.conf"
  done
  install -d -m 755 "$SYSTEMD_DIR/clawbot-$bot.slice.d"
  limits_text > "$SYSTEMD_DIR/clawbot-$bot.slice.d/10-limits.conf"
  [ "$SYSTEMD_DIR" = "/etc/systemd/system" ] && systemctl daemon-reload
  return 0
}
do_start() {
  local bot=$1
  systemctl enable --now "clawbot-routine@$bot" "clawbot-forwarder@$bot" "clawbot-scheduler@$bot" 2>&1 | grep -v '^Created symlink' || true
  sleep 5
  local r ok=1
  for r in $ROLES; do systemctl is-active --quiet "clawbot-$r@$bot" || ok=0; done
  echo "    3 个服务：$([ $ok = 1 ] && echo 都在跑 || echo '✗ 有没起来的')；健康检查 $(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "http://127.0.0.1:$(port_of "$bot")/health")"
  [ $ok = 1 ]
}

plan_switch() {
  echo
  echo "== 每个机器人切换（switch），按角色分层执行"
  local bot
  for bot in $BOTS; do
    local U H D; U=$(user_of "$bot"); H=$HOMEBASE/$bot; D=$REPO/bots/$bot
    if switched "$bot"; then echo "  [$bot] 角色 role=$(role_of "$bot")，已经在 systemd 托管下，跳过"; continue; fi
    if is_admin_bot "$bot"; then
      echo "  [$bot] 角色 role=admin（管理员 root-override，账号 root，家目录 /root，无 1G slice 限制）"
      step "等它空闲：没有智能体在跑、收件箱没有正在处理的消息、不在凌晨整理（最多等 20 分钟）" "" wait_idle "$bot"
      step "从 PM2 里删掉它的 3 个进程" "PM2 账号：$(pm2_user || echo 没有在跑)" do_pm2_off "$bot"
      step "技能链接改指到 $REPO/skills-store；程序搬过家的，记忆文件里的旧路径前缀改成新位置" "" do_fix_paths "$bot" "$D"
      step "目录保持 root:root 0700、微信凭证 0600（不创建低权限账号）" "$D" do_own_admin "$D"
      step "确保告警配置写入 owner_bot" "$ALERT_CONF" do_ensure_owner_bot "$bot"
      step "安装管理员覆盖配置 root-override.conf -> 10-root.conf（ReadOnlyPaths=$REPO，ReadWritePaths=$REPO/bots，无 1G 上限）" "$SYSTEMD_DIR/clawbot-{routine,forwarder,scheduler}@$bot.service.d/10-root.conf" do_root_override "$bot"
      if [ "$MANAGED_MEMORY" = 1 ]; then
        step "启用统一记忆管理服务 clawbot-manager.service" "CLAWBOT_MEMORY_MODE=managed" do_enable_manager
      fi
      step "启动 3 个管理员服务，开机自启" "" do_start "$bot"
    else
      echo "  [$bot] 角色 role=user（沙箱账号 $U，家目录 $H）"
      step "等它空闲：没有智能体在跑、收件箱没有正在处理的消息、不在凌晨整理（最多等 20 分钟）" "" wait_idle "$bot"
      step "建账号并加入共享凭证组 $AUTH_GROUP（不能登录，只用来跑服务）" "$U -> $AUTH_GROUP" do_account "$U" "$H"
      step "复制 agy 程序，并将凭证收敛到 $SHARED_AUTH/agy（0660 root:$AUTH_GROUP）后软链接到家目录" "零副本共享：$SHARED_AUTH/agy" do_agy "$U" "$H"
      step "从 PM2 里删掉它的 3 个进程" "PM2 账号：$(pm2_user || echo 没有在跑)" do_pm2_off "$bot"
      step "技能链接改指到 $REPO/skills-store；程序搬过家的，记忆文件里的旧路径前缀改成新位置" "" do_fix_paths "$bot" "$D"
      step "锁定沙箱目录：目录 root:$U 1770、config.json root:$U 0640，内部运行文件归 $U:$U" "原来的归属记下来，退回时还原" do_own_user "$U" "$D"
      step "资源上限（10-limits.conf）：CPU $CPU、内存 $MEM、任务数 $TASKS" "$SYSTEMD_DIR/clawbot-$bot.slice.d/10-limits.conf" do_slice "$bot"
      if [ "$MANAGED_MEMORY" = 1 ]; then
        step "启用统一记忆管理服务 clawbot-manager.service" "CLAWBOT_MEMORY_MODE=managed" do_enable_manager
      fi
      step "启用共享凭证自愈守卫 clawbot-auth-sync.{path,timer}" "监听换号并自愈刷新覆盖的软链接" do_enable_auth_sync
      step "启动 3 个沙箱服务，开机自启" "" do_start "$bot"
    fi
  done
}

do_check() {
  local bot=$1 U uid gid pid D H port r
  U=$(user_of "$bot"); D=$REPO/bots/$bot; H=$HOMEBASE/$bot; port=$(port_of "$bot")
  echo "  [$bot] 角色 role=$(role_of "$bot")"
  switched "$bot" || { echo "    还没切到 systemd"; return; }
  if is_admin_bot "$bot"; then
    for r in $ROLES; do
      pid=$(systemctl show -p MainPID --value "clawbot-$r@$bot")
      echo "    $r：$(systemctl is-active "clawbot-$r@$bot")，进程账号 $(ps -o user= -p "$pid" 2>/dev/null)"
    done
    echo "    健康检查：$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "http://127.0.0.1:$port/health")"
    return 0
  fi
  uid=$(id -u "$U"); gid=$(id -g "$U")
  for r in $ROLES; do
    pid=$(systemctl show -p MainPID --value "clawbot-$r@$bot")
    echo "    $r：$(systemctl is-active "clawbot-$r@$bot")，进程账号 $(ps -o user= -p "$pid" 2>/dev/null)"
  done
  echo "    健康检查：$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "http://127.0.0.1:$port/health")"
  pid=$(systemctl show -p MainPID --value "clawbot-routine@$bot")
  local others hidden p
  others=$(for b in $(all_bots); do [ "$b" != "$bot" ] && printf '%s ' "$REPO/bots/$b/config.json"; done)
  hidden=$(for p in $EFFECTIVE_HIDE; do p=${p#-}; [ -e "$p" ] && printf '%s ' "$p"; done)
  nsenter -t "$pid" -m -- setpriv --reuid="$uid" --regid="$gid" --init-groups --no-new-privs -- \
    env -i HOME="$H" PATH="$H/.gemini/antigravity-cli/bin:$H/.local/bin:/usr/local/bin:/usr/bin:/bin" LANG=en_US.UTF-8 \
    HF_HOME="$CACHE/huggingface" HF_HUB_OFFLINE=1 PLAYWRIGHT_BROWSERS_PATH="$CACHE/ms-playwright" \
    OTHERS="$others" HIDDEN="$hidden" D="$D" H="$H" REPO="$REPO" SHARED_AUTH="$SHARED_AUTH" PROBE_MODEL="${AGY_PROBE_MODEL:-}" SKILL_TESTS="${SKILL_TESTS:-}" \
    bash -c '
      ok() { echo "    ✓ $1"; }; bad() { echo "    ✗ $1"; }
      no() { if eval "$2" >/dev/null 2>&1; then bad "$1（居然可以）"; else ok "$1"; fi; }
      yes() { if eval "$2" >/dev/null 2>&1; then ok "$1"; else bad "$1（不行）"; fi; }
      no "看不到 /root" "ls /root"
      no "看不到 /home" "ls /home/* || ls -A /home | grep -q ."
      for p in $HIDDEN; do no "看不到 $p" "ls $p"; done
      for f in $OTHERS; do no "读不到其他机器人的微信凭证（$(basename $(dirname $f))）" "cat $f"; done
      no "读不到 /etc/shadow" "cat /etc/shadow"
      no "不能 sudo 提权" "sudo -n true"
      no "改不了自己紧锁的 config.json" "cp $D/config.json $D/config.json.bak || rm -f $D/config.json"
      no "改不了程序代码" "touch $REPO/core/.sbx-test"
      no "写不了 /etc" "touch /etc/.sbx-test"
      yes "能写自己的目录" "touch $D/data/.sbx-test && rm -f $D/data/.sbx-test"
      yes "能写自己的家目录" "touch $H/.sbx-test && rm -f $H/.sbx-test"
      yes "能通过软链接访问共享凭证 $SHARED_AUTH" "(test -L $H/.gemini/antigravity-cli/antigravity-oauth-token-unified && test -r $H/.gemini/antigravity-cli/antigravity-oauth-token-unified) || (test -L $H/.gemini/antigravity-cli/antigravity-oauth-token && test -r $H/.gemini/antigravity-cli/antigravity-oauth-token)"
      if [ -f "$SHARED_AUTH/agy/ro/settings.json" ]; then
        no "改不了共享只读配置 settings.json" "echo x >> $H/.gemini/antigravity-cli/settings.json || cp $SHARED_AUTH/agy/ro/settings.json $SHARED_AUTH/agy/ro/settings.json.bak"
      fi
      out=$(cd "$D" && timeout 180 agy -p "只回复两个字：好的" ${PROBE_MODEL:+--model $PROBE_MODEL} 2>/dev/null | tail -1)
      case "$out" in *好的*) ok "agy 用这个账号能用（回复：$out）" ;; *) bad "agy 试跑没拿到回复：${out:0:80}" ;; esac
      [ "$SKILL_TESTS" = 1 ] || exit 0
      mark="$D/data/.sbx-marker"; touch "$mark"
      if [ -e "$D/.agents/skills/douyin" ]; then
        r=$(cd "$D" && timeout 300 bash "$REPO/skills-store/douyin/test.sh" "$D" 2>&1 | tail -1)
        case "$r" in ok*) ok "抖音技能自检：$r" ;; *) bad "抖音技能自检：${r:0:120}（同一份 cookie 短时间多次下载会被抖音临时挡住，隔一分钟再试）" ;; esac
        mp4=$(find "$D/data" -newer "$mark" -type f -name "*.mp4" 2>/dev/null | head -1)
        if [ -n "$mp4" ] && [ -e "$D/.agents/skills/transcribe" ]; then
          t=$(timeout 600 bash "$REPO/skills-store/transcribe/test.sh" "$mp4" 2>&1 | tail -1)
          case "$t" in ok*) ok "转文字技能自检：$t" ;; *) bad "转文字技能自检：${t:0:120}" ;; esac
        fi
      fi
      n=$(find "$D/data" -newer "$mark" -type f -path "*download*" 2>/dev/null | wc -l)
      find "$D/data" -newer "$mark" -type f -path "*download*" -delete 2>/dev/null; rm -f "$mark"
      echo "    · 清掉自检下载的 $n 个文件（只删这次新下的）"
    '
}

do_sync_login() {
  local bot=$1 U H
  consolidate_all_brains_auth || return 1
  if is_admin_bot "$bot"; then
    echo "  [$bot] 管理员实例（role=admin，HOME=/root），已将已登录 CLI 凭证软链接到共享目录 $SHARED_AUTH"
    return 0
  fi
  U=$(user_of "$bot"); H=$HOMEBASE/$bot
  switched "$bot" || { echo "  [$bot] 不在沙箱里，跳过"; return; }
  id "$U" >/dev/null 2>&1 && usermod -aG "$AUTH_GROUP" "$U"
  link_all_brains_to_home "$U" "$H"
  echo "  [$bot] 已同步软链接共享 CLI 凭证（-> $SHARED_AUTH）"
}

do_rollback() {
  local bot=$1 D owner r
  D=$(here)/bots/$bot
  owner=$(cat "$BACKUP/owner-$bot" 2>/dev/null); owner=${owner:-root}
  echo "  [$bot] 退回 PM2，目录还给 $owner"
  systemctl disable --now "clawbot-routine@$bot" "clawbot-forwarder@$bot" "clawbot-scheduler@$bot" 2>&1 | grep -v '^Removed' || true
  for r in $ROLES; do rm -rf "$SYSTEMD_DIR/clawbot-$r@$bot.service.d"; done
  rm -rf "$SYSTEMD_DIR/clawbot-$bot.slice.d"
  chown -hR "$owner:$(id -gn "$owner")" "$D" && chmod 755 "$D"
  if [ "$owner" = root ]; then (cd "$D" && bash start.sh >/dev/null 2>&1); else runuser -u "$owner" -- bash -lc "cd '$D' && bash start.sh" >/dev/null 2>&1; fi
  sleep 5
  echo "    健康检查：$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "http://127.0.0.1:$(port_of "$bot")/health")"
}

plan_checks() {
  echo "== 前提检查（$(now)）"
  local extra; extra=$(extra_hardening | tr '\n' ' ' | sed 's/=yes//g; s/=invisible//')
  echo "  systemd $SDV，cgroup $CG → 内存上限写成 $([ "$CG" = v2 ] && echo MemoryHigh/MemoryMax || echo MemoryLimit)；新版才有的加固项：${extra:-这个版本都不支持，不写}"
  echo "  node：${NODE:-✗没找到}"
  echo "  程序目录：$SELF_REPO$(needs_move && echo "（在 /root、/home 下或别的账号进不去 → 搬到 $TARGET，旧路径留软链接）" || echo "（无需搬迁，目标目录 $REPO）")"
  echo "  角色分层：管理员实例 [${ALL_ADMIN_BOTS:-无}]；沙箱实例 [${ALL_USER_BOTS:-无}]"
  echo "  共享凭证：$SHARED_AUTH（系统组 $AUTH_GROUP，token 2770/0660，静态配置 ro/ 0750/0640，软链接零副本）"
  echo "  告警配置：$ALERT_CONF（owner_bot=$(o=$(owner_bot); echo "${o:-未设置}")）"
  if [ "$MANAGED_MEMORY" = 1 ]; then
    echo "  记忆管理：管理员与沙箱实例并存 → 启用 clawbot-manager.service（CLAWBOT_MEMORY_MODE=managed）"
  fi
  echo "  agy：源目录 $AGY_FROM；程序 $([ -n "$(agy_bin)" ] && echo "$(agy_bin)" || echo ✗没找到)；登录 $( ([ -f "$AGY_CFG/antigravity-oauth-token-unified" ] || [ -f "$AGY_CFG/antigravity-oauth-token" ] || [ -f "$SHARED_AUTH/agy/antigravity-oauth-token-unified" ] || [ -f "$SHARED_AUTH/agy/antigravity-oauth-token" ]) && echo 有 || echo ✗没有，先登录)"
  echo "  技能缓存：$(for c in ms-playwright huggingface; do printf '%s %s；' "$c" "$( [ -d "$CACHE/$c" ] && echo 已有 || ( [ -d "$AGY_FROM/.cache/$c" ] && du -sh "$AGY_FROM/.cache/$c" | cut -f1 ) || echo 没有，用到的技能装好后再放进 "$CACHE")"; done)"
  echo "  PM2：$(pm2_user >/dev/null && echo "在 $(pm2_user) 账号下跑" || echo 没在跑)；本机设置：$([ -f "$CONF" ] && echo "$CONF" || echo 没有，用默认值)"
  echo "  沙箱里隐藏的路径（InaccessiblePaths）：$EFFECTIVE_HIDE"
  echo "  磁盘剩余：$(df -h / | awk 'NR==2{print $4}')"
  echo
  echo "== 机器人"
  local bot
  for bot in $BOTS; do
    local b_role; b_role=$(role_of "$bot")
    if switched "$bot"; then echo "  [$bot] 角色 role=$b_role，已经在 systemd 托管下"; continue; fi
    if [ "$b_role" = admin ]; then
      echo "  [$bot] 角色 role=admin（root-override，免 1G 沙箱上限），端口 $(port_of "$bot")，目录 $(du -sh "$(here)/bots/$bot" | cut -f1)，$(r=$(busy_reason "$bot"); echo "${r:-空闲}")"
    else
      echo "  [$bot] 角色 role=user（沙箱账号 $(user_of "$bot")，上限 $MEM/$CPU），端口 $(port_of "$bot")，目录 $(du -sh "$(here)/bots/$bot" | cut -f1)，$(r=$(busy_reason "$bot"); echo "${r:-空闲}")"
    fi
  done
}

case "$MODE" in
  plan)
    plan_checks; plan_prepare; plan_switch
    echo
    echo "== 生成的服务模板（消息处理那个；另外两个只有启动的程序不同）"
    unit_text routine | sed 's/^/  │ /'
    if [ -n "$ALL_ADMIN_BOTS" ]; then
      echo
      echo "== 管理员覆盖模板（10-root.conf，仅应用到 role=admin：$ALL_ADMIN_BOTS）"
      render_root_override | sed 's/^/  │ /'
    fi
    echo
    echo "（计划模式，什么都没改）" ;;
  prepare) echo "== prepare $(now)"; plan_prepare; echo "== 完成 $(now)" ;;
  switch)
    [ -f "$SYSTEMD_DIR/clawbot-routine@.service" ] || { echo "先跑 prepare"; exit 1; }
    echo "== switch $(now)"; plan_switch; echo "== 完成 $(now)" ;;
  check) echo "== check $(now)"; for b in $BOTS; do do_check "$b"; done ;;
  rollback) echo "== rollback $(now)"; for b in $BOTS; do do_rollback "$b"; done ;;
  sync-login) echo "== sync-login $(now)"; for b in $BOTS; do do_sync_login "$b"; done ;;
  unit) unit_text "${1:-routine}" ;;
  *) sed -n '2,/^set -uo/p' "$0" | sed '$d'; exit 2 ;;
esac
