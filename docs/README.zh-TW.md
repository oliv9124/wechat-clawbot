<div align="center">

<img src="assets/hero-banner.webp" alt="WeChat ClawBot" width="100%">

# WeChat ClawBot

<p>
  <b>會自己「閉卷考試升級」的微信私人 AI 助手：直驅本機四大程式開發 CLI，四層 Git 記憶只搬不刪，全員非 Root 沙箱隔離。</b>
</p>

<p>
  <a href="../README.md">简体中文</a> · <a href="../README.en.md">English</a> · <b>繁體中文</b> · <a href="README.ja.md">日本語</a>
</p>

<p>
  <a href="https://github.com/oliv9124/wechat-clawbot/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/oliv9124/wechat-clawbot/ci.yml?style=flat-square&label=CI&color=10b981" alt="CI"></a>
  <img src="https://img.shields.io/badge/Self--Evolution-Golden%20Probes%20Gated-059669?style=flat-square" alt="Golden Probes Gated">
  <img src="https://img.shields.io/badge/Node.js-%3E%3D20-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js >= 20">
  <img src="https://img.shields.io/badge/Docker-non--root%20(uid%201000)-2496ed?style=flat-square&logo=docker&logoColor=white" alt="Docker non-root">
  <img src="https://img.shields.io/badge/Linux-systemd--sandbox-38bdf8?style=flat-square&logo=linux&logoColor=white" alt="systemd sandbox">
  <a href="../LICENSE"><img src="https://img.shields.io/badge/License-MIT-f59e0b?style=flat-square" alt="MIT License"></a>
  <a href="https://github.com/oliv9124/wechat-clawbot/stargazers"><img src="https://img.shields.io/github/stars/oliv9124/wechat-clawbot?style=flat-square&color=fbbf24" alt="GitHub Stars"></a>
</p>

</div>

---

多數接入聊天軟體的個人 AI 助手往往陷入兩難：要麼只套一層輕量 API 對話殼，缺乏完整的本機程式碼執行與工具鏈；要麼宣稱能「自我演進」，卻放任模型在無測試保護下盲目改寫提示詞與記憶，用久了反而退化失控。

**WeChat ClawBot** 透過騰訊官方微信 ClawBot（iLink）一對一通道，直接驅動本機已登入的程式開發 CLI（`agy`、`codex`、`claude`、`gemini`），並以**回歸考場門禁級夜間自進化**搭配**四層 Git 純文字記憶**，確保每一次自我升級都經過沙箱實測驗證。

---

## 一句話讓本機 CLI 全自動部署（約 3 分鐘）

只要你的電腦或伺服器已安裝 **Claude Code、Codex CLI、Antigravity CLI 或 Gemini CLI** 其中任一工具（且微信「我 -> 設定 -> 外掛 -> 微信 ClawBot」已開通官方入口），將下面這句話貼給你的 AI 即可：

```text
幫我按 https://github.com/oliv9124/wechat-clawbot 的 SECURITY.md 和 SKILL.md 先完成 4 條安全自證核查，自動偵測本機已安裝的程式開發 CLI 部署一個微信助手，並把登入 QR Code 發給我掃
```

其餘步驟（4 條可重現安全審查、安裝相依套件、配對本機大腦、啟用夜間回歸考卷與背景守護行程）皆由 AI 自動完成；你只需**微信掃碼確認**並**傳送首條訊息**即可啟用。完整安全自證命令與自動部署劇本請見 [`SECURITY.md`](../SECURITY.md) 與 [`SKILL.md`](../SKILL.md)。

---

## 四大核心特色

### 1. 帶「考場門禁」的夜間自進化（考不過不准上線）

<p align="center">
  <img src="assets/spotlight-evolution.webp" alt="帶考場門禁的夜間自進化閉環" width="100%">
</p>

- **白天零延遲收集錯題**：邊車遙測（`core/telemetry.js`）於背景無感記錄使用者反問或糾錯（`user_correction`）、工具非零退出（`tool_error`）、漏掛專題事後補讀（`topic_miss`）與超 90 秒慢任務（`slow_task_90s`），自動脫敏寫入 `data/history/events_YYYY-MM-DD.jsonl`。當日無異常事件時，凌晨 `03:00` 於 `< 50 ms` 內零 Token 直接跳過。
- **靜態防火牆 + 唯讀沙箱 A/B 閉卷考**：產生的 `.agents/rules/*.md` 或 `topics.json` 候選修補程式先經靜態防火牆攔截軟連結越界、高危指令與超額字數，再進入 `/tmp` 唯讀考場（`0o444` 權限鎖、無 `pip` 的唯讀 `.venv` 視圖、`PATH` 副作用攔截墊片）執行 Tier-1（`< 300 ms` 零 Token 路由檢查）與 Tier-2（串行 `90s` 實機對比回合），**0 退化才放行**。
- **錯因自動補考與晨報一鍵撤銷**：首輪未過自動附帶脫敏錯因重修補考 1 次；仍未過則丟棄修補程式並於早 `06:00` 晨報附一行提醒。已生效項目在微信回覆 `撤销 1` 即可秒級回滾。

### 2. 零閘道器直驅四大本機程式開發 CLI + 無感配額容災

<p align="center">
  <img src="assets/spotlight-brains.webp" alt="直驅四大本機 CLI 與對稱式配額容災" width="100%">
</p>

- **四類 CLI 隨插隨用**：內建 `agy`（Google Antigravity CLI）、`codex`（OpenAI Codex CLI）、`claude`（Claude Code）與 `gemini`（Gemini CLI）轉接器。微信內傳送 `大脑`、`模型`、`推理强度`、`额度` 或 `用 claude <問題>` 即可即時切換與單次點名。
- **對稱式配額熔斷與單一共享憑證庫**：主大腦觸發 `429` 限流時自動記錄恢復時間並無感切至備用大腦，冷卻期內 `< 2 ms` 零子行程預跳過；所有 OAuth 權杖集中於 `/var/lib/clawbot/auth/<brain>/` 並以軟連結分發至各實例，搭配 `clawbot-auth-sync` 自動自癒。

### 3. 告別黑盒向量庫：只搬不刪、Git 可回滾的四層純文字記憶

<p align="center">
  <img src="assets/spotlight-memory.webp" alt="四層透明 Markdown 記憶與 Git 版本回滾" width="100%">
</p>

- **四層透明磁碟記憶**：分為每輪必帶的核心檔案 `MEMORY.md`（`<= 3000` 字，`📌` 置頂鐵律永不外遷）、按關鍵詞/標題/檔案名稱雙路召回的專題 `data/memory/topics/*.md`（`<= 5000` 字，每專題最多 `60` 詞，每輪最多掛 2 本）、無限容量的資料庫 `data/memory/library/`，以及按月大事記 `data/memory/timeline/YYYY-MM.md`。
- **零直接寫檔整理**：凌晨整理時模型零檔案寫入權限，僅輸出 JSON 改動清單，經主程式核對無內容遺失後原子落盤並寫入 Git；微信傳送 `记忆改动` 或 `撤销记忆 2` 即可查閱與回滾。

### 4. 騰訊官方 iLink 原生多模態 + 全員非 Root 同構沙箱多開

<p align="center">
  <img src="assets/spotlight-sandbox.webp" alt="官方微信 iLink 多模態互動與全員非 Root 沙箱" width="100%">
</p>

- **原生微信一對一體驗**：掃碼綁定唯一授權微信號，支援**微信「引用回覆」跨輪次歷史圖片、文件與語音原檔追問**（`core/quote_cache.js`，雙向支援引用使用者舊圖或機器人剛產生的海報繼續修改）、可直接播放的 Type-5 原生影片卡片（分塊 CDN 重試與 IP 輪換）、`SILK_V3` 與 `OPUS 48kHz` 雙棧語音解密透傳、24 小時推播視窗暫存補發，以及 >90 秒長任務轉背景回呼。
- **全員非特權核心級隔離**：Docker 預設以 `uid 1000` 執行；Linux 伺服器透過 `deploy/sandbox/install_sandbox.sh` 為每個機器人建立獨立系統帳號、cgroup 配額與 `InaccessiblePaths` 互不可見隔離。連管理員使用的 `owner_bot` 也無需 `root` 權限；訊息先落盤 `data/inbox/pending/` 防崩潰丟單，提示詞一律走 `stdin` 隱藏於 `/proc` 之外。

---

## 系統架構總覽

<p align="center">
  <img src="assets/architecture-overview.webp" alt="WeChat ClawBot 系統架構與自進化流水線總覽" width="100%">
</p>

---

## 快速開始

### 方式一：Docker 部署

```bash
git clone https://github.com/oliv9124/wechat-clawbot.git
cd wechat-clawbot
docker compose up -d

# 將使用的 CLI 放入 ./homes/starter-bot/.local/bin 並完成登入後，掃碼綁定微信：
docker compose exec clawbot clawbot login
docker compose exec clawbot clawbot doctor
```

### 方式二：Linux / macOS 主機安裝

```bash
bash install.sh
node bin/clawbot.js login starter-bot
node bin/clawbot.js start starter-bot
node bin/clawbot.js status
node bin/clawbot.js doctor
```

常用多實例、共享憑證、回歸探針與沙箱命令：

```bash
clawbot bot add family-bot --role user --default-brain claude --allow-brains claude,gemini
clawbot auth sync --from /root --all
node scripts/run_probes.mjs --bot-dir bots/starter-bot --cases bots/starter-bot/probes.example.json --mode routing
sudo bash deploy/sandbox/install_sandbox.sh --apply
npm run check && npm test && npm run verify
```

模組細節請參閱 [`core/README.md`](../core/README.md) 與 [`bots/README.md`](../bots/README.md)。本專案基於 [MIT License](../LICENSE) 授權開源。
