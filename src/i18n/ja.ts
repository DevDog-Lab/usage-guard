import type { I18nCatalog } from './en.ts';

export const JA_MESSAGES: I18nCatalog = {
  // Status Bar 11 distinct states
  statusNormal: 'Usage Guard: 正常稼働',
  statusStoppedUsage: 'Usage Guard: 停止中 (Usage)',
  statusStoppedSchedule: 'Usage Guard: 停止中 (時間帯)',
  statusStoppedMultiple: 'Usage Guard: 停止中 (複数条件)',
  statusWaitingReset: 'Usage Guard: リセット待機',
  statusResuming: 'Usage Guard: 再開処理中',
  statusStaleCache: 'Usage Guard: 鮮度不足',
  statusLegacyConflict: 'Usage Guard: 既存Skill競合 (安全待機)',
  statusDryRun: 'Usage Guard: Dry-Run',
  statusUnsupported: 'Usage Guard: 未対応対象',
  statusError: 'Usage Guard: エラー',

  // Backward-compatible aliases
  statusActive: 'Usage Guard: 正常稼働',
  statusPaused: 'Usage Guard: 停止中',
  statusConflict: 'Usage Guard: 既存Skill競合 (安全待機)',
  statusStale: 'Usage Guard: 鮮度不足',

  // Tooltips
  tooltipTitle: 'Usage Guard',
  tooltipModeDryRun: 'モード: Dry-Run（実停止なし）',
  tooltipModeActive: 'モード: 有効',
  tooltipLegacyConflict:
    '既存 LaunchAgent (com.devdoglab.usage-guard.host) を検出。競合防止のため実制御を無効化中。',
  tooltipStaleWarning: '警告: Usageキャッシュ鮮度不足のため自動再開を禁止中。',
  tooltipReasonsLabel: '停止理由',
  tooltipNoStops: '停止条件なし',
  tooltipNextReset: '次回リセット',
  tooltipNextTransition: '次回スケジュール切替',
  tooltipClickToOpen: 'クリックで設定パネルを開く',

  // Context Guard
  contextGuardTitle: 'Context Guard',
  contextModeObserveOnly: '観測のみ',
  contextModeDryRun: 'Dry-Run',
  contextModeActive: '有効',
  contextModePaused: '一時停止',
  contextRotationBlockedNativeChat:
    'Orca 1.4.321 では Native Chat のハードフェンスが利用できないため、新世代起動前にオペレーター確認が必要です。',
  contextMigrationApprovalRequired:
    'プロジェクト移行を適用するには明示的な承認が必要です。',
  contextEfficacyNegativeRoi:
    '最適化後の総コストが基準より増加したため（負のROI）、自動適用を抑止しました。',
  contextMonitoringZeroAiCalls: '監視AI呼び出し: 0回（決定論的）',
  contextSemanticAiTitle: '意味的文書分類（オプトインAI）',
  contextSemanticAiEnabled: '意味分類AIを有効化',
  contextSemanticAiInherit: '全体設定を継承',
  contextSemanticAiDisabled: '無効',
  contextSemanticAiHarness: 'ハーネス',
  contextSemanticAiProvider: 'プロバイダー',
  contextSemanticAiModel: 'モデル',
  contextSemanticAiEffort: '推論強度',
  contextSemanticAiEffortFixed: '固定 / 非対応',
  contextSemanticAiMaxCalls: '1回あたりの最大AI呼出数',
  contextSemanticAiSave: '意味分類設定を保存',
  contextSemanticAiCustomModel: 'カスタムモデルID',
};
