# WeChat ClawBot

[简体中文](README.md) | English

WeChat ClawBot connects a personal WeChat account to local coding CLI agents over Tencent's official WeChat ClawBot iLink channel. Send text, voice, images, files, or short-video links in WeChat. Your bot runs a local CLI agent (`agy`, `codex`, `claude`, or `gemini`), replies in WeChat, delivers scheduled tasks and reminders, and maintains versioned Markdown memory on disk.

One host can run multiple independent bots. Each bot stores its own WeChat binding, persona, four-layer memory, scheduled tasks, and chat logs under `bots/<name>/`.

---

## Key capabilities

- **Direct WeChat iLink integration.** Scan a QR code once to bind one authorized WeChat user. Voice transcription, images, documents, and playable native WeChat video cards work out of the box. The scheduler tracks WeChat's 24-hour active reply window, nudges you before the window closes, and queues overdue reminders until your next message reopens the session.
- **Pluggable multi-CLI brains.** Run Google Antigravity CLI (`agy`), OpenAI Codex CLI (`codex`), Claude Code (`claude`), or Gemini CLI (`gemini`) as a bot's primary `default_brain` or as an on-demand secondary brain. Switch brains, models, or reasoning effort directly in WeChat.
- **Role-independent per-bot brain switches.** Toggle `allowed_brains` per bot with `clawbot bot brains <bot>` in root-owned `config.json`. Brain access does not depend on whether the bot holds the `admin` or `user` role.
- **Single shared credential store.** Consolidate OAuth tokens into `/var/lib/clawbot/auth/<brain>/` and symlink them into bot homes with `clawbot auth sync`. One login serves all enabled bots with zero duplicated credential files, and token refreshes propagate immediately.
- **Versioned four-layer Markdown memory.** Memory splits into a core profile (`MEMORY.md`), keyword-triggered topics (`data/memory/topics/`), an on-demand reference library (`data/memory/library/`), and a monthly timeline (`data/memory/timeline/`). Nightly consolidation moves overflow items into the library without deleting facts, records every diff in Git, and lets you inspect or undo changes from WeChat.
- **Zero database, crash-safe inbox.** Incoming messages write to `data/inbox/pending/` before processing and recover automatically across restarts. Prompts pass over `stdin` rather than command-line arguments, and the local webhook binds `127.0.0.1` with a random bearer key.

---

## Quickstart with Docker

Docker bundles Node.js 22, `git`, `ffmpeg`, and `python3`, and runs the bot supervisor as non-root user `clawbot` (`uid 1000`).

### 1. Start the container

```bash
git clone https://github.com/oliv9124/wechat-clawbot.git
cd wechat-clawbot
docker compose up -d
```

On first boot, `scripts/docker-entrypoint.sh` creates `./bots/starter-bot/config.json`, starts `routine_server.js` and `scheduler.js`, and checks every 5 seconds for WeChat QR login before starting `wechat_forwarder.js`.

### 2. Mount or install at least one brain CLI

Install or bind-mount at least one supported CLI (`agy`, `codex`, `claude`, or `gemini`) into `/home/clawbot/.local/bin`, which persists on the host at `./homes/starter-bot/.local/bin`. Authenticate that CLI inside `./homes/starter-bot` or sync credentials into `./shared-auth`:

```bash
docker compose exec clawbot clawbot doctor
```

If you use `claude`, `codex`, or `gemini` instead of `agy` as your primary brain, update `starter-bot`:

```bash
docker compose exec clawbot clawbot bot brains starter-bot --set claude --default claude
```

### 3. Scan the WeChat QR code

```bash
docker compose exec clawbot clawbot login
```

Scan the terminal QR code with WeChat and confirm. Only the WeChat account that scans this code can talk to the bot. Send one initial message such as `你好` in the WeChat ClawBot chat to activate the reply window. Within 5 seconds of saving `bot_token`, the container supervisor starts `wechat_forwarder.js` automatically.

### 4. Verify health and logs

```bash
docker compose exec clawbot clawbot doctor
docker compose exec clawbot clawbot status
docker compose logs -f clawbot
```

---

## Quickstart on a Linux or macOS host

If you run directly on the host with PM2 or `systemd`:

1. Install Node.js 20 or newer (Node.js 22 recommended), `npm`, `git`, and at least one supported brain CLI (`agy`, `codex`, `claude`, or `gemini`). Install Python 3.10 or newer and `ffmpeg` if you use short-video download and video-card skills.
2. Install runtime dependencies and initialize `starter-bot`:

```bash
bash install.sh
```

3. Bind WeChat and start the bot through the `clawbot` CLI:

```bash
node bin/clawbot.js login starter-bot
node bin/clawbot.js start starter-bot
node bin/clawbot.js status
node bin/clawbot.js doctor
```

Run `npm link` to expose `clawbot` globally on `PATH`.

---

## Pluggable multi-CLI brains

WeChat ClawBot includes four coding CLI adapters under `core/brains/`:

| Brain ID | CLI binary | WeChat reply tag on non-default turns | Session mode | Shared credential path under `/var/lib/clawbot/auth/` |
|---|---|---|---|---|
| `agy` | `agy` | `【Antigravity】` | Stateful `stream-json` over `stdin` | `agy/antigravity-oauth-token-unified` (or legacy `agy/antigravity-oauth-token`) |
| `codex` | `codex` | `【GPT】` | Stateful `exec resume --json` over `stdin` | `codex/auth.json` |
| `claude` | `claude` | `【Claude】` | Stateful `stream-json --resume` over `stdin` | `claude/.credentials.json` |
| `gemini` | `gemini` | `【Gemini】` | Auto-probed `--resume` and JSON when supported, or stateless 5-turn history plus 4-layer memory replay on `0.1.9` | `gemini/oauth_creds.json` |

### Per-bot brain switches

Each bot's `default_brain` and `allowed_brains` live in `bots/<name>/config.json`. Brain eligibility is independent of the bot's `admin` or `user` role, and bot-writable `profile.json` cannot override `role`, `default_brain`, or `allowed_brains`.

```bash
# Create a bot with explicit role and brain switches
clawbot bot add family-bot --role user --default-brain claude --allow-brains claude,gemini

# Enable or disable secondary brains on an existing bot
clawbot bot brains starter-bot --enable codex,claude,gemini
clawbot bot brains starter-bot --disable codex

# Replace the allowed set and switch the default brain
clawbot bot brains family-bot --set claude,gemini --default claude
```

Disabled brains stay hidden from the WeChat `大脑` and `额度` menus and reject direct `用 <brain>` or `切到 <brain>` requests without spawning the CLI binary.

### WeChat brain, model, and quota commands

Send these commands directly in your WeChat chat with the bot:

| WeChat message | Effect |
|---|---|
| `大脑` | Show the numbered menu of enabled brains. Reply with a number within 5 minutes to switch. |
| `模型` | Show the numbered model menu for the active default brain. Use `GPT 模型`, `claude 模型`, `gemini 模型`, or `agy 模型` for a specific brain. |
| `推理强度` or `claude 推理强度` | Change reasoning effort for `codex` or `claude`. |
| `额度` | Report remaining quota and reset times across enabled brains. |
| `用 GPT <prompt>`, `用 claude <prompt>`, `用 gemini <prompt>`, `用 agy <prompt>` | Run one turn on the named brain without changing the session default. Non-default replies carry `【GPT】`, `【Claude】`, `【Gemini】`, or `【Antigravity】`. |
| `切到 GPT`, `切到 claude`, `切到 gemini`, `切到 agy` | Route subsequent turns to that brain until idle timeout or reset. |
| `切回默认` | Return immediately to the bot's configured `default_brain` and default model. |
| `清除记忆` | Start a new conversation session while keeping permanent Markdown memory. |

---

## Shared credential store

On multi-bot hosts, copying OAuth tokens into every bot's `$HOME` causes stale tokens on refresh and leaves orphaned credentials behind on logout. WeChat ClawBot stores one canonical credential file per CLI under `/var/lib/clawbot/auth/<brain>/` (mounted from `./shared-auth` in Docker) and replaces per-home credential files with symlinks.

```bash
# Inspect credential presence and symlink state (shared-link, copied-file, broken-link, absent)
clawbot auth list

# Consolidate credentials into /var/lib/clawbot/auth/<brain>/ and symlink all bot homes
clawbot auth sync --brain all --all

# Sync one brain to one bot from an explicit source home
clawbot auth sync --brain claude --bot family-bot --from /root

# Unlink one bot's sandbox access without deleting the shared credential
clawbot auth logout --brain agy --bot family-bot

# Unlink all bot homes and delete the canonical shared token
clawbot auth logout --brain all --all --include-root
```

`clawbot auth logout` also scans `/proc` for lingering CLI or language-server processes still running under target homes and reports their PIDs.

---

## Multi-bot isolation and security boundaries

A coding CLI executes shell commands and reads files with the permissions of its OS user. When hosting bots for multiple people, pick the isolation boundary that matches your host:

### 1. Docker isolation with one container per bot

Every process inside a container runs as `uid 1000` (`clawbot`). Never mount the parent `./bots` directory into a single multi-bot container:

- Run **one container per bot**, mounting only `./bots/<bot>:/app/bots/<bot>` and an isolated `./homes/<bot>:/home/clawbot`.
- Mount `./shared-auth:/var/lib/clawbot/auth` across containers and run `docker compose exec <service> clawbot auth sync --brain all --all` so containers share CLI OAuth tokens via symlinks without seeing each other's `config.json`, `MEMORY.md`, or chat logs.
- Uncomment the `family-bot` example in `docker-compose.yml` to launch an isolated second container.
- `scripts/docker-entrypoint.sh` and `clawbot doctor` refuse to start when multiple bots with mixed `admin` and `user` roles share `/app/bots` under one container UID unless `CLAWBOT_ALLOW_SHARED_UID=1` is set for same-owner bots.

### 2. Bare Linux isolation with two-tier `systemd` sandboxes

On a Linux server with `root` and `systemd` 239 or newer, `deploy/sandbox/install_sandbox.sh` enforces OS user and filesystem boundaries across two roles:

- **`admin` role (`owner_bot`).** Bound to the first bot added (`owner_bot` in `alert.json`), runs with `10-root.conf` and `clawbot-manager.service`, and can run cross-bot memory inspection or undo commands (`<bot>改动`, `撤销 <bot> <n>`).
- **`user` role.** Runs under a dedicated low-privilege Unix user `clawbot-<name>` inside a `1G` memory and CPU-capped `systemd` slice (`clawbot-<name>.slice`) with read-only code, `NoNewPrivileges=yes`, and `InaccessiblePaths` hiding `/root`, `/home`, other bots, and host projects. Both roles read and refresh OAuth tokens under `/var/lib/clawbot/auth/<brain>/` (`2770 root:clawbot-auth`, files `0660`) while static CLI configs live in `/var/lib/clawbot/auth/<brain>/ro/` (`0750 root:clawbot-auth`, files `0640`, read-only to sandboxes) through `SupplementaryGroups=clawbot-auth` symlinks.

```bash
sudo bash deploy/sandbox/install_sandbox.sh plan
sudo bash deploy/sandbox/install_sandbox.sh prepare
sudo bash deploy/sandbox/install_sandbox.sh switch family-bot
sudo bash deploy/sandbox/install_sandbox.sh check family-bot
```

---

## Repository layout

```text
├── Dockerfile                 # Multi-stage Node 22 image (base, test, production as uid 1000)
├── docker-compose.yml         # One-container-per-bot Docker Compose configuration
├── package.json               # Workspace CLI entry (clawbot) and test scripts
├── install.sh                 # Bare-host installer and starter-bot bootstrap
├── AGENTS.md                  # Agent operating rules for verification, media delivery, and reminders
├── bin/clawbot.js             # Unified clawbot CLI (bot, status, doctor, auth, login, start)
├── scripts/
│   ├── check.mjs              # Syntax check across core, scripts, test, and bin
│   ├── docker-entrypoint.sh   # Container shared-UID guard, bot bootstrap, and supervisor
│   └── new_bot.sh             # Helper script to create an additional host bot
├── deploy/
│   ├── set_alert_email.sh     # Optional SMTP alert setup
│   └── sandbox/               # Two-tier systemd sandbox installer and unit overrides
├── core/                      # Modular runtime, BrainAdapter registry, scheduler, and auth admin
├── skills-store/              # Optional per-bot skills (Douyin, Bilibili, Xiaohongshu, ASR)
├── bots/
│   ├── README.md              # Bot directory guide
│   └── starter-bot/           # Template files for new bots
└── test/                      # Behavioral and mock-iLink live test suites (node --test)
```

---

## Development and verification

Run syntax checks and the zero-dependency behavioral test suite on Node.js 20 or newer:

```bash
npm run check
npm test
```

Run the full check and test suite inside the isolated non-root Docker `test` stage:

```bash
docker build --target test .
```

---

## License

[MIT](LICENSE)
