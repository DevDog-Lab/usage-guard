# Usage Guard — 開発要件定義 v0.1

- 作成日: 2026-12-02
- 名称: Usage Guard
- リポジトリ: DevDog-Lab/usage-guard（公開・作成済みとユーザーから報告）
- Description: An Orca plugin for AI agent usage limits, scheduled execution control, and automatic resumption.
- Tagline: Control when and how much your AI agents run.
- ライセンス: MIT（今回の開始方針。既存 LICENSE がある場合は確認し、無断で変更しない）

## 1. 目的

Orca のエージェント実行を Usage と曜日・時刻のルールで制御する独立プラグイン。Usage 枯渇を回避し、利用枠の消費倍率が時間帯によって変化するサービスを効率的に使用する。GLM の平日 15:00–19:00 停止はユーザー指定の設定例であり、プロバイダーの公式割増時間帯を断定するものではない。

## 2. 絶対方針

- AI、Bot、LLM に停止・再開の判断を委ねない。エージェントへ停止を依頼する自然言語プロンプトで代替しない。プラグインから Orca/エージェントの正規の実行制御を行う。
- 再開は正規の継続操作を優先。再開にプロンプト送信が不可避なら通常の推論枠を消費し得るため、実際の動作と制約を明示し、ユーザー承認まで自動送信を有効にしない。
- **開発背景と優先対象（Native Chat UI 最優先）**: 本プロジェクトは、既存の `orca-usage-guard` Skill（AI への自然言語停止指示が機能せず 100% 到達した課題を受け、Orca 公式 CLI による直接停止へ移行した運用）を汎用 Orca プラグイン化することを出発点とする。ユーザーの開発は Orca の **Native Chat UI** を中心に行われるため、Terminal UI よりも **Native Chat UI とオーケストレーション管理下 Worker への対応を最優先** とし、以下 5 対象を明確に区別する：
  1. オーケストレーション管理下の Native Chat Worker（最優先・`orca orchestration worker-stop` / `worker-start --retry-of` で制御可能）
  2. オーケストレーション管理下の Terminal Worker（同一の公式オーケストレーション CLI で制御可能）
  3. 司令塔の Native Chat（現行 Orca API 未提供のため読み取り監視・将来公式 API 待ち；非公開 API や GUI 回避は無断採用しない）
  4. 独立した Native Chat（同上）
  5. 独立した Terminal セッション（後続工程で実機検証）
- **独立性と既存 Skill / プラグインとの共存**: Usage Guard は既存の `orca-usage-guard` Skill や `ANTIGRAVITY_USAGE_PLUGIN` を必須としない独立プラグインとする。既存 Skill のコード・設定・LaunchAgent（`com.devdoglab.usage-guard.host`）・状態ファイルを無断で変更・停止・削除しない。既存 Skill と Usage Guard が同一 Worker を二重制御する競合を防ぐ検出・自動抑制機構と安全な移行手順を必須とし、競合防止が確認できるまで実制御を有効化しない。
- 単一のローカル PC、初期実機検証は macOS。独自サーバー、有料 API、バックグラウンド AI、外部テレメトリー不要。将来の OS 対応は検証結果に基づく。
- Orca 標準機能・公式 API を最優先。認証情報や非公開エンドポイントの無断抽出、内部 DB の直接変更、危険な GUI 操作やプロセス強制終了による回避は行わない。必要な機能が公開 API になければ制約を文書化し、公式 API の拡張提案を検討する。
- ユーザーの作業やファイルを破壊しない。中断とセッション復元とタスク継続は区別する。停止操作に失敗したら停止済みと表示しない。安全性を実証するまで自動制御は既定で無効、dry-run を優先。

## 3. 機能要件

### Usage 制御

- **全 Orca 対応エージェントへの拡張性**: 制御対象を Codex、Z.ai、Antigravity の 3 種類に限定せず、Orca が対応するすべてのエージェント（Claude Code, Codex, ZCode / GLM Coding Plan, OpenCode / OpenCode Go, Kimi Code, MiniMax, Grok, Cursor, Muse Code, Gemini / Antigravity 等、および将来追加されるエージェント）を将来的な制御対象とする。
- **Usage 取得と稼働制御の完全分離**: Usage 取得処理と稼働制御処理（スケジュール評価・ポリシー評価・実行制御）を完全に分離し、プロバイダーごとの Usage 取得処理を共通インターフェース（`UsageProviderAdapter` 等）で統一的に扱う。
- **Orca 標準機能の最大活用と将来 API への移行性**: Orca 標準の Usage 取得機能（現行 `orca account list --json` の `rateLimits` 等、将来提供される公式 `orca account usage` や Plugin Host API）を最優先で活用し、Orca 標準で取得できない場合やキャッシュ鮮度不足時のフォールバックとしてプロバイダー別の独自取得処理（公式 CLI・公式 API・ローカルステータス等）を実装する。Antigravity については Orca 本体の公式対応を待たず、公式 `agy usage --json`（推論トークン消費ゼロ・停止中/アイドル中も新鮮取得可能）を主経路、公式 Status Line Receiver を補助経路とする独立アダプターを Usage Guard 単体で提供する（既存 `ANTIGRAVITY_USAGE_PLUGIN` のインストールは必須とせず、共存・設定非競合に配慮する）。将来 Orca が公式 Usage API を提供した場合に、アダプター差し替えのみで容易に移行できる構成とする。
- **Usage 非対応エージェントへのスケジュール制御**: Usage 取得に対応していないエージェントでも、曜日・時間帯によるスケジュール制御は独立して利用可能とする。AI や Bot による Usage 取得・制御判断は一切必要としない。
- プロバイダー、アカウント、モデル、CLI/harness、利用枠の単位の識別を分離する。例: Claude Code + Z.ai GLM と Claude Code + Anthropic は別の制御対象。識別不能時は推測で制御しない。
- 5時間、日間、週間、月間など、実際に存在する利用枠単位で停止閾値を設定する。使用率を 0〜100% に正規化し、残量率とは区別。データ取得元、取得時刻、リセット予定、状態、キャッシュ鮮度を管理。
- 閾値以上で停止条件をラッチし、同一プロバイダー・アカウント・Quota Bucket における**新しい利用枠への切り替わり（リセット予定時刻の前進・未来時刻・停止時より新しい新鮮データ）と停止閾値未満の現在使用率**を確認して解除する（従来の「正確な 0% 必須」は共有枠でリセット直後に 1%〜4% が観測され得るため廃止）。閾値未満への単なる低下、同一利用枠内での 0% 観測、リセット予定時刻の経過のみでは解除しない。利用枠切り替えの検知能力はアダプターごとに管理する。
- 複数セッションで共有する枠は一つの quota key で管理する。各枠の停止条件を独立評価。
- 不明、古い値、通信エラー、未対応、推定トークン数のみと有効な 0% を厳密に区別。データ欠損・古いキャッシュ・推定トークン数だけを根拠に自動再開しない。新規起動の扱いは安全側を既定とし、ユーザーに理由を表示。
- ポーリング間隔（CLI 読み取り間隔）と実際の Usage データ更新間隔（ソース側の更新時刻）を厳密に区別し、データが一定時間以上更新されない場合の安全停止を設定可能にする（初期案 60 秒読み取り、サービス側制限および Orca キャッシュ鮮度を尊重）。取得は LLM 推論を必要としない経路のみ。停止は測定・通信遅延があるため厳密な上限を保証しない。
- **未契約サービスの扱いと検証状態の明示**: ユーザーが契約していないサービスについても、公式仕様、Orca のソースコード、モックデータを利用して可能な範囲でアダプター実装・ユニットテストを行う。ただし、実アカウントで実機検証できていないプロバイダー・機能については対応済みと断定せず、README および対応表に「未検証（Unverified）」であることを明記する。

### スケジュール制御

- 曜日（複数選択）、開始・終了時刻、複数ルール、特定日付、日付またぎ、IANA タイムゾーンを扱う。既定 Asia/Tokyo、例: 月〜金 15:00–19:00 停止。
- 区間は開始を含み終了を含まない。日付またぎは開始曜日に紐づける。開始=終了は曖昧なため入力拒否し、終日停止は専用指定とする。DST、スリープ復帰、時刻変更、Orca 再起動後の再評価をテストする。
- 時刻到達時に対象稼働中セッションを安全に中断し、対応可能な起動・送信経路を制限。時刻終了時に自動再開条件を再評価する。

### 条件統合と停止・再開

- 停止理由は OR、解除は全条件の解消が必要。週間枠が未解除なら 5 時間枠がリセットされても停止継続。スケジュール停止中も同様。
- **自動再開の実機検証基準（AI 非介在）**: Usage Guard 自身が AI や Bot の判断・介入なしに正規の Orca 権限で Worker を再開できることを実機確認するまで、自動再開を「実機検証済み」と扱わない。既存の司令塔 AI へ再開依頼メッセージを送る方式は Usage Guard の核心機能の代替として採用しない。
- **停止中の司令塔による再起動防止**: 停止条件が有効な間に司令塔 AI が同一 Task の retry や同一利用枠を共有する別 Task/Run の新規 Dispatch を起動しようとする場合、公式 `agent.launch.before` フックで拒否する（Usage Guard 自身の正規再開は `ControlTransactionRegistry` で区別し、ユーザーの明示的な一時解除 `TemporaryOverride` を尊重する）。なお、Native Chat (`structworker_*`) オーケストレーション起動に `agent.launch.before` が適用されるかは Orca `1.4.286` 時点で**未検証**であり、未適用時の代替策（監査警告＋Orca 公式 `orchestration.worker.start.before` フック提案）を明記する。
- 実行状態例: running / stopping / paused / resuming / idle / unknown / error。停止理由を集合で保持。停止・再開操作の冪等性、タイムアウト、有限リトライ、重複セッション防止、同時実行の競合制御を実装。
- 実行中断の正規 API/操作を優先。Esc/Ctrl+C などが使えるかは CLI 別に検証。単にプロセスを凍結しても送信済み API リクエストは止まらない可能性があるため採用前に検証。端末閉鎖を安易に使用しない。
- 手動停止・再開、制限の一時解除（期間付き、対象明示、監査ログ）を提供。解除期間終了時は全ルールを再評価する。未対応経路は制御できると表示しない。
- 既存の Orca 自動再開・オーケストレーション・Automation と競合する場合は重複再開を防ぐ。プラグイン無効、Orca 終了、OS スリープ中は制御保証なし。

### UI

- 英語・日本語の完全対応。英語ファースト。Orca 標準の UI とテーマを尊重し、独自管理サイトは作らない。
- ステータスバーに稼働/停止/不明/エラー、停止理由、可能なら次回再評価や再開予定、Usage を表示。詳細はサイドパネルまたは公式設定 UI。
- 対象ごとの Usage と停止閾値、スケジュール（複数曜日・時刻・TZ）、自動再開、手動操作、dry-run、対応状況、ログを設定・確認できるようにする。
- 設定・停止記録はプラグイン専用ストレージに永続化。再起動時に実際のセッション状態と照合し、古い記録だけで自動再開しない。
- 操作ログに日時、対象の非機密識別子、判定理由、結果を記録。プロンプト本文、環境変数の内容、秘密情報は記録しない。保持期間・消去手段を設ける。

## 4. 技術検証（Phase 0、実装前ゲート）

公式 Orca plugin authoring skill を読み、インストール済み Orca のバージョン・利用可能 API と main ブランチの差を確認する。以下は 2026-12-02 時点の公開ドキュメントに基づく候補で、実機での成功を保証しない。

- `statusBar.update` と `contributes.statusBarItems` は公開仕様にあり、Worker の稼働維持に利用可能と記述されている。
- `agent.resume` は過去セッションを新しい端末で復元する API。中断したタスクの継続は別途検証する。アカウントが変わらないことも検証。
- `terminal.close` はフォーカス中の workspace の端末またはプラグインが起動した端末に制約がある。通常の停止手段として前提にしない。
- `terminal.sendText` は文字入力 API であり、制御キーが安全に送れると仮定しない。
- `agent.launch.before`, `agent.prompt.before`, `terminal.send` などに拒否フックがあるが、保存セッションの復元や人による直接入力など適用外がある。権限・対象・適用漏れを検証。
- 公開 Host API リファレンスに直接 quota/Usage を取得するメソッドを確認できていない。現行版の公式仕様、既存の Orca Usage 機能（`orca account list --json` の `rateLimits`、`src/main/rate-limits`、関連 Issue `#21746` / `#33138` / `#25727` / `#23580`）、および各サービスの正規の取得方法を調査。内部 API（`accounts.list` / `accounts.subscribe` 等）の利用可能性と公式サポートの有無を明確に区別し、未確認・非公開 API を前提とした実装を行わない。
- 全 workspace のセッション列挙・状態更新、harness と provider/account/model の識別、background worker のタイマー動作、Orca 再起動後の復元を検証。
- Orca が対応するすべてのエージェント（Claude Code, Codex, ZCode / GLM Coding Plan, OpenCode Go, Kimi, MiniMax, Grok, Cursor, Muse, Antigravity / Gemini 等）を対象候補とし、Orca 標準の Usage 取得対応プロバイダーを優先する。実アカウントで確認できたものを「実機検証済み」、公式仕様・Orca ソース・モックで実装したものを「モック検証済み・実機未検証」と明確に区別する。ユーザーの実利用を中断しない隔離したテスト用セッションで検証する。

成果物: `docs/FEASIBILITY.md` に検証バージョン、根拠 URL、権限、API 呼び出し、実測結果、対応マトリクス、未対応・代替案、Go/No-Go を記載。実機確認不可の項目は未検証と明記。公式 API の不足が核心機能を妨げる場合は、仕様の黙った縮小や非公式回避をせずユーザーに報告する。

公式参照:
- https://github.com/stablyai/orca/blob/main/skill-guides/orca-plugin-authoring.md
- https://github.com/stablyai/orca/blob/main/docs/reference/plugin-host-api.md
- https://github.com/stablyai/orca/blob/main/docs/reference/plugin-manifest.md
- https://github.com/stablyai/orca/blob/main/docs/reference/plugin-authoring.md
- https://github.com/stablyai/orca/blob/main/docs/reference/plugin-declarative-ui.md
- https://github.com/stablyai/orca/tree/main/examples/plugins
- https://orca.dev/docs/agents/usage-tracking
- https://github.com/stablyai/orca/issues/21746
- https://github.com/stablyai/orca/issues/33138
- https://github.com/stablyai/orca/issues/25727
- https://github.com/stablyai/orca/issues/23580
- https://github.com/stablyai/orca/tree/main/src/main/rate-limits

## 5. 実装方針と段階リリース（提案、Phase 0 後に確定）

- Phase 0: 調査・最小の読み取り専用 PoC・制御テスト計画。実装可能範囲確定。
- v0.1.0: 曜日・時間帯制御、対応済みの安全な中断・再開、最小設定 UI。
- v0.2.0: 検証済み Usage adapter と停止/リセット制御。
- v0.3.0: 複数条件、対象別ルール、一時解除。
- v0.4.0: 詳細 UI、ログ、永続化と復元強化。
- v1.0.0: 実機受入、日英の完全なドキュメント、公開カタログ登録準備（登録・公開操作はユーザー承認後）。

各版でも安全性・テスト・最低限のドキュメントを先送りしない。検証結果によって順番や番号を調整可能。純粋な policy engine、Usage adapters、Orca execution adapter、state store、UI を分離する。言語、ビルド、manifest、最低 Orca バージョンは公式サンプルと実機 API に合わせる。不要な依存を追加しない。

## 6. 受入テスト（最低限）

| 条件 | 期待結果 |
|---|---|
| 月曜14:59、Usage 60%、停止閾値80% | 稼働可能 |
| 月曜15:00、Usage 60% | 時間帯理由で停止 |
| 月曜17:00、Usage 0% | 時間帯理由が残り停止継続 |
| 月曜19:00、Usage 0%、他条件なし | プラグインが中断したセッションのみ再開 |
| 時間帯外でUsage 80% | Usage理由で停止 |
| 80%から79%へ低下、リセットなし | 停止継続 |
| 5時間枠リセット、週間枠未解除 | 停止継続 |
| Usage取得失敗/null/古い値 | 0%と解釈せず自動再開禁止 |
| 手動停止後のリセット | 自動再開しない |
| 同一イベントが複数回来る | 停止・再開操作は重複しない |
| 元アカウントが識別できない | 自動再開しない |
| 金曜22:00〜土曜06:00の停止 | 土曜06:00まで停止 |
| 停止操作失敗 | エラーを表示し停止成功と扱わない |
| Orca 再起動/スリープ復帰 | 現在条件とセッションを照合、重複起動しない |

純粋ロジックの unit test、mock host integration、対象 CLI 別実機テストを分離。テストでは本物の認証情報や実作業を使わず、利用量が増えるテストは最小限かつ承認を得る。

## 7. Git / 公開規約

- 公開リポジトリ。MIT 採用方針。著作権者表記は既存の正式表記を使用し、未確認の場合は勝手に法的氏名を決めない。依存・流用元のライセンスを確認。
- README.md（英語）と README.ja.md（日本語）を同等の内容で詳細に整備し、相互リンク。概要、インストール、互換性、操作例、設定、権限、仕組み、プライバシー、制約、障害対応、開発方法、ライセンスを含める。未実装機能を現行機能として記載しない。
- 英語 Conventional Commits（例 `feat: add weekly schedule evaluator`）。ローカルコミット随時。GitHub への push、公開リリース、カタログ申請はユーザーの明示指示を待つ。
- secrets/API keys/tokens/passwords/private keys/.env/実ログ/個人情報は絶対にコミットしない。gitignore、secret scanning、差分確認を行う。既存履歴の変更・削除は勝手に行わない。
- CI、CHANGELOG、CONTRIBUTING、SECURITY、必要な開発ドキュメントを段階的に整備。README は日英同期。
- Orca 標準のローカル plugin dev load/validate を公式仕様に沿って利用する。publisher/id/manifest の予約語と互換条件を確認する。

## 8. 開発運用

- **現時点の体制**:
  - **Gemini Neon**: 司令塔兼メイン実装担当（プロジェクト全体指揮・要件/アーキテクチャ管理・メイン実装・タスク分割・統合・重要判断・品質管理）
  - **Codex**: 並列実装・Orca 公式 API/ソース調査・UI/UX 設計/実装・複雑な技術課題解決・セキュリティ/コード/テストの独立レビュー
  - **Gemini Hydrogen・その他**: 必要に応じた通常実装・テスト・翻訳・ドキュメント作成（固定役割にこだわらず Usage・難易度・効率に応じて柔軟に配分）
- **継続性と引き継ぎ**: 開発状況・重要な判断（ADR）・未解決事項・テスト結果・次の作業をリポジトリ内（`docs/IMPLEMENTATION_PLAN.md` および `docs/DEV_STATUS.md`）に継続的に記録する。
- **安全・検証原則**: AI の利用枠を節約し、並列実装時は担当ファイル・責任範囲を分離して競合を防ぐ。未検証の実行制御や Usage 取得を実装済みとしない。既存 repo の状態を確認してから変更し、推論枠を消費する機能検証テストや稼働中セッションの停止・既存 Skill/LaunchAgent の変更・GitHub push は事前承認を得る。
