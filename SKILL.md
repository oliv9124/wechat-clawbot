---
name: wechat-clawbot-deploy
description: >-
  Deploy WeChat ClawBot on the user's machine or server via Tencent's official WeChat iLink protocol,
  auto-detect installed local coding CLIs (Antigravity agy, OpenAI Codex, Claude Code, Gemini CLI),
  guide QR login, enable Golden Probes nightly self-evolution, and verify health.
---

# WeChat ClawBot: Autonomous Agent Deployment Playbook (`SKILL.md`)

Follow this playbook when the user asks you (`Claude Code`, `Codex CLI`, `Antigravity CLI`, `Gemini CLI`, or another local coding agent) to deploy **WeChat ClawBot** (`https://github.com/oliv9124/wechat-clawbot`).

---

## Phase 1: Reproducible Security Audit (Mandatory Before Installing)

Before installing dependencies or starting background processes:

1. Clone (if not already in the repo) into `~/wechat-clawbot` (or the directory requested by the user):
   ```bash
   git clone https://github.com/oliv9124/wechat-clawbot.git ~/wechat-clawbot
   cd ~/wechat-clawbot
   ```
2. Run the **4 reproducible audit commands** in [SECURITY.md](SECURITY.md) (`grep` outbound domains, `grep` `eval`/`new Function`, inspect `core/package.json`, and run `npm run check` once Node.js 20+ is confirmed).
3. Summarize three facts for the user in plain language before starting login:
   - Session credentials stay strictly on this machine in `bots/<bot>/config.json` (`0600`) and bind exclusively to the WeChat account that scans the QR code.
   - Runtime network traffic connects only to official Tencent iLink/CDN endpoints (`ilinkai.weixin.qq.com`, `novac2c.cdn.weixin.qq.com`) and keyless Open-Meteo weather (`api.open-meteo.com`).
   - Stopping PM2/Docker/`systemd` and deleting the folder cleanly uninstalls everything.

---

## Phase 2: Environment & Local Brain Auto-Detection

1. **Check Prerequisites**:
   - **Node.js `>= 20`** (`node -v`) and `npm` (required).
   - **`git`** (recommended; powers 4-layer memory version history and `撤销记忆 N` rollback in WeChat).
   - **`python3` (`>= 3.10`) & `ffmpeg`** (optional; used for native video card thumbnails and `skills-store/` media skills).
   - **WeChat ClawBot Plugin**: Remind the user that their personal WeChat app must have `我 → 设置 → 插件 → 微信 ClawBot` (WeChat ClawBot official plugin) available.

2. **Detect Installed Local Coding CLIs (Brains)**:
   Check which of the 4 supported coding CLIs are installed on `PATH`:
   ```bash
   for b in agy codex claude gemini; do
     command -v "$b" >/dev/null 2>&1 && echo "FOUND: $b ($(command -v "$b"))"
   done
   ```
   - Collect all detected CLIs into `<ALLOW_CSV>` (for example `claude,codex` or `agy,codex,claude,gemini`), and pick the first detected (or the CLI currently running you!) as `<DEFAULT_BRAIN>`.
   - At least **one** of `agy`, `codex`, `claude`, or `gemini` must be installed and logged in on the host. When 2 or more are enabled in `--allow-brains`, automatic quota `429` failover (`core/brains/failover.js`) activates automatically.

3. **Install Core Dependencies & Create Bot Instance**:
   ```bash
   (cd core && npm install --no-audit --no-fund)
   command -v pm2 >/dev/null 2>&1 || npm install -g pm2
   ```
   Initialize the bot instance (default name `my-bot`, or user's preferred name):
   ```bash
   node bin/clawbot.js bot add my-bot \
     --port 3101 \
     --default-brain <DEFAULT_BRAIN> \
     --allow-brains <ALLOW_CSV>
   ```
   Seed the Golden Probes regression suite so nightly `03:00` self-evolution is test-gated from day one:
   ```bash
   mkdir -p bots/my-bot/data/probes
   cp -n bots/starter-bot/probes.example.json bots/my-bot/data/probes/golden.json
   ```

---

## Phase 3: WeChat QR Code Binding (User Does Only 2 Things)

1. Run the official QR login flow:
   ```bash
   node bin/clawbot.js login my-bot
   ```
   - Present the terminal QR code (or saved QR image path if printed) to the user.
   - Ask the user to:
     1. **Scan the QR code with personal WeChat** and tap Confirm on their phone;
     2. **Send any first message (e.g. `你好`) inside the WeChat ClawBot chat** so Tencent iLink issues the initial reply `context_token`.
2. **Strict Secret Hygiene**:
   - **NEVER** read, print, or echo `bot_token` from `bots/my-bot/config.json` into the conversation or logs.

---

## Phase 4: Start Background Services & Verify Health

1. **Start the 3 per-bot services (`forwarder`, `routine`, `scheduler`)**:
   - **Standard single-machine PM2 mode**:
     ```bash
     node bin/clawbot.js start my-bot
     pm2 save
     ```
   - **Multi-bot Linux production server (optional non-root `systemd` sandbox)**:
     ```bash
     sudo bash deploy/sandbox/install_sandbox.sh
     ```
   - **Docker mode (optional)**: See `docker-compose.yml` and `README.md`.

2. **Verify Everything Works (Mandatory Proof Gate)**:
   Run all three checks and confirm clean output before declaring done:
   ```bash
   node bin/clawbot.js status
   node bin/clawbot.js doctor
   node scripts/run_probes.mjs --bot-dir bots/my-bot --mode routing
   ```

3. **Hand Off to the User**:
   Confirm the bot is live and share the built-in WeChat chat commands:
   - `大脑` / `模型` / `推理强度`: switch active coding CLI or model inside WeChat
   - `额度`: check live remaining quota across enabled CLIs
   - `记忆改动` / `撤销记忆 1`: audit or roll back nightly Git Markdown memory updates
   - `提案` / `批准提案 1`: review nightly L2 self-evolution proposals
