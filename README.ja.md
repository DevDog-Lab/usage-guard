# Usage Guard

> **AI エージェントを「いつ・どれだけ」稼働させるかを、決定論的に制御する。**

AI や LLM の自己判断に頼らず、利用枠（Usage）と曜日・時間帯ルールによって [Orca](https://github.com/stablyai/orca) のエージェント実行を安全に停止・再開する独立プラグインです。

[English README is available here (README.md)](./README.md)

---

## 1. 概要と開発背景

Usage Guard は、macOS 上で運用していた既存 Skill `orca-usage-guard` の実運用経験から生まれました。当初、Usage が閾値に達した際に AI エージェントへ自然言語で停止を依頼していましたが、エージェントが停止せず利用枠を 100% 使い切ってしまう問題が発生しました。

そこで、AI への自然言語指示を廃止し、Orca 公式 CLI による直接停止・再実行方式へ移行しました。この仕組みを汎用化し、独立した Orca プラグインとして提供するものが Usage Guard です。

- **AI 判断ゼロ（完全決定論）**: 停止・ラッチ・スケジュール判定・再開可否はすべて純粋な TypeScript ロジックで決定します。
- **Native Chat UI & オーケストレーション最優先**: Orca の **オーケストレーション管理下 Native Chat Worker**（および Terminal Worker）を公式 `orca orchestration worker-stop` / `worker-start --retry-of` で直接制御することを最優先とします。
- **完全独立構成**: `orca-usage-guard` Skill、`ANTIGRAVITY_USAGE_PLUGIN`、外部サーバー、有料 API への依存はありません。
- **安全側デフォルト**: 初期状態は `dryRun: true`・`autoResume: false` であり、既存 LaunchAgent (`com.devdoglab.usage-guard.host`) 稼働中は自動的に競合防止ガードが働きます。

---

## 2. 主な機能

- **決定論的 Usage ラッチ制御**: 5時間枠・週間枠・月間枠などの使用率が閾値（例: 90%）以上に達すると停止条件をラッチし、**同一プロバイダー・アカウント・Quota Bucket における新しい利用枠への切り替わり（新鮮データ・`resetsAt` の未来側への前進・停止閾値未満の使用率）** を確認したときだけ解除します。共有枠でリセット直後に `1%` や `4%` が観測される場合にも対応しつつ、同一枠内の `0%`、`80% -> 79%` の低下、リセット予定時刻の経過のみ、古いキャッシュ、通信エラー、推定トークン数では解除しません。
- **複数利用枠の独立評価**: 5時間枠がリセットされても週間枠が未解除なら停止を維持します（停止条件は OR、解除は全条件解消の AND）。
- **曜日・時間帯スケジュール制御（Usage 非対応でも動作）**: 複数曜日、複数の `[開始, 終了)` 半開区間、開始曜日に紐づく日付またぎ、特定日付（`YYYY-MM-DD`）、終日停止、IANA タイムゾーン（既定 `Asia/Tokyo`）に対応します。
- **Usage キャッシュ鮮度管理と安全停止**: CLI 読み取り時刻（`readAt`）と実際のデータ更新時刻（`sourceUpdatedAt`）を厳密に区別します。古いキャッシュでの自動再開を禁止し、設定により鮮度不足時の安全停止（`fail_safe_stop`）も可能です。
- **Antigravity 正式対応（単体動作）**: 推論トークン消費ゼロの公式 `agy usage --json` を主経路（停止中・アイドル中でも 0% リセット検知可能）とし、既存の `statusLine.command` と競合せずチェーン動作する独立 Status Line Receiver を補助経路として備えています。
- **11 状態ステータスバー & 5 タブ Declarative 設定パネル**: Orca 標準テーマ・言語設定に追従する完全日英対応 UI。
- **永続化 & 機密マスク済み監査ログ**: `storage:own` にルール・停止状態・未確定操作・一時解除・監査ログを保存し、Orca 再起動や OS スリープ復帰時に状態照合を行います。

---

## 3. インストール方法

### 動作前提
- **macOS**（初期検証対象）
- **Orca `>= 1.4.260`**（`1.4.286` / Host API `1.10` で検証済み）
- **Node.js `>= 24.0.0`** および `pnpm`（ソースからのビルド用）

### クリーンな配布パッケージのビルドと Dry-Run ロード
`node_modules` やシンボリックリンクを含まない配布ディレクトリ `dist-pkg/` を生成してロードします：

```sh
pnpm install
pnpm run package
orca plugin validate dist-pkg
orca plugin inspect dist-pkg
orca plugin check dist-pkg
orca plugin dev load dist-pkg --environment local
```

Orca が表示する権限一覧とフィンガープリントを確認し、`orca plugin dev load dist-pkg --environment local --approve <fingerprint>` で有効化してください。

> **安全上の注意**: 既定値は `dryRun: true`・`autoResume: false` のため、ロードしただけで稼働中のエージェントが停止・再開されることはありません。

---

## 4. 初期設定

1. Orca 下部の **Usage Guard** ステータスバー項目（またはサイドバーの Usage Guard パネル）を開きます。
2. **Dry-Run モード** が有効であることを確認し、**概要 / 対応状況** タブで既存 Skill との競合状態を確認します。
3. **利用枠ルール**（停止閾値・キャッシュ鮮度設定）および **時間帯ルール** を設定します。
4. **操作履歴** タブで Dry-Run の停止・再開判定を確認してから、実制御を有効化してください。

---

## 5. 設定項目の詳細

| 設定項目 | 既定値 | 説明 |
| --- | --- | --- |
| `enabled` | `true` | Usage Guard 全体の有効／無効。 |
| `dryRun` | `true` | ルール評価と監査ログ記録のみを行い、実停止・再開を行わない。 |
| `autoResume` | `false` | 利用枠のリセットを確認し、すべての稼働条件を満たした場合に自動再開します。 |
| `allowContinuationPrompt` | `false` | 独立 Terminal 中断後の定型継続プロンプト送信を許可（通常の推論枠を消費するため明示オプトイン必須）。 |
| `readIntervalSeconds` | `60` | Usage ソースの読み取り間隔（プロバイダー側の更新時刻 `sourceUpdatedAt` とは別管理）。 |
| `staleThresholdMinutes` | `15` | この時間を超えて更新されないデータを鮮度不足（`stale`）とみなし、自動再開を禁止。 |
| `staleSafetyAction` | `warn_and_block_resume` | 鮮度不足時の動作：`warn_and_block_resume`（警告＆自動再開禁止）または `fail_safe_stop`（安全停止）。 |
| `statusBarMode` | `compact` | ステータスバー表示モード：`icon_only`（状態色アイコンのみ）、`compact`（既定：`Usage Guard · Dry Run` / `Usage Guard · Conflict` / `Usage Guard · 2`）、`detailed`（Usage 情報含む）。詳細情報はホバー時のツールチップに表示されます。 |
| `locale` | `auto` | 表示言語（`auto`: Orca に追従 / `en` / `ja`）。 |

---

## 6. Usage 制御の具体例

- **設定例**: Codex および Z.ai GLM の 5 時間枠が `90%` 以上で停止し、利用枠のリセットを確認してすべての稼働条件を満たした場合に自動再開。
- **挙動**:
  1. 使用率 `90%` 到達 → 停止条件をラッチ（`latched: true`）し、旧枠の `resetsAt` を保持。
  2. `89%` への低下、同一枠内での `0%` 観測、または旧リセット時刻の経過のみ → 停止を継続。
  3. 新鮮データで `resetsAt` が未来へ前進し使用率が `1%` や `4%`（`< 90%`）になっても、週間枠が未解除なら停止継続。
  4. すべての利用枠・時間帯条件が解消し、Task が未完了（`completed`/`cancelled` ではない）かつ Run の司令権限を確認できた場合のみ再開可能（`autoResume: true` 時）。

---

## 7. 曜日・時間帯制御の具体例

- **平日時間帯の例**: 月〜金 `15:00`〜`19:00`（`Asia/Tokyo`）で `zai-glm` を停止（ユーザー指定の設定例であり、公式割増時間帯を断定するものではありません）。
  - 月曜 `14:59` 稼働可 → `15:00` 停止 → `18:59` 停止継続 → `19:00` 解除。
- **日付またぎの例**: 金曜 `22:00`〜`06:00` → 金曜 `22:00` から土曜 `06:00` まで停止（開始曜日に紐づけ）。
- **特定日付・終日停止**: `2026-12-25` + `allDay: true`（`開始 === 終了` は曖昧なため入力拒否）。

---

## 8. 複数条件を組み合わせた利用例

- 停止理由は **OR**、解除は全条件解消の **AND** です。
- 例: 月曜 `17:00` に 5 時間枠が `0%` へリセットされても、月曜 `15:00`〜`19:00` の時間帯停止が残っているため `19:00` まで停止を継続します。
- **一時的な制限解除**: 対象・期間（例: 30 分）・理由を指定してスケジュール/Usage 停止を一時解除できます（監査ログに記録）。期限切れと同時に全ルールが即座に再評価されます。

---

## 9. 対応プロバイダーと検証状況

| プロバイダー | Usage 取得元 | 検証状況 | 備考 |
| --- | --- | --- | --- |
| **Codex (OpenAI)** | `orca account list --json` (`rateLimits.codex`) | **実機検証済み**（取得） | 5時間枠 + 週間枠。Orca 非フォーカス時の鮮度低下に注意。 |
| **Z.ai GLM / ZCode** | `orca account list --json` (`rateLimits.zcode`) | **実機検証済み**（取得） | 5時間枠 + 月間枠。ZCode / Claude Code + Z.ai GLM で共有。 |
| **Antigravity (`agy`)** | `agy usage --json`（主経路）+ Status Line Receiver（補助） | **実機検証済み**（`agy usage --json`、消費トークン 0） | 停止中・アイドル中も 0% 検知可能。`ANTIGRAVITY_USAGE_PLUGIN` 不要。 |
| **Claude Code (Anthropic)** | `orca account list --json` (`rateLimits.claude`) | **スキーマ検証済み・実機未検証** | 実アカウント未検証。 |
| **OpenCode Go / Kimi / MiniMax / Grok / Cursor** | `orca account list --json` | **スキーマ検証済み・実機未検証** | モックデータでユニットテスト済み。 |
| **Muse Code** | `orca account list --json` (`rateLimits.muse`) | **スキーマ検証済み・実機未検証** | ローカル推定トークンのみ（`estimatedOnly: true`）。自動再開不可。 |
| **その他 Orca エージェント** (`pi`, `droid`, `devin`, `copilot`, `kiro` 等) | 未対応（プラガブル） | **スケジュール制御のみ対応** | Usage 取得なしでも曜日・時間帯制御は独立利用可能。 |

---

## 10. 対応エージェントと Native Chat / Terminal の対応範囲

Usage Guard は以下の 5 対象を厳密に区別します：

| 対象種別 | 実行アダプター | 停止・再開方式 | 対応状況 |
| --- | --- | --- | --- |
| **1. オーケストレーション管理下 Native Chat Worker** (`structworker_*`・ローカル所有) | `OrchestrationExecutionAdapter` | `orca orchestration worker-stop` + `worker-start --retry-of`（**Task 再実行**：worktree・モデル・Effort を引き継ぎ） | **Orca `1.4.286` 隔離実機検証済み**: Codex・Z.ai GLM の時間帯/利用枠直接停止、実リセット（リセット後 `1%` の新枠移行）検知、複数停止条件保持、完了済み/手動停止除外、プロバイダー間独立性、および `run-use` 権限を用いた AI 非介在自動再開を確認／Antigravity は利用枠直接停止を実機確認（リセット自動再開は単体・結合テスト検証済み）／**`mode: "structured"` 起動への `agent.launch.before` 起動前拒否は発火せず（Orca API 制約・起動後の定期監視による停止は動作）** |
| **2. オーケストレーション管理下 Terminal Worker**（ローカル所有） | `OrchestrationExecutionAdapter` | 同一の公式 `worker-stop` / `worker-start --retry-of` | **実装済み・モック検証済み** |
| **3. 司令塔の Native Chat** | `NativeChatExecutionAdapter` | 読み取り専用監視（`agents.list`） | **未対応（Orca 公式 API 未提供）** — 非公開 API・GUI 回避は不採用 |
| **4. 独立した Native Chat** | `NativeChatExecutionAdapter` | 読み取り専用監視（`agents.list`） | **未対応（Orca 公式 API 未提供）** |
| **5. 独立した Terminal セッション** | `TerminalExecutionAdapter` | 予防フック + `orca terminal send --interrupt` / `agent.resume` / オプトイン継続 | **実装済み・モック検証済み**（実機検証は後続工程） |

### 司令塔（Coordinator）の推奨運用：与えるべき役割・与えてはいけない役割

上記のとおり、**司令塔の Native Chat 自体は Orca 公式 API の制約上「読み取り専用」であり、Usage Guard から直接停止できません。** そのため、利用枠制限（85% 停止等）や時間帯停止を確実に効かせるには、司令塔と Worker の役割を明確に分けて運用してください。

#### 司令塔に与えるべき役割（推奨）
- **設計・計画・タスク分解**: 要件整理、設計判断、実装タスクの切り出しと Worker への委譲（`worker-start`）。
- **受入・レビュー・進行管理**: Worker からの完了報告（`worker_done`）や質問（`ask`）の確認、結果レビュー、次タスクの投入。
- **イベント駆動での待機**: Worker へ指示を出したらバックグラウンド監視を掛けずにターンを終了し、Orca の自動通知（`worker_done` 等）および Usage Guard からの通知だけで起床する。
- **利用枠到達時の代替モデル切替**: Usage Guard から `Usage Guard: quota_stopped (<quotaKey>)` の `handoff` を受けた際、必要に応じて代替モデル（例: Antigravity Gemini → Antigravity 3P / Sonnet）で同タスクを引き継ぎ起動する。

#### 司令塔に与えてはいけない役割（禁止・非推奨）
- **実作業を司令塔自身にやらせない**: コード実装・大規模修正・長時間テスト・重い調査を司令塔チャット自身に実行させると、時間帯停止中や閾値到達後も Usage Guard から停止できず、利用枠を消費し続けます（実作業は必ずオーケストレーション Worker に委譲してください）。
- **ポーリング・定期待機ループを仕掛けさせない**: Worker 完了待ちや利用枠リセット待ちのために `sleep` や定期監視ループを回させると、停止すべき時間帯や待機中にも利用枠を浪費し、429 エラーの原因になります。
- **司令塔側で Usage Guard の時間帯を前提にしたり独自ルールを作らせない**: 「17:00 に止まるから 16:45 以降は起動しない」といった独自制限はもちろん、Usage Guard の停止時間帯を司令塔側の前提・見通しとして記憶・ドキュメント化させないでください。稼働時間帯と利用枠の制御は Usage Guard に一元化し、司令塔は意識しない運用にします。

---

## 11. 停止・再開の仕組み

- **オーケストレーション Worker（Task 再実行）**: `worker-stop` で Dispatch をフェンスし、worktree を残したまま安全に停止します。再開直前に最新の Task 状態（`completed`/`cancelled` は再開対象から除外）、Run 状態、および司令権限（既存司令は絶対に置換せず、権限不足時は再開保留として UI・監査ログに表示）を確認したうえで、`worker-start --retry-of` により元の Task・worktree・agent・モデル・Effort を引き継いで再実行します。`orchestrationRequestId` (`--retry-request`) 照合と `resumeUncertain` フェンスにより二重起動を防止します。
- **独立セッション制御**: **中断**（エージェントが `working` を抜けた確認後のみ `paused`）、**セッション復元**（`agent.resume`、トークン消費なし）、**オプトイン作業継続**（定型プロンプト送信、トークン消費あり、既定無効）を厳密に分離し、`ControlTransactionRegistry` により自身のフックによる自己拒否を防止します。
- **手動操作の優先**: ユーザーが手動停止・手動再開した対象は自動再開しません。

---

## 12. 必要な権限とその理由

| 権限 (`capabilities`) | 用途 |
| --- | --- |
| `workspace:read` | 全ワークスペースの列挙と削除済みワークスペースの検出。 |
| `agent:read` | エージェント状態（`working`/`waiting`/`done`）の監視と停止確認。 |
| `storage:own` | ルール・停止ラッチ・追跡中 Worker・一時解除・監査ログの永続化。 |
| `settings:own` | Orca 設定画面からのグローバル設定変更。 |
| `notifications:show` | 停止・再開・競合・エラーの通知表示。 |
| `terminal:send` | 独立 Terminal セッション向けの中断・制御送信（オプトイン）。 |
| `agent:launch` | `agent.resume` による閉じたセッションの復元（オプトイン）。 |

---

## 13. プライバシーとセキュリティ

- **秘密情報の非保存**: API キー、OAuth トークン、環境変数の生値、プロンプト本文、メールアドレスは `storage:own` および監査ログに一切保存しません。
- **監査ログの自動マスク**: メールアドレス、`Bearer` トークン、`sk-*` キー、`key=value` 形式を自動マスクしてから記録します。
- **Antigravity Receiver**: `email`（不可逆 SHA-256 先頭ハッシュのみ保持）と `transcript_path` を除去し、`0700` ディレクトリ配下に `0600` 権限でアトミック保存します。
- **外部送信なし**: 独自サーバーや外部テレメトリーは一切使用しません。

---

## 14. 既知の制約

1. **Orca 非フォーカス時の Usage キャッシュ鮮度低下**: Orca の `shouldBackgroundPoll()` はウィンドウが非フォーカス・最小化・非表示のときバックグラウンド更新を停止します。無人稼働時は `staleSafetyAction: "fail_safe_stop"` の設定を推奨します。
2. **司令塔・独立 Native Chat および Structured 起動前フック制約**: Orca `1.4.286`（Host API `1.10`）には非オーケストレーション Native Chat の直接停止・継続 API がなく、`agent.launch.before` は `mode: "structured"` の `worker-start` 起動前には発火しません（起動後の定期監視による停止は動作します）。
3. **未契約プロバイダー**: 実アカウント未契約のプロバイダーはスキーマ／モック検証済みであり、実機検証済みではありません。
4. **OS スリープ・Orca 終了中**: スリープ中や Orca 終了中は制御できません。復帰・再起動時に自動的に状態照合を行います。

---

## 15. トラブルシューティング

- **ステータスバーに「既存 Skill 競合 (安全待機)」と表示される**: `com.devdoglab.usage-guard.host` が稼働中のため、二重制御防止で実操作を自動ブロックしています。移行手順（第 16 章）を参照してください。
- **「鮮度不足」と表示される**: Orca ウィンドウを一度フォーカスして Usage 更新を促してください。新鮮なデータが得られるまで自動再開は安全にブロックされます。
- **Antigravity が `unavailable` になる**: `~/.local/bin/agy` が実行可能でサインイン済みか、`agy usage --json` で確認してください。

---

## 16. 既存 Skill (`orca-usage-guard`) からの安全な移行方法

本番 Run 権限設定（`authorizedCallersByRun`）・新規 Run 運用・移行手順・1 分以内ロールバック手順の詳細は [docs/MIGRATION_AND_ROLLBACK.md](./docs/MIGRATION_AND_ROLLBACK.md)、詳細な操作マニュアルは [docs/USER_MANUAL.md](./docs/USER_MANUAL.md) を参照してください。

Usage Guard は既存の `~/.agents/skills/orca-usage-guard/` や `com.devdoglab.usage-guard.host` を無断で変更・停止・削除しません。

1. **Dry-Run 並行運用による比較**: Usage Guard を `dryRun: true` のままロードし、既存 LaunchAgent を稼働させつつ、Usage Guard の操作履歴と `~/Library/Logs/usage-guard-host.launchd.log` の停止・再開判定を比較します。
2. **保留タスクの解消確認**: `usage_guard.py host-status` で保留中の `tracked` / `account_holds` がないことを確認します。
3. **既存 LaunchAgent の停止（ユーザー操作）**: 切替準備ができたら `launchctl bootout gui/$(id -u)/com.devdoglab.usage-guard.host` を実行します。
4. **競合解除の確認と有効化**: Usage Guard の「対応状況」タブで既存 Skill が `Inactive` になったことを確認したうえで、`dryRun` を無効化します。

---

## 17. 開発者向け情報

```sh
pnpm run typecheck   # TypeScript 厳格型チェック
pnpm run build       # dist/ へコンパイル
pnpm run package     # シンボリックリンクなしの dist-pkg/ を生成
pnpm test            # Node 24 標準テストランナーで全テスト実行
orca plugin validate dist-pkg
orca plugin inspect dist-pkg
orca plugin check dist-pkg
```

アーキテクチャおよび開発引き継ぎ情報は [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md)、[docs/IMPLEMENTATION_PLAN.md](./docs/IMPLEMENTATION_PLAN.md)、[docs/DEV_STATUS.md](./docs/DEV_STATUS.md) を参照してください。

---

## 18. ライセンス

MIT License — Copyright (c) 2026 Takaping. 詳細は [LICENSE](./LICENSE) を参照してください。
