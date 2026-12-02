import type { I18nCatalog } from './en.ts';

export const JA_MESSAGES: I18nCatalog = {
  statusActive: 'Usage Guard: 監視中',
  statusDryRun: 'Usage Guard: Dry-Run',
  statusPaused: 'Usage Guard: 停止中',
  statusConflict: 'Usage Guard: 既存Skill稼働中 (安全待機)',
  statusStale: 'Usage Guard: キャッシュ古い',
  tooltipTitle: 'Usage Guard',
  tooltipModeDryRun: 'モード: Dry-Run（実停止なし）',
  tooltipModeActive: 'モード: 有効',
  tooltipLegacyConflict: '既存 LaunchAgent (com.devdoglab.usage-guard.host) を検出。競合防止のため実制御を保留中。',
  tooltipStaleWarning: '警告: Usageキャッシュが古いため自動再開を禁止中。',
  tooltipReasonsLabel: '停止理由',
  tooltipNoStops: '停止条件なし',
};
