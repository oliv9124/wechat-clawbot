# `bots/` 实例目录说明

`bots/` 下的每个子目录代表一个完全独立的机器人实例，拥有各自的微信登录凭证、人设、四层记忆、行为规则、回归考卷与运行时数据。`core/` 中的进程以实例目录作为工作目录（`cwd`）启动。

`starter-bot/` 是开箱附带的默认实例模板，`clawbot bot add <name>` 或 `scripts/new_bot.sh` 会以其中的 `*.example.*` 文件为蓝本初始化新机器人。

## 单个实例目录结构

```text
<bot_name>/
├── config.json               # 端口、本地接口密钥、角色、default_brain 与 allowed_brains（沙箱下 0640 root 只读保护）
├── profile.json              # 称呼、自称与简报样式（digest_style: brief | numbered），机器人可自行更新
├── MEMORY.md                 # L1 核心人设与常驻记忆（上限 3000 字，每轮必带）
├── topics.json               # L2 专题索引与触发关键词配置（单专题最多 60 个关键词）
├── tasks.js                  # 定时任务脚本（保存后约 10 秒热重载生效）
├── ecosystem.config.cjs      # PM2 进程编排（宿主机非 systemd 模式使用）
├── start.sh                  # PM2 启动或重载本实例 3 个进程的快捷脚本
├── .venv/                    # 可选：实例私有 Python 虚拟环境（供图像处理、音频解码等技能脚本使用）
├── .agents/
│   ├── rules/*.md            # 实例行为规则（最多 12 个文件，单文件 <= 1200 字，总计 <= 6000 字）
│   └── skills/<skill>/       # 已安装技能（指向 skills-store/ 的软链接或实例私有技能目录）
└── data/                     # 实例运行时数据（完全物理隔离，不进代码 Git 仓库）
    ├── inbox/                # 持久化消息队列：pending/ -> processing/ -> failed/
    ├── memory/
    │   ├── topics/*.md       # L2 专题正文（单本上限 5000 字，每轮最多挂载 2 本）
    │   ├── library/          # L3 资料库（按专题分目录存放长文细节，容量不限）
    │   └── timeline/         # L4 按月大事记（YYYY-MM.md）
    ├── probes/
    │   └── golden.json       # 实例专属回归探针考卷（未创建时回退使用 probes.example.json）
    ├── proposals/            # 待审批的进化提案与拦截诊断单（已处理归档至 proposals/done/）
    ├── history/              # 按天切片的聊天日志（chat_YYYY-MM-DD.log）与异常遥测（events_YYYY-MM-DD.jsonl）
    ├── state/                # 进程心跳、会话 ID、大脑切换菜单、配额熔断冷却与自进化状态（evolution_state.json）
    ├── reminders.json        # 一次性动态提醒队列
    ├── skills/<skill>/       # 技能私有凭证（如 cookie.txt，权限 0600）
    └── downloads/            # 按来源隔离的下载与解密媒体（wechat/、douyin/、bilibili/、xiaohongshu/）
```

## 新建与管理机器人

推荐使用统一 CLI `clawbot` 创建与配置新实例：

```bash
# 1. 新建机器人（自动分配端口、生成随机本地接口密钥并复制模板文件）
clawbot bot add work-bot --role user --default-brain agy --allow-brains agy,codex

# 2. 同步共享 CLI 登录凭证软链接
clawbot auth sync --bot work-bot

# 3. 扫码绑定微信
clawbot login work-bot

# 4. 启动服务（PM2 模式用 clawbot start；生产 Linux 推荐部署 systemd 沙箱）
clawbot start work-bot
# 或：sudo bash deploy/sandbox/install_sandbox.sh --apply
```
