<div align="center">

<img src="docs/assets/hero-banner.webp" alt="WeChat ClawBot" width="100%">

# WeChat ClawBot

<p>
  <b>Self-hosted multi-instance runtime that bridges local coding CLI agents into 1:1 WeChat chat over Tencent's official ClawBot iLink channel.</b>
</p>

<p>
  <a href="README.md">简体中文</a> · <b>English</b> · <a href="docs/README.zh-TW.md">繁體中文</a> · <a href="docs/README.ja.md">日本語</a>
</p>

<p>
  <a href="https://github.com/oliv9124/wechat-clawbot/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/oliv9124/wechat-clawbot/ci.yml?style=flat-square&label=CI&color=10b981" alt="CI"></a>
  <img src="https://img.shields.io/badge/Node.js-%3E%3D20-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js >= 20">
  <img src="https://img.shields.io/badge/Docker-non--root%20(uid%201000)-2496ed?style=flat-square&logo=docker&logoColor=white" alt="Docker non-root">
  <img src="https://img.shields.io/badge/Linux-systemd--sandbox-38bdf8?style=flat-square&logo=linux&logoColor=white" alt="systemd sandbox">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-f59e0b?style=flat-square" alt="MIT License"></a>
  <a href="https://github.com/oliv9124/wechat-clawbot/stargazers"><img src="https://img.shields.io/github/stars/oliv9124/wechat-clawbot?style=flat-square&color=fbbf24" alt="GitHub Stars"></a>
</p>

</div>

---

WeChat ClawBot connects a personal WeChat account to local coding CLI agents (`agy`, `codex`, `claude`, and `gemini`) over Tencent's official WeChat ClawBot iLink channel. It does not run a custom model gateway or require an external database. Instead, each bot invokes your local CLI directly and reuses its native tools, web search, code execution, skills, and subscription quota.

One host can run multiple isolated bot instances in parallel. Each bot keeps its own WeChat QR binding, persona, four-layer Markdown memory, behavior rules, regression probes, and scheduled tasks under `bots/<name>/`, running inside a non-root Docker container or a per-user Linux `systemd` sandbox.

<p align="center">
  <img src="docs/assets/feature-showcase.webp" alt="WeChat ClawBot in-chat experience, multi-CLI failover, and sandbox isolation" width="100%">
</p>

## Architecture

<p align="center">
  <img src="docs/assets/architecture-overview.webp" alt="WeChat ClawBot system architecture and probe-gated self-evolution pipeline" width="100%">
</p>

Each bot runs as three focused Node.js processes that coordinate through durable on-disk files and a `127.0.0.1` authenticated webhook:

1. **Ingress forwarder (`core/wechat_forwarder.js`).** Long-polls Tencent iLink, decrypts inbound media (including `SILK_V3` and `OPUS 48kHz` voice messages, images, and documents), and writes tasks into `data/inbox/pending/` before dispatch so restarts never drop messages.
2. **Routine orchestrator (`core/routine_server.js`).** Merges burst messages, assembles four-layer memory and `.agents/rules/*.md`, manages stateful CLI sessions, and fails over automatically on quota exhaustion. Turns exceeding 90 seconds move to background callbacks while keeping concurrent chat responsive. Prompts pass exclusively over `stdin` so chat content never appears in `/proc` arguments.
3. **Task scheduler (`core/scheduler.js`).** Hot-reloads `tasks.js` and `data/reminders.json` within 10 seconds, tracks WeChat's 24-hour active push window (queuing overdue reminders until your next inbound message reopens the window), and runs `03:00` nightly memory consolidation and probe-gated self-evolution.

### Engineering highlights

- **Native WeChat multimodal I/O.** Scan one QR code to bind a single authorized WeChat user; messages from any other account are ignored. Supports voice transcription with decrypted audio path passthrough, image vision, file transfer, and playable Type-5 native WeChat video cards with chunked CDN retries and IP rotation.
- **Pluggable multi-CLI brains with quota circuit breaker.** Built-in adapters support `agy` (Google Antigravity CLI), `codex` (OpenAI Codex CLI), `claude` (Claude Code), and `gemini` (Gemini CLI). When a primary brain hits a `429` or quota limit, the circuit breaker records the reset timestamp, skips spawning the exhausted CLI during cooldown, routes turns to an enabled backup brain, and switches back automatically after reset.
- **Single-source shared credential vault.** OAuth files live once under `/var/lib/clawbot/auth/<brain>/` (`./shared-auth` in Docker) and link into bot home directories via `clawbot auth sync` and `clawbot-auth-sync`, preventing token drift when CLI tools rotate OAuth files atomically.
- **Homogeneous non-root sandboxing.** Every chat bot, including the designated administrator `owner_bot`, runs under an unprivileged user account. Cross-bot Git memory snapshots, proposal approvals, and health alerts flow through `clawbot-manager` over an asynchronous file queue without granting `root` to chat-facing processes.
- **Probe-gated nightly self-evolution.** Nightly reflection turns daytime telemetry anomalies (user corrections, non-zero tool exits, missed topic preloads, and >90s slow turns) into candidate rule or topic updates. Candidates write to disk only after passing a two-tier contrastive Golden Probes exam with zero regressions.

## Comparison with related systems

| Dimension | WeChat ClawBot | OpenClaw | Hermes Agent |
| :--- | :--- | :--- | :--- |
| **Primary scope** | Dedicated 1:1 WeChat personal and family bots | Multi-channel personal assistant gateway | Cross-platform self-evolving general agent |
| **Messaging transport** | Direct Tencent WeChat ClawBot (iLink) | WhatsApp, Telegram, Slack, Discord, plus WeChat via plugin | Telegram, Discord, Slack, WhatsApp |
| **Agent runtime** | Invokes local `agy`, `codex`, `claude`, or `gemini` CLIs directly | Built-in agent runtime calling model APIs | Built-in agent runtime and desktop app |
| **Long-term memory** | Four-layer Markdown files with Git history and per-item rollback from WeChat | `MEMORY.md` plus daily Markdown notes | Full-text persistent memory and learned skills |
| **Self-evolution** | Telemetry-driven nightly L1/L2 patches gated by contrastive Golden Probes and 1-shot makeup retry | Manual rule and plugin maintenance | Automatic skill extraction from task runs |
| **Isolation model** | Non-root Docker (`uid 1000`) or per-bot `systemd` user slice with `MemoryMax` and `CPUQuota` | Central gateway service with setup wizard | Standalone runtime daemon |

> Capabilities for OpenClaw and Hermes Agent reflect their public documentation as of 2026. Refer to each project's repository for current details.

---

## Quickstart with Docker

The Docker image bundles Node.js 22, `git`, `ffmpeg`, and `python3`, running `scripts/docker-entrypoint.sh` as non-root user `clawbot` (`uid 1000`).

### 1. Start the container

```bash
git clone https://github.com/oliv9124/wechat-clawbot.git
cd wechat-clawbot
docker compose up -d
```

On first boot, the entrypoint initializes `./bots/starter-bot/config.json`, starts `routine_server.js` and `scheduler.js`, and polls every 5 seconds for WeChat QR login before starting `wechat_forwarder.js`.

### 2. Provide at least one brain CLI

Install or bind-mount at least one supported CLI (`agy`, `codex`, `claude`, or `gemini`) into `./homes/starter-bot/.local/bin` (mounted at `/home/clawbot/.local/bin` inside the container), then sign in or sync credentials from `./shared-auth`. If you use `claude`, `codex`, or `gemini` as your primary brain instead of `agy`, update `starter-bot`:

```bash
docker compose exec clawbot clawbot bot brains starter-bot --set claude --default claude
```

### 3. Bind WeChat and verify health

```bash
docker compose exec clawbot clawbot login
docker compose exec clawbot clawbot doctor
```

Scan the terminal QR code in WeChat and confirm. Send one initial message (such as `hello`) in the WeChat ClawBot chat to open the 24-hour active push window. Within 5 seconds of detecting `bot_token`, the container supervisor starts `wechat_forwarder.js`.

Common operations:

```bash
docker compose exec clawbot clawbot status   # Inspect bot roles, isolation mode, and allowed brains
docker compose logs -f clawbot               # Follow live container logs
docker compose stop                          # Stop cleanly and clear process locks
```

---

## Quickstart on Linux or macOS

### 1. Prerequisites and setup

- Node.js 20 or newer (Node.js 22 recommended), `npm`, and `git`
- At least one authenticated brain CLI on `PATH`: `agy`, `codex`, `claude`, or `gemini`
- Optional: Python 3.10+ (for video skills and per-bot `.venv` packages) and `ffmpeg` (for video card thumbnails and audio decoding)

Initialize dependencies and create `bots/starter-bot`:

```bash
bash install.sh
```

Run `npm link` if you want `clawbot` on your global `PATH`, or invoke `node bin/clawbot.js` directly.

### 2. Log in and start

```bash
node bin/clawbot.js login starter-bot
node bin/clawbot.js start starter-bot
node bin/clawbot.js status
node bin/clawbot.js doctor
```

After scanning the QR code, send an initial message in WeChat to open the reply window. PM2 supervises `starter-bot-routine`, `starter-bot-forwarder`, and `starter-bot-scheduler`.

---

## Multi-CLI brains and shared credentials

### Built-in brain adapters

| Brain ID | CLI binary | Secondary reply tag | Session mechanism | Shared credential path (`/var/lib/clawbot/auth/`) |
| :--- | :--- | :--- | :--- | :--- |
| `agy` | `agy` | `【Antigravity】` | Stateful session (`stdin` `stream-json`), native `.agents/rules/*.md` | `agy/antigravity-oauth-token-unified` (legacy token fallback) |
| `codex` | `codex` | `【GPT】` | Stateful thread (`exec resume --json`) with reasoning effort tiers | `codex/auth.json` |
| `claude` | `claude` | `【Claude】` | Stateful session (`stream-json --resume`) with effort levels | `claude/.credentials.json` |
| `gemini` | `gemini` | `【Gemini】` | Auto-probed: `--resume` JSON or 5-turn sliding window with memory replay | `gemini/oauth_creds.json` |

### Per-bot brain permissions

Each bot's `default_brain` and `allowed_brains` live in protected `bots/<name>/config.json`, decoupled from bot roles so bot-writable `profile.json` cannot escalate CLI access:

```bash
# Create a bot with explicit role and brain allowlist
clawbot bot add family-bot --role user --default-brain claude --allow-brains claude,gemini

# Enable or disable brains on an existing bot
clawbot bot brains starter-bot --enable codex,claude,gemini
clawbot bot brains starter-bot --disable codex
```

### In-chat WeChat commands

Send these commands directly in WeChat. The runtime handles them deterministically without spending LLM tokens:

| WeChat command | Action |
| :--- | :--- |
| `大脑` (`/brain`) | Show enabled brains and quota status; reply with a number within 5 minutes to switch |
| `模型` / `GPT 模型` / `claude 模型` / `gemini 模型` | Open the numbered model picker for that brain |
| `推理强度` / `claude 推理强度` | Change reasoning effort tier for `codex` or `claude` |
| `额度` | Query remaining rate-limit windows and reset times across enabled brains |
| `用 GPT <prompt>` / `用 claude <prompt>` / `用 gemini <prompt>` | Route a single message to a secondary brain without changing the default |
| `切到 GPT` / `切回默认` | Switch active brain for subsequent turns or return immediately to default settings |
| `记忆改动` / `撤销记忆 2` | Inspect recent Git-backed memory/rule diffs or revert specific numbered items |
| `提案` / `批准提案 1` / `驳回提案 1` | List, apply, or reject nightly L2 skill and shared-layer proposals |
| `清除记忆` | Rotate to a fresh conversation session while preserving on-disk Markdown memory |

### Shared credential sync (`clawbot auth`)

To share one CLI subscription across multiple bots without duplicating OAuth files:

```bash
clawbot auth list                                        # Audit symlink health across all bot homes
clawbot auth sync --from /root --all                     # Import credentials into the shared vault and link bots
clawbot auth logout --brain codex --bot family-bot       # Unlink a credential from one bot only
clawbot auth logout --brain codex --all --include-root   # Wipe a credential from the vault and all homes
```

---

## Four-layer Markdown memory and nightly self-evolution

### Four-layer on-disk memory

| Layer | Path | When mounted | Budget and retention policy |
| :--- | :--- | :--- | :--- |
| **L1 Core profile** | `MEMORY.md` | Every turn | `3,000` chars max; overflow archives to library, `📌` pinned lines never move |
| **L2 Topic volumes** | `data/memory/topics/*.md` | Top 2 matches by `topics.json` keywords, Markdown headings, or library filenames | `5,000` chars per file, up to `60` keywords per topic; move-never-delete |
| **L3 Reference library** | `data/memory/library/` | Read on demand via file tools | Unbounded storage for deep notes, specs, and archived details |
| **L4 Monthly timeline** | `data/memory/timeline/YYYY-MM.md` | Loaded on date or month queries | Permanent chronological log |

During `03:00` nightly consolidation, the LLM has zero direct write access. It returns a structured JSON change list that the host validates (verifying zero silent deletions, intact historical timeline entries, and preserved `📌` pins) before committing atomically to Git.

### Contrastive Golden Probes gate (`core/evolution.js` + `core/probe_runner.js`)

Right after memory consolidation, the evolution runner inspects `data/history/events_YYYY-MM-DD.jsonl`:

1. **Zero-token quiet-day skip.** If the day recorded zero user corrections, tool errors, missed topics, or >90s turns, evolution exits in under `50 ms` without spawning an LLM.
2. **Tiered reflector and static firewall.** L1 patches target bot-local `.agents/rules/*.md` (max `12` files, `1,200` chars each, `6,000` chars total) and `topics.json`. A deterministic firewall rejects symlinks, path traversal, inline code execution flags, remote shell pipes, and secret path references before running probes.
3. **Two-tier contrastive exam.** Baseline and candidate overlays stage into read-only `/tmp` sandboxes (`0o444` files, `pip`-stripped read-only `.venv` view, and `PATH` shims blocking side-effect commands):
   - **Tier 1 (`routing_and_prompt`).** Evaluates all golden cases in under `300 ms` with `0` LLM tokens, checking topic mounts and prompt assertions.
   - **Tier 2 (`sandbox_turn`).** Runs affected probes sequentially (`concurrency = 1`, `90s` timeout per probe) against the active brain and verifies output regexes and forbidden tool patterns.
4. **One-shot makeup retry and morning digest.** If Attempt 1 fails, the reflector gets one retry with scrubbed failure diagnostics. If Attempt 2 passes, changes land atomically; if it still fails, the patch is discarded and a one-line notice appears in the `06:00` WeChat digest. Any applied item can be reverted from WeChat via `撤销 N`.

Run the contrastive probe suite manually at any time (`--seed-bad-control` verifies that your probe suite catches an intentionally degraded rule):

```bash
node scripts/run_probes.mjs --bot-dir bots/starter-bot --cases bots/starter-bot/probes.example.json --mode routing
node scripts/run_probes.mjs --bot-dir bots/starter-bot --cases bots/starter-bot/probes.example.json --mode routing --seed-bad-control
```

---

## Production Linux `systemd` sandbox

For multi-bot Linux servers, `deploy/sandbox/install_sandbox.sh` provisions two-tier OS isolation:

- **Dedicated system user and cgroup slice per bot.** Creates `clawbot-<bot>` (`nologin`) with `clawbot-<bot>.slice` enforcing `MemoryHigh`, `MemoryMax`, `CPUQuota`, and `TasksMax`.
- **Kernel filesystem and `/proc` hardening.** Enforces `ProtectSystem=strict`, `ProtectHome=tmpfs`, `PrivateTmp=yes`, `PrivateDevices=yes`, `ProtectProc=invisible`, `NoNewPrivileges=yes`, `CapabilityBoundingSet=`, `RestrictSUIDSGID=yes`, `SystemCallFilter=@system-service`, and mutual `InaccessiblePaths` across sibling bots.
- **Immutable bot credentials and non-root admin.** Locks `bots/<bot>/config.json` to `0640 root:clawbot-<bot>`. Even `owner_bot` runs unprivileged inside its sandbox, delegating cross-bot Git snapshots and proposal approvals to `clawbot-manager.service`.

Deploy or migrate existing bots into the sandbox:

```bash
sudo bash deploy/sandbox/install_sandbox.sh --apply
sudo clawbot status
sudo clawbot doctor
```

---

## Repository layout

```text
├── Dockerfile                 # Multi-stage image (base / test / production, non-root uid 1000)
├── docker-compose.yml         # Per-container volume isolation and multi-bot template
├── install.sh                 # Host dependency check and starter-bot bootstrap
├── ecosystem.monitor.cjs      # Optional PM2 host health monitor config
├── AGENTS.md                  # Agent runtime rules and structural gate routing table
├── bin/clawbot.js             # Unified CLI (bot / status / doctor / auth / login / start)
├── core/                      # Runtime servers, 4 brain adapters, memory, evolution, and probes
│   ├── brains/                # agy / codex / claude / gemini adapters and quota circuit breaker
│   └── routine/               # Burst merger, memory loader, media delivery, and proposals
├── scripts/
│   ├── check.mjs              # Repo-wide ESM syntax and structural guard entrypoint
│   ├── check_guards.mjs       # Import DAG, memory/rule budgets, and leak-free shareable build check
│   ├── run_probes.mjs         # Contrastive Golden Probes CLI runner
│   ├── verify_clawbot.mjs     # Isolated end-to-end scenario runner (npm run verify)
│   ├── docker-entrypoint.sh   # Shared-UID guard, bootstrap, and container supervisor
│   └── new_bot.sh             # Helper script to scaffold a new host bot
├── deploy/
│   ├── set_alert_email.sh     # SMTP alert configuration helper
│   └── sandbox/               # systemd sandbox installer and clawbot-auth-sync healer
├── skills-store/              # Optional skills (Douyin, Bilibili, Xiaohongshu, transcription)
├── bots/starter-bot/          # Default bot template (config, memory, tasks, and example probes)
├── docs/                      # Multilingual READMEs and @2x WebP product/architecture visuals
└── test/                      # Zero-network unit suites and mock-iLink end-to-end tests
```

See [`core/README.md`](core/README.md) and [`bots/README.md`](bots/README.md) for module-level internals.

---

## Verification and tests

All checks run offline with mock iLink servers and deterministic fake CLI binaries:

```bash
npm run check                  # ESM syntax check + 34-module DAG/layer guards + leak-free build test
npm test                       # Full unit and integration test suite under test/
npm run verify                 # End-to-end sandbox verification scenarios
docker build --target test .   # Execute all checks and tests inside an unprivileged container
```

---

## FAQ

- **Why do proactive reminders pause after 24 hours of silence?** Tencent's WeChat iLink channel closes the proactive push window roughly 24 hours after your last inbound message. The scheduler queues pending reminders and morning digests automatically and delivers them as soon as you send your next message.
- **Does it support WeChat group chats?** No. The official WeChat ClawBot iLink channel supports 1:1 private chats only.
- **How do I debug payloads or configure email alerts?** Chat text and tokens are omitted from logs by default; set `CLAWBOT_LOG_CONTENT=1` temporarily when debugging. For host email alerts when a WeChat session expires, run `bash deploy/set_alert_email.sh` and test with `node core/monitor.js --test`.

## Acknowledgments and license

- WeChat transport builds on Tencent's official WeChat ClawBot (iLink) channel, with protocol details informed by `@tencent-weixin/openclaw-weixin`.
- Agent execution integrates with Google Antigravity CLI, OpenAI Codex CLI, Claude Code, and Gemini CLI.
- Released under the [MIT License](LICENSE).
