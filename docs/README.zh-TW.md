<div align="center">

<img src="assets/hero-banner.webp" alt="WeChat ClawBot" width="100%">

# WeChat ClawBot

<p>
  <b>透過騰訊官方微信 ClawBot (iLink) 通道，將本機程式開發智慧體 CLI 接入一對一微信私聊的自託管多實例執行環境。</b>
</p>

<p>
  <a href="../README.md">简体中文</a> · <a href="../README.en.md">English</a> · <b>繁體中文</b> · <a href="README.ja.md">日本語</a>
</p>

<p>
  <a href="https://github.com/oliv9124/wechat-clawbot/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/oliv9124/wechat-clawbot/ci.yml?style=flat-square&label=CI&color=10b981" alt="CI"></a>
  <img src="https://img.shields.io/badge/Node.js-%3E%3D20-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js >= 20">
  <img src="https://img.shields.io/badge/Docker-non--root%20(uid%201000)-2496ed?style=flat-square&logo=docker&logoColor=white" alt="Docker non-root">
  <img src="https://img.shields.io/badge/Linux-systemd--sandbox-38bdf8?style=flat-square&logo=linux&logoColor=white" alt="systemd sandbox">
  <a href="../LICENSE"><img src="https://img.shields.io/badge/License-MIT-f59e0b?style=flat-square" alt="MIT License"></a>
  <a href="https://github.com/oliv9124/wechat-clawbot/stargazers"><img src="https://img.shields.io/github/stars/oliv9124/wechat-clawbot?style=flat-square&color=fbbf24" alt="GitHub Stars"></a>
</p>

</div>

---

WeChat ClawBot 將本機已安裝並登入的智慧體 CLI（`agy`、`codex`、`claude`、`gemini`）直連至微信一對一私聊。系統不自建模型閘道器，也不依賴外部資料庫，直接重用本機 CLI 的工具呼叫、網路檢索、程式碼執行、技能與訂閱配額。

單台主機可並行運作多個實體隔離的機器人實例。每個實例的微信綁定、人設、四層 Markdown 記憶、行為規則、回歸探針考題與排程任務皆獨立存放於 `bots/<name>/` 下，支援 Docker 非特權容器或 Linux `systemd` 使用者級沙箱託管。

<p align="center">
  <img src="assets/feature-showcase.webp" alt="WeChat ClawBot 微信對話體驗、多 CLI 大腦切換與沙箱隔離概覽" width="100%">
</p>

## 系統架構

<p align="center">
  <img src="assets/architecture-overview.webp" alt="WeChat ClawBot 系統架構與夜間自進化流水線" width="100%">
</p>

每個機器人由三個輕量 Node.js 行程協同運作，透過本機磁碟佇列與 `127.0.0.1` 鑑權介面通訊：

1. **訊息收發行程 (`core/wechat_forwarder.js`)**：長輪詢同步騰訊 iLink 訊息，自動解密下載語音（相容 `SILK_V3` 與 `OPUS 48kHz`）、圖片與檔案附件，先寫入持久化收件匣 `data/inbox/pending/` 再觸發投遞，行程重啟後自動續跑未完成訊息。
2. **對話編排行程 (`core/routine_server.js`)**：負責連續突發訊息合併、四層記憶與規則注入、跨大腦工作階段管理與自動容災切換。超過 90 秒的長任務自動轉入背景回呼並支援旁路並行問答；所有提示詞皆透過標準輸入（`stdin`）傳遞，避免在 `/proc` 行程參數中暴露對話與記憶內容。
3. **定時排程行程 (`core/scheduler.js`)**：10 秒熱重載 `tasks.js` 與 `data/reminders.json`，追蹤微信 24 小時主動推播視窗（關閉期間自動暫存待發提醒，下次收到使用者訊息立即補發），並於每日凌晨 `03:00` 執行睡眠記憶整理與回歸探針門禁自進化。

### 核心工程特性

- **原生微信多模態收發**：掃碼綁定單一授權微信號，非授權帳號訊息直接丟棄。支援語音轉文字與原音訊路徑透傳、影像辨識、文件收發，以及可直接播放的微信原生影片卡片（Type 5，內建串流分塊 CDN 上傳、IP 輪換重試與低速熔斷）。
- **四類 CLI 大腦與配額容災**：內建 `agy`（Google Antigravity CLI）、`codex`（OpenAI Codex CLI）、`claude`（Claude Code）與 `gemini`（Gemini CLI）轉接器。主大腦觸發 `429` 或配額耗盡時，熔斷器自動記錄恢復時間並切換至備用大腦處理，冷卻期內零子行程開銷預跳過，配額重置後自動切回。
- **單一共享憑證庫**：CLI 登入權杖統一存放於 `/var/lib/clawbot/auth/<brain>/`（Docker 下掛載 `./shared-auth`），由 `clawbot auth sync` 以軟連結分發至各機器人家目錄，搭配 `clawbot-auth-sync` 自癒同步，避免 OAuth 權杖刷新覆寫軟連結造成多實例憑證不一致。
- **全非特權同構沙箱**：所有聊天機器人（含管理員綁定的 `owner_bot`）皆可運作於獨立非 root Linux 帳號與 `systemd` 沙箱中，跨實例記憶版本快照、提案審批與健康告警透過 `clawbot-manager` 非同步檔案佇列受控完成。
- **回歸探針門禁夜間自進化**：每晚依據白天記錄的異常遙測（使用者糾錯、工具非零退出、漏掛專題、慢任務）產生規則與專題詞表候選修補程式，必須通過雙層對比探針考試（0 Token 路由斷言 + 唯讀臨時沙箱實機回合測試）方可寫入磁碟。

---

## 快速開始（方式一：Docker 部署）

Docker 映像檔內建 Node.js 22、`git`、`ffmpeg` 與 `python3`，預設以非 root 帳號 `clawbot`（`uid 1000`）執行守護腳本 `scripts/docker-entrypoint.sh`。

### 1. 啟動容器

```bash
git clone https://github.com/oliv9124/wechat-clawbot.git
cd wechat-clawbot
docker compose up -d
```

### 2. 掛載或安裝至少一個智慧體 CLI

將使用的 CLI（`agy`、`codex`、`claude` 或 `gemini`）放入主機 `./homes/starter-bot/.local/bin`（對應容器內 `/home/clawbot/.local/bin`），在容器內完成 CLI 登入或從 `./shared-auth` 同步憑證。若預設使用 `claude`、`codex` 或 `gemini`：

```bash
docker compose exec clawbot clawbot bot brains starter-bot --set claude --default claude
```

### 3. 掃碼綁定微信並自檢

```bash
docker compose exec clawbot clawbot login
docker compose exec clawbot clawbot doctor
```

用手機微信掃描終端機 QR Code 確認綁定，並在微信對話框傳送任意首則訊息開啟 24 小時主動推播視窗。容器偵測到 `bot_token` 後會在 5 秒內自動啟動 `wechat_forwarder.js`。

---

## 快速開始（方式二：Linux / macOS 主機安裝）

1. 安裝 Node.js 20 以上（建議 Node.js 22）、`npm`、`git`，並登入至少一個支援的 CLI（`agy`、`codex`、`claude` 或 `gemini`）；影音技能建議一併安裝 Python 3.10+ 與 `ffmpeg`。
2. 初始化相依套件與 `bots/starter-bot`：

```bash
bash install.sh
```

3. 掃碼登入並啟動 PM2 行程：

```bash
node bin/clawbot.js login starter-bot
node bin/clawbot.js start starter-bot
node bin/clawbot.js status
node bin/clawbot.js doctor
```

---

## 多 CLI 大腦與微信內控制指令

透過 `clawbot bot brains` 可針對個別機器人獨立設定 `default_brain` 與 `allowed_brains`，與 `admin` / `user` 角色完全解耦：

```bash
clawbot bot add family-bot --role user --default-brain claude --allow-brains claude,gemini
clawbot bot brains starter-bot --enable codex,claude,gemini
clawbot auth sync --from /root --all
```

在微信對話框中可直接傳送以下內建控制口令（由程式直接處理，不消耗模型 Token）：

| 微信指令 | 功能說明 |
| :--- | :--- |
| `大脑` | 顯示已啟用的大腦與配額狀態選單，5 分鐘內回覆編號切換 |
| `模型` / `GPT 模型` / `claude 模型` / `gemini 模型` | 列出對應大腦的可用模型編號選單 |
| `推理强度` / `claude 推理强度` | 切換 `codex` 或 `claude` 的推理深度檔位 |
| `额度` | 查詢目前已啟用各大腦的剩餘配額與重置時間 |
| `用 GPT <問題>` / `用 claude <問題>` / `用 gemini <問題>` | 單次指定副大腦回答本則訊息，不改變後續預設大腦 |
| `切到 GPT` / `切回默认` | 切換後續對話大腦或立即恢復預設設定 |
| `记忆改动` / `撤销记忆 2` | 查看近期 Git 記憶與規則變更，或按編號回滾單條改動 |
| `提案` / `批准提案 1` / `驳回提案 1` | 查看、套用或歸檔夜間自進化產生的技能與共享層提案 |
| `清除记忆` | 立即開啟全新對話上下文（磁碟上的長期 Markdown 記憶完整保留） |

---

## 四層 Markdown 記憶與夜間自進化

1. **四層透明磁碟記憶**：分為每輪必帶的核心檔案 `MEMORY.md`（上限 `3000` 字，`📌` 置頂項永不搬移）、按關鍵詞/標題/檔案名稱召回的專題 `data/memory/topics/*.md`（單本上限 `5000` 字，每輪最多掛載 2 本，單專題最多 `60` 個關鍵詞）、按需讀取的無限容量資料庫 `data/memory/library/`，以及按月大事記 `data/memory/timeline/YYYY-MM.md`。
2. **雙層對比探針門禁 (`core/evolution.js` + `core/probe_runner.js`)**：當日無異常事件時 `< 50 ms` 零 Token 跳過；有異常時產生的 `.agents/rules/*.md` 或 `topics.json` 候選更新必須先通過靜態防火牆，再於 `/tmp` 唯讀沙箱通過 Tier-1（`< 300 ms` 零 Token 路由與提示詞斷言）與 Tier-2（串行 `90s` 實機回合測試）。首輪未過自動附帶錯因補考 1 次，仍未過則丟棄修補程式並於早 `06:00` 簡報附一行提醒。

手動執行回歸探針與本地全套驗證：

```bash
node scripts/run_probes.mjs --bot-dir bots/starter-bot --cases bots/starter-bot/probes.example.json --mode routing
npm run check && npm test && npm run verify
```

模組細節請參閱 [`core/README.md`](../core/README.md) 與 [`bots/README.md`](../bots/README.md)。本專案採用 [MIT License](../LICENSE) 授權開源。
