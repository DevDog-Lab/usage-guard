/**
 * Usage Guard — Responsive Orca Declarative UI Panel (`"ui": "components"`).
 *
 * Designed for narrow Orca sidebars (250px, 300px, 400px, 600px):
 * - Zero wide fixed-column tables that clip at 250px–300px
 * - Human-readable provider and quota window names (never raw internal keys)
 * - Dynamically generated quota threshold controls for every discovered window, grouped by provider
 * - Full English / Japanese localization matching Orca locale + override
 */
import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  Collapsible,
  EmptyState,
  env,
  Field,
  Heading,
  Input,
  KeyValue,
  plugin,
  Progress,
  read,
  Row,
  Select,
  Separator,
  set,
  Slider,
  Stack,
  Switch,
  Tab,
  Tabs,
  Text,
  type PanelContext,
} from 'orca';
import type { DashboardSnapshot } from './protocol.ts';
import type { ScheduleRule, Weekday } from './core/types.ts';
import {
  buildDynamicQuotaGroups,
  formatProviderName,
  formatVerificationTier,
  formatWindowName,
} from './ui/labels.ts';

const dashboardAtom = atom<DashboardSnapshot | null>(null);
const activeTabAtom = atom<string>('overview');
const auditFilterAtom = atom<'all' | 'health' | 'control' | 'errors'>('all');
const errorBannerAtom = atom<string | null>(null);
const busyAtom = atom<boolean>(false);

// Schedule form atoms (supports both Create & Edit)
const schedEditIdAtom = atom<string | null>(null);
const schedNameAtom = atom<string>('Weekday Peak');
const schedProviderAtom = atom<string>('zai-glm');
const schedTzAtom = atom<string>('Asia/Tokyo');
const schedStartAtom = atom<string>('15:00');
const schedEndAtom = atom<string>('19:00');
const schedAllDayAtom = atom<boolean>(false);
const schedSpecificDateAtom = atom<string>('');
const schedDaysAtom = atom<Record<Weekday, boolean>>({
  0: false,
  1: true,
  2: true,
  3: true,
  4: true,
  5: true,
  6: false,
});

// Direct numeric input drafts for quota thresholds
const quotaDraftsAtom = atom<Record<string, string>>({});

// Override form atoms
const overrideMinsAtom = atom<string>('30');
const overrideReasonAtom = atom<string>('');

// Context Guard form atoms
const ctxProjectPathAtom = atom<string>('');
const ctxBudgetDraftAtom = atom<string>('');
const ctxScEnabledAtom = atom<boolean | null>(null);
const ctxScHarnessAtom = atom<string | null>(null);
const ctxScProviderAtom = atom<string | null>(null);
const ctxScModelAtom = atom<string | null>(null);
const ctxScEffortAtom = atom<string | null>(null);
const ctxScMaxCallsAtom = atom<string | null>(null);
const ctxProjScDraftsAtom = atom<
  Record<
    string,
    {
      readonly mode: 'inherit' | 'enabled' | 'disabled';
      readonly harness?: string;
      readonly provider?: string;
      readonly model?: string;
      readonly effort?: string;
      readonly maxCalls?: string;
    }
  >
>({});

const UI_TEXT = {
  en: {
    title: 'Usage Guard',
    refresh: 'Refresh',
    tabOverview: 'Overview',
    tabUsage: 'Quotas',
    tabSchedules: 'Schedule',
    tabContext: 'Context',
    tabMatrix: 'Support',
    tabAudit: 'Logs',
    loading: 'Loading Usage Guard...',
    conflictTitle: 'Legacy Skill Active',
    conflictBody: 'Live control is paused while the legacy LaunchAgent runs.',
    dryRunTitle: 'Dry-Run Active',
    dryRunBody: 'Evaluating and logging only; no live agents are stopped.',
    techDetails: 'Technical Details',
    masterCard: 'Controls',
    enabledLabel: 'Enable Usage Guard',
    dryRunLabel: 'Dry-Run Mode',
    autoResumeLabel: 'Auto-Resume After Verified Reset',
    autoResumeHint:
      'Automatically resume after a verified quota reset, provided all execution conditions are satisfied.',
    statusBarMode: 'Status Bar',
    modeIconOnly: 'Icon Only',
    modeCompact: 'Compact (Default)',
    modeDetailed: 'Detailed (with Usage)',
    languageLabel: 'Language',
    langAuto: 'Auto (Orca)',
    manualPauseAll: 'Manual Pause (Supported)',
    manualResumeAll: 'Clear Manual Pause',
    overrideTitle: 'Temporary Override',
    overrideDuration: 'Minutes',
    overrideReason: 'Reason',
    overrideAdd: 'Apply Override',
    overrideRevoke: 'Revoke',
    usageCard: 'Active Usage',
    noActiveUsage: 'No active provider usage detected yet.',
    unavailableProviders: 'Unavailable Providers',
    workersCard: 'Monitored Workers',
    noWorkers: 'No active orchestration workers.',
    coordinatorsCard: 'Active Coordinators (Read-only)',
    standaloneChatsCard: 'Standalone Chats (Interrupt & Auto-Resume)',
    standaloneStateWaiting: 'Waiting Reset',
    workerCountLabel: 'workers',
    coordStateWorking: 'Working',
    coordStateIdle: 'Idle',
    coordStateUnknown: 'Unknown',
    openWorkspace: 'Open',
    dismissWorker: 'Dismiss',
    stopCoordinator: 'Stop',
    freshnessCard: 'Cache Freshness & Safety',
    staleMinutes: 'Stale After (min)',
    staleAction: 'When Cache Is Stale',
    staleWarn: 'Warn & Block Auto-Resume',
    staleStop: 'Fail-Safe Stop Workers',
    quotaIntro: 'Thresholds are generated dynamically from detected quota windows.',
    noQuotaWindows: 'No quota windows detected yet.',
    thresholdLabel: 'Stop at %',
    currentUsage: 'Now',
    addScheduleCard: 'Schedule Rule',
    editScheduleCard: 'Edit Schedule Rule',
    ruleName: 'Name',
    targetProvider: 'Provider',
    allProviders: 'All Providers',
    timezone: 'Timezone',
    weekdaysLabel: 'Days',
    presetWeekdays: 'Weekdays',
    presetWeekend: 'Weekend',
    presetEveryDay: 'All',
    presetClear: 'Clear',
    startTime: 'Start (HH:MM)',
    endTime: 'End (HH:MM)',
    overnightHint: 'End earlier than Start spans overnight (anchored to start day).',
    allDay: 'All-Day Stop',
    specificDate: 'Date (optional YYYY-MM-DD)',
    saveRule: 'Save Rule',
    updateRule: 'Update Rule',
    cancelEdit: 'Cancel',
    savedSchedules: 'Saved Schedules',
    noSchedules: 'No schedule rules configured.',
    edit: 'Edit',
    delete: 'Delete',
    matrixNote:
      'Usage acquisition and execution control are tracked separately. Standalone & Coordinator Native Chat stop is read-only (Orca API gap).',
    usageLabel: 'Usage',
    controlLabel: 'Control',
    auditCard: 'Logs',
    clearAudit: 'Clear',
    noAudit: 'No log events recorded.',
    noFilteredAudit: 'No matching log events.',
    filterAll: 'All',
    filterHealth: 'Health',
    filterControl: 'Control',
    filterErrors: 'Errors',
    lastChecked: 'Last Updated:',
    lastResetCheck: 'Last Reset Check:',
    nextResetCheck: 'Next Reset Checks',
    resetGroup5h: '5-Hour Windows',
    resetGroupWeekly: 'Weekly Windows',
    resetGroupOther: 'Other Windows',
    resetTicketsLabel: 'Reset Tickets',
    notRunYet: 'Waiting for next reset',
    unusedReset: 'Unused (reset)',
    forceRestartBtn: 'Force Restart & Resume Projects',
    forceRestartHint: 'Reloads Usage Guard and wakes coordinators for stopped projects.',
    healthOk: 'OK',
    healthWarn: 'Warn',
    healthError: 'Error',
    guardStatus: {
      normal: 'Active',
      disabled: 'Disabled',
      stopped_usage: 'Stopped (Usage)',
      stopped_schedule: 'Stopped (Schedule)',
      stopped_multiple: 'Stopped',
      waiting_reset: 'Waiting Reset',
      resuming: 'Resuming',
      stale_cache: 'Stale Cache',
      legacy_conflict: 'Legacy Active',
      dry_run: 'Dry-Run',
      unsupported: 'Unsupported',
      error: 'Error',
    },
    logKindLabels: {
      health_check: 'Health',
      system: 'System',
      orchestration_stop: 'Stop',
      orchestration_resume: 'Resume',
      hook_deny: 'Blocked',
      hook_allow: 'Allowed',
      conflict_guard: 'Conflict',
      override: 'Override',
      reconcile: 'Reconcile',
      interrupt: 'Interrupt',
      restore: 'Restore',
      continue: 'Continue',
    },
    fresh: 'Fresh',
    aging: 'Aging',
    stale: 'Stale',
    unknown: 'Unknown',
    weekdays: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'],
    surfaceLabels: {
      orchestration_chat_worker: 'Orchestration Chat Worker',
      orchestration_terminal_worker: 'Orchestration Terminal Worker',
      coordinator_chat: 'Coordinator Chat (Read-only)',
      standalone_chat: 'Standalone Chat (Read-only)',
      standalone_terminal: 'Standalone Terminal',
    },
    ctxConfigCard: 'Context Guard Settings',
    ctxModeLabel: 'Default Mode',
    ctxModeObserveOnly: 'Observe Only',
    ctxModeDryRun: 'Dry-Run',
    ctxModeActive: 'Active',
    ctxModePaused: 'Paused',
    ctxBudgetLabel: 'Soft Handoff Budget (tokens)',
    ctxSaveBudget: 'Save',
    ctxEfficacyCard: 'Measured Summary',
    ctxMonitoringAiCalls: 'Monitoring AI Calls',
    ctxZeroChangeSkips: 'Zero-Change Skips',
    ctxArchivedTasks: 'Archived Tasks',
    ctxEstSavings: 'Est. Migration Savings',
    ctxMigrationCard: 'Project Migration & Opt-In',
    ctxProjectPathLabel: 'Project Root Path',
    ctxDryRunBtn: 'Dry-Run',
    ctxApplyBtn: 'Apply',
    ctxRollbackBtn: 'Rollback',
    ctxApprovedMigration: 'Approve Migration',
    ctxAllowAutoRotation: 'Allow Auto-Rotation',
    ctxNoMigrations: 'No projects scanned yet.',
    ctxConflictsLabel: 'Conflicts',
    ctxTokensUnit: 'tokens',
    ctxCoordinatorsCard: 'Coordinator Generations',
    ctxNoCoordinators: 'No coordinator generations tracked yet.',
    ctxOccupancyLabel: 'Context',
    ctxCacheLabel: 'Cache',
    ctxHoldBothWarning: 'Holding both generations (safety gate)',
    ctxRequestRotation: 'Request Rotation',
    ctxConfirmOldFence: 'Confirm Old Fence',
    ctxCancelRotation: 'Cancel Rotation',
    ctxSupportLabel: 'Context',
    ctxSupportObs: 'Obs',
    ctxSupportCache: 'Cache',
    ctxSupportLaunch: 'Launch',
    ctxSupportFence: 'Fence',
    ctxSupportDocs: 'Docs',
    ctxMigStatus: {
      unscanned: 'Unscanned',
      dry_run_ready: 'Dry-Run Ready',
      migrated: 'Migrated',
      rolled_back: 'Rolled Back',
      blocked: 'Blocked',
    },
    ctxCapState: {
      supported: 'Supported',
      partial: 'Partial',
      unsupported: 'Unsupported',
      unknown: 'Unknown',
    },
    ctxBindStatus: {
      active: 'Active',
      draining: 'Draining',
      fenced: 'Fenced',
      retired: 'Retired',
    },
    ctxSemanticCard: 'Semantic Document Classification',
    ctxSemanticEnabled: 'Enable Semantic AI',
    ctxSemanticModeLabel: 'Semantic AI',
    ctxSemanticInherit: 'Inherit Global',
    ctxSemanticOverrideOn: 'Enabled (Override)',
    ctxSemanticOverrideOff: 'Disabled (Override)',
    ctxSemanticHarness: 'Harness',
    ctxSemanticProvider: 'Provider',
    ctxSemanticModel: 'Model',
    ctxSemanticCustomModel: 'Custom Model ID',
    ctxSemanticEffort: 'Effort',
    ctxSemanticEffortFixed: 'Fixed / Not Supported',
    ctxSemanticMaxCalls: 'Max AI Calls per Run (1-50)',
    ctxSemanticSave: 'Save Semantic AI',
    ctxEffortFixedShort: 'fixed',
  },
  ja: {
    title: 'Usage Guard',
    refresh: '更新',
    tabOverview: '概要',
    tabUsage: '利用枠',
    tabSchedules: '時間帯',
    tabContext: '文脈',
    tabMatrix: '対応',
    tabAudit: '履歴',
    loading: '読み込み中...',
    conflictTitle: '既存 Skill 稼働中',
    conflictBody: '競合防止のため実制御を停止しています。',
    dryRunTitle: 'Dry-Run 有効',
    dryRunBody: '判定とログ記録のみ行い、実停止は行いません。',
    techDetails: '詳細な技術情報',
    masterCard: '基本設定',
    enabledLabel: 'Usage Guard を有効化',
    dryRunLabel: 'Dry-Run モード',
    autoResumeLabel: 'リセット確認後の自動再開',
    autoResumeHint:
      '利用枠のリセットを確認し、すべての稼働条件を満たした場合に自動再開します。',
    statusBarMode: 'ステータスバー表示',
    modeIconOnly: 'アイコンのみ',
    modeCompact: 'コンパクト（既定）',
    modeDetailed: '詳細（Usage含む）',
    languageLabel: '表示言語',
    langAuto: '自動（Orca追従）',
    manualPauseAll: '対応対象を手動停止',
    manualResumeAll: '手動停止を解除',
    overrideTitle: '一時的な制限解除',
    overrideDuration: '時間（分）',
    overrideReason: '理由',
    overrideAdd: '適用',
    overrideRevoke: '取消',
    usageCard: '現在の Usage',
    noActiveUsage: '取得済みの Usage はまだありません。',
    unavailableProviders: '未契約・利用不能',
    workersCard: '監視対象 Worker',
    noWorkers: '稼働中のオーケストレーション Worker はありません。',
    coordinatorsCard: '稼働中の司令塔（読み取り専用）',
    standaloneChatsCard: '単独チャット（自動停止＆再開対象）',
    standaloneStateWaiting: '再開待機中',
    workerCountLabel: 'Worker',
    coordStateWorking: '処理中',
    coordStateIdle: '待機中',
    coordStateUnknown: '未取得',
    openWorkspace: '開く',
    dismissWorker: '削除',
    stopCoordinator: '停止',
    freshnessCard: 'キャッシュ鮮度と安全停止',
    staleMinutes: '鮮度切れ判定（分）',
    staleAction: '鮮度不足時の動作',
    staleWarn: '警告＆自動再開を禁止',
    staleStop: '稼働中 Worker を安全停止',
    quotaIntro: '取得できたすべての利用枠ごとに停止閾値を個別設定できます。',
    noQuotaWindows: '利用枠がまだ検出されていません。',
    thresholdLabel: '停止閾値 %',
    currentUsage: '現在',
    addScheduleCard: '時間帯ルールの追加',
    editScheduleCard: '時間帯ルールの編集',
    ruleName: 'ルール名',
    targetProvider: '対象',
    allProviders: 'すべてのプロバイダー',
    timezone: 'タイムゾーン',
    weekdaysLabel: '曜日',
    presetWeekdays: '平日',
    presetWeekend: '週末',
    presetEveryDay: '毎日',
    presetClear: '解除',
    startTime: '開始 (HH:MM)',
    endTime: '終了 (HH:MM)',
    overnightHint: '補足: 終了が開始より前の場合は開始曜日に紐づく日付またぎになります。',
    allDay: '終日停止',
    specificDate: '特定日付 (任意 YYYY-MM-DD)',
    saveRule: 'ルールを保存',
    updateRule: 'ルールを更新',
    cancelEdit: 'キャンセル',
    savedSchedules: '登録済みルール',
    noSchedules: '時間帯ルールはまだありません。',
    edit: '編集',
    delete: '削除',
    matrixNote:
      'Usage取得と実行制御の対応は別管理です。司令塔・独立 Native Chat の直接停止は Orca 公式 API 未提供のため読み取り専用です。',
    usageLabel: 'Usage取得',
    controlLabel: '実行制御',
    auditCard: 'ログ履歴（機密マスク済み）',
    clearAudit: '消去',
    noAudit: 'ログはまだありません。',
    noFilteredAudit: '該当するログはありません。',
    filterAll: 'すべて',
    filterHealth: '点検',
    filterControl: '制御',
    filterErrors: '異常',
    lastChecked: '最終更新日時：',
    lastResetCheck: '最終点検日時：',
    nextResetCheck: '次回点検予定',
    resetGroup5h: '5時間枠',
    resetGroupWeekly: '1週間枠',
    resetGroupOther: 'その他の枠',
    resetTicketsLabel: 'リセットチケット',
    notRunYet: 'リセット待ち',
    unusedReset: '未使用（リセット済み）',
    forceRestartBtn: '強制リスタート＆全プロジェクト再開',
    forceRestartHint: 'プラグインを再起動し、停止中プロジェクトの司令塔を起床させます。',
    healthOk: '正常',
    healthWarn: '注意',
    healthError: '異常',
    guardStatus: {
      normal: '正常稼働',
      disabled: '無効',
      stopped_usage: '停止中 (Usage)',
      stopped_schedule: '停止中 (時間帯)',
      stopped_multiple: '停止中',
      waiting_reset: 'リセット待機',
      resuming: '再開中',
      stale_cache: '鮮度不足',
      legacy_conflict: '競合待機',
      dry_run: 'Dry-Run',
      unsupported: '未対応',
      error: 'エラー',
    },
    logKindLabels: {
      health_check: '点検',
      system: 'システム',
      orchestration_stop: '停止',
      orchestration_resume: '再開',
      hook_deny: 'ブロック',
      hook_allow: '許可',
      conflict_guard: '競合',
      override: '一時解除',
      reconcile: '再調整',
      interrupt: '中断',
      restore: '復帰',
      continue: '継続',
    },
    fresh: '新鮮',
    aging: 'やや古い',
    stale: '古い',
    unknown: '不明',
    weekdays: ['日', '月', '火', '水', '木', '金', '土'],
    surfaceLabels: {
      orchestration_chat_worker: 'オーケストレーション Chat Worker',
      orchestration_terminal_worker: 'オーケストレーション Terminal Worker',
      coordinator_chat: '司令塔 Chat（読み取り専用）',
      standalone_chat: '独立 Chat（読み取り専用）',
      standalone_terminal: '独立 Terminal',
    },
    ctxConfigCard: 'Context Guard 設定',
    ctxModeLabel: '既定モード',
    ctxModeObserveOnly: '観測のみ',
    ctxModeDryRun: 'Dry-Run',
    ctxModeActive: '有効',
    ctxModePaused: '一時停止',
    ctxBudgetLabel: 'ハンドオフ目安上限（tokens）',
    ctxSaveBudget: '保存',
    ctxEfficacyCard: '実測サマリー',
    ctxMonitoringAiCalls: '監視AI呼び出し',
    ctxZeroChangeSkips: '変更なしスキップ',
    ctxArchivedTasks: 'アーカイブ済みタスク',
    ctxEstSavings: '推定移行削減量',
    ctxMigrationCard: 'プロジェクト移行・オプトイン',
    ctxProjectPathLabel: 'プロジェクトパス',
    ctxDryRunBtn: 'Dry-Run',
    ctxApplyBtn: '適用',
    ctxRollbackBtn: 'ロールバック',
    ctxApprovedMigration: '移行を承認',
    ctxAllowAutoRotation: '自動ローテーションを許可',
    ctxNoMigrations: 'まだスキャンされたプロジェクトはありません。',
    ctxConflictsLabel: '競合・注意',
    ctxTokensUnit: 'tokens',
    ctxCoordinatorsCard: '司令塔の世代管理',
    ctxNoCoordinators: '追跡中の司令塔世代はありません。',
    ctxOccupancyLabel: '占有率',
    ctxCacheLabel: 'キャッシュ',
    ctxHoldBothWarning: '安全ゲートにより両世代を保留中',
    ctxRequestRotation: '世代交代を要求',
    ctxConfirmOldFence: '旧世代停止を確認',
    ctxCancelRotation: '交代を中止',
    ctxSupportLabel: 'コンテキスト対応',
    ctxSupportObs: '観測',
    ctxSupportCache: 'キャッシュ',
    ctxSupportLaunch: '起動',
    ctxSupportFence: '停止保護',
    ctxSupportDocs: '文書',
    ctxMigStatus: {
      unscanned: '未スキャン',
      dry_run_ready: 'Dry-Run済',
      migrated: '移行済み',
      rolled_back: '巻戻し済',
      blocked: 'ブロック中',
    },
    ctxCapState: {
      supported: '対応',
      partial: '一部対応',
      unsupported: '未対応',
      unknown: '不明',
    },
    ctxBindStatus: {
      active: '稼働中',
      draining: '終了待ち',
      fenced: '隔離済み',
      retired: '退役済み',
    },
    ctxSemanticCard: '意味的文書分類（オプトインAI）',
    ctxSemanticEnabled: '意味分類AIを有効化',
    ctxSemanticModeLabel: '意味分類AI',
    ctxSemanticInherit: '全体設定を継承',
    ctxSemanticOverrideOn: '有効（個別設定）',
    ctxSemanticOverrideOff: '無効（個別設定）',
    ctxSemanticHarness: 'ハーネス',
    ctxSemanticProvider: 'プロバイダー',
    ctxSemanticModel: 'モデル',
    ctxSemanticCustomModel: 'カスタムモデルID',
    ctxSemanticEffort: '推論強度',
    ctxSemanticEffortFixed: '固定 / 非対応',
    ctxSemanticMaxCalls: '最大AI呼出数 / 回 (1-50)',
    ctxSemanticSave: '意味分類設定を保存',
    ctxEffortFixedShort: '固定',
  },
} as const;

function pickLang(snap: DashboardSnapshot | null): 'en' | 'ja' {
  const override = snap?.config.locale;
  if (override === 'en' || override === 'ja') return override;
  return env.locale.toLowerCase().startsWith('ja') ? 'ja' : 'en';
}

function formatDateTime(epochMs: number | null): string {
  if (epochMs === null || !Number.isFinite(epochMs)) return '—';
  try {
    return new Intl.DateTimeFormat('ja-JP', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(new Date(epochMs));
  } catch {
    return '—';
  }
}

function formatCountdown(
  targetAt: number | null,
  now: number,
  lang: 'en' | 'ja',
): { readonly text: string; readonly overdue: boolean } {
  if (targetAt === null || !Number.isFinite(targetAt)) {
    return { text: '—', overdue: false };
  }
  const diffMs = targetAt - now;
  if (diffMs <= 0) {
    const overdueMins = Math.floor(Math.abs(diffMs) / 60_000);
    if (overdueMins < 1) {
      return { text: lang === 'ja' ? '点検中' : 'Due', overdue: false };
    }
    const overText =
      overdueMins >= 60
        ? `${Math.floor(overdueMins / 60)}h${overdueMins % 60}m`
        : `${overdueMins}m`;
    return {
      text: lang === 'ja' ? `遅延 +${overText}` : `Late +${overText}`,
      overdue: true,
    };
  }
  const totalMins = Math.ceil(diffMs / 60_000);
  if (totalMins >= 24 * 60) {
    const days = Math.floor(totalMins / (24 * 60));
    const hours = Math.floor((totalMins % (24 * 60)) / 60);
    return { text: hours > 0 ? `${days}d${hours}h` : `${days}d`, overdue: false };
  }
  if (totalMins >= 60) {
    const hours = Math.floor(totalMins / 60);
    const mins = totalMins % 60;
    return { text: mins > 0 ? `${hours}h${mins}m` : `${hours}h`, overdue: false };
  }
  return { text: `${totalMins}m`, overdue: false };
}

function formatScheduledResetLabel(
  provider: string,
  quotaKey: string,
  lang: 'en' | 'ja',
): string {
  if (provider === 'antigravity') {
    const k = quotaKey.toLowerCase();
    if (k.includes(':gemini-')) return 'Antigravity (Gemini)';
    if (k.includes(':3p-')) return 'Antigravity (3P)';
  }
  return formatProviderName(provider, lang);
}

function sortUsageWindows<T extends { readonly windowKind: string; readonly quotaKey: string }>(
  windows: readonly T[],
): readonly T[] {
  const rank = (kind: string): number => {
    if (kind === 'session') return 0;
    if (kind === 'daily') return 1;
    if (kind === 'weekly') return 2;
    if (kind === 'monthly') return 3;
    return 4;
  };
  return [...windows].sort((a, b) => {
    const diff = rank(a.windowKind) - rank(b.windowKind);
    if (diff !== 0) return diff;
    // Within Antigravity, put Gemini before 3P consistently
    const aIsGemini = a.quotaKey.includes(':gemini-') ? 0 : 1;
    const bIsGemini = b.quotaKey.includes(':gemini-') ? 0 : 1;
    if (aIsGemini !== bIsGemini) return aIsGemini - bIsGemini;
    return a.quotaKey.localeCompare(b.quotaKey);
  });
}

function windowPeriodLabel(
  windowKind: string,
  lang: 'en' | 'ja',
): { label: string; tone: 'accent' | 'warning' | 'neutral' } {
  if (windowKind === 'session') {
    return { label: '5h', tone: 'accent' };
  }
  if (windowKind === 'weekly') {
    return { label: lang === 'ja' ? '週' : 'Wk', tone: 'warning' };
  }
  if (windowKind === 'monthly') {
    return { label: lang === 'ja' ? '月' : 'Mo', tone: 'neutral' };
  }
  if (windowKind === 'daily') {
    return { label: lang === 'ja' ? '日' : 'Day', tone: 'neutral' };
  }
  return { label: lang === 'ja' ? '他' : 'Other', tone: 'neutral' };
}

interface UsageDisplayGroup {
  readonly key: string;
  readonly label: string;
  readonly freshnessState: string;
  readonly windows: DashboardSnapshot['usage'][number]['snapshot']['windows'];
  readonly resetCredits?: DashboardSnapshot['usage'][number]['snapshot']['resetCredits'];
}

function buildUsageDisplayGroups(
  activeUsage: readonly DashboardSnapshot['usage'][number][],
  lang: 'en' | 'ja',
): readonly UsageDisplayGroup[] {
  const groups: UsageDisplayGroup[] = [];
  for (const u of activeUsage) {
    if (u.snapshot.provider === 'antigravity') {
      const geminiWins = u.snapshot.windows.filter((w) => w.quotaKey.toLowerCase().includes(':gemini-'));
      const thirdPartyWins = u.snapshot.windows.filter((w) => w.quotaKey.toLowerCase().includes(':3p-'));
      const otherWins = u.snapshot.windows.filter(
        (w) =>
          !w.quotaKey.toLowerCase().includes(':gemini-') &&
          !w.quotaKey.toLowerCase().includes(':3p-'),
      );
      if (geminiWins.length > 0) {
        groups.push({
          key: `${u.snapshot.source}:antigravity:gemini`,
          label: lang === 'ja' ? 'Antigravity（Gemini）' : 'Antigravity (Gemini)',
          freshnessState: u.freshness.state,
          windows: geminiWins,
        });
      }
      if (thirdPartyWins.length > 0) {
        groups.push({
          key: `${u.snapshot.source}:antigravity:3p`,
          label: lang === 'ja' ? 'Antigravity（3P）' : 'Antigravity (3P)',
          freshnessState: u.freshness.state,
          windows: thirdPartyWins,
        });
      }
      if (otherWins.length > 0) {
        groups.push({
          key: `${u.snapshot.source}:antigravity:other`,
          label: formatProviderName('antigravity', lang),
          freshnessState: u.freshness.state,
          windows: otherWins,
        });
      }
      continue;
    }
    groups.push({
      key: `${u.snapshot.source}:${u.snapshot.provider}`,
      label: formatProviderName(u.snapshot.provider, lang),
      freshnessState: u.freshness.state,
      windows: u.snapshot.windows,
      ...(u.snapshot.resetCredits ? { resetCredits: u.snapshot.resetCredits } : {}),
    });
  }
  return groups;
}

function freshnessLabel(state: string, L: (typeof UI_TEXT)['en'] | (typeof UI_TEXT)['ja']): string {
  if (state === 'fresh') return L.fresh;
  if (state === 'aging') return L.aging;
  if (state === 'stale') return L.stale;
  return L.unknown;
}

function guardStatusBadgeInfo(
  snap: DashboardSnapshot,
  L: (typeof UI_TEXT)['en'] | (typeof UI_TEXT)['ja'],
): { label: string; tone: 'success' | 'warning' | 'danger' | 'neutral' | 'accent' } {
  if (!snap.config.enabled) {
    return { label: L.guardStatus.disabled, tone: 'neutral' };
  }
  switch (snap.statusKind) {
    case 'normal':
      return { label: L.guardStatus.normal, tone: 'success' };
    case 'stopped_usage':
      return { label: L.guardStatus.stopped_usage, tone: 'warning' };
    case 'stopped_schedule':
      return { label: L.guardStatus.stopped_schedule, tone: 'warning' };
    case 'stopped_multiple':
      return { label: L.guardStatus.stopped_multiple, tone: 'warning' };
    case 'waiting_reset':
      return { label: L.guardStatus.waiting_reset, tone: 'warning' };
    case 'resuming':
      return { label: L.guardStatus.resuming, tone: 'accent' };
    case 'stale_cache':
      return { label: L.guardStatus.stale_cache, tone: 'warning' };
    case 'legacy_conflict':
      return { label: L.guardStatus.legacy_conflict, tone: 'warning' };
    case 'dry_run':
      return { label: L.guardStatus.dry_run, tone: 'neutral' };
    case 'unsupported':
      return { label: L.guardStatus.unsupported, tone: 'neutral' };
    case 'error':
      return { label: L.guardStatus.error, tone: 'danger' };
  }
}

function isErrorAuditEntry(e: DashboardSnapshot['auditEntries'][number]): boolean {
  const joined = `${e.reasonCodes.join(' ')} ${e.outcome}`.toLowerCase();
  return (
    joined.includes('error') ||
    joined.includes('fail') ||
    joined.includes('unhealthy') ||
    joined.includes('unavailable') ||
    joined.includes('uncertain') ||
    joined.includes('anomaly') ||
    joined.includes('stale')
  );
}

function auditBadgeTone(
  e: DashboardSnapshot['auditEntries'][number],
): 'success' | 'warning' | 'danger' | 'neutral' | 'accent' {
  if (isErrorAuditEntry(e)) return 'danger';
  if (e.eventKind === 'health_check') return 'success';
  if (e.eventKind === 'orchestration_stop' || e.eventKind === 'hook_deny' || e.eventKind === 'conflict_guard') {
    return 'warning';
  }
  if (e.eventKind === 'orchestration_resume') return 'accent';
  return 'neutral';
}

async function callWorker(name: string, input?: unknown): Promise<void> {
  set(busyAtom, true);
  set(errorBannerAtom, null);
  try {
    const raw = (await plugin.request(name, input as never)) as unknown;
    if (raw && typeof raw === 'object') {
      const obj = raw as Record<string, unknown>;
      if (obj['dashboard'] && typeof obj['dashboard'] === 'object') {
        set(dashboardAtom, obj['dashboard'] as DashboardSnapshot);
      } else {
        set(dashboardAtom, raw as DashboardSnapshot);
      }
      const nestedResult =
        obj['result'] && typeof obj['result'] === 'object'
          ? (obj['result'] as Record<string, unknown>)
          : null;
      if (nestedResult && nestedResult['ok'] === false && typeof nestedResult['error'] === 'string') {
        set(errorBannerAtom, nestedResult['error']);
      } else if (obj['ok'] === false && typeof obj['reason'] === 'string') {
        set(errorBannerAtom, obj['reason']);
      }
    }
  } catch (err) {
    set(errorBannerAtom, err instanceof Error ? err.message : String(err));
  } finally {
    set(busyAtom, false);
  }
}

export function setup(ctx: PanelContext): void {
  void callWorker('dashboard.get');
  ctx.subscriptions.push(
    plugin.on('dashboard.updated', (payload) => {
      if (payload && typeof payload === 'object') {
        set(dashboardAtom, payload as unknown as DashboardSnapshot);
      }
    }),
  );
}

export default function UsageGuardPanel() {
  const snap = read(dashboardAtom);
  const tab = read(activeTabAtom);
  const auditFilter = read(auditFilterAtom);
  const errBanner = read(errorBannerAtom);
  const busy = read(busyAtom);
  const lang = pickLang(snap);
  const L = UI_TEXT[lang];

  if (!snap) {
    return (
      <Stack gap="sm">
        <Heading level={3}>{L.title}</Heading>
        <Text muted size="sm">{L.loading}</Text>
      </Stack>
    );
  }

  const isManuallyPausedAll = snap.manualPausedTargets.includes('*');
  const activeUsage = snap.usage.filter((u) => u.snapshot.status === 'ok');
  const unavailableUsage = snap.usage.filter((u) => u.snapshot.status !== 'ok');
  const quotaGroups = buildDynamicQuotaGroups(
    snap.usage.map((u) => u.snapshot),
    snap.config.quotaRules,
    lang,
  );
  const quotaDrafts = read(quotaDraftsAtom);
  const editingScheduleId = read(schedEditIdAtom);

  const resetScheduleForm = () => {
    set(schedEditIdAtom, null);
    set(schedNameAtom, lang === 'ja' ? '平日ピーク停止' : 'Weekday Peak');
    set(schedProviderAtom, 'zai-glm');
    set(schedTzAtom, 'Asia/Tokyo');
    set(schedStartAtom, '15:00');
    set(schedEndAtom, '19:00');
    set(schedAllDayAtom, false);
    set(schedSpecificDateAtom, '');
    set(schedDaysAtom, { 0: false, 1: true, 2: true, 3: true, 4: true, 5: true, 6: false });
  };

  const loadScheduleForEdit = (rule: ScheduleRule) => {
    set(schedEditIdAtom, rule.id);
    set(schedNameAtom, rule.name);
    set(schedProviderAtom, rule.targetProviders?.[0] ?? '*');
    set(schedTzAtom, rule.timezone);
    set(schedAllDayAtom, Boolean(rule.allDay));
    set(schedStartAtom, rule.startTime ?? '15:00');
    set(schedEndAtom, rule.endTime ?? '19:00');
    set(schedSpecificDateAtom, rule.specificDates?.[0] ?? '');
    const wdSet = new Set(rule.weekdays ?? []);
    set(schedDaysAtom, {
      0: wdSet.has(0),
      1: wdSet.has(1),
      2: wdSet.has(2),
      3: wdSet.has(3),
      4: wdSet.has(4),
      5: wdSet.has(5),
      6: wdSet.has(6),
    });
  };

  const statusBadge = guardStatusBadgeInfo(snap, L);
  const lastUpdatedAt = snap.health?.lastTickAt ?? snap.generatedAt;
  const nextCheckByQuotaKey = new Map(
    (snap.health?.scheduledResetChecks ?? []).map((item) => [item.quotaKey, item.nextCheckAt]),
  );
  const filteredAuditEntries = [...snap.auditEntries]
    .reverse()
    .filter((e) => {
      if (auditFilter === 'all') return true;
      if (auditFilter === 'errors') return isErrorAuditEntry(e);
      if (auditFilter === 'health') {
        return e.eventKind === 'health_check' || e.eventKind === 'system' || e.eventKind === 'reconcile';
      }
      return (
        e.eventKind === 'orchestration_stop' ||
        e.eventKind === 'orchestration_resume' ||
        e.eventKind === 'hook_deny' ||
        e.eventKind === 'conflict_guard' ||
        e.eventKind === 'override'
      );
    })
    .slice(0, 100);

  return (
    <Stack gap="sm">
      <Stack gap="xs">
        <Row justify="between" align="center" wrap>
          <Heading level={3}>{L.title}</Heading>
          <Button
            size="xs"
            variant="outline"
            icon="refresh"
            disabled={busy}
            onPress={() => void callWorker('refresh.now')}
          >
            {L.refresh}
          </Button>
        </Row>
        <Row justify="between" align="center" wrap>
          <Badge tone={statusBadge.tone}>{statusBadge.label}</Badge>
          <Text size="xs" muted>
            {L.lastChecked}{formatDateTime(lastUpdatedAt)}
          </Text>
        </Row>
      </Stack>

      {errBanner ? <Callout tone="danger">{errBanner}</Callout> : null}
      {snap.lastError ? <Callout tone="danger">{snap.lastError}</Callout> : null}

      <Tabs
        label={L.title}
        value={tab}
        onChange={(next) => set(activeTabAtom, next)}
      >
        {/* TAB 1: OVERVIEW */}
        <Tab value="overview" label={L.tabOverview}>
          <Stack gap="sm">
            {snap.legacyConflict.active ? (
              <Callout tone="warning" title={L.conflictTitle}>
                {L.conflictBody}
              </Callout>
            ) : null}

            {snap.config.dryRun ? (
              <Callout tone="neutral" title={L.dryRunTitle}>
                {L.dryRunBody}
              </Callout>
            ) : null}

            <Card title={L.usageCard}>
              <Stack gap="sm">
                {activeUsage.length === 0 ? (
                  <Text muted size="sm">{L.noActiveUsage}</Text>
                ) : (
                  buildUsageDisplayGroups(activeUsage, lang).map((group) => (
                    <Stack key={group.key} gap="xs">
                      <Row justify="between" align="center" wrap>
                        <Text weight="semibold" size="sm">
                          {group.label}
                        </Text>
                        <Badge
                          tone={
                            group.freshnessState === 'fresh'
                              ? 'success'
                              : group.freshnessState === 'stale'
                                ? 'warning'
                                : 'neutral'
                          }
                        >
                          {freshnessLabel(group.freshnessState, L)}
                        </Badge>
                      </Row>
                      {sortUsageWindows(group.windows).map((w) => {
                        const winLabel = formatWindowName(
                          w.quotaKey,
                          w.windowKind,
                          w.windowMinutes,
                          lang,
                        );
                        const pctText = w.usedPercent !== null ? `${Math.round(w.usedPercent)}%` : '—';
                        const period = windowPeriodLabel(w.windowKind, lang);
                        const scheduledAt =
                          nextCheckByQuotaKey.get(w.quotaKey) ??
                          (w.resetsAt !== null && w.resetsAt > 0
                            ? w.resetsAt + 60_000
                            : null);
                        const countdown = formatCountdown(scheduledAt, snap.generatedAt, lang);
                        return (
                          <Row key={w.quotaKey} gap="xs" align="center" wrap={false}>
                            <Box width={22}>
                              <Text size="xs" weight="medium" tone={period.tone}>{period.label}</Text>
                            </Box>
                            <Box grow>
                              <Progress label={winLabel} labelHidden value={w.usedPercent ?? 0} />
                            </Box>
                            <Box width={32}>
                              <Text size="xs" weight="medium" tone={period.tone}>{pctText}</Text>
                            </Box>
                            <Box width={58}>
                              <Text
                                size="xs"
                                tone={countdown.overdue ? 'danger' : undefined}
                                muted={!countdown.overdue}
                                weight={countdown.overdue ? 'semibold' : 'regular'}
                              >
                                {countdown.text}
                              </Text>
                            </Box>
                          </Row>
                        );
                      })}
                      {group.resetCredits ? (
                        <Row justify="between" align="center" wrap>
                          <Text size="xs" muted>{L.resetTicketsLabel}</Text>
                          <Text size="xs" weight="medium">
                            {lang === 'ja'
                              ? `${group.resetCredits.availableCount}枚${group.resetCredits.nextExpiresAt ? ` (期限 ${formatDateTime(group.resetCredits.nextExpiresAt)})` : ''}`
                              : `${group.resetCredits.availableCount}${group.resetCredits.nextExpiresAt ? ` (exp ${formatDateTime(group.resetCredits.nextExpiresAt)})` : ''}`}
                          </Text>
                        </Row>
                      ) : null}
                      <Separator />
                    </Stack>
                  ))
                )}

                <Stack gap="xs">
                  <Row justify="between" align="center" wrap>
                    <Text size="xs" muted>
                      {L.lastResetCheck}
                      {snap.health?.lastResetCheckAt
                        ? formatDateTime(snap.health.lastResetCheckAt)
                        : L.notRunYet}
                    </Text>
                    {snap.health?.lastResetCheckAt ? (
                      <Badge
                        tone={
                          snap.health.lastResetCheckStatus === 'ok'
                            ? 'success'
                            : snap.health.lastResetCheckStatus === 'warning'
                              ? 'warning'
                              : 'danger'
                        }
                      >
                        {snap.health.lastResetCheckStatus === 'ok'
                          ? L.healthOk
                          : snap.health.lastResetCheckStatus === 'warning'
                            ? L.healthWarn
                            : L.healthError}
                      </Badge>
                    ) : null}
                  </Row>
                  <Stack gap="none">
                    <Button
                      size="xs"
                      variant="outline"
                      tone="warning"
                      icon="refresh"
                      disabled={busy}
                      onPress={() => void callWorker('guard.forceRestartAndResume')}
                    >
                      {L.forceRestartBtn}
                    </Button>
                    <Text size="xs" muted>{L.forceRestartHint}</Text>
                  </Stack>
                </Stack>

                {unavailableUsage.length > 0 ? (
                  <Collapsible title={`${L.unavailableProviders} (${unavailableUsage.length})`}>
                    <Stack gap="xs">
                      {unavailableUsage.map((u) => (
                        <Row
                          key={`${u.snapshot.source}:${u.snapshot.provider}`}
                          justify="between"
                          align="center"
                        >
                          <Text size="xs" muted>
                            {formatProviderName(u.snapshot.provider, lang)}
                          </Text>
                          <Badge tone="neutral">{L.unknown}</Badge>
                        </Row>
                      ))}
                    </Stack>
                  </Collapsible>
                ) : null}
              </Stack>
            </Card>

            {(snap.coordinators?.length ?? 0) > 0 ? (
              <Card title={L.coordinatorsCard}>
                <Stack gap="xs">
                  {snap.coordinators.map((c) => {
                    const projectLabel = c.projectName
                      ? c.workspaceName && c.workspaceName !== c.projectName
                        ? `${c.projectName} · ${c.workspaceName}`
                        : c.projectName
                      : c.runId;
                    return (
                      <Box key={c.runId} border radius="sm" padding="sm">
                        <Stack gap="xs">
                          <Row justify="between" align="center" wrap>
                            <Text weight="semibold" size="sm">
                              {projectLabel}
                            </Text>
                            <Badge tone={c.state === 'working' ? 'accent' : 'neutral'}>
                              {c.state === 'working'
                                ? L.coordStateWorking
                                : c.state === 'done'
                                  ? L.coordStateIdle
                                  : L.coordStateUnknown}
                            </Badge>
                          </Row>
                          {c.threadTitle ? (
                            <Text size="xs" weight="medium">
                              {c.threadTitle}
                            </Text>
                          ) : null}
                          <Row justify="between" align="center" wrap>
                            <Text size="xs" muted>
                              {c.agent ? `${formatProviderName(c.agent, lang)} · ` : ''}
                              {lang === 'ja'
                                ? `${L.workerCountLabel} ${c.activeWorkerCount}件`
                                : `${c.activeWorkerCount} ${L.workerCountLabel}`}
                            </Text>
                            <Row gap="xs" align="center">
                              {c.sessionId ? (
                                <Button
                                  size="xs"
                                  variant="outline"
                                  tone="danger"
                                  disabled={busy}
                                  onPress={() =>
                                    void callWorker('coordinator.stopNow', {
                                      sessionId: c.sessionId,
                                      projectName: c.projectName,
                                      runId: c.runId,
                                    })
                                  }
                                >
                                  {L.stopCoordinator}
                                </Button>
                              ) : null}
                              {c.worktreeId ? (
                                <Button
                                  size="xs"
                                  variant="outline"
                                  disabled={busy}
                                  onPress={() =>
                                    void callWorker('worker.open', {
                                      worktreeId: c.worktreeId,
                                      terminalHandle: null,
                                    })
                                  }
                                >
                                  {L.openWorkspace}
                                </Button>
                              ) : null}
                            </Row>
                          </Row>
                        </Stack>
                      </Box>
                    );
                  })}
                </Stack>
              </Card>
            ) : null}

            <Card title={L.workersCard}>
              {snap.workers.length === 0 ? (
                <Text muted size="sm">{L.noWorkers}</Text>
              ) : (
                <Stack gap="xs">
                  {snap.workers.map((w) => {
                    const projectLabel = w.projectName
                      ? w.workspaceName && w.workspaceName !== w.projectName
                        ? `${w.projectName} · ${w.workspaceName}`
                        : w.projectName
                      : null;
                    const canOpen = Boolean(
                      (w.terminalHandle && w.terminalHandle.startsWith('term_')) || w.worktreeId,
                    );
                    return (
                      <Box key={w.dispatchId} border radius="sm" padding="sm">
                        <Stack gap="xs">
                          <Row justify="between" align="center" wrap>
                            <Text weight="semibold" size="sm">
                              {projectLabel ??
                                `${formatProviderName(w.agent ?? 'unknown', lang)}${w.model ? ` · ${w.model}` : ''}`}
                            </Text>
                            <Badge tone={w.resumeUncertain ? 'danger' : w.stopConfirmed ? 'warning' : 'neutral'}>
                              {w.resumeUncertain ? 'UNCERTAIN' : w.state}
                            </Badge>
                          </Row>
                          {w.threadTitle ? (
                            <Text size="xs" weight="medium">
                              {w.threadTitle}
                            </Text>
                          ) : null}
                          <Row justify="between" align="center" wrap>
                            <Text size="xs" muted>
                              {formatProviderName(w.agent ?? 'unknown', lang)}
                              {w.model ? ` · ${w.model}` : ''}
                            </Text>
                            <Row gap="xs" align="center">
                              {w.trackedByGuard && (w.stopConfirmed || w.holdReason) ? (
                                <Button
                                  size="xs"
                                  variant="outline"
                                  tone="danger"
                                  disabled={busy}
                                  onPress={() =>
                                    void callWorker('worker.dismiss', {
                                      dispatchId: w.dispatchId,
                                    })
                                  }
                                >
                                  {L.dismissWorker}
                                </Button>
                              ) : null}
                              {canOpen ? (
                                <Button
                                  size="xs"
                                  variant="outline"
                                  disabled={busy}
                                  onPress={() =>
                                    void callWorker('worker.open', {
                                      worktreeId: w.worktreeId,
                                      terminalHandle: w.terminalHandle,
                                    })
                                  }
                                >
                                  {L.openWorkspace}
                                </Button>
                              ) : null}
                            </Row>
                          </Row>
                          {w.stopReasons.length > 0 || w.holdReason ? (
                            <Text size="xs" tone="warning">
                              {[...w.stopReasons, ...(w.holdReason ? [`hold:${w.holdReason}`] : [])].join(', ')}
                            </Text>
                          ) : null}
                        </Stack>
                      </Box>
                    );
                  })}
                </Stack>
              )}
            </Card>

            {(snap.standaloneChats?.length ?? 0) > 0 ? (
              <Card title={L.standaloneChatsCard}>
                <Stack gap="xs">
                  {(snap.standaloneChats ?? []).map((sc) => {
                    const projectLabel = sc.projectName
                      ? sc.workspaceName && sc.workspaceName !== sc.projectName
                        ? `${sc.projectName} · ${sc.workspaceName}`
                        : sc.projectName
                      : sc.sessionId;
                    return (
                      <Box key={sc.sessionId} border radius="sm" padding="sm">
                        <Stack gap="xs">
                          <Row justify="between" align="center" wrap>
                            <Text weight="semibold" size="sm">
                              {projectLabel}
                            </Text>
                            <Badge
                              tone={
                                sc.trackedByGuard && sc.stopConfirmed
                                  ? 'warning'
                                  : sc.state === 'working'
                                    ? 'accent'
                                    : 'neutral'
                              }
                            >
                              {sc.trackedByGuard && sc.stopConfirmed
                                ? L.standaloneStateWaiting
                                : sc.state === 'working'
                                  ? L.coordStateWorking
                                  : L.coordStateIdle}
                            </Badge>
                          </Row>
                          {sc.threadTitle ? (
                            <Text size="xs" weight="medium">
                              {sc.threadTitle}
                            </Text>
                          ) : null}
                          <Row justify="between" align="center" wrap>
                            <Text size="xs" muted>
                              {sc.agent ? formatProviderName(sc.agent, lang) : L.unknown}
                            </Text>
                            <Row gap="xs" align="center">
                              {sc.trackedByGuard ? (
                                <Button
                                  size="xs"
                                  variant="outline"
                                  tone="danger"
                                  disabled={busy}
                                  onPress={() =>
                                    void callWorker('standalone.dismiss', {
                                      sessionId: sc.sessionId,
                                    })
                                  }
                                >
                                  {L.dismissWorker}
                                </Button>
                              ) : sc.state === 'working' ? (
                                <Button
                                  size="xs"
                                  variant="outline"
                                  tone="danger"
                                  disabled={busy}
                                  onPress={() =>
                                    void callWorker('standalone.stopNow', {
                                      sessionId: sc.sessionId,
                                      projectName: sc.projectName,
                                    })
                                  }
                                >
                                  {L.stopCoordinator}
                                </Button>
                              ) : null}
                              {sc.worktreeId ? (
                                <Button
                                  size="xs"
                                  variant="outline"
                                  disabled={busy}
                                  onPress={() =>
                                    void callWorker('worker.open', {
                                      worktreeId: sc.worktreeId,
                                      terminalHandle: null,
                                    })
                                  }
                                >
                                  {L.openWorkspace}
                                </Button>
                              ) : null}
                            </Row>
                          </Row>
                          {sc.holdReason ? (
                            <Text size="xs" tone="warning">
                              {`hold:${sc.holdReason}`}
                            </Text>
                          ) : null}
                        </Stack>
                      </Box>
                    );
                  })}
                </Stack>
              </Card>
            ) : null}

            <Card title={L.masterCard}>
              <Stack gap="sm">
                <Switch
                  label={L.enabledLabel}
                  checked={snap.config.enabled}
                  disabled={busy}
                  onChange={(checked) => void callWorker('config.patch', { enabled: checked })}
                />
                <Switch
                  label={L.dryRunLabel}
                  checked={snap.config.dryRun}
                  disabled={busy}
                  onChange={(checked) => void callWorker('config.patch', { dryRun: checked })}
                />
                <Stack gap="none">
                  <Switch
                    label={L.autoResumeLabel}
                    checked={snap.config.autoResume}
                    disabled={busy}
                    onChange={(checked) => void callWorker('config.patch', { autoResume: checked })}
                  />
                  <Text size="xs" muted>{L.autoResumeHint}</Text>
                </Stack>
                <Stack gap="none">
                  <Switch
                    label={
                      lang === 'ja'
                        ? '空き Run へ自動権限紐付け'
                        : 'Auto-bind vacant Runs'
                    }
                    checked={snap.config.autoBindVacantRuns !== false}
                    disabled={busy}
                    onChange={(checked) =>
                      void callWorker('config.patch', { autoBindVacantRuns: checked })
                    }
                  />
                  <Text size="xs" muted>
                    {lang === 'ja'
                      ? '司令塔が空の Run を自動再開時に自動紐付け（既存司令塔は乗っ取りません）'
                      : 'Automatically bind vacant Runs on resume (never usurps active coordinators)'}
                  </Text>
                </Stack>
                <Select
                  label={L.statusBarMode}
                  value={snap.config.statusBarMode}
                  options={[
                    { value: 'icon_only', label: L.modeIconOnly },
                    { value: 'compact', label: L.modeCompact },
                    { value: 'detailed', label: L.modeDetailed },
                  ]}
                  onChange={(val) =>
                    void callWorker('config.patch', { statusBarMode: val })
                  }
                />
                <Select
                  label={L.languageLabel}
                  value={snap.config.locale}
                  options={[
                    { value: 'auto', label: L.langAuto },
                    { value: 'en', label: 'English' },
                    { value: 'ja', label: '日本語' },
                  ]}
                  onChange={(val) => void callWorker('config.patch', { locale: val })}
                />
                <Button
                  size="sm"
                  variant="outline"
                  tone={isManuallyPausedAll ? 'success' : 'warning'}
                  disabled={busy}
                  onPress={() => void callWorker('manual.togglePause', '*')}
                >
                  {isManuallyPausedAll ? L.manualResumeAll : L.manualPauseAll}
                </Button>
              </Stack>
            </Card>

            <Collapsible title={L.overrideTitle}>
              <Stack gap="sm">
                <Input
                  label={L.overrideDuration}
                  value={read(overrideMinsAtom)}
                  onChange={(v) => set(overrideMinsAtom, v)}
                />
                <Input
                  label={L.overrideReason}
                  value={read(overrideReasonAtom)}
                  onChange={(v) => set(overrideReasonAtom, v)}
                />
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onPress={() =>
                    void callWorker('override.create', {
                      targetScope: 'all',
                      targetId: '*',
                      durationMinutes: Number(read(overrideMinsAtom)) || 30,
                      reason: read(overrideReasonAtom) || 'Temporary override',
                    })
                  }
                >
                  {L.overrideAdd}
                </Button>
                {snap.overrides.map((ov) => (
                  <Row key={ov.id} justify="between" align="center" wrap>
                    <Text size="xs">
                      {ov.targetScope}:{ov.targetId} — {ov.reason}
                    </Text>
                    <Button
                      size="xs"
                      variant="ghost"
                      tone="danger"
                      onPress={() => void callWorker('override.revoke', ov.id)}
                    >
                      {L.overrideRevoke}
                    </Button>
                  </Row>
                ))}
              </Stack>
            </Collapsible>

            <Collapsible title={L.techDetails}>
              <KeyValue
                items={[
                  { label: 'Status', value: snap.statusKind },
                  {
                    label: 'Legacy Skill',
                    value: snap.legacyConflict.active ? snap.legacyConflict.reason : 'Inactive',
                    tone: snap.legacyConflict.active ? 'warning' : 'success',
                  },
                  {
                    label: 'Legacy Stop / Resume',
                    value: `${snap.legacyConflict.legacyStopActive ? 'On' : 'Off'} / ${snap.legacyConflict.legacyResumeActive ? 'On' : 'Off'}`,
                  },
                  {
                    label: 'Last Error',
                    value: snap.lastError ?? 'None',
                    tone: snap.lastError ? 'danger' : 'neutral',
                  },
                ]}
              />
            </Collapsible>
          </Stack>
        </Tab>

        {/* TAB 2: DYNAMIC QUOTA RULES */}
        <Tab value="usage" label={L.tabUsage}>
          <Stack gap="sm">
            <Text size="xs" muted>{L.quotaIntro}</Text>

            {quotaGroups.length === 0 ? (
              <EmptyState title={L.noQuotaWindows} icon="activity" />
            ) : (
              quotaGroups.map((group) => (
                <Card key={group.providerId} title={group.providerLabel}>
                  <Stack gap="sm">
                    {group.items.map(({ rule, windowLabel, currentPercent }) => {
                      const draftVal =
                        quotaDrafts[rule.quotaKey] ?? String(rule.stopThresholdPercent);
                      return (
                        <Box key={rule.quotaKey} border radius="sm" padding="sm">
                          <Stack gap="xs">
                            <Row justify="between" align="center" wrap>
                              <Switch
                                label={windowLabel}
                                checked={rule.enabled}
                                disabled={busy}
                                onChange={(checked) =>
                                  void callWorker('quota.upsert', { ...rule, enabled: checked })
                                }
                              />
                              {currentPercent !== null ? (
                                <Text size="xs" muted>
                                  {L.currentUsage} {Math.round(currentPercent)}%
                                </Text>
                              ) : null}
                            </Row>
                            <Stack gap="xs">
                              <Slider
                                label={windowLabel}
                                labelHidden
                                min={10}
                                max={100}
                                step={5}
                                showValue={false}
                                value={rule.stopThresholdPercent}
                                disabled={busy}
                                onChange={(pct) => {
                                  set(quotaDraftsAtom, {
                                    ...read(quotaDraftsAtom),
                                    [rule.quotaKey]: String(pct),
                                  });
                                  void callWorker('quota.upsert', {
                                    ...rule,
                                    stopThresholdPercent: pct,
                                  });
                                }}
                              />
                              <Row gap="xs" align="center" justify="between">
                                <Text size="xs" muted>{L.thresholdLabel}</Text>
                                <Box width={80}>
                                  <Input
                                    label={L.thresholdLabel}
                                    labelHidden
                                    value={draftVal}
                                    disabled={busy}
                                    onChange={(val) => {
                                      set(quotaDraftsAtom, {
                                        ...read(quotaDraftsAtom),
                                        [rule.quotaKey]: val,
                                      });
                                      const trimmed = val.trim();
                                      if (/^\d{2,3}$/.test(trimmed)) {
                                        const n = Number(trimmed);
                                        if (n >= 10 && n <= 100 && n !== rule.stopThresholdPercent) {
                                          void callWorker('quota.upsert', {
                                            ...rule,
                                            stopThresholdPercent: n,
                                          });
                                        }
                                      }
                                    }}
                                    onSubmit={(val) => {
                                      const parsed = Math.max(
                                        10,
                                        Math.min(100, Math.round(Number(val) || rule.stopThresholdPercent)),
                                      );
                                      set(quotaDraftsAtom, {
                                        ...read(quotaDraftsAtom),
                                        [rule.quotaKey]: String(parsed),
                                      });
                                      void callWorker('quota.upsert', {
                                        ...rule,
                                        stopThresholdPercent: parsed,
                                      });
                                    }}
                                  />
                                </Box>
                              </Row>
                            </Stack>
                          </Stack>
                        </Box>
                      );
                    })}
                  </Stack>
                </Card>
              ))
            )}

            <Card title={L.freshnessCard}>
              <Stack gap="sm">
                <Slider
                  label={L.staleMinutes}
                  min={5}
                  max={60}
                  step={5}
                  showValue
                  value={Math.round(snap.config.freshness.staleThresholdMs / 60_000)}
                  onChange={(mins) =>
                    void callWorker('config.patch', {
                      freshness: {
                        ...snap.config.freshness,
                        staleThresholdMs: mins * 60_000,
                      },
                    })
                  }
                />
                <Select
                  label={L.staleAction}
                  value={snap.config.freshness.staleSafetyAction}
                  options={[
                    { value: 'warn_and_block_resume', label: L.staleWarn },
                    { value: 'fail_safe_stop', label: L.staleStop },
                  ]}
                  onChange={(val) =>
                    void callWorker('config.patch', {
                      freshness: {
                        ...snap.config.freshness,
                        staleSafetyAction:
                          val === 'fail_safe_stop' ? 'fail_safe_stop' : 'warn_and_block_resume',
                      },
                    })
                  }
                />
              </Stack>
            </Card>
          </Stack>
        </Tab>

        {/* TAB 3: SCHEDULES */}
        <Tab value="schedules" label={L.tabSchedules}>
          <Stack gap="sm">
            <Card title={editingScheduleId ? L.editScheduleCard : L.addScheduleCard}>
              <Stack gap="sm">
                <Input
                  label={L.ruleName}
                  value={read(schedNameAtom)}
                  onChange={(v) => set(schedNameAtom, v)}
                />
                <Select
                  label={L.targetProvider}
                  value={read(schedProviderAtom)}
                  options={[
                    { value: '*', label: L.allProviders },
                    { value: 'zai-glm', label: 'Z.ai GLM' },
                    { value: 'codex', label: 'Codex (OpenAI)' },
                    { value: 'antigravity', label: 'Antigravity' },
                    { value: 'anthropic', label: 'Claude (Anthropic)' },
                  ]}
                  onChange={(v) => set(schedProviderAtom, v)}
                />
                <Input
                  label={L.timezone}
                  value={read(schedTzAtom)}
                  onChange={(v) => set(schedTzAtom, v)}
                />
                <Field label={L.weekdaysLabel}>
                  <Stack gap="xs">
                    <Row gap="xs" wrap>
                      <Button
                        size="xs"
                        variant="outline"
                        onPress={() =>
                          set(schedDaysAtom, { 0: false, 1: true, 2: true, 3: true, 4: true, 5: true, 6: false })
                        }
                      >
                        {L.presetWeekdays}
                      </Button>
                      <Button
                        size="xs"
                        variant="outline"
                        onPress={() =>
                          set(schedDaysAtom, { 0: true, 1: false, 2: false, 3: false, 4: false, 5: false, 6: true })
                        }
                      >
                        {L.presetWeekend}
                      </Button>
                      <Button
                        size="xs"
                        variant="outline"
                        onPress={() =>
                          set(schedDaysAtom, { 0: true, 1: true, 2: true, 3: true, 4: true, 5: true, 6: true })
                        }
                      >
                        {L.presetEveryDay}
                      </Button>
                      <Button
                        size="xs"
                        variant="ghost"
                        onPress={() =>
                          set(schedDaysAtom, { 0: false, 1: false, 2: false, 3: false, 4: false, 5: false, 6: false })
                        }
                      >
                        {L.presetClear}
                      </Button>
                    </Row>
                    <Row gap="xs" wrap={false}>
                      {([0, 1, 2, 3, 4, 5, 6] as Weekday[]).map((wd) => {
                        const days = read(schedDaysAtom);
                        const active = days[wd];
                        return (
                          <Button
                            key={wd}
                            size="xs"
                            variant={active ? 'solid' : 'outline'}
                            tone={active ? 'accent' : 'neutral'}
                            onPress={() =>
                              set(schedDaysAtom, { ...days, [wd]: !active })
                            }
                          >
                            {L.weekdays[wd]}
                          </Button>
                        );
                      })}
                    </Row>
                  </Stack>
                </Field>
                <Switch
                  label={L.allDay}
                  checked={read(schedAllDayAtom)}
                  onChange={(checked) => set(schedAllDayAtom, checked)}
                />
                {!read(schedAllDayAtom) ? (
                  <Stack gap="xs">
                    <Row gap="xs">
                      <Input
                        label={L.startTime}
                        value={read(schedStartAtom)}
                        onChange={(v) => set(schedStartAtom, v)}
                      />
                      <Input
                        label={L.endTime}
                        value={read(schedEndAtom)}
                        onChange={(v) => set(schedEndAtom, v)}
                      />
                    </Row>
                    <Text size="xs" muted>{L.overnightHint}</Text>
                  </Stack>
                ) : null}
                <Input
                  label={L.specificDate}
                  value={read(schedSpecificDateAtom)}
                  placeholder="2026-12-25"
                  onChange={(v) => set(schedSpecificDateAtom, v)}
                />
                <Row gap="xs">
                  <Button
                    size="sm"
                    disabled={busy}
                    onPress={() => {
                      const days = read(schedDaysAtom);
                      const weekdays = ([0, 1, 2, 3, 4, 5, 6] as Weekday[]).filter((d) => days[d]);
                      const specDate = read(schedSpecificDateAtom).trim();
                      const allDay = read(schedAllDayAtom);
                      const rule: ScheduleRule = {
                        id: editingScheduleId ?? `sched_${Date.now()}`,
                        name: read(schedNameAtom).trim() || 'Schedule',
                        enabled: true,
                        targetProviders: [read(schedProviderAtom)],
                        timezone: read(schedTzAtom).trim() || 'Asia/Tokyo',
                        ...(specDate ? { specificDates: [specDate] } : { weekdays }),
                        ...(allDay
                          ? { allDay: true }
                          : {
                              startTime: read(schedStartAtom).trim(),
                              endTime: read(schedEndAtom).trim(),
                            }),
                      };
                      void callWorker('schedule.upsert', rule);
                      resetScheduleForm();
                    }}
                  >
                    {editingScheduleId ? L.updateRule : L.saveRule}
                  </Button>
                  {editingScheduleId ? (
                    <Button size="sm" variant="ghost" onPress={resetScheduleForm}>
                      {L.cancelEdit}
                    </Button>
                  ) : null}
                </Row>
              </Stack>
            </Card>

            <Card title={L.savedSchedules}>
              {snap.config.scheduleRules.length === 0 ? (
                <Text size="sm" muted>{L.noSchedules}</Text>
              ) : (
                <Stack gap="xs">
                  {snap.config.scheduleRules.map((r) => {
                    const daySummary = r.specificDates?.length
                      ? r.specificDates.join(', ')
                      : (r.weekdays ?? []).map((d) => L.weekdays[d]).join(' ');
                    const targetLabel =
                      r.targetProviders?.[0] === '*' || !r.targetProviders?.length
                        ? L.allProviders
                        : r.targetProviders.map((p) => formatProviderName(p, lang)).join(', ');
                    return (
                      <Box key={r.id} border radius="sm" padding="sm">
                        <Stack gap="xs">
                          <Row justify="between" align="center" wrap>
                            <Text weight="semibold" size="sm">{r.name}</Text>
                            <Row gap="xs">
                              <Button
                                size="xs"
                                variant="ghost"
                                onPress={() => loadScheduleForEdit(r)}
                              >
                                {L.edit}
                              </Button>
                              <Button
                                size="xs"
                                variant="ghost"
                                tone="danger"
                                onPress={() => void callWorker('schedule.delete', r.id)}
                              >
                                {L.delete}
                              </Button>
                            </Row>
                          </Row>
                          <Text size="xs" muted>
                            {targetLabel} · {daySummary} · {r.allDay ? L.allDay : `${r.startTime}–${r.endTime}`} ({r.timezone})
                          </Text>
                        </Stack>
                      </Box>
                    );
                  })}
                </Stack>
              )}
            </Card>
          </Stack>
        </Tab>

        {/* TAB 4: CONTEXT GUARD */}
        <Tab value="context" label={L.tabContext}>
          {(() => {
            const cg = snap.contextGuard;
            const cgCfg = cg?.config ?? {
              defaultMode: 'observe_only' as const,
              softHandoffTokenBudget: 8_000,
              projectOverrides: {},
            };
            const budgetDraft =
              read(ctxBudgetDraftAtom) || String(cgCfg.softHandoffTokenBudget);
            const projectPathDraft = read(ctxProjectPathAtom);
            const modeOptions = [
              { value: 'observe_only', label: L.ctxModeObserveOnly },
              { value: 'dry_run', label: L.ctxModeDryRun },
              { value: 'active', label: L.ctxModeActive },
              { value: 'paused', label: L.ctxModePaused },
            ];
            const harnessOptions = [
              { value: 'claude', label: 'Claude Code' },
              { value: 'antigravity', label: 'Antigravity' },
              { value: 'codex', label: 'Codex' },
            ];
            const defaultProviderForHarness = (h: string): string => {
              if (h === 'antigravity') return 'google';
              if (h === 'codex') return 'openai';
              return 'zai-glm';
            };
            const availableModels = cg?.availableModels ?? {};
            const buildModelSelectOptions = (harness: string, currentModel: string) => {
              const list = availableModels[harness] ?? [];
              const opts = list.map((m) => ({
                value: m.id,
                label: m.label !== m.id ? `${m.label} (${m.id})` : m.id,
              }));
              if (currentModel && !opts.some((o) => o.value === currentModel)) {
                opts.unshift({ value: currentModel, label: currentModel });
              }
              if (opts.length === 0) {
                opts.push({ value: currentModel || 'glm-5.3-flash', label: currentModel || 'glm-5.3-flash' });
              }
              return opts;
            };
            const findModelDescriptor = (harness: string, modelId: string) => {
              const list = availableModels[harness] ?? [];
              const target = modelId.trim().toLowerCase();
              return (
                list.find(
                  (m) =>
                    m.id.trim().toLowerCase() === target ||
                    (m.resolvedModel !== null && m.resolvedModel.trim().toLowerCase() === target),
                ) ?? null
              );
            };
            const resolveEffortUi = (harness: string, modelId: string) => {
              const desc = findModelDescriptor(harness, modelId);
              if (desc && desc.effortsKnown && desc.efforts.length === 0) {
                return { kind: 'fixed' as const, efforts: [] as readonly string[] };
              }
              if (desc && desc.efforts.length > 0) {
                return { kind: 'supported' as const, efforts: desc.efforts };
              }
              return { kind: 'unknown' as const, efforts: ['low', 'medium', 'high'] as const };
            };

            const scGlobalCfg = cgCfg.semanticClassifier;
            const scEnabled = read(ctxScEnabledAtom) ?? scGlobalCfg?.enabled ?? false;
            const scHarness = read(ctxScHarnessAtom) ?? scGlobalCfg?.policy.harness ?? 'claude';
            const scProvider =
              read(ctxScProviderAtom) ??
              scGlobalCfg?.policy.provider ??
              defaultProviderForHarness(scHarness);
            const scModel =
              read(ctxScModelAtom) ??
              scGlobalCfg?.policy.model ??
              availableModels[scHarness]?.[0]?.id ??
              'glm-5.3-flash';
            const scEffortUi = resolveEffortUi(scHarness, scModel);
            const rawScEffort =
              read(ctxScEffortAtom) ?? scGlobalCfg?.policy.effort ?? (scEffortUi.efforts[0] ?? 'low');
            const scEffortValue =
              scEffortUi.kind === 'fixed'
                ? null
                : scEffortUi.efforts.includes(rawScEffort)
                  ? rawScEffort
                  : (scEffortUi.efforts[0] ?? 'low');
            const scMaxCallsDraft =
              read(ctxScMaxCallsAtom) ?? String(scGlobalCfg?.maxCallsPerRun ?? 5);

            const projScDrafts = read(ctxProjScDraftsAtom);
            const discoveredByKey = new Map(
              (cg?.discoveredProjects ?? []).map((p) => [p.projectKey, p]),
            );
            const migByRoot = new Map((cg?.migrations ?? []).map((m) => [m.projectRoot, m]));
            const bindingMetaByKey = new Map<
              string,
              { projectName: string | null; workspaceName: string | null }
            >();
            for (const b of cg?.coordinatorBindings ?? []) {
              if (b.status === 'retired') continue;
              if (!bindingMetaByKey.has(b.projectId)) {
                bindingMetaByKey.set(b.projectId, {
                  projectName: b.projectName ?? null,
                  workspaceName: b.workspaceName ?? null,
                });
              }
            }
            const allProjectKeys = Array.from(
              new Set([
                ...(cg?.discoveredProjects ?? []).map((p) => p.projectKey),
                ...Object.keys(cgCfg.projectOverrides),
                ...(cg?.migrations ?? []).map((m) => m.projectRoot),
                ...(cg?.coordinatorBindings ?? [])
                  .filter((b) => b.status !== 'retired')
                  .map((b) => b.projectId),
              ]),
            ).sort();
            const formatProjectDisplayLabel = (
              projKey: string,
              projName?: string | null,
              wsName?: string | null,
            ): string => {
              const disc = discoveredByKey.get(projKey);
              const meta = bindingMetaByKey.get(projKey);
              const base =
                projName?.trim() ||
                disc?.displayName ||
                meta?.projectName ||
                projKey.split('/').filter(Boolean).pop() ||
                projKey;
              const ws = wsName?.trim() || disc?.workspaceName || meta?.workspaceName || null;
              return ws && ws !== base ? `${base} (${ws})` : base;
            };
            const activeRotByProjectRun = new Map<
              string,
              NonNullable<DashboardSnapshot['contextGuard']>['rotations'][number]
            >();
            for (const rot of cg?.rotations ?? []) {
              const key = `${rot.projectId}::${rot.oldRunId}`;
              const prev = activeRotByProjectRun.get(key);
              if (!prev || rot.updatedAt >= prev.updatedAt) {
                activeRotByProjectRun.set(key, rot);
              }
            }
            const obsBySession = new Map(
              (cg?.observations ?? [])
                .filter((o) => Boolean(o.correlation.sessionId))
                .map((o) => [o.correlation.sessionId!, o]),
            );

            return (
              <Stack gap="sm">
                <Card title={L.ctxConfigCard}>
                  <Stack gap="sm">
                    <Select
                      label={L.ctxModeLabel}
                      value={cgCfg.defaultMode}
                      options={modeOptions}
                      onChange={(val) =>
                        void callWorker('context.setConfig', { defaultMode: val })
                      }
                    />
                    <Row gap="xs" align="end">
                      <Box grow>
                        <Input
                          label={L.ctxBudgetLabel}
                          value={budgetDraft}
                          disabled={busy}
                          onChange={(val) => set(ctxBudgetDraftAtom, val)}
                        />
                      </Box>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy}
                        onPress={() => {
                          const parsed = Math.max(
                            1_000,
                            Math.round(Number(budgetDraft) || cgCfg.softHandoffTokenBudget),
                          );
                          set(ctxBudgetDraftAtom, String(parsed));
                          void callWorker('context.setConfig', {
                            softHandoffTokenBudget: parsed,
                          });
                        }}
                      >
                        {L.ctxSaveBudget}
                      </Button>
                    </Row>
                  </Stack>
                </Card>

                <Card title={L.ctxSemanticCard}>
                  <Stack gap="sm">
                    <Switch
                      label={L.ctxSemanticEnabled}
                      checked={scEnabled}
                      disabled={busy}
                      onChange={(checked) => set(ctxScEnabledAtom, checked)}
                    />
                    <Select
                      label={L.ctxSemanticHarness}
                      value={scHarness}
                      options={harnessOptions}
                      onChange={(val) => {
                        set(ctxScHarnessAtom, val);
                        set(ctxScProviderAtom, defaultProviderForHarness(val));
                        const firstModel = availableModels[val]?.[0]?.id ?? '';
                        if (firstModel) set(ctxScModelAtom, firstModel);
                      }}
                    />
                    <Input
                      label={L.ctxSemanticProvider}
                      value={scProvider}
                      disabled={busy}
                      onChange={(val) => set(ctxScProviderAtom, val)}
                    />
                    <Select
                      label={L.ctxSemanticModel}
                      value={scModel}
                      options={buildModelSelectOptions(scHarness, scModel)}
                      onChange={(val) => set(ctxScModelAtom, val)}
                    />
                    <Input
                      label={L.ctxSemanticCustomModel}
                      value={scModel}
                      disabled={busy}
                      onChange={(val) => set(ctxScModelAtom, val)}
                    />
                    {scEffortUi.kind === 'fixed' ? (
                      <Row justify="between" align="center" wrap>
                        <Text size="xs" muted>{L.ctxSemanticEffort}</Text>
                        <Badge tone="neutral">{L.ctxSemanticEffortFixed}</Badge>
                      </Row>
                    ) : (
                      <Select
                        label={L.ctxSemanticEffort}
                        value={scEffortValue ?? 'low'}
                        options={scEffortUi.efforts.map((e) => ({ value: e, label: e }))}
                        onChange={(val) => set(ctxScEffortAtom, val)}
                      />
                    )}
                    <Input
                      label={L.ctxSemanticMaxCalls}
                      value={scMaxCallsDraft}
                      disabled={busy}
                      onChange={(val) => set(ctxScMaxCallsAtom, val)}
                    />
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy || !scModel.trim() || !scProvider.trim()}
                      onPress={() => {
                        const maxCalls = Math.max(
                          1,
                          Math.min(50, Math.round(Number(scMaxCallsDraft) || 5)),
                        );
                        set(ctxScMaxCallsAtom, String(maxCalls));
                        void callWorker('context.setConfig', {
                          semanticClassifier: {
                            enabled: scEnabled,
                            policy: {
                              harness: scHarness,
                              provider: scProvider.trim(),
                              model: scModel.trim(),
                              effort: scEffortUi.kind === 'fixed' ? null : (scEffortValue ?? 'low'),
                            },
                            maxCallsPerRun: maxCalls,
                          },
                        });
                      }}
                    >
                      {L.ctxSemanticSave}
                    </Button>
                  </Stack>
                </Card>

                <Card title={L.ctxEfficacyCard}>
                  <KeyValue
                    items={[
                      {
                        label: L.ctxMonitoringAiCalls,
                        value: String(cg?.efficacy.monitoringAiCalls ?? 0),
                        tone: 'success',
                      },
                      {
                        label: L.ctxZeroChangeSkips,
                        value: String(cg?.efficacy.zeroChangeSkips ?? 0),
                      },
                      {
                        label: L.ctxArchivedTasks,
                        value: String(cg?.efficacy.archivedTasksCount ?? 0),
                      },
                      {
                        label: L.ctxEstSavings,
                        value: `${cg?.efficacy.estimatedMigrationSavingsTokens ?? 0} ${L.ctxTokensUnit}`,
                      },
                    ]}
                  />
                </Card>

                <Card title={L.ctxMigrationCard}>
                  <Stack gap="sm">
                    <Row gap="xs" align="end">
                      <Box grow>
                        <Input
                          label={L.ctxProjectPathLabel}
                          value={projectPathDraft}
                          placeholder="/path/to/project"
                          disabled={busy}
                          onChange={(val) => set(ctxProjectPathAtom, val)}
                        />
                      </Box>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy || !projectPathDraft.trim()}
                        onPress={() =>
                          void callWorker('context.runMigrationDryRun', {
                            projectRoot: projectPathDraft.trim(),
                          })
                        }
                      >
                        {L.ctxDryRunBtn}
                      </Button>
                    </Row>

                    {allProjectKeys.length === 0 ? (
                      <Text size="xs" muted>{L.ctxNoMigrations}</Text>
                    ) : (
                      allProjectKeys.map((projKey) => {
                        const mig = migByRoot.get(projKey);
                        const ov = cgCfg.projectOverrides[projKey];
                        const status = mig?.status ?? 'unscanned';
                        const statusTone =
                          status === 'migrated'
                            ? 'success'
                            : status === 'blocked'
                              ? 'danger'
                              : status === 'dry_run_ready'
                                ? 'accent'
                                : 'neutral';
                        const labelName = formatProjectDisplayLabel(projKey);
                        const projMode = ov?.mode ?? cgCfg.defaultMode;
                        const canApply =
                          Boolean(mig) &&
                          status === 'dry_run_ready' &&
                          projMode === 'active' &&
                          ov?.approvedMigration === true &&
                          !snap.config.dryRun;

                        const existingProjSc = ov?.semanticClassifier;
                        const pDraft = projScDrafts[projKey];
                        const pScMode: 'inherit' | 'enabled' | 'disabled' =
                          pDraft?.mode ??
                          (existingProjSc === undefined
                            ? 'inherit'
                            : existingProjSc.enabled
                              ? 'enabled'
                              : 'disabled');
                        const pHarness =
                          pDraft?.harness ?? existingProjSc?.policy.harness ?? scHarness;
                        const pProvider =
                          pDraft?.provider ??
                          existingProjSc?.policy.provider ??
                          defaultProviderForHarness(pHarness);
                        const pModel =
                          pDraft?.model ?? existingProjSc?.policy.model ?? scModel;
                        const pEffortUi = resolveEffortUi(pHarness, pModel);
                        const pEffortRaw =
                          pDraft?.effort ??
                          existingProjSc?.policy.effort ??
                          (pEffortUi.efforts[0] ?? 'low');
                        const pEffortValue =
                          pEffortUi.kind === 'fixed'
                            ? null
                            : pEffortUi.efforts.includes(pEffortRaw)
                              ? pEffortRaw
                              : (pEffortUi.efforts[0] ?? 'low');
                        const pMaxCalls =
                          pDraft?.maxCalls ?? String(existingProjSc?.maxCallsPerRun ?? 5);

                        const setProjDraft = (
                          patch: Partial<{
                            mode: 'inherit' | 'enabled' | 'disabled';
                            harness: string;
                            provider: string;
                            model: string;
                            effort: string;
                            maxCalls: string;
                          }>,
                        ) => {
                          set(ctxProjScDraftsAtom, {
                            ...read(ctxProjScDraftsAtom),
                            [projKey]: {
                              mode: pScMode,
                              harness: pHarness,
                              provider: pProvider,
                              model: pModel,
                              effort: pEffortRaw,
                              maxCalls: pMaxCalls,
                              ...patch,
                            },
                          });
                        };

                        return (
                          <Box key={projKey} border radius="sm" padding="sm">
                            <Stack gap="xs">
                              <Row justify="between" align="center" wrap>
                                <Text weight="semibold" size="xs">{labelName}</Text>
                                <Badge tone={statusTone}>{L.ctxMigStatus[status]}</Badge>
                              </Row>
                              <Text size="xs" muted>{projKey}</Text>
                              <Select
                                label={L.ctxModeLabel}
                                value={projMode}
                                options={modeOptions}
                                onChange={(val) =>
                                  void callWorker('context.setConfig', {
                                    projectId: projKey,
                                    mode: val,
                                  })
                                }
                              />
                              <Switch
                                label={L.ctxApprovedMigration}
                                checked={ov?.approvedMigration === true}
                                disabled={busy}
                                onChange={(checked) =>
                                  void callWorker('context.setConfig', {
                                    projectId: projKey,
                                    approvedMigration: checked,
                                  })
                                }
                              />
                              <Switch
                                label={L.ctxAllowAutoRotation}
                                checked={ov?.allowAutoRotation === true}
                                disabled={busy}
                                onChange={(checked) =>
                                  void callWorker('context.setConfig', {
                                    projectId: projKey,
                                    allowAutoRotation: checked,
                                  })
                                }
                              />
                              <Separator />
                              <Select
                                label={L.ctxSemanticModeLabel}
                                value={pScMode}
                                options={[
                                  { value: 'inherit', label: L.ctxSemanticInherit },
                                  { value: 'enabled', label: L.ctxSemanticOverrideOn },
                                  { value: 'disabled', label: L.ctxSemanticOverrideOff },
                                ]}
                                onChange={(val) => {
                                  const nextMode = val as 'inherit' | 'enabled' | 'disabled';
                                  setProjDraft({ mode: nextMode });
                                  if (nextMode === 'inherit') {
                                    void callWorker('context.setConfig', {
                                      projectId: projKey,
                                      semanticClassifier: null,
                                    });
                                  } else if (nextMode === 'disabled') {
                                    void callWorker('context.setConfig', {
                                      projectId: projKey,
                                      semanticClassifier: {
                                        enabled: false,
                                        policy: {
                                          harness: pHarness,
                                          provider: pProvider.trim(),
                                          model: pModel.trim(),
                                          effort:
                                            pEffortUi.kind === 'fixed'
                                              ? null
                                              : (pEffortValue ?? 'low'),
                                        },
                                        maxCallsPerRun: Math.max(
                                          1,
                                          Math.min(50, Math.round(Number(pMaxCalls) || 5)),
                                        ),
                                      },
                                    });
                                  }
                                }}
                              />
                              {pScMode === 'enabled' ? (
                                <Stack gap="xs">
                                  <Select
                                    label={L.ctxSemanticModel}
                                    value={pModel}
                                    options={buildModelSelectOptions(pHarness, pModel)}
                                    onChange={(val) => setProjDraft({ model: val })}
                                  />
                                  {pEffortUi.kind === 'fixed' ? (
                                    <Row justify="between" align="center" wrap>
                                      <Text size="xs" muted>{L.ctxSemanticEffort}</Text>
                                      <Badge tone="neutral">{L.ctxSemanticEffortFixed}</Badge>
                                    </Row>
                                  ) : (
                                    <Select
                                      label={L.ctxSemanticEffort}
                                      value={pEffortValue ?? 'low'}
                                      options={pEffortUi.efforts.map((e) => ({
                                        value: e,
                                        label: e,
                                      }))}
                                      onChange={(val) => setProjDraft({ effort: val })}
                                    />
                                  )}
                                  <Row gap="xs" align="end">
                                    <Box grow>
                                      <Input
                                        label={L.ctxSemanticMaxCalls}
                                        value={pMaxCalls}
                                        disabled={busy}
                                        onChange={(val) => setProjDraft({ maxCalls: val })}
                                      />
                                    </Box>
                                    <Button
                                      size="xs"
                                      variant="outline"
                                      disabled={busy || !pModel.trim()}
                                      onPress={() => {
                                        const maxCalls = Math.max(
                                          1,
                                          Math.min(50, Math.round(Number(pMaxCalls) || 5)),
                                        );
                                        setProjDraft({ maxCalls: String(maxCalls) });
                                        void callWorker('context.setConfig', {
                                          projectId: projKey,
                                          semanticClassifier: {
                                            enabled: true,
                                            policy: {
                                              harness: pHarness,
                                              provider: pProvider.trim(),
                                              model: pModel.trim(),
                                              effort:
                                                pEffortUi.kind === 'fixed'
                                                  ? null
                                                  : (pEffortValue ?? 'low'),
                                            },
                                            maxCallsPerRun: maxCalls,
                                          },
                                        });
                                      }}
                                    >
                                      {L.ctxSaveBudget}
                                    </Button>
                                  </Row>
                                </Stack>
                              ) : null}
                              {mig ? (
                                <Row justify="between" align="center" wrap>
                                  <Text size="xs" muted>
                                    {L.ctxEstSavings}: {mig.estimatedTokenSavings ?? '—'}
                                  </Text>
                                  <Text size="xs" muted>
                                    {L.ctxConflictsLabel}: {mig.conflictsCount}
                                  </Text>
                                </Row>
                              ) : null}
                              {mig?.lastError ? (
                                <Text size="xs" tone="warning">{mig.lastError}</Text>
                              ) : null}
                              <Row gap="xs" wrap>
                                <Button
                                  size="xs"
                                  variant="outline"
                                  disabled={busy}
                                  onPress={() =>
                                    void callWorker('context.runMigrationDryRun', {
                                      projectRoot: projKey,
                                    })
                                  }
                                >
                                  {L.ctxDryRunBtn}
                                </Button>
                                <Button
                                  size="xs"
                                  variant="outline"
                                  tone="accent"
                                  disabled={busy || !canApply}
                                  onPress={() =>
                                    void callWorker('context.applyMigration', {
                                      projectRoot: projKey,
                                    })
                                  }
                                >
                                  {L.ctxApplyBtn}
                                </Button>
                                {mig?.backupManifestPath ? (
                                  <Button
                                    size="xs"
                                    variant="outline"
                                    tone="warning"
                                    disabled={busy}
                                    onPress={() =>
                                      void callWorker('context.rollbackMigration', {
                                        projectRoot: projKey,
                                      })
                                    }
                                  >
                                    {L.ctxRollbackBtn}
                                  </Button>
                                ) : null}
                              </Row>
                            </Stack>
                          </Box>
                        );
                      })
                    )}
                  </Stack>
                </Card>

                <Card title={L.ctxCoordinatorsCard}>
                  <Stack gap="xs">
                    {(cg?.coordinatorBindings?.length ?? 0) === 0 ? (
                      <Text size="xs" muted>{L.ctxNoCoordinators}</Text>
                    ) : (
                      (cg?.coordinatorBindings ?? []).map((b) => {
                        const key = `${b.projectId}::${b.runId}`;
                        const rot = activeRotByProjectRun.get(key) ?? null;
                        const obs = b.coordinatorSessionId
                          ? obsBySession.get(b.coordinatorSessionId) ?? null
                          : null;
                        const coordView = snap.coordinators.find((c) => c.runId === b.runId);
                        const displayLabel = formatProjectDisplayLabel(
                          b.projectId,
                          b.projectName,
                          b.workspaceName,
                        );
                        const occText =
                          obs?.occupancyRatio !== null && obs?.occupancyRatio !== undefined
                            ? `${Math.round(obs.occupancyRatio * 100)}%`
                            : '—';
                        const cacheConf = obs?.cache.confidence ?? 'unknown';
                        const isActiveRot =
                          rot !== null &&
                          rot.phase !== 'committed' &&
                          rot.phase !== 'rolled_back';
                        const needsFenceConfirm =
                          rot?.phase === 'blocked' &&
                          rot.blockReason === 'native_chat_hard_fence_unavailable';

                        return (
                          <Box key={key} border radius="sm" padding="sm">
                            <Stack gap="xs">
                              <Row justify="between" align="center" wrap>
                                <Text weight="semibold" size="xs">
                                  {displayLabel}
                                </Text>
                                <Row gap="xs" align="center">
                                  <Badge tone="neutral">{`Gen ${b.generation}`}</Badge>
                                  <Badge
                                    tone={
                                      b.status === 'active'
                                        ? 'success'
                                        : b.status === 'fenced'
                                          ? 'warning'
                                          : 'neutral'
                                    }
                                  >
                                    {L.ctxBindStatus[b.status]}
                                  </Badge>
                                </Row>
                              </Row>
                              <Text size="xs" muted>
                                {formatProviderName(b.provider, lang)}
                                {b.model ? ` · ${b.model}` : ''}
                                {b.effortSupport === 'unsupported_fixed'
                                  ? ` (${L.ctxEffortFixedShort})`
                                  : b.effort
                                    ? ` (${b.effort})`
                                    : ''}
                                {` · ${coordView?.activeWorkerCount ?? 0} ${L.workerCountLabel}`}
                              </Text>
                              <Row justify="between" align="center" wrap>
                                <Text size="xs" muted>
                                  {L.ctxOccupancyLabel}: {occText}
                                </Text>
                                <Badge
                                  tone={
                                    cacheConf === 'measured'
                                      ? 'success'
                                      : cacheConf === 'estimated'
                                        ? 'accent'
                                        : 'neutral'
                                  }
                                >
                                  {`${L.ctxCacheLabel}: ${cacheConf}`}
                                </Badge>
                              </Row>
                              {rot ? (
                                <Stack gap="none">
                                  <Row justify="between" align="center" wrap>
                                    <Text size="xs" muted>
                                      {`Rot: ${rot.phase}`}
                                    </Text>
                                    {rot.holdBothGenerations ? (
                                      <Badge tone="warning">{L.ctxHoldBothWarning}</Badge>
                                    ) : null}
                                  </Row>
                                  {rot.blockReason ? (
                                    <Text size="xs" tone="warning">{rot.blockReason}</Text>
                                  ) : null}
                                </Stack>
                              ) : null}
                              <Row gap="xs" wrap>
                                {!isActiveRot ? (
                                  <Button
                                    size="xs"
                                    variant="outline"
                                    disabled={busy}
                                    onPress={() =>
                                      void callWorker('context.requestRotation', {
                                        projectId: b.projectId,
                                        runId: b.runId,
                                      })
                                    }
                                  >
                                    {L.ctxRequestRotation}
                                  </Button>
                                ) : null}
                                {needsFenceConfirm && rot ? (
                                  <Button
                                    size="xs"
                                    variant="outline"
                                    tone="warning"
                                    disabled={busy}
                                    onPress={() =>
                                      void callWorker('context.confirmOldFence', {
                                        rotationId: rot.rotationId,
                                      })
                                    }
                                  >
                                    {L.ctxConfirmOldFence}
                                  </Button>
                                ) : null}
                                {isActiveRot && rot ? (
                                  <Button
                                    size="xs"
                                    variant="ghost"
                                    tone="danger"
                                    disabled={busy}
                                    onPress={() =>
                                      void callWorker('context.cancelRotation', {
                                        rotationId: rot.rotationId,
                                      })
                                    }
                                  >
                                    {L.ctxCancelRotation}
                                  </Button>
                                ) : null}
                              </Row>
                            </Stack>
                          </Box>
                        );
                      })
                    )}
                  </Stack>
                </Card>
              </Stack>
            );
          })()}
        </Tab>

        {/* TAB 5: RESPONSIVE SUPPORT MATRIX (NO CLIPPING AT 250px) */}
        <Tab value="matrix" label={L.tabMatrix}>
          <Stack gap="sm">
            <Callout tone="neutral">{L.matrixNote}</Callout>
            <Stack gap="xs">
              {snap.supportMatrix.map((entry) => (
                <Box key={entry.id} border radius="sm" padding="sm">
                  <Stack gap="xs">
                    <Text weight="semibold" size="sm">{entry.displayName}</Text>
                    <Row justify="between" align="center" wrap>
                      <Text size="xs" muted>{L.usageLabel}</Text>
                      <Badge
                        tone={
                          entry.usageSupport.tier === 'live-verified'
                            ? 'success'
                            : entry.usageSupport.tier === 'unsupported'
                              ? 'neutral'
                              : 'accent'
                        }
                      >
                        {formatVerificationTier(entry.usageSupport.tier, lang)}
                      </Badge>
                    </Row>
                    <Row justify="between" align="center" wrap>
                      <Text size="xs" muted>{L.controlLabel}</Text>
                      <Badge
                        tone={
                          entry.controlSupport.tier === 'live-verified'
                            ? 'success'
                            : entry.controlSupport.tier === 'unsupported'
                              ? 'neutral'
                              : 'warning'
                        }
                      >
                        {formatVerificationTier(entry.controlSupport.tier, lang)}
                      </Badge>
                    </Row>
                    {entry.contextSupport ? (
                      <Stack gap="xs">
                        <Separator />
                        <Row justify="between" align="center" wrap>
                          <Text size="xs" muted>{L.ctxSupportLabel}</Text>
                          <Badge
                            tone={
                              entry.contextSupport.tier === 'live-verified'
                                ? 'success'
                                : entry.contextSupport.tier === 'unsupported'
                                  ? 'neutral'
                                  : 'warning'
                            }
                          >
                            {formatVerificationTier(entry.contextSupport.tier, lang)}
                          </Badge>
                        </Row>
                        <Text size="xs" muted>
                          {[
                            `${L.ctxSupportObs}: ${L.ctxCapState[entry.contextSupport.contextObservation]}`,
                            `${L.ctxSupportCache}: ${L.ctxCapState[entry.contextSupport.cacheObservation]}`,
                            `${L.ctxSupportLaunch}: ${L.ctxCapState[entry.contextSupport.freshSessionLaunch]}`,
                            `${L.ctxSupportFence}: ${L.ctxCapState[entry.contextSupport.safeRetirementFence]}`,
                            `${L.ctxSupportDocs}: ${L.ctxCapState[entry.contextSupport.documentManagement]}`,
                          ].join(' · ')}
                        </Text>
                        <Collapsible title={L.techDetails}>
                          <Text size="xs" muted>{entry.contextSupport.notes}</Text>
                        </Collapsible>
                      </Stack>
                    ) : null}
                  </Stack>
                </Box>
              ))}
            </Stack>
          </Stack>
        </Tab>

        {/* TAB 5: AUDIT LOG */}
        <Tab value="audit" label={L.tabAudit}>
          <Stack gap="sm">
            <Row justify="between" align="center">
              <Text weight="semibold" size="sm">{L.auditCard}</Text>
              <Button
                size="xs"
                variant="outline"
                tone="danger"
                disabled={busy}
                onPress={() => void callWorker('audit.clear')}
              >
                {L.clearAudit}
              </Button>
            </Row>
            <Row gap="xs" wrap>
              {(
                [
                  ['all', L.filterAll],
                  ['health', L.filterHealth],
                  ['control', L.filterControl],
                  ['errors', L.filterErrors],
                ] as const
              ).map(([key, label]) => (
                <Button
                  key={key}
                  size="xs"
                  variant={auditFilter === key ? 'solid' : 'outline'}
                  tone={auditFilter === key ? 'accent' : 'neutral'}
                  onPress={() => set(auditFilterAtom, key)}
                >
                  {label}
                </Button>
              ))}
            </Row>
            {snap.auditEntries.length === 0 ? (
              <EmptyState title={L.noAudit} icon="file-text" />
            ) : filteredAuditEntries.length === 0 ? (
              <EmptyState title={L.noFilteredAudit} icon="file-text" />
            ) : (
              <Stack gap="xs">
                {filteredAuditEntries.map((e, idx) => (
                  <Box key={`${e.timestamp}_${idx}`} border radius="sm" padding="sm">
                    <Stack gap="xs">
                      <Row justify="between" align="center" wrap>
                        <Row gap="xs" align="center" wrap>
                          <Badge tone={auditBadgeTone(e)}>
                            {L.logKindLabels[e.eventKind] ?? e.eventKind}
                          </Badge>
                          <Text weight="medium" size="xs">
                            {e.targetRef}{e.dryRun ? ' [dry]' : ''}
                          </Text>
                        </Row>
                        <Text size="xs" muted>{formatDateTime(e.timestamp)}</Text>
                      </Row>
                      <Text size="xs" muted>{e.outcome}</Text>
                    </Stack>
                  </Box>
                ))}
              </Stack>
            )}
          </Stack>
        </Tab>
      </Tabs>
    </Stack>
  );
}
