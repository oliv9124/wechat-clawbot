<div align="center">

<img src="assets/hero-banner.webp" alt="WeChat ClawBot" width="100%">

# WeChat ClawBot

<p>
  <b>自ら「回帰テストに合格して進化する」WeChat パーソナル AI：ローカルの 4 大コーディング CLI を直結し、4 層 Git 管理 Markdown メモリと非 root サンドボックスを備えたセルフホスト基盤。</b>
</p>

<p>
  <a href="../README.md">简体中文</a> · <a href="../README.en.md">English</a> · <a href="README.zh-TW.md">繁體中文</a> · <b>日本語</b>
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

チャット連携型の個人 AI アシスタントの多くは、単なる API ラッパーでローカル開発ツールを持たないか、「自己進化」と称して無検証のままプロンプトを書き換え続け、徐々に品質が劣化するかのどちらかに陥りがちです。

**WeChat ClawBot** は Tencent 公式の 1 対 1 WeChat ClawBot（iLink）チャネルとローカルの認証済みコーディング CLI（`agy`、`codex`、`claude`、`gemini`）を直結し、**回帰テストゲート付きの夜間自己進化**と **Git 管理された 4 層 Markdown メモリ**によって、日々の失敗を安全に自己修復します。

---

## 1 行プロンプトで AI に自動デプロイさせる（約 3 分）

お使いのマシンや VPS に **Claude Code、Codex CLI、Antigravity CLI、Gemini CLI** のいずれかが導入済みであれば（WeChat アプリの「我 -> 设置 -> 插件 -> 微信 ClawBot」が有効な状態で）、次の 1 文をそのままコーディングエージェントに送るだけでセットアップが完了します。

```text
https://github.com/oliv9124/wechat-clawbot の SECURITY.md と SKILL.md に従って 4 つの再現可能なセキュリティ検査を実行し、インストール済みのローカル CLI を自動検出して WeChat アシスタントをデプロイし、ログイン用 QR コードを表示してください。
```

セキュリティ検査、依存パッケージの導入、ローカル CLI の自動設定、夜間プローブ試験の有効化、バックグラウンド起動まで AI が自動実行します。ユーザーが行う操作は **QR コードのスキャン**と **最初のメッセージ送信**の 2 つだけです（再現可能な検査コマンドと手順の詳細は [`SECURITY.md`](../SECURITY.md) と [`SKILL.md`](../SKILL.md) を参照）。

---

## 4 つのコア特徴

### 1. 回帰テストゲート付きの夜間自己進化（試験に合格したパッチのみ適用）

<p align="center">
  <img src="assets/spotlight-evolution.webp" alt="回帰テストゲート付き夜間自己進化ループ" width="100%">
</p>

- **日中の摩擦をゼロ遅延で記録**：テレメトリサイドカー（`core/telemetry.js`）がユーザーの指摘（`user_correction`）、ツール異常終了（`tool_error`）、トピック未プリロード（`topic_miss`）、90 秒超の遅延（`slow_task_90s`）を自動マスキングして `data/history/events_YYYY-MM-DD.jsonl` に保存します。異常ゼロの日は深夜 `03:00` に `50 ms` 未満・`0` トークンで即スキップします。
- **静的ファイアウォール + 読み取り専用 `/tmp` A/B 試験**：生成された `.agents/rules/*.md` や `topics.json` の更新案は、シンボリックリンク脱出や危険コマンドを遮断する静的検査を通過した後、`0o444` 読み取り専用サンドボックス上で Tier-1（`300 ms` 未満・`0` トークンのルーティング検証）と Tier-2（直列 `90s` の実機ターン A/B 比較）を受け、**退化ゼロ（0 Regressions）**の場合のみ適用されます。
- **失敗原因付き自動追試とワンタップ巻き戻し**：初回不合格時は失敗診断を添えて 1 回だけ自動修正・再試験し、それでも通らないパッチは破棄して朝 `06:00` のダイジェストで 1 行通知します。適用済みの変更も WeChat で `撤销 1` と返信するだけで即座にロールバックできます。

### 2. 4 大ローカルコーディング CLI 直結と自動クォータ退避

<p align="center">
  <img src="assets/spotlight-brains.webp" alt="4大コーディングCLI直結とクォータ遮断機" width="100%">
</p>

- **4 種の CLI アダプタ内蔵**：`agy`（Google Antigravity CLI）、`codex`（OpenAI Codex CLI）、`claude`（Claude Code）、`gemini`（Gemini CLI）をそのまま駆動。WeChat トーク内から `大脑`、`模型`、`推理强度`、`额度`、または `用 claude <質問>` で即座に切り替えられます。
- **対称型クォータ遮断機と単一共有認証ストア**：プライマリ CLI が `429` 上限に達するとリセット時刻を記録し、クールダウン中は `< 2 ms`・子プロセス起動ゼロで予備 CLI へ自動フェイルオーバーします。OAuth トークンは `/var/lib/clawbot/auth/<brain>/` に一元化され、シンボリックリンクと `clawbot-auth-sync` で全ボット間に安全共有されます。

### 3. ブラックボックス DB 不要：移管のみで削除しない 4 層 Git メモリ

<p align="center">
  <img src="assets/spotlight-memory.webp" alt="4層Git管理Markdownメモリ" width="100%">
</p>

- **監査可能な 4 層 Markdown**：毎ターン読み込む `MEMORY.md`（上限 `3,000` 文字、`📌` ピン留め保護）、キーワード・見出し・ファイル名で最大 2 冊マウントする `data/memory/topics/*.md`（各 `5,000` 文字・最大 `60` キーワード）、無制限の `data/memory/library/`、月次年表 `data/memory/timeline/YYYY-MM.md` で構成されます。
- **LLM 直接書き込みゼロの深夜整理**：`03:00` の整理では LLM は JSON 変更リストのみを出力し、ホスト側が欠落ゼロ・ピン留め保持を検証してから Git にコミットします。WeChat から `记忆改动` や `撤销记忆 2` でいつでも差分確認・復元が可能です。

### 4. Tencent 公式 iLink マルチモーダルと完全非 root サンドボックス

<p align="center">
  <img src="assets/spotlight-sandbox.webp" alt="公式WeChat iLinkマルチモーダルと非rootサンドボックス" width="100%">
</p>

- **ネイティブ WeChat 対話体験**：QR スキャンで単一オーナーのみを認証。**WeChat「引用返信」による過去画像・文書・音声ファイルの自動再アタッチ**（`core/quote_cache.js`、ユーザーが以前送った画像やボットが生成したポスターを引用して追加指示が可能）、再生可能な Type-5 ネイティブ動画カード（チャンク CDN 再試行・IP ローテーション）、`SILK_V3` / `OPUS 48kHz` 音声復号パス引き渡し、24 時間送信ウィンドウ閉鎖時の保留・自動再送、90 秒超タスクのバックグラウンド移行を備えます。
- **管理者ボットを含む完全非 root 隔離**：Docker（`uid 1000`）または Linux `systemd` のボット別ユーザー・cgroup スライス・`InaccessiblePaths` により、1 台の VPS で家族や用途別のボットを安全に同居させられます。受信メッセージは `data/inbox/pending/` に永続化され、プロンプトはすべて `stdin` 経由で `/proc` から秘匿されます。

---

## システムアーキテクチャ全体像

<p align="center">
  <img src="assets/architecture-overview.webp" alt="WeChat ClawBot システムアーキテクチャと自己進化パイプライン" width="100%">
</p>

---

## クイックスタート

### 方法 1：Docker デプロイ

```bash
git clone https://github.com/oliv9124/wechat-clawbot.git
cd wechat-clawbot
docker compose up -d

# 利用する CLI を ./homes/starter-bot/.local/bin に配置して認証後、WeChat QR ログインを実行：
docker compose exec clawbot clawbot login
docker compose exec clawbot clawbot doctor
```

### 方法 2：Linux / macOS ホスト直接実行

```bash
bash install.sh
node bin/clawbot.js login starter-bot
node bin/clawbot.js start starter-bot
node bin/clawbot.js status
node bin/clawbot.js doctor
```

マルチボット管理・認証同期・プローブ試験・サンドボックス導入コマンド：

```bash
clawbot bot add family-bot --role user --default-brain claude --allow-brains claude,gemini
clawbot auth sync --from /root --all
node scripts/run_probes.mjs --bot-dir bots/starter-bot --cases bots/starter-bot/probes.example.json --mode routing
sudo bash deploy/sandbox/install_sandbox.sh --apply
npm run check && npm test && npm run verify
```

内部モジュールの詳細は [`core/README.md`](../core/README.md) および [`bots/README.md`](../bots/README.md) を参照してください。本プロジェクトは [MIT License](../LICENSE) の下で公開されています。
