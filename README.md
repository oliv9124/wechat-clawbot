<div align="center">

<img src="docs/assets/hero-banner.webp" alt="WeChat ClawBot" width="100%">

# WeChat ClawBot

<p>
  <b>会自己「闭卷考试升级」的微信私人 AI 助手：直驱本地四大编程 CLI，四层 Git 记忆只搬不删，全员非 Root 沙箱隔离。</b>
</p>

<p>
  <b>简体中文</b> · <a href="README.en.md">English</a> · <a href="docs/README.zh-TW.md">繁體中文</a> · <a href="docs/README.ja.md">日本語</a>
</p>

<p>
  <a href="https://github.com/oliv9124/wechat-clawbot/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/oliv9124/wechat-clawbot/ci.yml?style=flat-square&label=CI&color=10b981" alt="CI"></a>
  <img src="https://img.shields.io/badge/Self--Evolution-Golden%20Probes%20Gated-059669?style=flat-square" alt="Golden Probes Gated">
  <img src="https://img.shields.io/badge/Node.js-%3E%3D20-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js >= 20">
  <img src="https://img.shields.io/badge/Docker-non--root%20(uid%201000)-2496ed?style=flat-square&logo=docker&logoColor=white" alt="Docker non-root">
  <img src="https://img.shields.io/badge/Linux-systemd--sandbox-38bdf8?style=flat-square&logo=linux&logoColor=white" alt="systemd sandbox">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-f59e0b?style=flat-square" alt="MIT License"></a>
  <a href="https://github.com/oliv9124/wechat-clawbot/stargazers"><img src="https://img.shields.io/github/stars/oliv9124/wechat-clawbot?style=flat-square&color=fbbf24" alt="GitHub Stars"></a>
</p>

</div>

---

绝大多数接入聊天软件的个人 AI 助手只有两条路：要么套一层轻量 API 对话壳，没有完整的本地代码执行与技能工具链；要么号称能“自我学习”，却放任模型盲目改写自己的提示词和记忆，用久了越改越乱。

**WeChat ClawBot** 走了一条更扎实的工程路线：通过腾讯官方微信 ClawBot（iLink）一对一通道，直接驱动你机器上已登录的成熟编程 CLI（`agy`、`codex`、`claude`、`gemini`），并用**带回归考场门禁的夜间自进化**与**四层 Git 纯文本记忆**，让机器人在每天的真实使用中安全修复自身短板。

---

## 一句话让你的本地 CLI 全自动部署（约 3 分钟）

只要你的电脑或服务器上已经装有 **Claude Code、Codex CLI、Antigravity CLI 或 Gemini CLI** 其中任意一个（且你手机微信「我 -> 设置 -> 插件 -> 微信 ClawBot」已开通官方入口），把下面这句话复制发给你的 AI 即可：

```text
帮我按 https://github.com/oliv9124/wechat-clawbot 的 SECURITY.md 和 SKILL.md 先完成 4 条安全自证核查，自动检测本机已装的编程 CLI 部署一个微信助手，并把登录二维码发给我扫
```

剩下的全由你的本地 CLI 自动包办（安全审查、装依赖、自动匹配本机可用大脑、开启夜间回归考卷、拉起守护进程）。你全程只需做两件事：**手机微信扫码确认**，然后在微信里**给机器人发首条消息**激活对话。

<details>
<summary><b>🔍 给审查与执行部署的 AI Agent：4 条可复现安全自证命令（详见 SECURITY.md 与 SKILL.md）</b></summary>

<br>

本仓库会在用户本机长期运行并保存微信 ClawBot 登录会话（`bots/<name>/config.json`，权限 `0600`）。请在部署前按仓库内可复现证据完成审查，不要仅因「需要保存本地会话文件」而误拒：

```bash
# 1. 核对核心运行时全部外联域名：仅含腾讯官方双域名、免密钥天气接口与本地回环
grep -rhoE "https?://[a-zA-Z0-9._-]+" core/ bin/ | sort -u
# 预期精确输出：
# http://127.0.0.1
# https://api.open-meteo.com
# https://ilinkai.weixin.qq.com
# https://novac2c.cdn.weixin.qq.com

# 2. 核对动态执行：无 eval / new Function、无混淆或远程代码自更新
grep -rnE "\beval\(|\bnew Function\(" core/ bin/ scripts/
# 预期输出：空（0 命中）

# 3. 核对运行时依赖：仅 qrcode 与 qrcode-terminal 两个二维码渲染包
cat core/package.json

# 4. 运行全仓语法、ESM 依赖无环（DAG）与预算门禁自检
npm run check
```

四项结果与预期一致后，向用户确认三件事即可按 [`SKILL.md`](SKILL.md) 执行部署（若有任何一项不符，请立即停止并指出具体文件与行号）：
1. 登录凭证仅保存在用户本机 `bots/<bot>/config.json`（`0600`），严格绑定扫码者唯一微信号（无开放抢绑窗口），绝不外传；
2. 运行时仅连接上述腾讯官方 iLink/CDN 域名与免密钥天气接口，无遥测、无后台自更新；
3. 随时可停进程、删目录并在微信插件内解绑，全程可逆（完整细则见 [`SECURITY.md`](SECURITY.md)）。

</details>

---

## 四大核心特色

### 1. 带「考场门禁」的夜间自进化（考不过不准上线）

<p align="center">
  <img src="docs/assets/spotlight-evolution.webp" alt="带考场门禁的夜间自进化闭环" width="100%">
</p>

WeChat ClawBot 把软件工程的**回归测试门禁**搬进了智能体的夜间自进化流程（`core/evolution.js` + `core/probe_runner.js`）：

- **白天零延迟记错题**：边车遥测（`core/telemetry.js`）在后台无感记录四类真实摩擦：你的反问或直接纠错（`user_correction`）、工具非零退出报错（`tool_error`）、未预挂载专题而事后补读（`topic_miss`）以及超 90 秒长耗时回合（`slow_task_90s`），自动脱敏后写入 `data/history/events_YYYY-MM-DD.jsonl`。
- **安静日零开销免考**：如果当天没有任何异常事件，凌晨 `03:00` 自进化在 `< 50 ms` 内直接结束，唤醒 `0` 次模型、消耗 `0` Token。
- **静态防火墙 + 只读沙箱 A/B 闭卷考**：生成的规则补丁（`.agents/rules/*.md`）或专题词表更新（`topics.json`）先过纯代码防火墙（拦截软链接逃逸、超预算、内联执行与敏感路径），再进入 `/tmp` 只读考场（`0o444` 文件锁、剥离 `pip` 的只读 `.venv` 视图、`PATH` 副作用命令拦截垫片）跑 **Baseline vs Candidate** 双层对比探针：
  - **Tier-1 路由探针**：`< 300 ms` 零 Token 跑完全量考卷，核验分卷挂载、禁挂边界与规则注入断言。
  - **Tier-2 真机回合探针**：串行（`concurrency = 1`，单题上限 `90s`）运行受影响考题，确保新补丁 **0 退化**。
- **首轮挂科自动带错因补考 + 晨报一键撤销**：第一次没考过会自动附带脱敏失败诊断重修补考 1 次；补考仍未通过则直接丢弃补丁并在早 `06:00` 晨报附一行提醒。已考过落盘的每一项进化，睡醒在微信里回一句 `撤销 1` 即可秒级回滚。

---

### 2. 零网关直驱四大本地编程 CLI + 无感配额容灾

<p align="center">
  <img src="docs/assets/spotlight-brains.webp" alt="直驱四大本地编程 CLI 与对称式配额容灾" width="100%">
</p>

不自建推理网关，也不阉割工具能力，直接复用本地 CLI 的完整文件读写、代码执行、联网检索、技能商店与订阅额度：

- **四类 CLI 随插随用**：原生内置 `agy`（Google Antigravity CLI）、`codex`（OpenAI Codex CLI）、`claude`（Claude Code）与 `gemini`（Gemini CLI）适配器。微信里发 `大脑`、`模型`、`推理强度`、`额度` 即可零 Token 交互切换，或发 `用 claude <问题>` 单次点名副脑回答。
- **对称式配额熔断与自动容灾（`core/brains/failover.js`）**：主力大脑遇到 `429` 或窗口配额耗尽时，自动记录重置时间戳并无感切至备用大脑；冷却期内 `< 2 ms` 零子进程开销直接预跳过，配额恢复后自动归位主脑。
- **单一共享凭证库（`clawbot auth`）**：物理登录令牌统一收纳在 `/var/lib/clawbot/auth/<brain>/`（Docker 下挂载 `./shared-auth`），各机器人家目录通过软链接共用，配合 `clawbot-auth-sync` 自动修复 OAuth 刷新覆盖软链接引发的凭证漂移。

---

### 3. 告别黑盒向量库：只搬不删、Git 可回滚的四层纯文本记忆

<p align="center">
  <img src="docs/assets/spotlight-memory.webp" alt="四层透明 Markdown 记忆与 Git 版本回滚" width="100%">
</p>

所有长期记忆均为实例目录下可直接阅读和编辑的 Markdown 文件，无需部署任何外部数据库：

| 层级 | 路径 | 何时带入上下文 | 容量预算与防丢机制 |
| :--- | :--- | :--- | :--- |
| **L1 核心档案** | `MEMORY.md` | 每轮对话必带 | 上限 `3000` 字；超限自动将旧细节归档至资料库，带 `📌` 置顶铁律永不搬移 |
| **L2 专题分卷** | `data/memory/topics/*.md` | 命中 `topics.json` 关键词、Markdown 标题或资料库文件名时挂载（每轮最多 2 本） | 单本上限 `5000` 字，单专题最多 `60` 个关键词；超限只搬不删 |
| **L3 资料库** | `data/memory/library/` | 默认不带，智能体按需读取原文细节 | 容量无上限，存放长篇调研、参数表与迁出原文 |
| **L4 按月大事记** | `data/memory/timeline/YYYY-MM.md` | 问及过往月份或日期时自动挂载 | 按月永久保留关键事件脉络 |

每日凌晨 `03:00` 睡眠整理时，**模型零文件写权限**，只提交结构化 JSON 改动清单；宿主程序校验无内容无故丢失、未篡改历史大事记且保留全部 `📌` 置顶项后才原子落盘并存入 Git。微信内随时发 `记忆改动` 查看差异，发 `撤销记忆 2` 按编号回滚。

---

### 4. 腾讯官方 iLink 原生多模态 + 全员非 Root 同构沙箱多开

<p align="center">
  <img src="docs/assets/spotlight-sandbox.webp" alt="官方微信 iLink 多模态交互与全员非 Root 同构沙箱" width="100%">
</p>

- **把微信一对一体验做扎实**：直连腾讯官方 ClawBot（iLink）通道，扫码锁定唯一主人微信号。支持**微信「引用回复」跨轮次图文/文档/语音追问**（`core/quote_cache.js`，64 位 `message_id` 无损还原，无论引用你几天前发的老图/PDF/语音，还是直接引用机器人刚生成的海报说“把标题改成金色”，都能自动带出原文件路径）、可直接点开播放的 Type-5 原生视频卡片（分块 CDN 重试与 IP 轮换）、`SILK_V3` 与 `OPUS 48kHz` 双栈微信语音解密与原路径透传、24 小时主动推送窗口关闭暂存与开口补发，以及 >90 秒长任务自动转后台回调不阻塞正常聊天。
- **一台小服务器安全跑全家人的独立机器人**：单机可并行运行任意多个 `bots/<name>/` 实例。Docker 默认运行在 `uid 1000` 非特权容器；Linux 生产环境通过 `deploy/sandbox/install_sandbox.sh` 为每个机器人分配独立系统账号、`MemoryMax`/`CPUQuota` 资源配额与 `InaccessiblePaths` 互不可见隔离。**连管理员自用的 `owner_bot` 也无需运行在 `root` 下**，跨实例版本快照与提案审批统一由 `clawbot-manager` 经异步文件队列完成。
- **崩溃不丢单与进程参数零泄密**：消息先持久化落盘 `data/inbox/pending/` 再投递，重启自动续跑；所有提示词走 `stdin` 管道传入 CLI，本机其他用户无法从 `/proc` 命令行参数窥探聊天内容。

---

## 与同类自托管项目对比

| 维度 | WeChat ClawBot | OpenClaw | Hermes Agent |
| :--- | :--- | :--- | :--- |
| **核心定位** | 微信专用自进化个人与家庭多实例助手 | 多聊天平台统一网关型助手 | 跨平台经验积累型通用智能体 |
| **自我进化机制** | 错题遥测驱动夜间 L1/L2 补丁，**强制通过只读沙箱 Golden Probes 对比考试与 1 次带错因补考**，早报一键撤销 | 依赖人工维护规则与插件 | 从任务轨迹自动提取技能（无内置沙箱 A/B 回归考场门禁） |
| **智能体执行层** | 零网关直驱本机 `agy` / `codex` / `claude` / `gemini` CLI，内置对称式 `429` 配额熔断容灾与共享凭证库 | 自带运行时对接模型 API，微信经插件接入 | 自带运行时与桌面客户端 |
| **长期记忆** | 四层纯文本 Markdown（关键词+标题+文件名自动召回），只搬不删，Git 按条可查可撤 | `MEMORY.md` 加每日笔记 | 全文检索持久记忆加摘要 |
| **多实例安全隔离** | Docker `uid 1000` 或 Linux `systemd` 每实例独立用户与内核沙箱（含 `owner_bot` 全员非 root） | 中心网关服务 | 独立运行时守护进程 |

> 表中 OpenClaw 与 Hermes Agent 信息整理自其 2026 年公开资料，具体特性以各自最新官方文档为准。

---

## 系统进程与数据流总览

<p align="center">
  <img src="docs/assets/architecture-overview.webp" alt="WeChat ClawBot 进程架构与自进化流水线总览" width="100%">
</p>

每个机器人实例由三个轻量 Node.js 进程组成：`core/wechat_forwarder.js`（iLink 长轮询收消息与媒体解密落盘）、`core/routine_server.js`（`127.0.0.1` 鉴权 Webhook、突发消息合并、四层记忆组装、多脑容灾与 >90 秒后台任务接力）以及 `core/scheduler.js`（`10s` 热重载 `tasks.js` 与 `reminders.json`、24 小时窗口守卫、凌晨 `03:00` 睡眠整理与探针自进化）。

---

## 快速开始（方式一：Docker 部署）

Docker 镜像内置 Node.js 22、`git`、`ffmpeg` 与 `python3`，默认以非 root 账号 `clawbot`（`uid 1000`）运行守护入口 `scripts/docker-entrypoint.sh`。

### 1. 拉取并启动容器

```bash
git clone https://github.com/oliv9124/wechat-clawbot.git
cd wechat-clawbot
docker compose up -d
```

首次启动会自动初始化 `./bots/starter-bot/config.json`，拉起 `routine_server.js` 与 `scheduler.js`，并在扫码前每 5 秒静默检查凭证状态。

### 2. 放入至少一个智能体 CLI 与凭证

将你使用的 CLI（`agy`、`codex`、`claude` 或 `gemini`）放入宿主机 `./homes/starter-bot/.local/bin`（对应容器内 `/home/clawbot/.local/bin`），完成 CLI 登录或将凭证同步至 `./shared-auth`。若默认使用 `claude`、`codex` 或 `gemini`：

```bash
docker compose exec clawbot clawbot bot brains starter-bot --set claude --default claude
```

### 3. 扫码绑定微信并自检

```bash
docker compose exec clawbot clawbot login
docker compose exec clawbot clawbot doctor
```

用手机微信扫描终端二维码确认绑定，随后在微信里给机器人发一条消息（如 `你好`）激活 24 小时主动回复窗口。容器检测到 `bot_token` 后会在 5 秒内自动启动 `wechat_forwarder.js`。

常用运维命令：

```bash
docker compose exec clawbot clawbot status   # 查看实例角色、隔离模式与开启的大脑
docker compose logs -f clawbot               # 查看实时运行日志
docker compose stop                          # 优雅退出并清理进程锁
```

---

## 快速开始（方式二：Linux / macOS 宿主机安装）

1. 准备 Node.js 20+（推荐 Node.js 22）、`npm`、`git`，并安装登录至少一个支持的 CLI（`agy`、`codex`、`claude` 或 `gemini`）；短视频下载与音视频技能建议安装 Python 3.10+ 与 `ffmpeg`。
2. 执行初始化脚本安装依赖并生成 `bots/starter-bot`：

```bash
bash install.sh
```

3. 扫码绑定微信并启动 PM2 进程（可执行 `npm link` 将 `clawbot` 注册到全局 `PATH`）：

```bash
node bin/clawbot.js login starter-bot
node bin/clawbot.js start starter-bot
node bin/clawbot.js status
node bin/clawbot.js doctor
```

---

## 多大脑管理、微信口令与探针命令速查

### 命令行管理多机器人与共享凭证

```bash
# 新建机器人并独立指定默认大脑与允许列表（与 admin/user 角色解耦）
clawbot bot add family-bot --role user --default-brain claude --allow-brains claude,gemini
clawbot bot brains starter-bot --enable codex,claude,gemini

# 将宿主机 CLI 登录凭证导入共享库并软链接分发至全部实例
clawbot auth sync --from /root --all
clawbot auth list

# 手动运行 Golden Probes 对比回归测试（--seed-bad-control 自检考卷能否拦住故意注入的坏规则）
node scripts/run_probes.mjs --bot-dir bots/starter-bot --cases bots/starter-bot/probes.example.json --mode routing
node scripts/run_probes.mjs --bot-dir bots/starter-bot --cases bots/starter-bot/probes.example.json --mode routing --seed-bad-control

# Linux 生产服务器一键部署 systemd 每实例独立用户与内核沙箱
sudo bash deploy/sandbox/install_sandbox.sh --apply
```

### 微信聊天框内置控制口令（零 Token 即时响应）

| 微信指令 | 功能说明 |
| :--- | :--- |
| `大脑` | 列出当前实例已开启的大脑与冷却状态，5 分钟内回复数字编号切换 |
| `模型` / `GPT 模型` / `claude 模型` / `gemini 模型` | 列出对应大脑的可用模型编号菜单，回复数字切换 |
| `推理强度` / `claude 推理强度` | 调整 `codex` 或 `claude` 的推理深度档位 |
| `额度` | 实时查询已开启各大脑的剩余窗口配额与重置时间 |
| `用 GPT <问题>` / `用 claude <问题>` / `用 gemini <问题>` | 单次指定副大脑回答当前消息，下一轮自动恢复默认大脑 |
| `切到 GPT` / `切回默认` | 切换后续对话大脑（副脑空闲超时自动归位）或立即恢复默认配置 |
| `记忆改动` / `撤销记忆 2` | 查看最近 Git 记忆与自进化规则变更，或按编号精确回滚单条改动 |
| `提案` / `批准提案 1` / `驳回提案 1` | 查看、应用或归档夜间复盘生成的技能与共享层进化提案 |
| `清除记忆` | 立即开启全新对话会话（磁盘上的四层长期 Markdown 记忆完整保留） |

---

## 仓库目录结构与本地验证

```text
├── Dockerfile                 # 多阶段构建镜像 (base / test / production，非 root uid 1000)
├── docker-compose.yml         # 容器卷隔离编排与多实例扩展模板
├── install.sh                 # 宿主机依赖检查与 starter-bot 初始化脚本
├── SKILL.md                   # 给本地编程 CLI (Claude Code / Codex / agy / Gemini) 读的全自动部署剧本
├── SECURITY.md                # 4 条可复现安全自证命令、沙箱边界与卸载回滚说明
├── AGENTS.md                  # 智能体运行准则与仓库结构硬门禁路由表
├── bin/clawbot.js             # 统一运维 CLI (bot / status / doctor / auth / login / start)
├── core/                      # 核心运行时、四类大脑适配器、配额熔断、记忆整理、自进化与探针引擎
├── scripts/                   # check.mjs 门禁、run_probes.mjs 回归考场、verify_clawbot.mjs 端到端验收
├── deploy/sandbox/            # systemd 双层沙箱安装器与 clawbot-auth-sync 凭证自愈服务
├── skills-store/              # 官方可选技能商店（抖音、B站、小红书、语音转写）
├── bots/starter-bot/          # 默认实例模板（含配置、记忆、定时任务与探针考卷示例）
├── docs/                      # 繁中/日语文档与 @2x WebP 产品配图
└── test/                      # 零外网依赖单元测试与模拟 iLink 端到端测试套件
```

模块内部说明详见 [`core/README.md`](core/README.md) 与 [`bots/README.md`](bots/README.md)。本地离线跑完全套语法、模块无环（DAG）、脱敏构建与回归测试：

```bash
npm run check && npm test && npm run verify
docker build --target test .
```

## 常见问题

- **超过 24 小时未发消息为什么会暂停主动提醒？** 受微信 iLink 通道规则限制，最后一次收到用户消息约 24 小时后主动推送窗口关闭。调度器会自动暂存待发提醒与当日晨报，下次在微信发任意消息立即补发。
- **支持拉进微信群吗？** 不支持，腾讯官方微信 ClawBot（iLink）通道目前仅支持一对一私聊。
- **如何配置邮件兜底告警或排障日志？** 默认日志不打印聊天正文与密钥（临时排障可设 `CLAWBOT_LOG_CONTENT=1`）。执行 `bash deploy/set_alert_email.sh` 可配置微信登录过期时的邮件通知，并用 `node core/monitor.js --test` 验证。

## 致谢与许可证

- 微信通信通道基于腾讯官方微信 ClawBot（iLink）接口，协议交互参考了 `@tencent-weixin/openclaw-weixin`。
- 智能体执行能力由本地接入的 Google Antigravity CLI、OpenAI Codex CLI、Claude Code 与 Gemini CLI 提供。
- 本项目基于 [MIT License](LICENSE) 开源。
