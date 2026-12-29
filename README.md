<div align="center">

<img src="docs/assets/hero-banner.webp" alt="WeChat ClawBot" width="100%">

# WeChat ClawBot

<p>
  <b>通过腾讯官方微信 ClawBot (iLink) 通道，将本地编程智能体 CLI 接入一对一微信私聊的自托管多实例运行时。</b>
</p>

<p>
  <b>简体中文</b> · <a href="README.en.md">English</a> · <a href="docs/README.zh-TW.md">繁體中文</a> · <a href="docs/README.ja.md">日本語</a>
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

WeChat ClawBot 将本地已安装并登录的智能体 CLI（`agy`、`codex`、`claude`、`gemini`）直连至微信一对一私聊。它不自建模型网关，也不引入外部数据库，直接复用本机 CLI 的工具调用、联网检索、代码执行、技能与订阅配额。

单台宿主机可并行运行多个物理隔离的机器人实例。每个实例的微信绑定、人设、四层 Markdown 记忆、行为规则、回归考题与定时任务均独立保存在 `bots/<name>/` 下，支持 Docker 非特权容器或 Linux `systemd` 用户级沙箱托管。

<p align="center">
  <img src="docs/assets/feature-showcase.webp" alt="WeChat ClawBot 微信内对话体验、多大脑切换与沙箱隔离概览" width="100%">
</p>

## 系统架构

<p align="center">
  <img src="docs/assets/architecture-overview.webp" alt="WeChat ClawBot 系统架构与夜间自进化流水线" width="100%">
</p>

每个机器人由三个轻量 Node.js 进程协同运行，通过本地磁盘队列与 `127.0.0.1` 鉴权接口通信：

1. **消息收发进程 (`core/wechat_forwarder.js`)**：长轮询同步腾讯 iLink 消息，自动解密下载语音（兼容 `SILK_V3` 与 `OPUS 48kHz`）、图片与文件附件，先写入持久化收件箱 `data/inbox/pending/` 再触发投递，进程重启后自动续跑未完成消息。
2. **对话编排进程 (`core/routine_server.js`)**：完成多条突发消息合并、四层记忆与规则注入、跨大脑会话管理与自动容灾切换。超过 90 秒的任务自动转入后台回调并支持旁路并发问答；所有提示词均通过标准输入（`stdin`）喂给子进程，避免在 `/proc` 进程参数中暴露对话与记忆内容。
3. **定时调度进程 (`core/scheduler.js`)**：10 秒热加载 `tasks.js` 与 `data/reminders.json`，跟踪微信 24 小时主动推送窗口（关闭期间自动暂存待发提醒，下次收到用户消息立即补发），并在每日凌晨 03:00 执行睡眠记忆整理与回归探针门禁自进化。

### 核心工程特性

- **原生微信多模态体验**：扫码绑定单一授权微信号，他人消息直接丢弃。支持语音转写与原音频路径透传、图片识别、文档收发，以及可直接播放的微信原生视频卡片（Type 5，内置流式分块 CDN 上传、IP 轮换重试与低速熔断）。
- **四类 CLI 大脑与配额容灾**：内置 `agy`（Google Antigravity CLI）、`codex`（OpenAI Codex CLI）、`claude`（Claude Code）与 `gemini`（Gemini CLI）适配器。主大脑触发 `429` 或配额耗尽时，熔断器自动记录恢复时间并切换至备用大脑处理，冷却期内零子进程开销预跳过，额度恢复后自动切回。
- **单一共享凭证库**：CLI 登录令牌统一存放在 `/var/lib/clawbot/auth/<brain>/`（Docker 下挂载 `./shared-auth`），由 `clawbot auth sync` 以软链接分发到各机器人家目录，加上 `clawbot-auth-sync` 自愈同步，解决 OAuth 令牌刷新覆盖软链接导致多实例凭证漂移的问题。
- **全非特权同构沙箱**：所有聊天机器人（含管理员绑定的 `owner_bot`）均可运行在独立非 root Linux 账号与 `systemd` 沙箱中，跨实例记忆版本快照、提案审批与健康告警通过 `clawbot-manager` 异步文件队列受控完成。
- **带回归探针门禁的夜间自进化**：每晚根据白天记录的异常遥测（用户纠错、工具非零退出、漏挂专题、慢任务）生成规则与专题词表候选补丁，必须通过双层对比探针考试（0 Token 路由断言 + 只读临时沙箱真机回合测试）方可落盘。

## 同类自托管方案对比

| 维度 | WeChat ClawBot | OpenClaw | Hermes Agent |
| :--- | :--- | :--- | :--- |
| **目标场景** | 微信专用个人与家庭多实例助手 | 多平台统一网关型个人助手 | 跨平台自演进通用智能体 |
| **消息通道** | 直连腾讯官方微信 ClawBot (iLink) | WhatsApp、Telegram、Slack、Discord 等，微信经插件接入 | Telegram、Discord、Slack、WhatsApp 等 |
| **执行引擎** | 直接调度本机 `agy` / `codex` / `claude` / `gemini` CLI，零自建推理层 | 内置智能体运行时，对接各模型 API | 内置智能体运行时与桌面端 |
| **长期记忆** | 四层 Markdown（核心档案、关键词/标题召回专题、资料库、按月大事记），Git 版本可查可按条撤销 | `MEMORY.md` 加每日 Markdown 笔记 | 全文检索持久记忆加技能沉淀 |
| **自我演进** | 遥测驱动夜间 L1/L2 分级复盘，强制通过 Golden Probes 对比回归测试门禁与一次带错因补考 | 依赖人工维护规则与插件 | 从任务经验自动提取技能 |
| **隔离部署** | Docker `uid 1000` 容器，或宿主机 `systemd` 每实例独立用户与 `MemoryMax`/`CPUQuota` 沙箱 | 中心网关服务加配置向导 | 独立运行时服务 |

> 表中 OpenClaw 与 Hermes Agent 的特性整理自其 2026 年公开文档，具体能力以各自最新仓库说明为准。

---

## 快速开始（方式一：Docker 部署）

Docker 镜像内置 Node.js 22、`git`、`ffmpeg` 与 `python3`，默认以非 root 账号 `clawbot`（`uid 1000`）运行守护脚本 `scripts/docker-entrypoint.sh`。

### 1. 拉取并启动容器

```bash
git clone https://github.com/oliv9124/wechat-clawbot.git
cd wechat-clawbot
docker compose up -d
```

首次启动会自动初始化 `./bots/starter-bot/config.json`，启动 `routine_server.js` 与 `scheduler.js`，并在未登录微信前每 5 秒静默轮询凭证状态。

### 2. 挂载或安装至少一个智能体 CLI

将你使用的 CLI（`agy`、`codex`、`claude` 或 `gemini`）放入宿主机 `./homes/starter-bot/.local/bin`（对应容器内 `/home/clawbot/.local/bin`），在容器内完成 CLI 登录或将凭证放入 `./shared-auth` 同步。若以 `claude`、`codex` 或 `gemini` 作为默认大脑：

```bash
docker compose exec clawbot clawbot bot brains starter-bot --set claude --default claude
```

### 3. 扫码绑定微信并体检

```bash
docker compose exec clawbot clawbot login
docker compose exec clawbot clawbot doctor
```

用手机微信扫描终端二维码确认绑定，随后在微信里给机器人发一条消息（如 `你好`）开启 24 小时主动回复窗口。容器检测到 `bot_token` 后会在 5 秒内自动拉起 `wechat_forwarder.js`。

常用运维命令：

```bash
docker compose exec clawbot clawbot status   # 查看实例角色、隔离模式与开启的大脑
docker compose logs -f clawbot               # 查看实时运行日志
docker compose stop                          # 优雅退出并清理进程锁
```

---

## 快速开始（方式二：Linux / macOS 宿主机安装）

### 1. 环境要求与初始化

- Node.js 20 及以上（推荐 Node.js 22）、`npm`、`git`
- 已安装并登录至少一个支持的 CLI：`agy`、`codex`、`claude` 或 `gemini`
- 可选：Python 3.10+（短视频下载、转写脚本与实例 `.venv` 扩展库）、`ffmpeg`（视频封面与音频转码）

执行初始化脚本安装依赖并生成 `bots/starter-bot` 配置：

```bash
bash install.sh
```

如需将 `clawbot` 注册到全局 `PATH`，执行 `npm link`（也可直接调用 `node bin/clawbot.js`）。

### 2. 扫码登录并启动

```bash
node bin/clawbot.js login starter-bot
node bin/clawbot.js start starter-bot
node bin/clawbot.js status
node bin/clawbot.js doctor
```

扫码成功后在微信对话框发送任意首条消息激活窗口。PM2 会托管 `starter-bot-routine`、`starter-bot-forwarder` 与 `starter-bot-scheduler` 三个进程。

---

## 多 CLI 大脑与共享凭证管理

### 四类内置大脑适配器

| 大脑 ID | CLI 命令 | 副脑回复前缀 | 会话与上下文机制 | 共享凭证槽位 (`/var/lib/clawbot/auth/`) |
| :--- | :--- | :--- | :--- | :--- |
| `agy` | `agy` | `【Antigravity】` | 有状态会话 (`stdin` `stream-json`)，原生加载 `.agents/rules/*.md` | `agy/antigravity-oauth-token-unified`（兼容旧版单文件） |
| `codex` | `codex` | `【GPT】` | 有状态线程 (`exec resume --json`)，支持推理强度切换 | `codex/auth.json` |
| `claude` | `claude` | `【Claude】` | 有状态会话 (`stream-json --resume`)，支持推理档位切换 | `claude/.credentials.json` |
| `gemini` | `gemini` | `【Gemini】` | 自动探测 CLI 版本：支持 `--resume` JSON 或 5 轮滑窗加四层记忆重放 | `gemini/oauth_creds.json` |

### 按机器人独立分配大脑权限

每个机器人允许使用哪些大脑，由受保护的 `bots/<name>/config.json` 中 `default_brain` 与 `allowed_brains` 控制，与实例角色解耦，机器人自身可写的 `profile.json` 无法越权修改：

```bash
# 新建机器人并指定默认大脑与允许列表
clawbot bot add family-bot --role user --default-brain claude --allow-brains claude,gemini

# 动态增减已有机器人的可用大脑
clawbot bot brains starter-bot --enable codex,claude,gemini
clawbot bot brains starter-bot --disable codex
```

### 微信内交互控制指令

无需打开后台网页，直接在微信聊天框发送以下口令（程序直接拦截处理，不消耗模型 Token）：

| 微信指令 | 功能说明 |
| :--- | :--- |
| `大脑` | 列出当前实例已开启的大脑与冷却状态，5 分钟内回复编号即可切换 |
| `模型` / `GPT 模型` / `claude 模型` / `gemini 模型` | 列出对应大脑的可用模型菜单，回复数字编号切换 |
| `推理强度` / `claude 推理强度` | 调整 `codex` 或 `claude` 的推理深度档位 |
| `额度` | 实时查询已开启各大脑的剩余窗口配额与重置时间 |
| `用 GPT <问题>` / `用 claude <问题>` / `用 gemini <问题>` | 单次指定副大脑回答当前消息，不改变后续默认大脑 |
| `切到 GPT` / `切回默认` | 切换后续对话大脑（副脑空闲超时自动归位默认大脑）或立即恢复默认配置 |
| `记忆改动` / `撤销记忆 2` | 查看最近记忆与规则变更详情，或按编号精确回滚单条改动 |
| `提案` / `批准提案 1` / `驳回提案 1` | 查看、应用或归档夜间复盘生成的技能与共享层进化提案 |
| `清除记忆` | 立即轮换全新对话上下文（磁盘上的长期 Markdown 记忆完整保留） |

### 共享凭证同步 (`clawbot auth`)

多机器人复用同一订阅账号时，`clawbot auth` 将物理令牌收敛至 `/var/lib/clawbot/auth/<brain>/` 唯一源文件，各实例家目录均通过软链接引用：

```bash
clawbot auth list                                        # 检查各实例凭证软链接健康度
clawbot auth sync --from /root --all                     # 将宿主机登录凭证导入共享库并分发软链接
clawbot auth logout --brain codex --bot family-bot       # 仅解除指定机器人的凭证软链接
clawbot auth logout --brain codex --all --include-root   # 彻底擦除共享库及全部实例中的指定凭证
```

---

## 四层 Markdown 记忆与夜间自进化

### 四层透明磁盘记忆

| 层级 | 路径 | 挂载时机 | 容量与防丢策略 |
| :--- | :--- | :--- | :--- |
| **L1 核心档案** | `MEMORY.md` | 每轮对话必带 | 上限 `3000` 字；超限自动归档旧细节至资料库，带 `📌` 置顶项永不外迁 |
| **L2 专题分卷** | `data/memory/topics/*.md` | 命中 `topics.json` 关键词、专题标题或资料库文件名时挂载（每轮最多 2 本） | 单本上限 `5000` 字，单专题最多 `60` 个关键词；超限只搬不删 |
| **L3 资料库** | `data/memory/library/` | 默认不挂载，智能体按需读取原文细节 | 容量不限，存放调研报告、参数表与归档条目 |
| **L4 按月大事记** | `data/memory/timeline/YYYY-MM.md` | 询问历史月份或具体日期时自动挂载 | 按月永久留存关键事件摘要 |

每日凌晨 `03:00` 睡眠整理时，模型零文件写权限，仅输出结构化改动 JSON 清单；宿主程序校验无内容无故丢失、未篡改历史大事记且未触碰 `📌` 置顶项后，才原子替换落盘并自动提交 Git 版本。

### 对比探针门禁自进化 (`core/evolution.js` + `core/probe_runner.js`)

睡眠整理完成后，系统读取当天 `data/history/events_YYYY-MM-DD.jsonl` 异常遥测记录：

1. **安静日零开销跳过**：当日无纠错、工具报错、专题漏挂或慢任务时，`< 50 ms` 直接结束，唤醒 `0` 次模型、消耗 `0` Token。
2. **分级复盘与静态防火墙**：L1 候选补丁仅限修改实例 `.agents/rules/*.md`（最多 `12` 个文件、单文件 `<= 1200` 字、总计 `<= 6000` 字）与 `topics.json`；防火墙在进入考场前静态拦截软链接越界、内联代码执行指令、高危下载管道与敏感目录引用。
3. **Golden Probes 双层对比考试**：在 `/tmp` 构建基线（Baseline）与候选（Candidate）双份只读沙箱（`0o444` 文件锁、剥离 `pip` 的只读 `.venv` 视图、`PATH` 副作用命令拦截垫片）：
   - **Tier-1 路由与提示词探针**：`< 300 ms` 跑完全量考题（`0` Token），核验专题挂载、禁挂分卷与规则装入断言。
   - **Tier-2 沙箱真机探针**：严格串行（`concurrency = 1`，单题上限 `90s`）运行受影响考题，校验回复正则与禁用工具调用。
4. **错因补考与早报提醒**：首轮未通过时自动附带失败诊断补考 1 次；补考通过则原子落盘，仍未通过则丢弃残次补丁、写入拦截诊断单，并在早 `06:00` 记忆简报中附一行提醒。所有生效改动均可在早报后直接微信回复 `撤销 N` 一键回滚。

可随时在命令行手动运行探针回归测试（`--seed-bad-control` 用于自检考卷能否抓出故意注入的劣化规则）：

```bash
node scripts/run_probes.mjs --bot-dir bots/starter-bot --cases bots/starter-bot/probes.example.json --mode routing
node scripts/run_probes.mjs --bot-dir bots/starter-bot --cases bots/starter-bot/probes.example.json --mode routing --seed-bad-control
```

---

## Linux 生产级 `systemd` 双层沙箱部署

多用户或多机器人长期值守在 Linux 服务器上时，推荐使用 `deploy/sandbox/install_sandbox.sh` 部署 `systemd` 隔离架构：

- **每实例独立系统用户**：自动创建无登录 Shell 的 `clawbot-<bot>` 账号与专属 `clawbot-<bot>.slice`（限制 `MemoryHigh`、`MemoryMax`、`CPUQuota` 与 `TasksMax`）。
- **内核级文件系统与进程隔离**：启用 `ProtectSystem=strict`、`ProtectHome=tmpfs`、`PrivateTmp=yes`、`PrivateDevices=yes`、`ProtectProc=invisible`、`NoNewPrivileges=yes`、`CapabilityBoundingSet=`、`RestrictSUIDSGID=yes`、`SystemCallFilter=@system-service` 及跨实例 `InaccessiblePaths` 互不可见。
- **配置防篡改与非特权管理员**：`bots/<bot>/config.json` 保持 `0640 root:clawbot-<bot>` 只读保护；管理员使用的 `owner_bot` 同样运行在普通沙箱账号下，通过 `/etc/clawbot/alert.json` 绑定 `clawbot-manager.service` 管理跨实例版本与提案。

一键安装并迁移现有实例至沙箱：

```bash
sudo bash deploy/sandbox/install_sandbox.sh --apply
sudo clawbot status
sudo clawbot doctor
```

---

## 仓库目录结构

```text
├── Dockerfile                 # 多阶段构建镜像 (base / test / production，非 root uid 1000)
├── docker-compose.yml         # 容器卷隔离编排与多实例扩展模板
├── install.sh                 # 宿主机依赖检查与 starter-bot 初始化脚本
├── ecosystem.monitor.cjs      # PM2 全局健康监控配置（宿主机非 systemd 模式可选）
├── AGENTS.md                  # 智能体运行准则与仓库结构门禁路由表
├── bin/clawbot.js             # 统一运维 CLI (bot / status / doctor / auth / login / start)
├── core/                      # 核心运行时、四类大脑适配器、记忆整理、自进化与探针引擎
│   ├── brains/                # agy / codex / claude / gemini 适配器与配额容灾熔断器
│   └── routine/               # 消息合并、四层记忆加载、媒体投递与进化提案状态机
├── scripts/
│   ├── check.mjs              # 全仓 ESM 语法与结构门禁总入口 (npm run check)
│   ├── check_guards.mjs       # 模块依赖无环 (DAG)、字数预算与公开版零泄露校验
│   ├── run_probes.mjs         # Golden Probes 对比回归测试 CLI
│   ├── verify_clawbot.mjs     # 隔离沙箱端到端场景验收运行器 (npm run verify)
│   ├── docker-entrypoint.sh   # 容器共享 UID 门禁、自动初始化与多进程守护入口
│   └── new_bot.sh             # 宿主机快速新建机器人实例脚本
├── deploy/
│   ├── set_alert_email.sh     # 告警邮箱配置脚本
│   └── sandbox/               # systemd 沙箱安装器与 clawbot-auth-sync 凭证自愈服务
├── skills-store/              # 官方可选技能商店（抖音、B站、小红书、语音转写）
├── bots/starter-bot/          # 默认实例模板（含配置、记忆、定时任务与探针考卷示例）
├── docs/                      # 多语言文档与架构矢量配图
└── test/                      # 零外部依赖单元测试与模拟 iLink 端到端测试套件
```

模块内部设计与数据流说明详见 [`core/README.md`](core/README.md) 与 [`bots/README.md`](bots/README.md)。

---

## 本地验证与测试

仓库内置语法检查、模块依赖无环（DAG）门禁、公开版脱敏干跑检查与模拟 iLink 端到端测试套件，不依赖真实微信账号或外网连接：

```bash
npm run check                  # ESM 语法检查 + 34 个核心模块分层门禁 + 脱敏构建校验
npm test                       # 运行 test/ 下全套行为回归测试
npm run verify                 # 运行隔离端到端验收场景 (scripts/verify_clawbot.mjs)
docker build --target test .   # 在纯净非 root 容器内执行完整门禁与测试套件
```

---

## 常见问题

- **为什么超过 24 小时未互动会暂停主动提醒？** 受微信 iLink 通道规则限制，用户最后一次发消息约 24 小时后主动推送窗口关闭。调度器会自动暂存待发提醒与当日早报，下次在微信发送任意消息即自动补发。
- **支持拉入微信群聊吗？** 不支持。腾讯官方微信 ClawBot（iLink）通道目前仅支持一对一私聊。
- **如何开启调试日志或邮件告警？** 默认日志不落盘聊天正文与凭证令牌，临时排障可设置 `CLAWBOT_LOG_CONTENT=1`。宿主机告警可通过 `bash deploy/set_alert_email.sh` 配置 SMTP 兜底通知，并用 `node core/monitor.js --test` 验证。

## 致谢与许可证

- 微信通信通道基于腾讯官方微信 ClawBot（iLink）接口，协议交互参考了 `@tencent-weixin/openclaw-weixin`。
- 智能体执行能力由本地接入的 Google Antigravity CLI、OpenAI Codex CLI、Claude Code 与 Gemini CLI 提供。
- 本项目基于 [MIT License](LICENSE) 开源。
