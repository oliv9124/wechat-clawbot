# `core/` 核心运行时模块说明

本目录包含所有机器人共用的 Node.js 核心程序。每个机器人实例以各自的 `bots/<name>/` 为当前工作目录（`cwd`）启动 `wechat_forwarder.js`、`routine_server.js` 与 `scheduler.js` 三个进程；多实例宿主机还可运行全局 `manager.js` 与 `monitor.js`。

## 模块职责速查

### 顶层服务与基础设施

| 文件 | 职责 |
| :--- | :--- |
| `wechat_forwarder.js` | 轮询微信 iLink 收取消息，解密下载语音（`SILK_V3` / `OPUS 48kHz`）、图片、视频与文件，落盘至 `data/inbox/pending/` 后通知本地 `routine_server.js` |
| `routine_server.js` | 监听 `127.0.0.1:<port>`（校验随机 Bearer 密钥），编排消息合并、四层记忆注入、多大脑调用、>90 秒后台任务转交与异常遥测记录 |
| `scheduler.js` | 10 秒热加载 `tasks.js` 与 `data/reminders.json`，管理微信 24 小时主动推送窗口，每日凌晨 `03:00` 触发睡眠记忆整理与夜间分级自进化 |
| `manager.js` | 宿主机多实例管理守护进程：每 60 秒将各实例记忆与配置变更提交至 `/var/lib/clawbot/memory-history/<bot>`，并异步处理 `owner_bot` 发起的跨实例查看改动、撤销与提案审批 |
| `monitor.js` | 每 30 秒巡检所有实例心跳、登录状态、定时任务漏发、systemd 服务健康度与工作区洁净度，按 6 小时去重窗口经微信或邮件告警 |
| `wechat_reply.js` | 微信 iLink 发送封装：文本清洗、图片、文件及 Type 5 原生视频卡片（流式分块 CDN 上传、IP 轮换与低速熔断重试） |
| `quote_cache.js` | 微信「引用回复」历史图文、文件、语音路径与 64 位 `message_id` 本地缓存解析（双向支持引用用户旧图与机器人已发媒体） |
| `inbox.js` | 基于磁盘原子重命名的持久化收件箱队列（`pending/` -> `processing/` -> 完成清理或移入 `failed/`） |
| `login.js` | 终端二维码扫码绑定单一授权微信号，原子写入 `config.json` 并锁定文件权限 |

### 多大脑、配额与菜单 (`core/brains/` 及配套模块)

| 文件 | 职责 |
| :--- | :--- |
| `brains/index.js` | 四类大脑统一调度入口、跨大脑提示词组装（`<bot_rules>` 哈希同步与 `voice_files` 语音原文件元数据注入）及容灾切换编排 |
| `brains/agy.js` | Google Antigravity CLI 适配器（`stdin` `stream-json` 有状态会话） |
| `brains/codex.js` | OpenAI Codex CLI 适配器（`exec resume --json` 有状态线程与推理档位控制） |
| `brains/claude.js` | Claude Code 适配器（`stream-json --resume` 与推理强度切换） |
| `brains/gemini.js` | Gemini CLI 适配器（自动探测 `--resume` JSON 能力或降级为 5 轮滑窗加四层记忆重放） |
| `brains/failover.js` | 对称式大脑配额熔断器：`429` 冷却期零子进程预跳过、自动切副脑与恢复时间点自动归位 |
| `brain_menu.js` | 微信内 `大脑`、`模型`、`推理强度` 编号菜单状态机（5 分钟有效期） |
| `quota.js` | 各大脑剩余配额与重置时间实时读取解析 |
| `auth_admin.js` | `/var/lib/clawbot/auth/<brain>/` 共享凭证库同步、软链接巡检与安全登出实现 |
| `ai_copy.js` | 定时任务短文案润色封装（默认显式指定轻量模型 `gemini-4-hydrogen-medium`，模型不可用时自动回退账号默认模型，配额冷却期零子进程降级至预设文案） |
| `agent_health.js` | `agy` `stream-json` 输入输出协议解析与 `routine` / `scheduler` 最近调用健康度记录 |

### 四层记忆、遥测与夜间自进化 (`core/routine/` 及配套模块)

| 文件 | 职责 |
| :--- | :--- |
| `routine/merger.js` | 突发连续消息等待窗口合并（纯文本、含下载中媒体与语音路径聚合） |
| `routine/memory_loader.js` | 加载 `MEMORY.md`、按关键词/Markdown 标题/资料库文件名打分挂载最多 2 本专题、加载按月大事记与 `.agents/rules/*.md` |
| `routine/commands.js` | 微信内置控制口令解析（大脑/模型/额度/清除记忆/设置凭证/查看改动/撤销/提案） |
| `routine/delivery.js` | 回复文本分段、本地 `file://` 媒体提取、180 秒内存去重与实例路径越界防护 |
| `routine/proposals.js` | 自进化提案序列化、L1 静态安全防火墙、原子无软链接写入、规则命中计数（`recordActiveRuleHits`）与审批状态机 |
| `memory_config.js` | 记忆字数预算常量（`MEMORY.md <= 3000` 字、单本专题 `<= 5000` 字） |
| `memory_slim.js` | 凌晨记忆整理改动清单解析、只搬不删校验、`📌` 置顶保护与超限归档 |
| `memory_history.js` | 独立模式与托管模式（`managed`）记忆 Git 版本库、早 `06:00` 极简 3 秒变动简报（含未恢复探针拦截单次提醒）与按编号回滚 |
| `telemetry.js` | 聊天侧异常遥测边车：无感采集 `user_correction`（含反问纠错识别）、`tool_error`、`topic_miss` 与 `slow_task_90s` 至 `data/history/events_YYYY-MM-DD.jsonl` |
| `evolution.js` | 夜间 L1/L2 分级复盘器、1 次带错因自动补考闭环与双周元复盘（`collectMetaDiagnostics`） |
| `probe_runner.js` | Golden Probes 对比回归测试引擎：只读临时目录与只读 `.venv` 解释器组装、Tier-1 零 Token 路由检查、Tier-2 串行 90 秒真机回合测试 |
| `skills.js` | `skills-store/` 官方技能列表、软链接安装与卸载工具 |
| `weather.js` | Open-Meteo 天气拉取、逐小时剩余时段降水概率聚合与早间天气格式化 |
| `session_cleanup.js` | 定期清理过期 CLI 会话缓存与临时图片 |
| `alert.js` / `send_mail.py` | 告警事件落盘与标准输入免泄密 SMTP 邮件发送 |

## 记忆与夜间自进化流程

1. **凌晨 `03:00` 睡眠记忆整理**：若前一日无新对话则直接跳过；否则按 `12000` 字切片（最多 8 段），由模型在零文件写权限下输出 JSON 改动清单，经 `memory_slim.js` 校验通过后原子更新四层记忆（可通过环境变量 `CLAWBOT_CONSOLIDATION_MODEL` 指定整理模型，如 `gemini-4-hydrogen-medium`）。
2. **凌晨分级自进化与对比考试**：读取前一日 `data/history/events_YYYY-MM-DD.jsonl`。无异常事件时 `< 50 ms` 零 Token 跳过；有事件时生成 L1（`.agents/rules/*.md`、`topics.json`）或 L2（`data/proposals/*.md`）候选补丁，通过静态防火墙与 `probe_runner.js` 对比探针（首轮失败自动带错因补考 1 次）后原子落盘。
3. **版本快照与早间简报**：每次记忆或规则变动自动进入 Git 历史库；早 `06:00`（或带 `memoryDigest: true` 的早间任务）推送简报，用户可在微信发送 `记忆改动`、`撤销记忆 N`、`提案`、`批准提案 N` 直接管理。
