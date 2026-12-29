<div align="center">

<img src="assets/hero-banner.webp" alt="WeChat ClawBot" width="100%">

# WeChat ClawBot

<p>
  <b>Tencent 公式 WeChat ClawBot (iLink) チャネル経由で、ローカルのコーディング CLI エージェントを 1 対 1 の WeChat チャットへ直結するセルフホスト型マルチインスタンスランタイム。</b>
</p>

<p>
  <a href="../README.md">简体中文</a> · <a href="../README.en.md">English</a> · <a href="README.zh-TW.md">繁體中文</a> · <b>日本語</b>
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

WeChat ClawBot は、ローカル環境にインストール・認証済みのコーディング CLI エージェント（`agy`、`codex`、`claude`、`gemini`）を Tencent 公式の WeChat ClawBot iLink チャネルへ接続します。独自の中継 API ゲートウェイや外部データベースを必要とせず、各 CLI が持つツール実行、Web 検索、ファイル操作、スキル、およびサブスクリプション枠をそのまま利用します。

1 台のホスト上で完全に分離された複数のボットを同時稼働できます。各ボットは WeChat 認証、ペルソナ、4 層 Markdown メモリ、行動ルール、回帰プローブ、定期タスクを `bots/<name>/` 配下に保持し、非 root Docker コンテナまたは Linux `systemd` ユーザーサンドボックス内で動作します。

<p align="center">
  <img src="assets/feature-showcase.webp" alt="WeChat ClawBot チャット体験、マルチ CLI フェイルオーバー、サンドボックス分離" width="100%">
</p>

## システムアーキテクチャ

<p align="center">
  <img src="assets/architecture-overview.webp" alt="WeChat ClawBot システムアーキテクチャと夜間自己進化パイプライン" width="100%">
</p>

各ボットインスタンスは、ディスク上の永続キューと `127.0.0.1` の認証付き Webhook で連携する 3 つの Node.js プロセスで構成されます。

1. **メッセージ受信プロセス (`core/wechat_forwarder.js`)**：Tencent iLink をロングポーリングで同期し、音声（`SILK_V3` および `OPUS 48kHz` 対応）、画像、ドキュメントを復号・保存します。処理前に `data/inbox/pending/` へ書き出すため、再起動時もメッセージは失われません。
2. **対話オーケストレータ (`core/routine_server.js`)**：連続メッセージの結合、4 層メモリと `.agents/rules/*.md` の注入、ステートフル CLI セッション管理、レート制限時の自動フェイルオーバーを担います。90 秒を超える処理はバックグラウンドへ移行し、並行チャットをブロックしません。プロンプトはすべて `stdin` 経由で渡されるため、`/proc` の引数に会話内容は露出しません。
3. **スケジューラ (`core/scheduler.js`)**：`tasks.js` と `data/reminders.json` を 10 秒以内にホットリロードし、WeChat の 24 時間プッシュ送信ウィンドウを追跡します（ウィンドウ閉鎖中は通知を保留し、次回の受信時に即座に再送します）。毎日 `03:00` にメモリ整理とプローブ検証付きの自己進化を実行します。

### 主な技術的特徴

- **WeChat ネイティブのマルチモーダル入出力**：QR コードをスキャンした単一の WeChat アカウントのみを許可し、第三者のメッセージは破棄します。音声文字起こしと復号音声パスの引き渡し、画像認識、ファイル送受信、チャンク再試行と IP ローテーションを備えた再生可能な Type-5 ネイティブ動画カードに対応します。
- **4 種の CLI ブレインとクォータ遮断機**：`agy`（Google Antigravity CLI）、`codex`（OpenAI Codex CLI）、`claude`（Claude Code）、`gemini`（Gemini CLI）を標準サポートします。プライマリ CLI が `429` や上限に達するとリセット時刻を記録し、クールダウン中は子プロセス起動をゼロに抑えて予備ブレインへ自動退避します。
- **単一ソースの共有認証ストア**：OAuth トークンを `/var/lib/clawbot/auth/<brain>/`（Docker では `./shared-auth`）に一元化し、`clawbot auth sync` と `clawbot-auth-sync` で各ボットのホームへシンボリックリンク配布します。トークン更新時のリンク上書きによる認証ドリフトを防ぎます。
- **完全非 root の同構サンドボックス**：管理者用の `owner_bot` を含む全チャットボットを非特権ユーザーで隔離実行でき、Git メモリスナップショットや提案承認は `clawbot-manager` の非同期ファイルキュー経由で安全に処理されます。
- **Golden Probes ゲート付き夜間自己進化**：日中のテレメトリ異常（ユーザー指摘、ツール異常終了、トピック未ロード、90 秒超の遅延）からルールやキーワード更新案を生成し、2 段階の対照プローブ試験を無劣化で通過したパッチのみを自動適用します。

---

## クイックスタート（方法 1：Docker デプロイ）

Docker イメージには Node.js 22、`git`、`ffmpeg`、`python3` が同梱されており、非 root ユーザー `clawbot`（`uid 1000`）で `scripts/docker-entrypoint.sh` を起動します。

### 1. コンテナの起動

```bash
git clone https://github.com/oliv9124/wechat-clawbot.git
cd wechat-clawbot
docker compose up -d
```

### 2. CLI エージェントの配置と認証

利用する CLI（`agy`、`codex`、`claude`、`gemini` のいずれか 1 つ以上）をホスト側の `./homes/starter-bot/.local/bin`（コンテナ内 `/home/clawbot/.local/bin`）に配置し、ログインまたは `./shared-auth` からの同期を行います。`claude` 等をデフォルトブレインにする場合：

```bash
docker compose exec clawbot clawbot bot brains starter-bot --set claude --default claude
```

### 3. WeChat QR ログインとヘルスチェック

```bash
docker compose exec clawbot clawbot login
docker compose exec clawbot clawbot doctor
```

ターミナルに表示される QR コードを WeChat で読み取り、チャット画面から最初のメッセージを 1 通送信して 24 時間送信ウィンドウを有効化します。`bot_token` 検出後 5 秒以内に `wechat_forwarder.js` が自動起動します。

---

## クイックスタート（方法 2：Linux / macOS ホスト直接実行）

1. Node.js 20 以上（Node.js 22 推奨）、`npm`、`git`、および 1 つ以上の対応 CLI を準備します（動画スキルを使う場合は Python 3.10+ と `ffmpeg` も導入）。
2. 依存パッケージと `bots/starter-bot` を初期化します：

```bash
bash install.sh
```

3. WeChat にログインして PM2 プロセスを起動します：

```bash
node bin/clawbot.js login starter-bot
node bin/clawbot.js start starter-bot
node bin/clawbot.js status
node bin/clawbot.js doctor
```

---

## マルチ CLI ブレインと WeChat チャット内コマンド

ボットごとに利用できる CLI は保護された `bots/<name>/config.json` で独立制御され、`admin` / `user` ロールとは分離されています。

```bash
clawbot bot add family-bot --role user --default-brain claude --allow-brains claude,gemini
clawbot bot brains starter-bot --enable codex,claude,gemini
clawbot auth sync --from /root --all
```

WeChat のトーク画面から以下のコマンドを送信すると、LLM トークンを消費せずランタイムが直接応答します：

| WeChat コマンド | 動作内容 |
| :--- | :--- |
| `大脑` (`/brain`) | 有効なブレインとクォータ状態を表示（5 分以内に番号返信で切替） |
| `模型` / `GPT 模型` / `claude 模型` / `gemini 模型` | 対象ブレインのモデル選択メニューを表示 |
| `推理强度` / `claude 推理强度` | `codex` または `claude` の推論強度レベルを変更 |
| `额度` | 有効な各ブレインの残りクォータとリセット時刻を照会 |
| `用 GPT <質問>` / `用 claude <質問>` / `用 gemini <質問>` | この 1 回だけ指定した予備ブレインで回答（デフォルト設定は維持） |
| `切到 GPT` / `切回默认` | 以降の対話ブレインを切替、またはデフォルト設定へ即時復帰 |
| `记忆改动` / `撤销记忆 2` | Git 管理された最近のメモリ・ルール差分を確認、または番号指定でロールバック |
| `提案` / `批准提案 1` / `驳回提案 1` | 夜間に生成された L2 スキル・共有レイヤー改善提案の一覧・承認・却下 |
| `清除记忆` | ディスク上の長期 Markdown メモリを保持したまま対話セッションのみを新規作成 |

---

## 4 層 Markdown メモリと夜間自己進化

1. **監査可能な 4 層ディスクメモリ**：毎ターン読み込むコアプロファイル `MEMORY.md`（上限 `3,000` 文字、`📌` ピン留め行は保護）、キーワード・見出し・ファイル名で最大 2 冊自動マウントされるトピック `data/memory/topics/*.md`（各 `5,000` 文字・最大 `60` キーワード）、オンデマンド参照用の無制限ライブラリ `data/memory/library/`、月次タイムライン `data/memory/timeline/YYYY-MM.md` で構成されます。上限超過分は削除せずライブラリへ自動移管し、全変更を Git に記録します。
2. **対照 Golden Probes ゲート (`core/evolution.js` + `core/probe_runner.js`)**：異常イベントがゼロの日は `50 ms` 未満・`0` トークンでスキップします。候補パッチは静的ファイアウォール通過後、`/tmp` 読み取り専用サンドボックス上で Tier-1（`300 ms` 未満・`0` トークンのルーティング検証）と Tier-2（直列・タイムアウト `90s` の実機ターン検証）を受けます。初回失敗時は失敗診断を添えて 1 回だけ自動再試験し、それでも通らないパッチは破棄して朝 `06:00` のダイジェストで 1 行通知します。

ローカルでのプローブ検証および全テストの実行：

```bash
node scripts/run_probes.mjs --bot-dir bots/starter-bot --cases bots/starter-bot/probes.example.json --mode routing
npm run check && npm test && npm run verify
```

内部モジュールの詳細は [`core/README.md`](../core/README.md) および [`bots/README.md`](../bots/README.md) を参照してください。本プロジェクトは [MIT License](../LICENSE) の下で公開されています。
