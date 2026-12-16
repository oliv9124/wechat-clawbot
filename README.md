# WeChat ClawBot：微信里的个人 AI 助手

简体中文 | [English](README.en.md)

基于腾讯官方的微信 ClawBot（iLink）通道，把本地代码智能体 CLI（`agy`、`codex`、`claude`、`gemini`）接入微信。在微信里直接发文字、语音、图片、文件或短视频链接，机器人调用本机 CLI 联网查资料、写代码、处理文件、下载并总结短视频，按时发天气播报和提醒，并用带版本历史的 Markdown 文件记住你说过的事。

一台机器可以运行任意多个独立的机器人。每个机器人的微信绑定、人设、四层记忆、定时任务和聊天记录都独立存放在 `bots/<名字>/` 目录里。

---

## 项目特色

- **只做微信，把微信做透**：直连腾讯官方 ClawBot（iLink）通道，扫码绑定单一授权微信号。语音转文字、图片、文件、可直接播放的原生视频卡片开箱可用。调度器自动跟踪微信约 24 小时的主动发消息窗口，窗口快关时提醒你回一句，关了就暂存提醒，等你下次发消息立即补发。
- **多 CLI 大脑可插拔**：支持 Google Antigravity CLI（`agy`）、OpenAI Codex CLI（`codex`）、Claude Code（`claude`）和 Gemini CLI（`gemini`）。任一 CLI 都能单独作为机器人的默认大脑（无需强制安装 `agy`），也可以按需在微信里一句话临时调用或切换。
- **大脑开关与实例角色完全解耦**：通过 `clawbot bot brains <bot>` 在受保护的 `config.json` 中独立开关每个机器人的 `allowed_brains`，与 `admin` / `user` 角色无关，机器人可写的 `profile.json` 无法越权篡改。
- **单一共享凭证库（零重复拷贝）**：所有 CLI 登录凭证统一收纳在 `/var/lib/clawbot/auth/<brain>/`（Docker 下挂载 `./shared-auth`），通过 `clawbot auth sync` 以软链接分发到各实例家目录。一次登录即可供所有开启对应大脑的机器人共用，OAuth 令牌自动刷新实时同步，退出时用 `clawbot auth logout` 一键解除软链接或彻底擦除。
- **四层记忆看得见、撤得回**：长期记忆分为核心档案（`MEMORY.md`）、按关键词加载的专题、按需查阅的资料库和按月大事记。每晚自动整理聊天，超上限只搬不删；每次改动自动存 Git 版本，微信里随时查看和按编号撤销。
- **无数据库、崩溃不丢消息**：纯 Node.js 实现，无常驻中心网关。消息先落盘到 `data/inbox/pending/` 再处理，重启后自动续跑；提示词一律走标准输入（`stdin`），不暴露在系统进程参数中；本地接口只监听 `127.0.0.1` 并校验随机密钥。

---

## 和 OpenClaw、Hermes Agent 有什么不同

三者都是自托管、能在聊天软件里使用的 AI 助手，侧重点不同：

| | WeChat ClawBot（本项目） | OpenClaw | Hermes Agent |
|---|---|---|---|
| 定位 | 微信专用的个人与家庭助手 | 通用个人助手，一个网关接多种聊天软件 | 通用智能体，主打从经验里自动积累技能 |
| 聊天渠道 | 只做微信，直连腾讯官方 ClawBot（iLink）通道 | WhatsApp、Telegram、Slack、Discord、iMessage 等；微信通过腾讯官方插件 `@tencent-weixin/openclaw-weixin` 接入 | Telegram、Discord、Slack、WhatsApp 等多个平台 |
| 智能体 | 不重复造运行时：按配置调用本机 `agy`、`codex`、`claude` 或 `gemini` CLI，直接复用它们的工具、技能、规则和订阅账号 | 自带智能体运行时，接各家模型 API | 自带智能体运行时，接各家模型 |
| 记忆 | 四层 Markdown 文件（核心档案、关键词专题、资料库、按月大事记）；每晚整理，超上限只搬不删；Git 版本记录，微信内可查可撤 | Markdown 文件（`MEMORY.md` 加每日笔记） | 持久记忆（全文检索加摘要），并把经验沉淀成技能 |
| 部署 | Docker 一键启动，或本机 `clawbot` CLI 配合 PM2 / `systemd` 双层沙箱托管 | 网关服务加引导安装向导，插件生态丰富 | 自带运行时，有桌面客户端和技能生态 |
| 适合谁 | 主要在微信里用，已有常见代码 CLI 订阅，想要轻量透明、好改好管助手的人 | 想在很多聊天软件里共用同一个助手 | 想要跨平台、能自我演进的通用智能体 |

如果你已经在用 OpenClaw，只想接上微信，直接安装腾讯官方的 OpenClaw 微信插件即可。本项目适合不想维护整套网关、只想在微信里直接驱动成熟 CLI 智能体的人。

> 表中另外两个项目的信息整理自它们 2026 年的公开资料，后续如有变化请以各自官方文档为准。

---

## 能做什么

- **多轮对话与自动换会话**：每天北京时间 03:30 自动开启新会话，单次会话超过 8 万 token 或 20 MB 也会提前轮换，同时自动带上长期记忆和最近几轮对话（最近两条回复带全文）；微信发「清除记忆」可立即重开新会话。
- **语音、图片、文件**：语音自动转文字；图片和截图直接识别；各类代码与文档文件可收可发。
- **短视频下载与总结**：发送抖音、B站、小红书链接，下载原画并以微信原生视频卡片发回，支持提取逐字稿和要点总结。
- **定时播报与随口提醒**：早间天气、日程播报写在 `tasks.js`，保存后约 10 秒热更新生效；聊天里随口说"10 分钟后提醒我喝水"或"明早 8 点发昨晚球赛战报"，到点准时触发或现查现写。
- **后台长任务接力**：耗时超过 90 秒的任务先回一句"转入后台处理"，期间你继续发消息会走临时旁路会话不阻塞，每隔 15 分钟汇报进度，完成后主动推送结果；发一句"咋样了"即可查看后台耗时。
- **健康告警（可选）**：监控微信凭证过期、CLI 登录失效、进程异常和漏发定时任务，通过机器人微信或邮件发出通知。

---

## 快速开始（方式一：Docker 一键启动，推荐新手）

Docker 镜像内置 Node.js 22、`git`、`ffmpeg` 和 `python3`，默认以非 root 账号 `clawbot`（`uid 1000`）运行轻量守护入口 `scripts/docker-entrypoint.sh`。

### 1. 启动容器

```bash
git clone https://github.com/oliv9124/wechat-clawbot.git
cd wechat-clawbot
docker compose up -d
```

首次启动会自动初始化 `./bots/starter-bot/config.json`，拉起消息处理服务（`routine_server.js`）与定时调度器（`scheduler.js`），并在扫码前每 5 秒安静检查一次登录状态，不会报错重启。

### 2. 准备至少一个智能体 CLI 与凭证

把你使用的 CLI（`agy`、`codex`、`claude` 或 `gemini`）放入宿主机 `./homes/starter-bot/.local/bin`（容器内对应 `/home/clawbot/.local/bin`，已在 `PATH` 中），并在容器内完成登录或从 `./shared-auth` 同步软链接凭证。若默认使用 `claude`、`codex` 或 `gemini`（不装 `agy`），先切换默认大脑：

```bash
docker compose exec clawbot clawbot bot brains starter-bot --set claude --default claude
```

### 3. 扫码绑定微信并自检

```bash
docker compose exec clawbot clawbot login
docker compose exec clawbot clawbot doctor
```

用手机微信扫描终端里的二维码并确认。**只有扫码的微信号能使用该机器人**，其他人的消息一律忽略。扫码后先在手机微信里给机器人发一句"你好"激活会话，容器检测到 `bot_token` 后会在 5 秒内自动启动 `wechat_forwarder.js`。

常用运维命令：

```bash
docker compose exec clawbot clawbot status   # 查看机器人角色、隔离模式与开启的大脑
docker compose logs -f clawbot               # 查看实时日志
docker compose stop                          # 优雅停止（信号转发，清理无残留锁文件）
```

---

## 快速开始（方式二：宿主机直接安装）

### 1. 准备环境

- Node.js 20 以上（推荐 22）、`npm`、`git`（记忆版本历史依赖）
- 至少安装并登录一个支持的智能体 CLI：`agy`、`codex`、`claude` 或 `gemini`
- 可选：Python 3.10+（短视频下载和文案提取）、`ffmpeg`（生成视频卡片封面和时长）

在项目根目录执行：

```bash
bash install.sh
```

脚本会检查运行环境、安装 PM2 和 `core/` 依赖，并初始化 `bots/starter-bot`（生成随机本地接口密钥）。执行 `npm link` 可将统一命令行 `clawbot` 注册到全局 `PATH`（也可直接运行 `node bin/clawbot.js`）。

### 2. 扫码绑定并启动

```bash
node bin/clawbot.js login starter-bot
node bin/clawbot.js start starter-bot
node bin/clawbot.js status
node bin/clawbot.js doctor
```

扫码成功后，在微信 ClawBot 对话框里先发一句话激活会话。PM2 会在后台运行 `starter-bot-routine`、`starter-bot-forwarder` 和 `starter-bot-scheduler` 三个进程。

---

## 多 CLI 大脑与微信切换命令

`core/brains/` 内置四个智能体适配器：

| 大脑 ID | CLI 命令 | 非默认调用时的微信回复前缀 | 会话方式 | 共享凭证相对路径（`/var/lib/clawbot/auth/` 下） |
|---|---|---|---|---|
| `agy` | `agy` | `【Antigravity】` | 有状态会话（`stdin` `stream-json`） | `agy/antigravity-oauth-token-unified`（兼容旧版 `agy/antigravity-oauth-token`） |
| `codex` | `codex` | `【GPT】` | 有状态会话（`exec resume --json`） | `codex/auth.json` |
| `claude` | `claude` | `【Claude】` | 有状态会话（`stream-json --resume`） | `claude/.credentials.json` |
| `gemini` | `gemini` | `【Gemini】` | 自动探测能力（新版走 `--resume` + JSON；`0.1.9` 自动走无状态 5 轮滑窗加四层记忆重放） | `gemini/oauth_creds.json` |

### 按机器人独立开关大脑（`clawbot bot brains`）

每个机器人能用哪些大脑，由 `bots/<名字>/config.json` 中的 `default_brain` 和 `allowed_brains` 决定，与机器人的 `admin` / `user` 角色完全独立：

```bash
# 新建机器人时直接指定角色和允许的大脑
clawbot bot add family-bot --role user --default-brain claude --allow-brains claude,gemini

# 给已有机器人开启或关闭大脑
clawbot bot brains starter-bot --enable codex,claude,gemini
clawbot bot brains starter-bot --disable codex

# 重置允许列表并切换默认大脑
clawbot bot brains family-bot --set claude,gemini --default claude
```

未开启的大脑不会出现在该机器人的「大脑」和「额度」菜单里，用户在微信里发 `用 <大脑>` 或 `切到 <大脑>` 会直接收到未开启提示，不会拉起对应 CLI 进程。

### 微信内的大脑、模型与额度命令

在微信聊天框里直接发送：

| 微信指令 | 作用 |
|---|---|
| `大脑` | 查看当前已开启的大脑编号菜单，5 分钟内直接回复数字即可切换 |
| `模型` | 查看默认大脑的模型编号菜单（也可发 `GPT 模型`、`claude 模型`、`gemini 模型`、`agy 模型`） |
| `推理强度` / `claude 推理强度` | 切换 `codex` 或 `claude` 的思考推理档位 |
| `额度` | 查询当前已开启各大脑的剩余额度与恢复时间 |
| `用 GPT <内容>` / `用 claude <内容>` / `用 gemini <内容>` / `用 agy <内容>` | 单次调用指定大脑回答本条消息，不改变后续默认大脑（非默认大脑回复自动带 `【GPT】`、`【Claude】`、`【Gemini】` 或 `【Antigravity】` 标签） |
| `切到 GPT` / `切到 claude` / `切到 gemini` / `切到 agy` | 将后续对话切换到指定大脑（副大脑空闲超时后自动切回默认大脑） |
| `切回默认` | 立即切回该机器人配置的默认大脑和默认模型 |
| `清除记忆` | 立即开启全新对话会话（长期 Markdown 记忆保留不变） |

---

## 统一共享凭证管理（`clawbot auth`）

多机器人共用一个订阅账号时，如果把凭证文件复制多份到各实例家目录，OAuth 刷新会导致旧副本失效，退出登录时也容易漏删副本。本项目把每个 CLI 的物理凭证收敛为 `/var/lib/clawbot/auth/<brain>/` 下的唯一文件（宿主机沙箱模式下 OAuth token 目录权限为 `2770 root:clawbot-auth`、文件 `0660` 以支持自动刷新，静态配置文件落盘在 `ro/` 子目录 `0750 root:clawbot-auth`、文件 `0640` 对普通沙箱只读；Docker 下挂载 `./shared-auth:/var/lib/clawbot/auth`），各实例家目录全部通过软链接指向对应文件。

```bash
# 查看所有家目录与共享库的凭证状态（shared-link / copied-file / broken-link / absent）
clawbot auth list

# 将凭证归并到共享库，并把所有机器人家目录替换为软链接（零重复文件）
clawbot auth sync --brain all --all

# 只给指定机器人同步某个大脑的软链接（可选 --from 指定凭证来源目录）
clawbot auth sync --brain claude --bot family-bot --from /root

# 仅解除某个机器人的软链接凭证，不影响宿主机和其他机器人
clawbot auth logout --brain agy --bot family-bot

# 解除所有机器人软链接，并连同共享库与管理端源凭证一起彻底删除
clawbot auth logout --brain all --all --include-root
```

执行 `clawbot auth logout` 时还会自动扫描系统进程表，提示仍在使用对应家目录的残留 CLI 或语言服务进程。`clawbot doctor` 也会自动检查是否存在未软链接的拷贝副本（`copied-file`）或失效链接（`broken-link`）。

---

## 多实例隔离与安全边界

代码 CLI 会以运行账号的权限执行命令和读写文件。一台机器给多个人（例如家人或团队成员）跑多个机器人时，请按部署方式使用对应的隔离边界：

### 1. Docker 部署：一容器一实例（卷隔离）

Docker 容器内统一以 `uid 1000`（`clawbot`）运行。**严禁把父目录 `./bots` 整个挂进同一个多实例容器**，正确做法是每个机器人独立一个容器：

- 每个服务只挂载自己的机器人目录 `./bots/<名字>:/app/bots/<名字>` 和独立家目录 `./homes/<名字>:/home/clawbot`。
- 多个容器共同挂载 `./shared-auth:/var/lib/clawbot/auth`，在各容器内执行 `clawbot auth sync --brain all --all`，即可通过软链接共用 CLI 登录凭证，同时彻底隔离各自的 `config.json`、`MEMORY.md` 和聊天记录。
- `docker-compose.yml` 中已附带注释好的 `family-bot` 第二个容器示例，取消注释即可扩展。
- 如果误把混合了 `admin` 与 `user` 角色的多个机器人目录挂进同一容器 UID，`scripts/docker-entrypoint.sh` 与 `clawbot doctor` 会直接拒绝启动（确属同一主人自用时，需显式设置 `CLAWBOT_ALLOW_SHARED_UID=1` 才会放行）。

### 2. Linux 宿主机部署（需要 root）：`systemd` 双层沙箱

有 root 权限的 Linux 服务器（`systemd` 239+，AlmaLinux 8 / Ubuntu 20.04 及以上），推荐使用 `deploy/sandbox/install_sandbox.sh` 按角色分层托管：

- **`admin` 角色（`owner_bot`）**：默认绑定机器上的第一个机器人（写入 `alert.json` 的 `owner_bot`），保留 `10-root.conf` 与 `clawbot-manager.service`，支持在微信里跨实例查看和撤销其他机器人的记忆改动（`<名字>改动`、`撤销 <名字> <编号>`）。
- **`user` 角色**：每个机器人运行在独立的低权限系统账号 `clawbot-<名字>` 下，受 `1G` 内存与 CPU 配额（`clawbot-<名字>.slice`）约束；程序代码只读、禁止提权，并通过 `InaccessiblePaths` 隐藏 `/root`、`/home`、其他机器人目录及宿主机上的其他业务目录。两层账号均通过 `clawbot-auth` 附加组读写 `/var/lib/clawbot/auth/<brain>/` 中的共享软链接凭证。

```bash
sudo bash deploy/sandbox/install_sandbox.sh plan              # 只检查并列出计划，不改任何文件
sudo bash deploy/sandbox/install_sandbox.sh prepare           # 初始化共享凭证组与 systemd 模板（可重复执行）
sudo bash deploy/sandbox/install_sandbox.sh switch work-bot   # 等机器人空闲后从 PM2 平滑切到沙箱
sudo bash deploy/sandbox/install_sandbox.sh check work-bot    # 在沙箱内逐项自检权限与隔离边界
sudo bash deploy/sandbox/install_sandbox.sh rollback work-bot # 退回 PM2 模式
```

切换为 `systemd` 托管后，使用 `systemctl status 'clawbot-*@work-bot'`、`journalctl -u clawbot-routine@work-bot -f` 和 `systemctl restart 'clawbot-*@work-bot'` 管理进程，不要再执行该机器人目录下的 `./start.sh`。

---

## 个性化与四层记忆

### 常用配置文件

| 文件 | 作用 |
|---|---|
| `config.json` | `user_nickname`（怎么称呼你）、`bot_name`（自称）、`forbidden_persona`（禁用词）、`port`（本地端口）、`role`（`admin` / `user`）、`default_brain` 与 `allowed_brains` |
| `MEMORY.md` | 核心人设、长期偏好与置顶底线（单文件上限 3000 字，每条消息必带） |
| `tasks.js` | 定时任务时间、文案、天气经纬度（`CITY`）；带 `memoryDigest: true` 的早间任务会附发昨夜记忆变动摘要，改完约 10 秒自动生效 |
| `topics.json` | 专题索引与触发关键词，专题正文存放在 `data/memory/topics/`（单本上限 5000 字，命中关键词时最多带两本） |

### 记忆整理与版本撤销

| 层级 | 路径 | 何时带入对话 | 容量策略 |
|---|---|---|---|
| 核心档案 | `MEMORY.md` | 每条消息都带 | 上限 3000 字，超限归档至资料库，置顶条目（`📌`）永不搬移 |
| 专题记忆 | `data/memory/topics/` | 当前或前两条消息命中关键词时加载（最多两本） | 每本上限 5000 字，超限将旧细节原样搬入资料库并保留结论 |
| 资料库 | `data/memory/library/` | 默认不带，需要细节时智能体按需读取 | 不限容量 |
| 大事记 | `data/memory/timeline/YYYY-MM.md` | 问及过往月份或日期时加载 | 永久保留 |

- 每天凌晨 03:00 自动分段整理前一天聊天记录，智能体只输出结构化改动清单，由程序校验（禁止丢失无去向内容、禁止篡改既有大事记与资料库、保护置顶项）后原子落盘。
- 每次记忆改动自动提交至 `data/memory-history/`。在微信里发送「记忆改动」查看最近变更编号，发送「撤销记忆 2」或「撤销记忆 1 3」即可按编号回滚。

---

## 目录结构

```text
├── Dockerfile                 # 多阶段构建镜像（base / test / production，非 root uid 1000）
├── docker-compose.yml         # 一容器一实例卷隔离编排与多开注释示例
├── package.json               # 顶层工作区配置、clawbot 命令入口与测试脚本
├── install.sh                 # 宿主机环境检查、依赖安装与 starter-bot 初始化
├── ecosystem.monitor.cjs      # 可选：宿主机 PM2 统一告警监控进程
├── AGENTS.md                  # 智能体行为准则（联网核实、视频卡片、提醒、安全规范）
├── LICENSE                    # MIT 许可证
├── bin/clawbot.js             # 统一运维 CLI（bot / status / doctor / auth / login / start）
├── scripts/
│   ├── check.mjs              # 全仓 JS/MJS 语法校验脚本
│   ├── docker-entrypoint.sh   # 容器共享 UID 安全门禁、自动初始化与多进程守护入口
│   └── new_bot.sh             # 宿主机新建机器人快捷脚本
├── deploy/
│   ├── set_alert_email.sh     # 可选：配置告警发信邮箱
│   └── sandbox/               # systemd 双层沙箱安装器与权限覆盖配置
├── core/                      # 核心运行时、四类大脑适配器、调度器与共享凭证管理
├── skills-store/              # 可选技能商店（抖音、B站、小红书、语音转写）
├── bots/
│   ├── README.md              # 机器人目录结构说明
│   └── starter-bot/           # 默认机器人模板文件
└── test/                      # 零外部依赖的行为测试与模拟 iLink 端到端测试套件
```

---

## 告警与常见问题

- **启用监控告警（宿主机可选）**：执行 `pm2 start ecosystem.monitor.cjs && pm2 save`，每 30 秒巡检一次所有机器人；如需微信登录过期时的邮件兜底告警，执行 `bash deploy/set_alert_email.sh` 并用 `node core/monitor.js --test` 测试。
- **超过 24 小时没说话停止主动提醒？** 受微信通道规则限制，用户最后一次发消息约 24 小时后主动推送窗口关闭。待发提醒与当日早间播报会自动暂存，你在微信里随便回一句话即可立即补发。
- **支持拉群吗？** 不支持，微信 ClawBot（iLink）目前仅支持一对一私聊。
- **排查日志**：默认不落盘聊天原文与凭证令牌，临时排查可设环境变量 `CLAWBOT_LOG_CONTENT=1`。
- **本地开发自检**：执行 `npm run check && npm test`，或执行 `docker build --target test .` 在非 root 容器环境内跑完全部检查与测试套件。

---

## 致谢

- 微信消息通道基于腾讯官方推出的 ClawBot（iLink）接口，协议交互参考了腾讯官方插件 `@tencent-weixin/openclaw-weixin`。
- 智能体能力由本机接入的 Google Antigravity CLI、OpenAI Codex CLI、Claude Code 与 Gemini CLI 提供。

## 许可证

[MIT](LICENSE)
