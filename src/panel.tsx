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
  Grid,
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
  Text,
  type PanelContext,
} from 'orca';
import type { DashboardSnapshot } from './protocol.ts';
import type {
  CoordinatorSwitchRule,
  SwitchTargetProfile,
  SwitchTriggerKind,
} from './core/coordinator-switch.ts';
import type { ScheduleRule, Weekday } from './core/types.ts';
import {
  buildDynamicQuotaGroups,
  formatProviderName,
  formatRotationBlockReasonLabel,
  formatRotationPhaseLabel,
  formatStopReasonLabel,
  formatVerificationTier,
  formatWindowName,
  formatWorkerStateLabel,
} from './ui/labels.ts';

const dashboardAtom = atom<DashboardSnapshot | null>(null);
const activeTabAtom = atom<string>('overview');
const auditFilterAtom = atom<'all' | 'health' | 'control' | 'errors'>('all');
const auditSearchAtom = atom<string>('');
const errorBannerAtom = atom<string | null>(null);
const noticeBannerAtom = atom<{ readonly text: string; readonly tone: 'success' | 'accent' } | null>(
  null,
);
const confirmActionAtom = atom<string | null>(null);
const busyAtom = atom<boolean>(false);

// Schedule form atoms (supports both Create & Edit)
const schedFormOpenAtom = atom<boolean>(false);
const schedEditIdAtom = atom<string | null>(null);
const schedEditEnabledAtom = atom<boolean>(true);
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

// Remote Control Mode form atoms
const remoteEnvDraftAtom = atom<string>('');
const remotePollDraftAtom = atom<string>('30');
const remoteSettingsOpenAtom = atom<boolean>(false);

// Context Guard form atoms
const ctxProjectPathAtom = atom<string>('');
const ctxAddProjectPickAtom = atom<string>('');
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

// Coordinator Auto-Switch Rule form atoms
interface SwitchCandidateDraft {
  readonly harness: string;
  readonly provider: string;
  readonly accountFingerprint: string;
  readonly model: string;
  readonly effort: string;
  readonly minAvailableHeadroomPercent: string;
  readonly allowPayAsYouGo: boolean;
}
interface SwitchRuleDraft {
  readonly open: boolean;
  readonly id: string | null;
  readonly name: string;
  readonly enabled: boolean;
  readonly scope: 'global' | 'project';
  readonly projectKey: string;
  readonly srcProvider: string;
  readonly srcHarness: string;
  readonly srcModel: string;
  readonly srcAccount: string;
  readonly triggerKind: SwitchTriggerKind;
  readonly quotaKey: string;
  readonly thresholdPercent: string;
  readonly candidates: readonly SwitchCandidateDraft[];
  readonly autoReturnToOriginal: boolean;
  readonly returnMaxUsedPercent: string;
  readonly cooldownMin: string;
}
const DEFAULT_SWITCH_CANDIDATE: SwitchCandidateDraft = {
  harness: 'codex',
  provider: 'codex',
  accountFingerprint: '',
  model: '',
  effort: 'medium',
  minAvailableHeadroomPercent: '15',
  allowPayAsYouGo: false,
};
const EMPTY_SWITCH_RULE_DRAFT: SwitchRuleDraft = {
  open: false,
  id: null,
  name: '',
  enabled: true,
  scope: 'global',
  projectKey: '',
  srcProvider: '',
  srcHarness: '',
  srcModel: '',
  srcAccount: '',
  triggerKind: 'usage_threshold',
  quotaKey: '',
  thresholdPercent: '80',
  candidates: [DEFAULT_SWITCH_CANDIDATE],
  autoReturnToOriginal: true,
  returnMaxUsedPercent: '40',
  cooldownMin: '15',
};
const ctxSwitchRuleDraftAtom = atom<SwitchRuleDraft>(EMPTY_SWITCH_RULE_DRAFT);
const ctxManualSwitchDraftsAtom = atom<
  Record<
    string,
    {
      readonly harness: string;
      readonly provider: string;
      readonly model: string;
      readonly effort: string;
      readonly accountFingerprint: string;
      readonly allowPayAsYouGo: boolean;
    }
  >
>({});

const UI_TEXT = {
  en: {
    title: 'Usage Guard',
    refresh: 'Refresh',
    syncing: 'Syncing…',
    dismiss: 'Dismiss',
    confirmPrompt: 'Confirm?',
    cancelBtn: 'Cancel',
    applyBtn: 'Apply',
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
    manualPausedTitle: 'Manual Pause Active',
    manualPausedBody: 'Supported orchestration workers and standalone chats are paused.',
    activeLatchesTitle: 'Quota Limit Stop Active',
    activeLatchesBody: 'Waiting for verified quota reset before resuming:',
    activeSchedulesTitle: 'Schedule Stop Active',
    activeOverridesTitle: 'Temporary Override Active',
    overrideUntil: 'Until',
    ctxHealthAlertTitle: 'Context Guard Self-Monitor Alerts',
    ctxHealthAutoDemoted: 'Auto-Demoted',
    ctxHealthDismissBtn: 'Dismiss',
    ctxHealthOkBadge: 'Self-Monitor OK',
    ctxHealthLedgerLabel: 'Telemetry Storage',
    techDetails: 'Technical Details',
    techStatus: 'Status',
    techLegacySkill: 'Legacy Skill',
    techLegacyInactive: 'Inactive',
    techLegacyStopResume: 'Legacy Stop / Resume',
    techLastResetSummary: 'Last Reset Check',
    techLastError: 'Last Error',
    techOn: 'On',
    techOff: 'Off',
    techNone: 'None',
    recoverySectionTitle: 'Recovery & Maintenance',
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
    coordinatorsCard: 'Active Coordinators',
    standaloneChatsCard: 'Standalone Chats (Interrupt & Auto-Resume)',
    standaloneStateWaiting: 'Waiting Reset',
    workerCountLabel: 'workers',
    coordStateWorking: 'Working',
    coordStateIdle: 'Idle',
    coordStateUnknown: 'Unknown',
    openWorkspace: 'Open',
    dismissWorker: 'Dismiss',
    stopCoordinator: 'Stop',
    confirmStopCoordinator: 'Stop Now?',
    freshnessCard: 'Cache Freshness & Safety',
    freshnessHint:
      'Protects against stale quota caches: prevents unsafe auto-resume or fails safe when usage stops updating.',
    staleMinutes: 'Stale After (min)',
    staleAction: 'When Cache Is Stale',
    staleWarn: 'Warn & Block Auto-Resume',
    staleStop: 'Fail-Safe Stop Workers',
    quotaIntro:
      'Configure stop thresholds (%) per detected quota window. When reached, Usage Guard stops supported agents and auto-resumes after a verified reset.',
    noQuotaWindows: 'No quota windows detected yet.',
    thresholdLabel: 'Stop at % (10–100)',
    currentUsage: 'Now',
    quotaLatchedBadge: 'Stopped · Waiting Reset',
    quotaResetLatchBtn: 'Clear Latch',
    quotaConfirmResetLatch: 'Clear Latch?',
    quotaDisabledHint: 'Monitoring disabled for this window.',
    addScheduleCard: 'New Schedule Rule',
    editScheduleCard: 'Edit Schedule Rule',
    addScheduleBtn: 'Add Schedule Rule',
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
    scheduleActiveBadge: 'Active Now',
    scheduleDisabledBadge: 'Off',
    nextScheduleChange: 'Next schedule change:',
    schedErrNoDays: 'Select at least one weekday or enter a specific date (YYYY-MM-DD).',
    schedErrBadDate: 'Specific date must be a valid YYYY-MM-DD calendar date.',
    schedErrBadTime: 'Start and End time must use 24-hour HH:MM format (00:00–23:59).',
    schedErrSameTime: 'Start and End time cannot be equal (use All-Day Stop instead).',
    schedErrBadTz: 'Invalid IANA timezone (e.g. Asia/Tokyo, UTC).',
    edit: 'Edit',
    delete: 'Delete',
    matrixNote:
      'Usage reading and execution control are tracked separately. Cooperative stop & verified-reset auto-resume work for Workers and Standalone Chats (plus manual Coordinator stop). Hard pre-execution tool blocking and per-launch account selection await Orca Issue #83801.',
    matrixCoreSection: 'Core Providers & Native Chat',
    matrixOtherSection: 'Other Providers (Schema / Unverified)',
    usageLabel: 'Usage',
    controlLabel: 'Control',
    auditCard: 'Logs',
    auditSearchPlaceholder: 'Filter by project, reason, or keyword...',
    clearAudit: 'Clear',
    confirmClearAudit: 'Clear All Logs?',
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
    confirmForceRestartBtn: 'Run Force Restart?',
    forceRestartHint: 'Reloads Usage Guard and wakes coordinators for stopped projects.',
    noticeRefreshed: 'Refreshed live usage and status.',
    noticeSaved: 'Settings saved.',
    noticeScheduleSaved: 'Schedule rule saved.',
    noticeScheduleDeleted: 'Schedule rule deleted.',
    noticeOverrideApplied: 'Temporary override applied.',
    noticeOverrideRevoked: 'Temporary override revoked.',
    noticeManualPauseToggled: 'Updated manual pause state.',
    noticeCoordinatorStopped: 'Sent immediate stop request to coordinator.',
    noticeStandaloneStopped: 'Sent immediate stop request to standalone chat.',
    noticeForceRestarted: 'Reload triggered and stopped projects woken.',
    noticeLogsCleared: 'Logs cleared.',
    noticeLatchCleared: 'Quota latch cleared.',
    noticeProjectAdded: 'Added project to Context list.',
    noticeProjectRemoved: 'Removed project from Context list.',
    noticeMigrationApplied: 'Applied doc cleanup successfully.',
    noticeMigrationRolledBack: 'Restored original files from backup.',
    confirmRollbackBtn: 'Restore Backup?',
    ctxPhaseLabel: 'Status',
    remoteSectionTitle: 'Remote Control Mode',
    remoteSectionDesc:
      'View and control Usage Guard running on a paired Orca host (e.g. Mac mini) without running local control on this machine.',
    remoteConnectedBannerTitle: 'Remote Control Active',
    remoteConnectedBannerHint:
      'Local control on this machine is OFF. Viewing and controlling:',
    remoteDisconnectedTitle: 'Remote Control Mode (Not Connected)',
    remoteDisconnectedNoEnv:
      'Select a saved paired Orca host (from `orca environment list`) to connect.',
    remoteDisconnectedTip:
      'Make sure Orca pairing is connected and Usage Guard is running as a dev plugin on the remote host.',
    remoteConnectedBadge: 'Connected',
    remoteOfflineBadge: 'Offline',
    remoteEnvSelectLabel: 'Paired Orca Host',
    remoteEnvManualLabel: 'Or Enter Paired Environment Name / ID',
    remoteEnvPlaceholder: 'e.g. Mac mini',
    remotePollLabel: 'Sync Interval (sec, 10–300)',
    remoteDiscoverBtn: 'Detect Paired Hosts',
    remoteConnectBtn: 'Connect Remotely',
    remoteReconnectBtn: 'Reconnect',
    remoteSwitchLocalBtn: 'Switch to Local Mode',
    remoteConnSettingsBtn: 'Connection',
    remoteNoEnvsFound:
      'No paired Orca servers detected yet. Pair this Orca with your host Mac (e.g. Mac mini) first, or enter its environment name below.',
    remoteControlsTargetNote: 'Note: Changes below apply to the remote Usage Guard on',
    remoteFirstRunTitle: 'Paired Orca Host Detected',
    remoteFirstRunBody:
      'Switch to Remote Control Mode to view and control Usage Guard running on your paired host without running duplicate local control here.',
    noticeRemoteConnected: 'Updated Remote Control Mode.',
    noticeRemoteLocal: 'Switched back to Local Mode.',
    noticeRemoteDiscovered: 'Refreshed paired Orca hosts.',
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
    ctxHeroTitle: 'Context Management',
    ctxHeroDesc: 'Keep long agent sessions lean with automatic metrics, doc cleanup, and handoff sync.',
    ctxHeroLead:
      'Manages automatic context telemetry, document cleanup & handoff updates, and coordinator rotation advice.',
    ctxGuideTitle: 'How Context Works & Recommended Setup',
    ctxGuideObs:
      '1. Passive Telemetry (default: Observe Only): Automatically tracks tokens, cache efficiency, doc reads, and conditions across all projects with zero file edits and zero AI calls.',
    ctxGuideDocs:
      '2. Doc Cleanup & Auto-Handoff (opt-in per project): Archives bloated logs/duplicates without losing originals and keeps docs/HANDOFF.md updated. Preview with Dry-Run first, apply when ready, and restore anytime.',
    ctxGuideRot:
      '3. Coordinator Rotation & Switching: Evaluates rotation timing automatically. Automatic execution stays safely held until Orca Issue #83801.',
    ctxActiveProjectsKpi: 'Active Projects',
    ctxConfigCard: 'Global Defaults',
    ctxConfigDesc: 'Applies to projects without a custom override.',
    ctxModeLabel: 'Default Mode',
    ctxModeDesc: 'Recommended: "Observe Only" collects telemetry safely without editing repository files.',
    ctxProjModeLabel: 'Project Mode',
    ctxModeObserveOnly: 'Observe Only (Metrics only, no edits)',
    ctxModeDryRun: 'Preview Only (Dry-Run)',
    ctxModeActive: 'Active (Cleanup & auto-handoff)',
    ctxModePaused: 'Paused (Stop metrics & cleanup)',
    ctxModeBadgeObserve: 'Observe',
    ctxModeBadgeDryRun: 'Preview',
    ctxModeBadgeActive: 'Active',
    ctxModeBadgePaused: 'Paused',
    ctxBudgetLabel: 'Handoff Target Size (tokens)',
    ctxBudgetDesc: 'Target budget for docs/HANDOFF.md. Older completed tasks move to archive automatically (default: 8,000).',
    ctxSaveBudget: 'Save',
    ctxEfficacyCard: 'Overview Metrics',
    ctxMonitoringAiCalls: 'Monitoring AI Calls',
    ctxZeroChangeSkips: 'No-Op Skips',
    ctxArchivedTasks: 'Archived Tasks',
    ctxEstSavings: 'Est. Doc Reduction',
    ctxMigrationCard: 'Projects & Doc Cleanup',
    ctxMigrationDesc: 'Closed Orca workspaces disappear automatically. Remove or add projects anytime.',
    ctxAddProjectTitle: 'Add Project',
    ctxAddFromOrcaLabel: 'Choose from Orca Projects',
    ctxAddByPathLabel: 'Or Enter Local Folder Path',
    ctxAddProjectBtn: 'Add',
    ctxNoAvailableOrcaProjects: 'All open Orca projects are already listed.',
    ctxRemoveProjectBtn: 'Remove',
    ctxRemoveProjectTooltip: 'Remove from this list (backups on disk are preserved; re-add anytime)',
    ctxProjectPathLabel: 'Project Folder Path',
    ctxDryRunBtn: 'Preview (Dry-Run)',
    ctxApplyBtn: 'Apply Cleanup',
    ctxRollbackBtn: 'Restore',
    ctxApplyHintNeedDryRun: 'Run "Preview (Dry-Run)" first to inspect changes.',
    ctxApplyHintNeedApprove: 'Enable "Active" mode and allow cleanup in Advanced Settings below to apply.',
    ctxApplyHintGlobalDryRun: 'Disable global Dry-Run on the Overview tab to apply changes.',
    ctxProjAdvancedTitle: 'Advanced Settings (Approval, Auto-Rotation, Cleanup AI)',
    ctxWorkerWorktreesTitle: 'Temporary Worker Worktrees',
    ctxApprovedMigration: 'Allow Doc Cleanup & Auto-Handoff',
    ctxApprovedMigrationHint: 'Allows applying verified cleanup plans and keeping docs/HANDOFF.md synced.',
    ctxAllowAutoRotation: 'Allow Automatic Coordinator Rotation',
    ctxAllowAutoRotationHint: 'Currently safely held until Orca Issue #83801.',
    ctxNoMigrations: 'No projects detected yet.',
    ctxConflictsLabel: 'Needs Review',
    ctxTokensUnit: 'tok',
    ctxCoordinatorsCard: 'Active Coordinators & Live Context',
    ctxCoordinatorsDesc: 'Real-time context size, cache efficiency, compactions, and rotation advice.',
    ctxNoCoordinators: 'No active coordinators tracked yet.',
    ctxOccupancyLabel: 'Context Size',
    ctxCacheLabel: 'Cache',
    ctxCompactionsLabel: 'Compactions',
    ctxAdviceLabel: 'Advice',
    ctxManualOpsTitle: 'Manual Rotation & Model Switch',
    ctxHoldBothWarning: 'Safely holding both generations',
    ctxRequestRotation: 'Rotate Generation',
    ctxConfirmOldFence: 'Confirm Old Stop',
    ctxCancelRotation: 'Cancel Rotation',
    ctxSupportLabel: 'Context',
    ctxSupportObs: 'Obs',
    ctxSupportCache: 'Cache',
    ctxSupportLaunch: 'Launch',
    ctxSupportFence: 'Fence',
    ctxSupportDocs: 'Docs',
    ctxMigStatus: {
      unscanned: 'Not Scanned',
      dry_run_ready: 'Preview Ready',
      migrated: 'Applied',
      rolled_back: 'Restored',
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
      fenced: 'Protected',
      retired: 'Retired',
    },
    ctxSemanticCard: 'Doc Cleanup AI Assistant (Default)',
    ctxSemanticDescOff: 'OFF (Recommended: rule-based cleanup uses 0 AI calls)',
    ctxSemanticDescOn: 'ON',
    ctxSemanticHint: 'Only needed when resolving ambiguous/contradictory legacy docs. Keep OFF for zero AI spend.',
    ctxSemanticEnabled: 'Use AI Assist for Ambiguous Docs',
    ctxSemanticModeLabel: 'Cleanup AI Assist',
    ctxSemanticInherit: 'Follow Global Setting',
    ctxSemanticOverrideOn: 'Enable for This Project',
    ctxSemanticOverrideOff: 'Disable for This Project',
    ctxSemanticHarness: 'Agent Tool',
    ctxSemanticProvider: 'Provider',
    ctxSemanticModel: 'Model',
    ctxSemanticCustomModel: 'Custom Model ID (optional)',
    ctxSemanticEffort: 'Effort Level',
    ctxSemanticEffortFixed: 'Fixed (Not Configurable)',
    ctxSemanticMaxCalls: 'Max AI Calls per Run (1–50)',
    ctxSemanticSave: 'Save AI Settings',
    ctxEffortFixedShort: 'fixed',
    ctxSwitchSectionCard: 'Coordinator Auto-Switch (Usage-Linked)',
    ctxSwitchSectionDesc: 'Automatically switch coordinator provider/model when quota gets tight.',
    ctxSwitchUpstreamTitle: 'Auto-Rotation & Auto-Switch Safely Held',
    ctxSwitchUpstreamBody:
      'Metrics, doc cleanup, auto-handoff, and rotation advice are active today. Automatic rotation and switching stay safely held until Orca Issue #83801 adds pre-execution tool blocking and per-launch account selection.',
    ctxSwitchUpstreamTechTitle: 'Technical Details & Harness Status (Orca 1.4.322 / #83801)',
    ctxSwitchUpstreamTechBody:
      'Isolated telemetry verification succeeded for Claude Code, Codex, and Antigravity. Production auto-switching remains fail-closed until Orca adds Native Chat pre-execution tool blocking (bootstrap_preblock_unavailable), per-launch --account / --provider flags, and runtime account verification.',
    ctxSwitchAccountHint:
      'Current Orca does not support per-launch account flags or runtime account checks; switching to non-active accounts holds safely without fallback.',
    ctxSwitchReady: 'Ready',
    ctxSwitchBlockedUpstream: 'Pending Orca #83801',
    ctxSwitchRulesCard: 'Auto-Switch Rules',
    ctxSwitchRulesDesc: 'Pre-configure fallback models and triggers for when upstream support lands.',
    ctxSwitchNoRules: 'No auto-switch rules configured yet.',
    ctxSwitchAddRule: 'Add Rule',
    ctxSwitchEditRule: 'Edit',
    ctxSwitchToggleOn: 'On',
    ctxSwitchToggleOff: 'Off',
    ctxSwitchDeleteRule: 'Delete',
    ctxSwitchSaveRule: 'Save Rule',
    ctxSwitchCancel: 'Cancel',
    ctxSwitchRuleName: 'Rule Name',
    ctxSwitchRuleEnabled: 'Enable Rule',
    ctxSwitchScope: 'Scope',
    ctxSwitchScopeGlobal: 'All Projects',
    ctxSwitchScopeProject: 'Specific Project',
    ctxSwitchProject: 'Project',
    ctxSwitchSrcProvider: 'Source Provider',
    ctxSwitchSrcHarness: 'Source Tool',
    ctxSwitchSrcModel: 'Source Model',
    ctxSwitchSrcAccount: 'Source Account',
    ctxSwitchAny: 'Any',
    ctxSwitchTrigger: 'Trigger',
    ctxSwitchTrigLabels: {
      usage_threshold: 'Usage %',
      quota_exhausted: 'Quota Limit Reached',
      schedule_stop: 'Schedule Stop',
      quota_reset_return: 'Auto-Return on Reset',
      context_pressure: 'Context Growth',
      manual: 'Manual',
    },
    ctxSwitchQuotaWindow: 'Quota Window',
    ctxSwitchThreshold: 'Switch Threshold (%)',
    ctxSwitchCandidates: 'Fallback Candidates (in priority order)',
    ctxSwitchAddCandidate: 'Add Candidate',
    ctxSwitchMoveUp: 'Up',
    ctxSwitchMoveDown: 'Down',
    ctxSwitchRemove: 'Remove',
    ctxSwitchAccount: 'Account Label (optional)',
    ctxSwitchMinHeadroom: 'Min Remaining Headroom (%)',
    ctxSwitchAllowPayg: 'Allow Pay-As-You-Go (API billing)',
    ctxSwitchAutoReturn: 'Return to Original After Recovery',
    ctxSwitchReturnMaxUsed: 'Max Usage to Return (%)',
    ctxSwitchCooldownMin: 'Cooldown (min)',
    ctxSwitchOriginBadge: 'Temporarily Switched',
    ctxSwitchManualTitle: 'Switch Coordinator Manually',
    ctxSwitchManualBtn: 'Switch Coordinator',
    ctxSwitchHistoryCard: 'Switch & Rotation History',
    ctxSwitchHistoryEmpty: 'No switch or rotation history yet.',
    ctxSwitchOutcomeLabels: {
      committed: 'Completed',
      blocked: 'Safely Blocked',
      rolled_back: 'Restored Original',
      held: 'Safely Held',
      failed: 'Failed',
    },
    ctxSwitchVerifyLabels: {
      verified: 'Verified',
      admitted_only: 'Admitted Only',
      configured_only: 'Configured Only',
      inferred_only: 'Inferred Only',
      unverified: 'Unverified',
    },
  },
  ja: {
    title: 'Usage Guard',
    refresh: '更新',
    syncing: '同期中…',
    dismiss: '閉じる',
    confirmPrompt: '実行しますか？',
    cancelBtn: 'キャンセル',
    applyBtn: '適用',
    tabOverview: '概要',
    tabUsage: '利用枠',
    tabSchedules: '時間帯',
    tabContext: 'Context',
    tabMatrix: '対応',
    tabAudit: '履歴',
    loading: '読み込み中...',
    conflictTitle: '既存 Skill 稼働中',
    conflictBody: '競合防止のため実制御を停止しています。',
    dryRunTitle: 'Dry-Run 有効',
    dryRunBody: '判定とログ記録のみ行い、実停止は行いません。',
    manualPausedTitle: '手動停止が有効です',
    manualPausedBody: '対応する Worker・単独チャットを一時停止しています。',
    activeLatchesTitle: '利用枠の上限により停止中',
    activeLatchesBody: 'リセットを確認するまで再開を待機しています：',
    activeSchedulesTitle: '時間帯ルールによる停止中',
    activeOverridesTitle: '一時的な制限解除が有効です',
    overrideUntil: '終了時刻',
    ctxHealthAlertTitle: 'Context Guard 自己監視アラート',
    ctxHealthAutoDemoted: '自動退避済み',
    ctxHealthDismissBtn: '確認済みにする',
    ctxHealthOkBadge: '自己監視 正常',
    ctxHealthLedgerLabel: '計測ログ容量',
    techDetails: '詳細な技術情報',
    techStatus: '状態',
    techLegacySkill: '既存 Skill',
    techLegacyInactive: '非稼働',
    techLegacyStopResume: '既存 停止 / 再開',
    techLastResetSummary: '直近リセット点検',
    techLastError: '直近のエラー',
    techOn: '有効',
    techOff: '無効',
    techNone: 'なし',
    recoverySectionTitle: '復旧・メンテナンス',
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
    coordinatorsCard: '稼働中の司令塔',
    standaloneChatsCard: '単独チャット（自動停止＆再開対象）',
    standaloneStateWaiting: '再開待機中',
    workerCountLabel: 'Worker',
    coordStateWorking: '処理中',
    coordStateIdle: '待機中',
    coordStateUnknown: '未取得',
    openWorkspace: '開く',
    dismissWorker: '削除',
    stopCoordinator: '停止',
    confirmStopCoordinator: '本当に停止？',
    freshnessCard: 'キャッシュ鮮度と安全停止',
    freshnessHint:
      'Usage の取得が止まった際に誤って再開しないよう保護します。指定分数を超えると「古い」と判定します。',
    staleMinutes: '鮮度切れ判定（分）',
    staleAction: '鮮度不足時の動作',
    staleWarn: '警告＆自動再開を禁止',
    staleStop: '稼働中 Worker を安全停止',
    quotaIntro:
      '検出された利用枠ごとに停止閾値 (%) を設定できます。上限に達すると対応エージェントを停止し、リセット確認後に自動再開します。',
    noQuotaWindows: '利用枠がまだ検出されていません。',
    thresholdLabel: '停止閾値 % (10〜100)',
    currentUsage: '現在',
    quotaLatchedBadge: '停止中・リセット待機',
    quotaResetLatchBtn: 'ラッチ解除',
    quotaConfirmResetLatch: '本当に解除？',
    quotaDisabledHint: 'この枠の自動停止は OFF です。',
    addScheduleCard: '時間帯ルールの追加',
    editScheduleCard: '時間帯ルールの編集',
    addScheduleBtn: '時間帯ルールを追加',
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
    scheduleActiveBadge: '適用中',
    scheduleDisabledBadge: '無効',
    nextScheduleChange: '次回切替：',
    schedErrNoDays: '曜日を1つ以上選択するか、特定日付（YYYY-MM-DD）を入力してください。',
    schedErrBadDate: '特定日付は実在する YYYY-MM-DD 形式で入力してください。',
    schedErrBadTime: '開始・終了時刻は 24時間表記の HH:MM（00:00〜23:59）で入力してください。',
    schedErrSameTime: '開始と終了が同じ時刻です。終日停止を使う場合は「終日停止」を ON にしてください。',
    schedErrBadTz: 'タイムゾーン名が不正です（例: Asia/Tokyo、UTC）。',
    edit: '編集',
    delete: '削除',
    matrixNote:
      'Usage取得と実行制御は別管理です。Worker・単独チャットの協調停止とリセット後自動再開、および司令塔の手動停止に対応しています。Native Chat の事前ツール遮断や起動ごとのアカウント指定は Orca Issue #83801 の対応待ちです。',
    matrixCoreSection: '主要ツール・チャット（運用対象）',
    matrixOtherSection: 'その他のプロバイダー（未検証・スキーマ定義）',
    usageLabel: 'Usage取得',
    controlLabel: '実行制御',
    auditCard: 'ログ履歴（機密マスク済み）',
    auditSearchPlaceholder: 'プロジェクト名・理由・キーワードで検索...',
    clearAudit: '消去',
    confirmClearAudit: '本当に全消去？',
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
    confirmForceRestartBtn: '本当に再起動＆再開？',
    forceRestartHint: 'プラグインを再起動し、停止中プロジェクトの司令塔を起床させます。',
    noticeRefreshed: '最新の Usage と状態を更新しました。',
    noticeSaved: '設定を保存しました。',
    noticeScheduleSaved: '時間帯ルールを保存しました。',
    noticeScheduleDeleted: '時間帯ルールを削除しました。',
    noticeOverrideApplied: '一時的な制限解除を適用しました。',
    noticeOverrideRevoked: '一時的な制限解除を取り消しました。',
    noticeManualPauseToggled: '手動停止の状態を更新しました。',
    noticeCoordinatorStopped: '司令塔へ即時停止を送信しました。',
    noticeStandaloneStopped: '単独チャットへ即時停止を送信しました。',
    noticeForceRestarted: 'プラグイン再起動と停止中プロジェクトの起床を実行しました。',
    noticeLogsCleared: 'ログ履歴を消去しました。',
    noticeLatchCleared: '利用枠の停止ラッチを解除しました。',
    noticeProjectAdded: 'プロジェクトを一覧に追加しました。',
    noticeProjectRemoved: 'プロジェクトを一覧から外しました。',
    noticeMigrationApplied: '資料整理を適用しました。',
    noticeMigrationRolledBack: 'バックアップから元の資料を復元しました。',
    confirmRollbackBtn: '本当に復元？',
    ctxPhaseLabel: '進行状況',
    remoteSectionTitle: 'リモート操作モード',
    remoteSectionDesc:
      'ペアリング済みの別 Mac（例: Mac mini）で動いている Usage Guard を、この端末のローカル制御を行わずに表示・操作します。',
    remoteConnectedBannerTitle: 'リモート操作中',
    remoteConnectedBannerHint:
      'この端末のローカル制御は OFF です。接続先の Usage Guard を操作しています：',
    remoteDisconnectedTitle: 'リモート操作モード（未接続）',
    remoteDisconnectedNoEnv:
      '接続先のペアリング済み Orca（例: Mac mini）を選択または入力してください。',
    remoteDisconnectedTip:
      'リモート側の Orca がペアリング接続済みで、Usage Guard が dev プラグインとして起動していることを確認してください。',
    remoteConnectedBadge: '接続済み',
    remoteOfflineBadge: '未接続',
    remoteEnvSelectLabel: 'ペアリング済み Orca ホスト',
    remoteEnvManualLabel: 'または環境名 / ID を直接入力',
    remoteEnvPlaceholder: '例: Mac mini',
    remotePollLabel: '同期周期（秒・10〜300）',
    remoteDiscoverBtn: 'ペアリング先を検索',
    remoteConnectBtn: 'リモート操作に切替',
    remoteReconnectBtn: '接続 / 再接続',
    remoteSwitchLocalBtn: 'ローカルモードに戻す',
    remoteConnSettingsBtn: '接続設定',
    remoteNoEnvsFound:
      'ペアリング済みの Orca サーバーがまだ検出されていません。Orca でホスト側（例: Mac mini）とペアリングするか、下の欄に環境名を入力してください。',
    remoteControlsTargetNote: '※ 以下の設定はリモート側の Usage Guard に反映されます：',
    remoteFirstRunTitle: 'ペアリング済みの Orca ホストを検出しました',
    remoteFirstRunBody:
      'リモート操作モードに切り替えると、この端末での二重制御を避けつつ、接続先で動いている Usage Guard の確認・操作ができます。',
    noticeRemoteConnected: 'リモート操作モードを更新しました。',
    noticeRemoteLocal: 'ローカルモードに切り替えました。',
    noticeRemoteDiscovered: 'ペアリング済み Orca ホストを再検索しました。',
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
    ctxHeroTitle: 'Context 管理',
    ctxHeroDesc: '会話の肥大化を抑え、自動計測・資料整理・引き継ぎ更新をまとめて管理します。',
    ctxHeroLead:
      '通常の開発を止めずに「自動計測」「資料整理と引き継ぎ維持」「司令塔の交代判定」を行います。',
    ctxGuideTitle: 'この画面でできること・おすすめの使い方',
    ctxGuideObs:
      '① 全プロジェクト自動計測（既定：観測のみ）：ファイルを一切変更せず、トークン消費・キャッシュ効率・資料読込量を AI 消費 0 で自動記録します。',
    ctxGuideDocs:
      '② 資料整理＆引き継ぎ更新（プロジェクト別に有効化）：肥大化したログや重複記述を原本保存のまま整理し、docs/HANDOFF.md を自動で最新に保ちます。まず「事前確認」で内容を確認してから適用でき、いつでも元に戻せます。',
    ctxGuideRot:
      '③ 司令塔の世代交代・自動切替：交代タイミングの判定・記録を自動で行います。自動実行は Orca 本体の機能対応（Issue #83801）まで安全保留中です。',
    ctxActiveProjectsKpi: '整理が有効なプロジェクト',
    ctxConfigCard: '全体設定',
    ctxConfigDesc: '個別設定をしていないプロジェクトに適用される既定値です。',
    ctxModeLabel: '新規プロジェクトの既定モード',
    ctxModeDesc: 'おすすめは「観測のみ」です。リポジトリを変更せず自動計測だけ行います。',
    ctxProjModeLabel: '動作モード',
    ctxModeObserveOnly: '観測のみ（計測のみ・変更なし）',
    ctxModeDryRun: '事前確認のみ (Dry-run)',
    ctxModeActive: '有効（資料整理・引き継ぎ更新）',
    ctxModePaused: '一時停止（計測・整理を停止）',
    ctxModeBadgeObserve: '観測のみ',
    ctxModeBadgeDryRun: '事前確認',
    ctxModeBadgeActive: '有効',
    ctxModeBadgePaused: '一時停止',
    ctxBudgetLabel: '引き継ぎ資料の目標サイズ（トークン）',
    ctxBudgetDesc: 'docs/HANDOFF.md の目安上限です。超えた完了タスクは自動でアーカイブへ移動します（既定: 8,000）。',
    ctxSaveBudget: '保存',
    ctxEfficacyCard: '稼働サマリー',
    ctxMonitoringAiCalls: '監視の AI 消費',
    ctxZeroChangeSkips: '不要書換えスキップ',
    ctxArchivedTasks: 'アーカイブ済みタスク',
    ctxEstSavings: '資料の削減見込み',
    ctxMigrationCard: 'プロジェクト別の資料整理・計測',
    ctxMigrationDesc: 'Orca で閉じたワークスペースは自動で消えます。手動での追加・除外も可能です。',
    ctxAddProjectTitle: 'プロジェクトを追加',
    ctxAddFromOrcaLabel: 'Orca のプロジェクトから選ぶ',
    ctxAddByPathLabel: 'またはフォルダパスを指定して追加',
    ctxAddProjectBtn: '追加',
    ctxNoAvailableOrcaProjects: '追加できる未登録の Orca プロジェクトはありません。',
    ctxRemoveProjectBtn: '一覧から外す',
    ctxRemoveProjectTooltip: 'この一覧から外します（バックアップは保持され、いつでも再追加できます）',
    ctxProjectPathLabel: 'プロジェクトのフォルダパス',
    ctxDryRunBtn: '事前確認 (Dry-run)',
    ctxApplyBtn: '整理を適用',
    ctxRollbackBtn: '元に戻す',
    ctxApplyHintNeedDryRun: '※ まず「事前確認 (Dry-run)」を実行して整理内容を確認してください。',
    ctxApplyHintNeedApprove: '※ 適用するには動作モードを「有効」にし、下の詳細設定で「資料整理と自動更新を許可」を ON にしてください。',
    ctxApplyHintGlobalDryRun: '※ 適用するには「概要」タブの全体 Dry-Run モードを OFF にしてください。',
    ctxProjAdvancedTitle: '詳細設定（整理の許可・自動交代・整理用 AI）',
    ctxWorkerWorktreesTitle: '一時 worktree（Worker 用）',
    ctxApprovedMigration: '資料整理と引き継ぎ自動更新を許可',
    ctxApprovedMigrationHint: 'ON にすると事前確認済みの整理適用と docs/HANDOFF.md の自動同期が有効になります。',
    ctxAllowAutoRotation: '司令塔の自動世代交代を許可',
    ctxAllowAutoRotationHint: '現在は Orca Issue #83801 対応待ちのため自動実行は安全保留されます。',
    ctxNoMigrations: 'まだ検出されたプロジェクトはありません。',
    ctxConflictsLabel: '要確認項目',
    ctxTokensUnit: 'tok',
    ctxCoordinatorsCard: '稼働中の司令塔（コンテキスト状況）',
    ctxCoordinatorsDesc: '現在のコンテキスト量・キャッシュ効率・自動圧縮回数・交代判定を表示します。',
    ctxNoCoordinators: '現在追跡中の司令塔はありません。',
    ctxOccupancyLabel: 'コンテキスト量',
    ctxCacheLabel: 'キャッシュ',
    ctxCompactionsLabel: '自動圧縮',
    ctxAdviceLabel: '判定',
    ctxManualOpsTitle: '手動操作（世代交代・司令塔の切替）',
    ctxHoldBothWarning: '二重稼働防止のため安全待機中',
    ctxRequestRotation: '手動で世代交代',
    ctxConfirmOldFence: '旧司令塔の停止を確認',
    ctxCancelRotation: '交代をキャンセル',
    ctxSupportLabel: 'Context 対応',
    ctxSupportObs: '計測',
    ctxSupportCache: 'キャッシュ',
    ctxSupportLaunch: '起動',
    ctxSupportFence: '停止保護',
    ctxSupportDocs: '資料整理',
    ctxMigStatus: {
      unscanned: '未確認',
      dry_run_ready: '事前確認済み',
      migrated: '整理適用済み',
      rolled_back: '復元済み',
      blocked: '保留中',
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
      fenced: '停止保護中',
      retired: '退役済み',
    },
    ctxSemanticCard: '資料整理用 AI の既定設定',
    ctxSemanticDescOff: 'OFF（おすすめ：通常の整理はルールのみで AI 消費 0）',
    ctxSemanticDescOn: 'ON',
    ctxSemanticHint: '古い設計書の要否や矛盾など、ルールだけでは判断しにくい整理にのみ使います。普段は OFF がおすすめです。',
    ctxSemanticEnabled: '整理時の AI 補助を使う',
    ctxSemanticModeLabel: '整理時の AI 補助',
    ctxSemanticInherit: '全体設定に従う',
    ctxSemanticOverrideOn: 'このプロジェクトで使う',
    ctxSemanticOverrideOff: '使わない',
    ctxSemanticHarness: '実行ツール',
    ctxSemanticProvider: 'プロバイダー',
    ctxSemanticModel: 'モデル',
    ctxSemanticCustomModel: 'モデル ID を直接入力（任意）',
    ctxSemanticEffort: '思考レベル (Effort)',
    ctxSemanticEffortFixed: '固定（変更不可）',
    ctxSemanticMaxCalls: '1回あたりの最大 AI 呼出数 (1〜50)',
    ctxSemanticSave: '整理用 AI 設定を保存',
    ctxEffortFixedShort: '固定',
    ctxSwitchSectionCard: '司令塔の自動切替（利用枠連動）',
    ctxSwitchSectionDesc: '利用枠が逼迫したときに、別のプロバイダ・モデルへ自動で切り替える機能です。',
    ctxSwitchUpstreamTitle: '自動交代・自動切替は現在「安全保留中」です',
    ctxSwitchUpstreamBody:
      'コンテキスト計測・資料整理・引き継ぎ更新・交代判定は今すぐ利用できます。司令塔の自動交代・自動切替は Orca 本体の機能対応（Issue #83801：実行前のツール遮断・起動時アカウント指定）まで安全のため自動実行を保留しています。',
    ctxSwitchUpstreamTechTitle: '技術的な制約とツール別対応状況（Orca 1.4.322 / #83801）',
    ctxSwitchUpstreamTechBody:
      'Claude Code・Codex・Antigravity のテレメトリ照合は隔離検証済みですが、Orca 1.4.322 では Native Chat の事前ツール遮断（bootstrap_preblock_unavailable）・起動ごとの --account / --provider 指定・実効アカウント照合が未提供のため、誤切替防止で fail-closed 保留しています。',
    ctxSwitchAccountHint:
      '現在の Orca では起動ごとのアカウント指定と実効アカウント照合が未対応のため、未選択アカウントへの切替は安全に保留されます。',
    ctxSwitchReady: '利用可',
    ctxSwitchBlockedUpstream: '上流対応待ち',
    ctxSwitchRulesCard: '自動切替ルール',
    ctxSwitchRulesDesc: '利用枠逼迫時の切替先候補や復帰条件を事前登録できます。',
    ctxSwitchNoRules: '自動切替ルールはまだ登録されていません。',
    ctxSwitchAddRule: 'ルールを追加',
    ctxSwitchEditRule: '編集',
    ctxSwitchToggleOn: '有効',
    ctxSwitchToggleOff: '無効',
    ctxSwitchDeleteRule: '削除',
    ctxSwitchSaveRule: 'ルールを保存',
    ctxSwitchCancel: 'キャンセル',
    ctxSwitchRuleName: 'ルール名',
    ctxSwitchRuleEnabled: 'ルールを有効化',
    ctxSwitchScope: '適用範囲',
    ctxSwitchScopeGlobal: '全プロジェクト共通',
    ctxSwitchScopeProject: '特定のプロジェクト',
    ctxSwitchProject: '対象プロジェクト',
    ctxSwitchSrcProvider: '切替元プロバイダー',
    ctxSwitchSrcHarness: '切替元ツール',
    ctxSwitchSrcModel: '切替元モデル',
    ctxSwitchSrcAccount: '切替元アカウント',
    ctxSwitchAny: '指定なし',
    ctxSwitchTrigger: '切替のきっかけ',
    ctxSwitchTrigLabels: {
      usage_threshold: '利用枠のしきい値 (%)',
      quota_exhausted: '利用枠の上限到達',
      schedule_stop: '時間帯ルールによる停止',
      quota_reset_return: 'リセット後の自動復帰',
      context_pressure: 'コンテキスト肥大化',
      manual: '手動切替',
    },
    ctxSwitchQuotaWindow: '監視する利用枠',
    ctxSwitchThreshold: '切替しきい値 (%)',
    ctxSwitchCandidates: '切替先の優先候補',
    ctxSwitchAddCandidate: '切替先を追加',
    ctxSwitchMoveUp: '上へ',
    ctxSwitchMoveDown: '下へ',
    ctxSwitchRemove: '削除',
    ctxSwitchAccount: 'アカウント名（任意）',
    ctxSwitchMinHeadroom: '切替先の最低空き残量 (%)',
    ctxSwitchAllowPayg: '従量課金（API 課金）を許可',
    ctxSwitchAutoReturn: '利用枠の回復後に元の司令塔へ戻す',
    ctxSwitchReturnMaxUsed: '復帰を許可する最大使用率 (%)',
    ctxSwitchCooldownMin: '再切替の待機時間 (分)',
    ctxSwitchOriginBadge: '一時切替中',
    ctxSwitchManualTitle: '手動で司令塔を切替',
    ctxSwitchManualBtn: '司令塔を切替',
    ctxSwitchHistoryCard: '切替・交代の履歴',
    ctxSwitchHistoryEmpty: '切替・交代の履歴はまだありません。',
    ctxSwitchOutcomeLabels: {
      committed: '完了',
      blocked: '安全ブロック',
      rolled_back: '元の司令塔へ復元',
      held: '安全保留',
      failed: '失敗',
    },
    ctxSwitchVerifyLabels: {
      verified: '実測確認済み',
      admitted_only: '起動受理のみ',
      configured_only: '設定値のみ',
      inferred_only: '推測のみ',
      unverified: '未確認',
    },
  },
} as const;

function formatCompactTokens(tokens: number | null | undefined): string {
  if (tokens === null || tokens === undefined || !Number.isFinite(tokens)) return '—';
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return String(Math.round(tokens));
}

function formatCacheConfidence(conf: string, lang: 'en' | 'ja'): string {
  if (conf === 'measured') return lang === 'ja' ? '実測' : 'Measured';
  if (conf === 'estimated') return lang === 'ja' ? '推定' : 'Estimated';
  return lang === 'ja' ? '未取得' : 'Unknown';
}

function formatAdvisoryAction(
  action: string,
  lang: 'en' | 'ja',
): { readonly label: string; readonly tone: 'success' | 'warning' | 'accent' | 'neutral' } {
  switch (action) {
    case 'continue':
      return { label: lang === 'ja' ? '現在のセッションを継続' : 'Continue Current Session', tone: 'success' };
    case 'rotate_at_boundary':
      return {
        label: lang === 'ja' ? '次の区切りで世代交代を推奨' : 'Rotate at Next Task Boundary',
        tone: 'accent',
      };
    case 'rotate_now':
      return { label: lang === 'ja' ? '世代交代を推奨' : 'Rotation Recommended', tone: 'warning' };
    case 'insufficient_data':
      return { label: lang === 'ja' ? 'データ収集中' : 'Collecting Data', tone: 'neutral' };
    default:
      return { label: action, tone: 'neutral' };
  }
}

function formatAdvisoryReason(raw: string, lang: 'en' | 'ja'): string {
  const parts = raw
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
  const mapped: string[] = [];
  for (const part of parts) {
    if (part === 'not_at_task_boundary_wait_to_rotate') {
      mapped.push(lang === 'ja' ? '作業途中のため区切り待ち' : 'Waiting for task boundary');
    } else if (part === 'at_task_boundary_positive_net_benefit') {
      mapped.push(lang === 'ja' ? '区切り到達・交代メリットあり' : 'At boundary with net benefit');
    } else if (part === 'high_cache_hit_same_task_keep_session') {
      mapped.push(lang === 'ja' ? '同一タスクでキャッシュ効率高' : 'High cache hit on same task');
    } else if (part === 'cached_tokens_occupy_context_window') {
      // Implicitly understood — skip clutter unless no other reason exists
    } else if (part === 'harness_claude_provider_zai_glm_no_anthropic_assumptions') {
      mapped.push('Z.ai GLM');
    } else if (part.startsWith('prefix_invalidation_factors:')) {
      const factors = part.slice('prefix_invalidation_factors:'.length);
      if (factors.includes('compact_boundary')) {
        mapped.push(lang === 'ja' ? '自動圧縮履歴あり' : 'Recent compaction');
      }
    } else if (part === 'insufficient_cost_telemetry') {
      mapped.push(lang === 'ja' ? 'コスト算出データ待機中' : 'Awaiting cost telemetry');
    } else if (part.length <= 48) {
      mapped.push(part);
    }
  }
  return mapped.length > 0 ? mapped.join(' · ') : raw;
}

function normalizeWorkspaceKey(raw: string | null | undefined): string {
  if (!raw) return '';
  let s = raw.trim();
  const sep = s.indexOf('::');
  if (sep >= 0) s = s.slice(sep + 2);
  return s.replace(/\/+$/, '');
}

function isWorkerWorktreePath(projKey: string): boolean {
  return projKey.includes('/worktree/') || projKey.includes('/.worktrees/');
}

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

function isHealthAuditEntry(e: DashboardSnapshot['auditEntries'][number]): boolean {
  return e.eventKind === 'health_check' || e.eventKind === 'system' || e.eventKind === 'reconcile';
}

function isControlAuditEntry(e: DashboardSnapshot['auditEntries'][number]): boolean {
  return (
    e.eventKind === 'orchestration_stop' ||
    e.eventKind === 'orchestration_resume' ||
    e.eventKind === 'hook_deny' ||
    e.eventKind === 'hook_allow' ||
    e.eventKind === 'conflict_guard' ||
    e.eventKind === 'override' ||
    e.eventKind === 'interrupt' ||
    e.eventKind === 'restore' ||
    e.eventKind === 'continue'
  );
}

function auditBadgeTone(
  e: DashboardSnapshot['auditEntries'][number],
): 'success' | 'warning' | 'danger' | 'neutral' | 'accent' {
  if (isErrorAuditEntry(e)) return 'danger';
  if (e.eventKind === 'health_check') return 'success';
  if (
    e.eventKind === 'orchestration_stop' ||
    e.eventKind === 'hook_deny' ||
    e.eventKind === 'conflict_guard' ||
    e.eventKind === 'interrupt'
  ) {
    return 'warning';
  }
  if (
    e.eventKind === 'orchestration_resume' ||
    e.eventKind === 'restore' ||
    e.eventKind === 'continue'
  ) {
    return 'accent';
  }
  return 'neutral';
}

const CORE_MATRIX_IDS = new Set([
  'codex',
  'claude-zai-glm',
  'antigravity',
  'claude-anthropic',
  'native-chat',
]);

function validateScheduleDraft(
  params: {
    readonly timezone: string;
    readonly weekdays: readonly Weekday[];
    readonly specificDate: string;
    readonly allDay: boolean;
    readonly startTime: string;
    readonly endTime: string;
  },
  L: (typeof UI_TEXT)['en'] | (typeof UI_TEXT)['ja'],
): string | null {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: params.timezone }).format(new Date());
  } catch {
    return L.schedErrBadTz;
  }
  if (!params.specificDate && params.weekdays.length === 0) {
    return L.schedErrNoDays;
  }
  if (params.specificDate) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(params.specificDate)) {
      return L.schedErrBadDate;
    }
    const [y, m, d] = params.specificDate.split('-').map(Number);
    const dt = new Date(Date.UTC(y!, m! - 1, d!));
    if (
      dt.getUTCFullYear() !== y ||
      dt.getUTCMonth() + 1 !== m ||
      dt.getUTCDate() !== d
    ) {
      return L.schedErrBadDate;
    }
  }
  if (!params.allDay) {
    const timeRe = /^([01]\d|2[0-3]):([0-5]\d)$/;
    if (!timeRe.test(params.startTime) || !timeRe.test(params.endTime)) {
      return L.schedErrBadTime;
    }
    if (params.startTime === params.endTime) {
      return L.schedErrSameTime;
    }
  }
  return null;
}

interface CallWorkerOptions {
  readonly successNotice?: string | ((raw: Record<string, unknown>) => string | null);
  readonly noticeTone?: 'success' | 'accent';
}

async function callWorker(
  name: string,
  input?: unknown,
  options?: CallWorkerOptions,
): Promise<boolean> {
  set(busyAtom, true);
  set(errorBannerAtom, null);
  set(confirmActionAtom, null);
  try {
    const raw = (await plugin.request(name, input as never)) as unknown;
    let failed = false;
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
        set(noticeBannerAtom, null);
        failed = true;
      } else if (
        nestedResult &&
        nestedResult['ok'] === false &&
        Array.isArray(nestedResult['errors']) &&
        nestedResult['errors'].length > 0
      ) {
        set(errorBannerAtom, String(nestedResult['errors'][0]));
        set(noticeBannerAtom, null);
        failed = true;
      } else if (obj['ok'] === false && typeof obj['reason'] === 'string') {
        set(errorBannerAtom, obj['reason']);
        set(noticeBannerAtom, null);
        failed = true;
      } else if (options?.successNotice) {
        const msg =
          typeof options.successNotice === 'function'
            ? options.successNotice(obj)
            : options.successNotice;
        if (msg) {
          set(noticeBannerAtom, { text: msg, tone: options.noticeTone ?? 'success' });
        }
      }
    }
    return !failed;
  } catch (err) {
    set(errorBannerAtom, err instanceof Error ? err.message : String(err));
    set(noticeBannerAtom, null);
    return false;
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
  const auditSearch = read(auditSearchAtom);
  const errBanner = read(errorBannerAtom);
  const noticeBanner = read(noticeBannerAtom);
  const confirmKey = read(confirmActionAtom);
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
  const usageGroups = buildUsageDisplayGroups(activeUsage, lang);
  const quotaGroups = buildDynamicQuotaGroups(
    snap.usage.map((u) => u.snapshot),
    snap.config.quotaRules,
    lang,
  );
  const ruleByQuotaKey = new Map(snap.config.quotaRules.map((r) => [r.quotaKey, r]));
  const latchByQuotaKey = new Map(snap.latches.map((l) => [l.quotaKey, l]));
  const activeLatches = snap.latches.filter((l) => l.latched);
  const activeScheduleIdSet = new Set(snap.activeScheduleRuleIds ?? []);
  const activeScheduleRules = snap.config.scheduleRules.filter((r) => activeScheduleIdSet.has(r.id));
  const quotaDrafts = read(quotaDraftsAtom);
  const editingScheduleId = read(schedEditIdAtom);
  const schedFormOpen = read(schedFormOpenAtom);

  const resetScheduleForm = () => {
    set(schedEditIdAtom, null);
    set(schedEditEnabledAtom, true);
    set(schedFormOpenAtom, false);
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
    set(schedEditEnabledAtom, rule.enabled);
    set(schedFormOpenAtom, true);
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
  const rc = snap.remoteControl;
  const isRemoteMode = rc?.mode === 'remote';
  const remoteTargetName = rc?.remoteMachineName ?? rc?.environment ?? null;
  const availableRemoteEnvs = rc?.availableEnvironments ?? [];
  const rawRemoteEnvDraft = read(remoteEnvDraftAtom);
  const effectiveRemoteEnvDraft =
    rawRemoteEnvDraft ||
    rc?.environment ||
    availableRemoteEnvs[0]?.selector ||
    '';
  const remotePollDraft =
    read(remotePollDraftAtom) || String(rc?.pollIntervalSeconds ?? 30);
  const remoteSettingsOpen = read(remoteSettingsOpenAtom);
  const showFirstRunRemoteHint =
    !isRemoteMode &&
    availableRemoteEnvs.length > 0 &&
    activeUsage.length === 0 &&
    (snap.coordinators?.length ?? 0) === 0;
  const lastUpdatedAt =
    (isRemoteMode ? rc?.lastSyncedAt : null) ?? snap.health?.lastTickAt ?? snap.generatedAt;
  const nextCheckByQuotaKey = new Map(
    (snap.health?.scheduledResetChecks ?? []).map((item) => [item.quotaKey, item.nextCheckAt]),
  );

  const renderRemoteConnectionForm = (isCurrentlyRemote: boolean) => (
    <Stack gap="xs">
      <Text size="xs" muted>{L.remoteSectionDesc}</Text>
      {availableRemoteEnvs.length > 0 ? (
        <Select
          label={L.remoteEnvSelectLabel}
          value={
            availableRemoteEnvs.some((e) => e.selector === effectiveRemoteEnvDraft)
              ? effectiveRemoteEnvDraft
              : availableRemoteEnvs[0]!.selector
          }
          options={availableRemoteEnvs.map((e) => ({
            value: e.selector,
            label:
              e.name !== e.selector
                ? `${e.name} (${e.selector})${e.platform ? ` · ${e.platform}` : ''}`
                : `${e.name}${e.platform ? ` · ${e.platform}` : ''}`,
          }))}
          onChange={(val) => set(remoteEnvDraftAtom, val)}
        />
      ) : (
        <Text size="xs" muted>{L.remoteNoEnvsFound}</Text>
      )}
      <Input
        label={L.remoteEnvManualLabel}
        value={effectiveRemoteEnvDraft}
        placeholder={L.remoteEnvPlaceholder}
        disabled={busy}
        onChange={(v) => set(remoteEnvDraftAtom, v)}
      />
      <Input
        label={L.remotePollLabel}
        value={remotePollDraft}
        disabled={busy}
        onChange={(v) => set(remotePollDraftAtom, v)}
      />
      <Row gap="xs" wrap>
        <Button
          size="xs"
          variant="solid"
          tone="accent"
          disabled={busy || !effectiveRemoteEnvDraft.trim()}
          onPress={() => {
            const target = effectiveRemoteEnvDraft.trim();
            if (!target) return;
            const pollSec = Math.max(10, Math.min(300, Math.round(Number(remotePollDraft) || 30)));
            set(remotePollDraftAtom, String(pollSec));
            set(remoteSettingsOpenAtom, false);
            void callWorker(
              'remote.setConfig',
              {
                mode: 'remote',
                environment: target,
                pollIntervalSeconds: pollSec,
              },
              { successNotice: L.noticeRemoteConnected },
            );
          }}
        >
          {isCurrentlyRemote ? L.remoteReconnectBtn : L.remoteConnectBtn}
        </Button>
        <Button
          size="xs"
          variant="outline"
          icon="search"
          disabled={busy}
          onPress={() =>
            void callWorker('remote.discoverEnvironments', undefined, {
              successNotice: L.noticeRemoteDiscovered,
              noticeTone: 'accent',
            })
          }
        >
          {L.remoteDiscoverBtn}
        </Button>
        {isCurrentlyRemote ? (
          <Button
            size="xs"
            variant="ghost"
            tone="neutral"
            disabled={busy}
            onPress={() => {
              set(remoteSettingsOpenAtom, false);
              void callWorker(
                'remote.setConfig',
                { mode: 'local' },
                { successNotice: L.noticeRemoteLocal },
              );
            }}
          >
            {L.remoteSwitchLocalBtn}
          </Button>
        ) : null}
      </Row>
    </Stack>
  );

  const allAuditNewest = [...snap.auditEntries].reverse();
  const auditCounts = {
    all: allAuditNewest.length,
    health: allAuditNewest.filter(isHealthAuditEntry).length,
    control: allAuditNewest.filter(isControlAuditEntry).length,
    errors: allAuditNewest.filter(isErrorAuditEntry).length,
  };
  const searchNeedle = auditSearch.trim().toLowerCase();
  const filteredAuditEntries = allAuditNewest
    .filter((e) => {
      if (auditFilter === 'errors' && !isErrorAuditEntry(e)) return false;
      if (auditFilter === 'health' && !isHealthAuditEntry(e)) return false;
      if (auditFilter === 'control' && !isControlAuditEntry(e)) return false;
      if (searchNeedle) {
        const hay = `${e.targetRef} ${e.outcome} ${e.eventKind} ${e.reasonCodes.join(' ')}`.toLowerCase();
        if (!hay.includes(searchNeedle)) return false;
      }
      return true;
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
            onPress={() =>
              void callWorker(
                isRemoteMode && !rc?.environment ? 'remote.discoverEnvironments' : 'refresh.now',
                undefined,
                { successNotice: L.noticeRefreshed },
              )
            }
          >
            {busy ? L.syncing : L.refresh}
          </Button>
        </Row>
        <Row justify="between" align="center" wrap>
          <Badge tone={statusBadge.tone}>{statusBadge.label}</Badge>
          <Text size="xs" muted>
            {L.lastChecked}{formatDateTime(lastUpdatedAt)}
          </Text>
        </Row>
      </Stack>

      {noticeBanner ? (
        <Callout tone={noticeBanner.tone}>
          <Row justify="between" align="center" wrap>
            <Text size="xs">{noticeBanner.text}</Text>
            <Button
              size="xs"
              variant="ghost"
              onPress={() => set(noticeBannerAtom, null)}
            >
              {L.dismiss}
            </Button>
          </Row>
        </Callout>
      ) : null}

      {errBanner ? (
        <Callout tone="danger">
          <Row justify="between" align="center" wrap>
            <Text size="xs">{errBanner}</Text>
            <Button
              size="xs"
              variant="ghost"
              onPress={() => set(errorBannerAtom, null)}
            >
              {L.dismiss}
            </Button>
          </Row>
        </Callout>
      ) : null}
      {snap.lastError ? <Callout tone="danger">{snap.lastError}</Callout> : null}

      {isRemoteMode && rc?.connected ? (
        <Box border="accent" radius="md" padding="sm">
          <Stack gap="xs">
            <Row justify="between" align="center" wrap>
              <Row gap="xs" align="center" wrap>
                <Badge tone="accent">{L.remoteConnectedBannerTitle}</Badge>
                <Badge tone="success">{L.remoteConnectedBadge}</Badge>
              </Row>
              <Button
                size="xs"
                variant="ghost"
                disabled={busy}
                onPress={() => set(remoteSettingsOpenAtom, !remoteSettingsOpen)}
              >
                {L.remoteConnSettingsBtn}
              </Button>
            </Row>
            <Text size="xs" muted>
              {`${L.remoteConnectedBannerHint} ${remoteTargetName ?? ''}`}
            </Text>
            {remoteSettingsOpen ? (
              <Stack gap="xs">
                <Separator />
                {renderRemoteConnectionForm(true)}
              </Stack>
            ) : null}
          </Stack>
        </Box>
      ) : null}

      {isRemoteMode && !rc?.connected ? (
        <Callout tone={rc?.lastError ? 'danger' : 'warning'} title={L.remoteDisconnectedTitle}>
          <Stack gap="xs">
            <Text size="xs">
              {rc?.lastError
                ? rc.lastError
                : L.remoteDisconnectedNoEnv}
            </Text>
            <Text size="xs" muted>{L.remoteDisconnectedTip}</Text>
            <Separator />
            {renderRemoteConnectionForm(true)}
          </Stack>
        </Callout>
      ) : null}

      {showFirstRunRemoteHint ? (
        <Callout tone="accent" icon="info" title={L.remoteFirstRunTitle}>
          <Stack gap="xs">
            <Text size="xs">{L.remoteFirstRunBody}</Text>
            <Row gap="xs" wrap>
              <Button
                size="xs"
                variant="solid"
                tone="accent"
                disabled={busy}
                onPress={() => {
                  const first = availableRemoteEnvs[0];
                  if (!first) return;
                  set(remoteEnvDraftAtom, first.selector);
                  void callWorker(
                    'remote.setConfig',
                    { mode: 'remote', environment: first.selector },
                    { successNotice: L.noticeRemoteConnected },
                  );
                }}
              >
                {lang === 'ja'
                  ? `${availableRemoteEnvs[0]!.name} にリモート接続`
                  : `Connect to ${availableRemoteEnvs[0]!.name}`}
              </Button>
            </Row>
          </Stack>
        </Callout>
      ) : null}

      <Box background="muted" radius="md" padding="xs">
        <Grid columns={3} gap="xs">
          {(
            [
              { value: 'overview', label: L.tabOverview, icon: 'gauge' },
              { value: 'usage', label: L.tabUsage, icon: 'bar-chart-3' },
              { value: 'schedules', label: L.tabSchedules, icon: 'calendar' },
              { value: 'context', label: L.tabContext, icon: 'layers' },
              { value: 'matrix', label: L.tabMatrix, icon: 'check' },
              { value: 'audit', label: L.tabAudit, icon: 'file-text' },
            ] as const
          ).map((item) => {
            const active = tab === item.value;
            const inactiveTone =
              item.value === 'audit' && auditCounts.errors > 0 ? 'warning' : 'neutral';
            return (
              <Button
                key={item.value}
                size="xs"
                icon={item.icon}
                variant={active ? 'solid' : 'ghost'}
                tone={active ? 'accent' : inactiveTone}
                onPress={() => {
                  set(activeTabAtom, item.value);
                  set(confirmActionAtom, null);
                  set(noticeBannerAtom, null);
                  set(errorBannerAtom, null);
                }}
              >
                {item.label}
              </Button>
            );
          })}
        </Grid>
      </Box>

      {/* TAB 1: OVERVIEW */}
      {tab === 'overview' ? (
          <Stack gap="sm">
            {snap.legacyConflict.active ? (
              <Callout tone="warning" title={L.conflictTitle}>
                {L.conflictBody}
              </Callout>
            ) : null}

            {snap.contextGuard?.selfMonitor &&
            snap.contextGuard.selfMonitor.activeAlerts.length > 0 ? (
              <Callout
                tone={
                  snap.contextGuard.selfMonitor.activeAlerts.some((a) => a.severity === 'critical')
                    ? 'danger'
                    : 'warning'
                }
                title={`${L.ctxHealthAlertTitle} (${snap.contextGuard.selfMonitor.activeAlerts.length})`}
              >
                <Stack gap="xs">
                  {snap.contextGuard.selfMonitor.activeAlerts.map((alert) => (
                    <Box key={alert.id} border radius="sm" padding="xs">
                      <Stack gap="xs">
                        <Row justify="between" align="center" wrap>
                          <Row gap="xs" align="center" wrap>
                            <Badge tone={alert.severity === 'critical' ? 'danger' : 'warning'}>
                              {alert.projectName}
                            </Badge>
                            {alert.autoDemoted ? (
                              <Badge tone="danger">{L.ctxHealthAutoDemoted}</Badge>
                            ) : null}
                          </Row>
                          <Button
                            size="xs"
                            variant="ghost"
                            disabled={busy}
                            onPress={() =>
                              void callWorker('context.dismissHealthAlert', {
                                alertId: alert.id,
                              })
                            }
                          >
                            {L.ctxHealthDismissBtn}
                          </Button>
                        </Row>
                        <Text size="xs" weight="medium">{alert.summary}</Text>
                        <Text size="xs" muted>{alert.detail}</Text>
                      </Stack>
                    </Box>
                  ))}
                </Stack>
              </Callout>
            ) : null}

            {snap.config.dryRun ? (
              <Callout tone="neutral" title={L.dryRunTitle}>
                {L.dryRunBody}
              </Callout>
            ) : null}

            {isManuallyPausedAll ? (
              <Callout tone="warning" title={L.manualPausedTitle}>
                <Stack gap="xs">
                  <Text size="xs">{L.manualPausedBody}</Text>
                  <Button
                    size="xs"
                    variant="outline"
                    tone="success"
                    disabled={busy}
                    onPress={() =>
                      void callWorker('manual.togglePause', '*', {
                        successNotice: L.noticeManualPauseToggled,
                      })
                    }
                  >
                    {L.manualResumeAll}
                  </Button>
                </Stack>
              </Callout>
            ) : null}

            {activeLatches.length > 0 ? (
              <Callout tone="warning" title={L.activeLatchesTitle}>
                <Stack gap="xs">
                  <Text size="xs">{L.activeLatchesBody}</Text>
                  {activeLatches.map((l) => {
                    const providerName = formatProviderName(
                      l.provider ?? l.quotaKey.split(':')[0] ?? 'unknown',
                      lang,
                    );
                    const winName = formatWindowName(l.quotaKey, undefined, undefined, lang);
                    const resetCd = formatCountdown(l.expectedResetsAt, snap.generatedAt, lang);
                    return (
                      <Row key={l.quotaKey} justify="between" align="center" wrap>
                        <Text size="xs" weight="medium">
                          {`${providerName} · ${winName}`}
                        </Text>
                        {l.expectedResetsAt ? (
                          <Text size="xs" muted>{resetCd.text}</Text>
                        ) : null}
                      </Row>
                    );
                  })}
                </Stack>
              </Callout>
            ) : null}

            {activeScheduleRules.length > 0 ? (
              <Callout tone="warning" title={L.activeSchedulesTitle}>
                <Stack gap="xs">
                  {activeScheduleRules.map((r) => (
                    <Text key={r.id} size="xs">
                      {`${r.name} (${r.allDay ? L.allDay : `${r.startTime}–${r.endTime}`})`}
                    </Text>
                  ))}
                  {snap.nextTransitionAt ? (
                    <Text size="xs" muted>
                      {`${L.nextScheduleChange}${formatDateTime(snap.nextTransitionAt)}`}
                    </Text>
                  ) : null}
                </Stack>
              </Callout>
            ) : null}

            {snap.overrides.length > 0 ? (
              <Callout tone="accent" title={L.activeOverridesTitle}>
                <Stack gap="xs">
                  {snap.overrides.map((ov) => (
                    <Row key={ov.id} justify="between" align="center" wrap>
                      <Text size="xs">
                        {`${L.overrideUntil} ${formatDateTime(ov.expiresAt)} · ${ov.reason}`}
                      </Text>
                      <Button
                        size="xs"
                        variant="ghost"
                        tone="danger"
                        disabled={busy}
                        onPress={() =>
                          void callWorker('override.revoke', ov.id, {
                            successNotice: L.noticeOverrideRevoked,
                          })
                        }
                      >
                        {L.overrideRevoke}
                      </Button>
                    </Row>
                  ))}
                </Stack>
              </Callout>
            ) : null}

            <Card title={L.usageCard}>
              <Stack gap="sm">
                {activeUsage.length === 0 ? (
                  <Text muted size="sm">{L.noActiveUsage}</Text>
                ) : (
                  usageGroups.map((group, groupIdx) => {
                    const groupHasLatch = group.windows.some(
                      (w) => latchByQuotaKey.get(w.quotaKey)?.latched === true,
                    );
                    return (
                      <Stack key={group.key} gap="xs">
                        <Row justify="between" align="center" wrap>
                          <Text weight="semibold" size="sm">
                            {group.label}
                          </Text>
                          <Row gap="xs" align="center" wrap>
                            {groupHasLatch ? (
                              <Badge tone="danger">{L.quotaLatchedBadge}</Badge>
                            ) : null}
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
                        </Row>
                        {sortUsageWindows(group.windows).map((w) => {
                          const winLabel = formatWindowName(
                            w.quotaKey,
                            w.windowKind,
                            w.windowMinutes,
                            lang,
                          );
                          const pctVal = w.usedPercent;
                          const pctText = pctVal !== null ? `${Math.round(pctVal)}%` : '—';
                          const period = windowPeriodLabel(w.windowKind, lang);
                          const rule = ruleByQuotaKey.get(w.quotaKey);
                          const latch = latchByQuotaKey.get(w.quotaKey);
                          const threshold = rule?.enabled ? rule.stopThresholdPercent : null;
                          const pctTone: 'danger' | 'warning' | 'accent' | 'neutral' =
                            latch?.latched || (pctVal !== null && threshold !== null && pctVal >= threshold)
                              ? 'danger'
                              : pctVal !== null &&
                                  ((threshold !== null && pctVal >= Math.max(threshold - 15, 70)) ||
                                    pctVal >= 85)
                                ? 'warning'
                                : period.tone;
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
                                <Progress label={winLabel} labelHidden value={pctVal ?? 0} />
                              </Box>
                              <Box width={32}>
                                <Text size="xs" weight="semibold" tone={pctTone}>{pctText}</Text>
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
                        {group.resetCredits && group.resetCredits.availableCount > 0 ? (
                          <Row justify="between" align="center" wrap>
                            <Text size="xs" muted>{L.resetTicketsLabel}</Text>
                            <Text size="xs" weight="medium">
                              {lang === 'ja'
                                ? `${group.resetCredits.availableCount}枚${group.resetCredits.nextExpiresAt ? ` (期限 ${formatDateTime(group.resetCredits.nextExpiresAt)})` : ''}`
                                : `${group.resetCredits.availableCount}${group.resetCredits.nextExpiresAt ? ` (exp ${formatDateTime(group.resetCredits.nextExpiresAt)})` : ''}`}
                            </Text>
                          </Row>
                        ) : null}
                        {groupIdx < usageGroups.length - 1 ? <Separator /> : null}
                      </Stack>
                    );
                  })
                )}

                <Separator />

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
                  {snap.nextTransitionAt ? (
                    <Text size="xs" muted>
                      {`${L.nextScheduleChange}${formatDateTime(snap.nextTransitionAt)}`}
                    </Text>
                  ) : null}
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
              <Card title={`${L.coordinatorsCard} (${snap.coordinators.length})`}>
                <Stack gap="xs">
                  {snap.coordinators.map((c) => {
                    const projectLabel = c.projectName
                      ? c.workspaceName && c.workspaceName !== c.projectName
                        ? `${c.projectName} · ${c.workspaceName}`
                        : c.projectName
                      : c.runId;
                    const stopConfirmId = `coordStop:${c.sessionId ?? c.runId}`;
                    const confirmingStop = confirmKey === stopConfirmId;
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
                            <Row gap="xs" align="center" wrap>
                              {c.sessionId ? (
                                confirmingStop ? (
                                  <Row gap="xs" align="center">
                                    <Button
                                      size="xs"
                                      variant="solid"
                                      tone="danger"
                                      disabled={busy}
                                      onPress={() =>
                                        void callWorker(
                                          'coordinator.stopNow',
                                          {
                                            sessionId: c.sessionId,
                                            projectName: c.projectName,
                                            runId: c.runId,
                                          },
                                          { successNotice: L.noticeCoordinatorStopped },
                                        )
                                      }
                                    >
                                      {L.confirmStopCoordinator}
                                    </Button>
                                    <Button
                                      size="xs"
                                      variant="ghost"
                                      disabled={busy}
                                      onPress={() => set(confirmActionAtom, null)}
                                    >
                                      {L.cancelBtn}
                                    </Button>
                                  </Row>
                                ) : (
                                  <Button
                                    size="xs"
                                    variant="outline"
                                    tone="danger"
                                    disabled={busy}
                                    onPress={() => set(confirmActionAtom, stopConfirmId)}
                                  >
                                    {L.stopCoordinator}
                                  </Button>
                                )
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
                                      projectName: c.projectName,
                                      workspaceName: c.workspaceName,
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

            <Card title={`${L.workersCard} (${snap.workers.length})`}>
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
                    const stateMeta = formatWorkerStateLabel(w, lang);
                    const reasonTexts = [
                      ...w.stopReasons.map((code) => formatStopReasonLabel(code, lang)),
                      ...(w.holdReason ? [formatStopReasonLabel(`hold:${w.holdReason}`, lang)] : []),
                    ].filter(Boolean);
                    return (
                      <Box key={w.dispatchId} border radius="sm" padding="sm">
                        <Stack gap="xs">
                          <Row justify="between" align="center" wrap>
                            <Text weight="semibold" size="sm">
                              {projectLabel ??
                                `${formatProviderName(w.agent ?? 'unknown', lang)}${w.model ? ` · ${w.model}` : ''}`}
                            </Text>
                            <Badge tone={stateMeta.tone}>{stateMeta.label}</Badge>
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
                                      projectName: w.projectName,
                                      workspaceName: w.workspaceName,
                                    })
                                  }
                                >
                                  {L.openWorkspace}
                                </Button>
                              ) : null}
                            </Row>
                          </Row>
                          {reasonTexts.length > 0 ? (
                            <Text size="xs" tone="warning">
                              {reasonTexts.join(' · ')}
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
              <Card title={`${L.standaloneChatsCard} (${snap.standaloneChats?.length ?? 0})`}>
                <Stack gap="xs">
                  {(snap.standaloneChats ?? []).map((sc) => {
                    const projectLabel = sc.projectName
                      ? sc.workspaceName && sc.workspaceName !== sc.projectName
                        ? `${sc.projectName} · ${sc.workspaceName}`
                        : sc.projectName
                      : sc.sessionId;
                    const stopConfirmId = `standaloneStop:${sc.sessionId}`;
                    const confirmingStop = confirmKey === stopConfirmId;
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
                            <Row gap="xs" align="center" wrap>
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
                                confirmingStop ? (
                                  <Row gap="xs" align="center">
                                    <Button
                                      size="xs"
                                      variant="solid"
                                      tone="danger"
                                      disabled={busy}
                                      onPress={() =>
                                        void callWorker(
                                          'standalone.stopNow',
                                          {
                                            sessionId: sc.sessionId,
                                            projectName: sc.projectName,
                                          },
                                          { successNotice: L.noticeStandaloneStopped },
                                        )
                                      }
                                    >
                                      {L.confirmStopCoordinator}
                                    </Button>
                                    <Button
                                      size="xs"
                                      variant="ghost"
                                      disabled={busy}
                                      onPress={() => set(confirmActionAtom, null)}
                                    >
                                      {L.cancelBtn}
                                    </Button>
                                  </Row>
                                ) : (
                                  <Button
                                    size="xs"
                                    variant="outline"
                                    tone="danger"
                                    disabled={busy}
                                    onPress={() => set(confirmActionAtom, stopConfirmId)}
                                  >
                                    {L.stopCoordinator}
                                  </Button>
                                )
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
                                      projectName: sc.projectName,
                                      workspaceName: sc.workspaceName,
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
                              {formatStopReasonLabel(`hold:${sc.holdReason}`, lang)}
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
                {isRemoteMode && rc?.connected && remoteTargetName ? (
                  <Text size="xs" tone="accent">
                    {`${L.remoteControlsTargetNote} ${remoteTargetName}`}
                  </Text>
                ) : null}
                <Switch
                  label={L.enabledLabel}
                  checked={snap.config.enabled}
                  disabled={busy}
                  onChange={(checked) =>
                    void callWorker('config.patch', { enabled: checked }, { successNotice: L.noticeSaved })
                  }
                />
                <Switch
                  label={L.dryRunLabel}
                  checked={snap.config.dryRun}
                  disabled={busy}
                  onChange={(checked) =>
                    void callWorker('config.patch', { dryRun: checked }, { successNotice: L.noticeSaved })
                  }
                />
                <Stack gap="none">
                  <Switch
                    label={L.autoResumeLabel}
                    checked={snap.config.autoResume}
                    disabled={busy}
                    onChange={(checked) =>
                      void callWorker('config.patch', { autoResume: checked }, { successNotice: L.noticeSaved })
                    }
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
                      void callWorker(
                        'config.patch',
                        { autoBindVacantRuns: checked },
                        { successNotice: L.noticeSaved },
                      )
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
                    void callWorker('config.patch', { statusBarMode: val }, { successNotice: L.noticeSaved })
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
                  onChange={(val) =>
                    void callWorker('config.patch', { locale: val }, { successNotice: L.noticeSaved })
                  }
                />
                <Button
                  size="sm"
                  variant="outline"
                  tone={isManuallyPausedAll ? 'success' : 'warning'}
                  disabled={busy}
                  onPress={() =>
                    void callWorker('manual.togglePause', '*', {
                      successNotice: L.noticeManualPauseToggled,
                    })
                  }
                >
                  {isManuallyPausedAll ? L.manualResumeAll : L.manualPauseAll}
                </Button>
                <Separator />
                {!isRemoteMode ? (
                  <Collapsible title={L.remoteSectionTitle} defaultOpen={false}>
                    {renderRemoteConnectionForm(false)}
                  </Collapsible>
                ) : null}
                <Collapsible title={L.recoverySectionTitle} defaultOpen={false}>
                  <Stack gap="xs">
                    <Text size="xs" muted>{L.forceRestartHint}</Text>
                    {confirmKey === 'forceRestart' ? (
                      <Row gap="xs" wrap>
                        <Button
                          size="xs"
                          variant="solid"
                          tone="warning"
                          icon="refresh"
                          disabled={busy}
                          onPress={() =>
                            void callWorker('guard.forceRestartAndResume', undefined, {
                              successNotice: L.noticeForceRestarted,
                            })
                          }
                        >
                          {L.confirmForceRestartBtn}
                        </Button>
                        <Button
                          size="xs"
                          variant="ghost"
                          disabled={busy}
                          onPress={() => set(confirmActionAtom, null)}
                        >
                          {L.cancelBtn}
                        </Button>
                      </Row>
                    ) : (
                      <Button
                        size="xs"
                        variant="outline"
                        tone="warning"
                        icon="refresh"
                        disabled={busy}
                        onPress={() => set(confirmActionAtom, 'forceRestart')}
                      >
                        {L.forceRestartBtn}
                      </Button>
                    )}
                  </Stack>
                </Collapsible>
              </Stack>
            </Card>

            <Collapsible title={L.overrideTitle} defaultOpen={snap.overrides.length > 0}>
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
                    void callWorker(
                      'override.create',
                      {
                        targetScope: 'all',
                        targetId: '*',
                        durationMinutes: Math.max(5, Math.min(480, Number(read(overrideMinsAtom)) || 30)),
                        reason: read(overrideReasonAtom).trim() || (lang === 'ja' ? '一時的な制限解除' : 'Temporary override'),
                      },
                      { successNotice: L.noticeOverrideApplied },
                    )
                  }
                >
                  {L.overrideAdd}
                </Button>
                {snap.overrides.map((ov) => (
                  <Row key={ov.id} justify="between" align="center" wrap>
                    <Text size="xs">
                      {`${L.overrideUntil} ${formatDateTime(ov.expiresAt)} · ${ov.reason}`}
                    </Text>
                    <Button
                      size="xs"
                      variant="ghost"
                      tone="danger"
                      onPress={() =>
                        void callWorker('override.revoke', ov.id, {
                          successNotice: L.noticeOverrideRevoked,
                        })
                      }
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
                  { label: L.techStatus, value: statusBadge.label, tone: statusBadge.tone === 'danger' ? 'danger' : statusBadge.tone === 'warning' ? 'warning' : statusBadge.tone === 'success' ? 'success' : 'neutral' },
                  {
                    label: L.techLegacySkill,
                    value: snap.legacyConflict.active ? snap.legacyConflict.reason : L.techLegacyInactive,
                    tone: snap.legacyConflict.active ? 'warning' : 'success',
                  },
                  {
                    label: L.techLegacyStopResume,
                    value: `${snap.legacyConflict.legacyStopActive ? L.techOn : L.techOff} / ${snap.legacyConflict.legacyResumeActive ? L.techOn : L.techOff}`,
                  },
                  ...(snap.health?.lastResetCheckSummary
                    ? [{ label: L.techLastResetSummary, value: snap.health.lastResetCheckSummary }]
                    : []),
                  {
                    label: L.techLastError,
                    value: snap.lastError ?? L.techNone,
                    tone: snap.lastError ? 'danger' : 'neutral',
                  },
                ]}
              />
            </Collapsible>
          </Stack>
      ) : null}

      {/* TAB 2: DYNAMIC QUOTA RULES */}
      {tab === 'usage' ? (
          <Stack gap="sm">
            <Callout tone="neutral" icon="info">
              <Text size="xs">{L.quotaIntro}</Text>
            </Callout>

            {quotaGroups.length === 0 ? (
              <EmptyState title={L.noQuotaWindows} icon="activity" />
            ) : (
              quotaGroups.map((group) => (
                <Card key={group.providerId} title={group.providerLabel}>
                  <Stack gap="sm">
                    {group.items.map(({ rule, windowLabel, currentPercent }) => {
                      const draftVal =
                        quotaDrafts[rule.quotaKey] ?? String(rule.stopThresholdPercent);
                      const latch = latchByQuotaKey.get(rule.quotaKey);
                      const isLatched = latch?.latched === true;
                      const pctTone: 'danger' | 'warning' | 'neutral' =
                        isLatched ||
                        (currentPercent !== null &&
                          rule.enabled &&
                          currentPercent >= rule.stopThresholdPercent)
                          ? 'danger'
                          : currentPercent !== null &&
                              rule.enabled &&
                              currentPercent >= Math.max(rule.stopThresholdPercent - 15, 70)
                            ? 'warning'
                            : 'neutral';
                      const trimmedDraft = draftVal.trim();
                      const draftNum = Number(trimmedDraft);
                      const draftDirty =
                        trimmedDraft !== String(rule.stopThresholdPercent) &&
                        Number.isFinite(draftNum);
                      const resetLatchConfirmId = `latchReset:${rule.quotaKey}`;
                      const confirmingLatchReset = confirmKey === resetLatchConfirmId;
                      return (
                        <Box key={rule.quotaKey} border={isLatched ? 'warning' : true} radius="sm" padding="sm">
                          <Stack gap="xs">
                            <Row justify="between" align="center" wrap>
                              <Switch
                                label={windowLabel}
                                checked={rule.enabled}
                                disabled={busy}
                                onChange={(checked) =>
                                  void callWorker(
                                    'quota.upsert',
                                    { ...rule, enabled: checked },
                                    { successNotice: L.noticeSaved },
                                  )
                                }
                              />
                              <Row gap="xs" align="center" wrap>
                                {isLatched ? (
                                  <Badge tone="danger">{L.quotaLatchedBadge}</Badge>
                                ) : null}
                                {currentPercent !== null ? (
                                  <Text size="xs" weight="semibold" tone={pctTone}>
                                    {`${L.currentUsage} ${Math.round(currentPercent)}%`}
                                  </Text>
                                ) : null}
                              </Row>
                            </Row>
                            {currentPercent !== null ? (
                              <Progress label={windowLabel} labelHidden value={currentPercent} />
                            ) : null}
                            {!rule.enabled ? (
                              <Text size="xs" muted>{L.quotaDisabledHint}</Text>
                            ) : (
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
                                <Row gap="xs" align="center" justify="between" wrap>
                                  <Text size="xs" muted>{L.thresholdLabel}</Text>
                                  <Row gap="xs" align="center">
                                    <Box width={72}>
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
                                          void callWorker(
                                            'quota.upsert',
                                            { ...rule, stopThresholdPercent: parsed },
                                            { successNotice: L.noticeSaved },
                                          );
                                        }}
                                      />
                                    </Box>
                                    {draftDirty ? (
                                      <Button
                                        size="xs"
                                        variant="outline"
                                        tone="accent"
                                        disabled={busy}
                                        onPress={() => {
                                          const parsed = Math.max(
                                            10,
                                            Math.min(100, Math.round(draftNum || rule.stopThresholdPercent)),
                                          );
                                          set(quotaDraftsAtom, {
                                            ...read(quotaDraftsAtom),
                                            [rule.quotaKey]: String(parsed),
                                          });
                                          void callWorker(
                                            'quota.upsert',
                                            { ...rule, stopThresholdPercent: parsed },
                                            { successNotice: L.noticeSaved },
                                          );
                                        }}
                                      >
                                        {L.applyBtn}
                                      </Button>
                                    ) : null}
                                  </Row>
                                </Row>
                              </Stack>
                            )}
                            {isLatched ? (
                              <Row justify="end" gap="xs" wrap>
                                {confirmingLatchReset ? (
                                  <Row gap="xs" align="center">
                                    <Button
                                      size="xs"
                                      variant="solid"
                                      tone="warning"
                                      disabled={busy}
                                      onPress={() =>
                                        void callWorker('latch.reset', rule.quotaKey, {
                                          successNotice: L.noticeLatchCleared,
                                        })
                                      }
                                    >
                                      {L.quotaConfirmResetLatch}
                                    </Button>
                                    <Button
                                      size="xs"
                                      variant="ghost"
                                      disabled={busy}
                                      onPress={() => set(confirmActionAtom, null)}
                                    >
                                      {L.cancelBtn}
                                    </Button>
                                  </Row>
                                ) : (
                                  <Button
                                    size="xs"
                                    variant="outline"
                                    tone="warning"
                                    disabled={busy}
                                    onPress={() => set(confirmActionAtom, resetLatchConfirmId)}
                                  >
                                    {L.quotaResetLatchBtn}
                                  </Button>
                                )}
                              </Row>
                            ) : null}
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
                <Text size="xs" muted>{L.freshnessHint}</Text>
                <Slider
                  label={L.staleMinutes}
                  min={5}
                  max={60}
                  step={5}
                  showValue
                  value={Math.round(snap.config.freshness.staleThresholdMs / 60_000)}
                  onChange={(mins) =>
                    void callWorker(
                      'config.patch',
                      {
                        freshness: {
                          ...snap.config.freshness,
                          staleThresholdMs: mins * 60_000,
                        },
                      },
                      { successNotice: L.noticeSaved },
                    )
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
                    void callWorker(
                      'config.patch',
                      {
                        freshness: {
                          ...snap.config.freshness,
                          staleSafetyAction:
                            val === 'fail_safe_stop' ? 'fail_safe_stop' : 'warn_and_block_resume',
                        },
                      },
                      { successNotice: L.noticeSaved },
                    )
                  }
                />
              </Stack>
            </Card>
          </Stack>
      ) : null}

      {/* TAB 3: SCHEDULES */}
      {tab === 'schedules' ? (
          <Stack gap="sm">
            {snap.nextTransitionAt || activeScheduleRules.length > 0 ? (
              <Callout tone={activeScheduleRules.length > 0 ? 'warning' : 'neutral'} icon="calendar">
                <Stack gap="none">
                  {activeScheduleRules.length > 0 ? (
                    <Text size="xs" weight="semibold">
                      {`${L.activeSchedulesTitle}: ${activeScheduleRules.map((r) => r.name).join(', ')}`}
                    </Text>
                  ) : null}
                  {snap.nextTransitionAt ? (
                    <Text size="xs" muted>
                      {`${L.nextScheduleChange}${formatDateTime(snap.nextTransitionAt)}`}
                    </Text>
                  ) : null}
                </Stack>
              </Callout>
            ) : null}

            <Card title={`${L.savedSchedules} (${snap.config.scheduleRules.length})`}>
              {snap.config.scheduleRules.length === 0 ? (
                <Text size="sm" muted>{L.noSchedules}</Text>
              ) : (
                <Stack gap="xs">
                  {snap.config.scheduleRules.map((r) => {
                    const isActiveNow = activeScheduleIdSet.has(r.id);
                    const daySummary = r.specificDates?.length
                      ? r.specificDates.join(', ')
                      : (r.weekdays ?? []).map((d) => L.weekdays[d]).join(' ');
                    const targetLabel =
                      r.targetProviders?.[0] === '*' || !r.targetProviders?.length
                        ? L.allProviders
                        : r.targetProviders.map((p) => formatProviderName(p, lang)).join(', ');
                    return (
                      <Box key={r.id} border={isActiveNow ? 'warning' : true} radius="sm" padding="sm">
                        <Stack gap="xs">
                          <Row justify="between" align="center" wrap>
                            <Switch
                              label={r.name}
                              checked={r.enabled}
                              disabled={busy}
                              onChange={(checked) =>
                                void callWorker(
                                  'schedule.upsert',
                                  { ...r, enabled: checked },
                                  { successNotice: L.noticeScheduleSaved },
                                )
                              }
                            />
                            <Row gap="xs" align="center" wrap>
                              {isActiveNow ? (
                                <Badge tone="warning">{L.scheduleActiveBadge}</Badge>
                              ) : !r.enabled ? (
                                <Badge tone="neutral">{L.scheduleDisabledBadge}</Badge>
                              ) : null}
                            </Row>
                          </Row>
                          <Text size="xs" muted>
                            {targetLabel} · {daySummary} · {r.allDay ? L.allDay : `${r.startTime}–${r.endTime}`} ({r.timezone})
                          </Text>
                          <Row justify="end" gap="xs">
                            <Button
                              size="xs"
                              variant="outline"
                              disabled={busy}
                              onPress={() => loadScheduleForEdit(r)}
                            >
                              {L.edit}
                            </Button>
                            <Button
                              size="xs"
                              variant="ghost"
                              tone="danger"
                              disabled={busy}
                              onPress={() =>
                                void callWorker('schedule.delete', r.id, {
                                  successNotice: L.noticeScheduleDeleted,
                                })
                              }
                            >
                              {L.delete}
                            </Button>
                          </Row>
                        </Stack>
                      </Box>
                    );
                  })}
                </Stack>
              )}
            </Card>

            {snap.config.scheduleRules.length > 0 && !schedFormOpen && !editingScheduleId ? (
              <Button
                size="sm"
                icon="add"
                variant="outline"
                tone="accent"
                disabled={busy}
                onPress={() => {
                  resetScheduleForm();
                  set(schedFormOpenAtom, true);
                }}
              >
                {L.addScheduleBtn}
              </Button>
            ) : (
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
                      tone="accent"
                      disabled={busy}
                      onPress={() => {
                        const days = read(schedDaysAtom);
                        const weekdays = ([0, 1, 2, 3, 4, 5, 6] as Weekday[]).filter((d) => days[d]);
                        const specDate = read(schedSpecificDateAtom).trim();
                        const allDay = read(schedAllDayAtom);
                        const tz = read(schedTzAtom).trim() || 'Asia/Tokyo';
                        const startTime = read(schedStartAtom).trim();
                        const endTime = read(schedEndAtom).trim();
                        const clientErr = validateScheduleDraft(
                          { timezone: tz, weekdays, specificDate: specDate, allDay, startTime, endTime },
                          L,
                        );
                        if (clientErr) {
                          set(errorBannerAtom, clientErr);
                          return;
                        }
                        const rule: ScheduleRule = {
                          id: editingScheduleId ?? `sched_${Date.now()}`,
                          name: read(schedNameAtom).trim() || (lang === 'ja' ? '時間帯停止' : 'Schedule'),
                          enabled: editingScheduleId ? read(schedEditEnabledAtom) : true,
                          targetProviders: [read(schedProviderAtom)],
                          timezone: tz,
                          ...(specDate ? { specificDates: [specDate] } : { weekdays }),
                          ...(allDay
                            ? { allDay: true }
                            : { startTime, endTime }),
                        };
                        void (async () => {
                          const ok = await callWorker('schedule.upsert', rule, {
                            successNotice: L.noticeScheduleSaved,
                          });
                          if (ok) resetScheduleForm();
                        })();
                      }}
                    >
                      {editingScheduleId ? L.updateRule : L.saveRule}
                    </Button>
                    {editingScheduleId || snap.config.scheduleRules.length > 0 ? (
                      <Button size="sm" variant="ghost" onPress={resetScheduleForm}>
                        {L.cancelEdit}
                      </Button>
                    ) : null}
                  </Row>
                </Stack>
              </Card>
            )}
          </Stack>
      ) : null}

      {/* TAB 4: CONTEXT */}
      {tab === 'context' ? (
        (() => {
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
            const modeBadgeMeta = (
              mode: string,
            ): { readonly label: string; readonly tone: 'success' | 'accent' | 'neutral' | 'warning' } => {
              if (mode === 'active') return { label: L.ctxModeBadgeActive, tone: 'success' };
              if (mode === 'dry_run') return { label: L.ctxModeBadgeDryRun, tone: 'accent' };
              if (mode === 'paused') return { label: L.ctxModeBadgePaused, tone: 'warning' };
              return { label: L.ctxModeBadgeObserve, tone: 'neutral' };
            };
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
            const hiddenSet = new Set(
              (cgCfg.hiddenProjects ?? []).map((p) => p.trim().replace(/\/+$/, '')),
            );
            const manualSet = new Set(
              (cgCfg.manualProjects ?? []).map((p) => p.trim().replace(/\/+$/, '')),
            );
            const availableOrcaProjects = cg?.availableOrcaProjects ?? [];
            const rawAddPick = read(ctxAddProjectPickAtom);
            const selectedAddPick =
              availableOrcaProjects.some((p) => p.projectKey === rawAddPick)
                ? rawAddPick
                : (availableOrcaProjects[0]?.projectKey ?? '');
            const discoveredList = cg?.discoveredProjects;
            const rawCandidateKeys =
              discoveredList !== undefined
                ? [
                    ...discoveredList.map((p) => p.projectKey),
                    ...Array.from(manualSet),
                  ]
                : [
                    ...Object.keys(cgCfg.projectOverrides),
                    ...(cg?.migrations ?? []).map((m) => m.projectRoot),
                    ...(cg?.coordinatorBindings ?? [])
                      .filter((b) => b.status !== 'retired')
                      .map((b) => b.projectId),
                  ];
            const allProjectKeys = Array.from(new Set(rawCandidateKeys))
              .filter((k) => {
                const norm = k.trim().replace(/\/+$/, '');
                if (!norm || hiddenSet.has(norm)) return false;
                if (!norm.startsWith('/') && /^run_[a-f0-9]+$/i.test(norm)) return false;
                return true;
              })
              .sort((a, b) => {
                const aActive = cgCfg.projectOverrides[a]?.mode === 'active' ? 0 : 1;
                const bActive = cgCfg.projectOverrides[b]?.mode === 'active' ? 0 : 1;
                if (aActive !== bActive) return aActive - bActive;
                return a.localeCompare(b);
              });
            const primaryProjectKeys = allProjectKeys.filter(
              (pk) =>
                !isWorkerWorktreePath(pk) ||
                manualSet.has(pk) ||
                Boolean(cgCfg.projectOverrides[pk]) ||
                Boolean(migByRoot.get(pk)),
            );
            const tempWorktreeKeys = allProjectKeys.filter((pk) => !primaryProjectKeys.includes(pk));
            const activeProjectCount = primaryProjectKeys.filter(
              (pk) => (cgCfg.projectOverrides[pk]?.mode ?? cgCfg.defaultMode) === 'active',
            ).length;
            const totalEstSavings =
              cg?.efficacy.estimatedMigrationSavingsTokens ||
              (cg?.migrations ?? []).reduce((sum, m) => sum + (m.estimatedTokenSavings ?? 0), 0);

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
              return ws && ws !== base && ws !== 'main' ? `${base} (${ws})` : base;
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
            const advisoryByProjectRun = new Map(
              (cg?.advisoryRecommendations ?? []).map((a) => [`${a.projectId}::${a.runId}`, a]),
            );
            const allObservations = cg?.observations ?? [];
            const obsBySession = new Map(
              allObservations
                .filter((o) => Boolean(o.correlation.sessionId))
                .map((o) => [o.correlation.sessionId!, o]),
            );
            const resolveLiveObsForBinding = (
              b: NonNullable<DashboardSnapshot['contextGuard']>['coordinatorBindings'][number],
              adv: NonNullable<NonNullable<DashboardSnapshot['contextGuard']>['advisoryRecommendations']>[number] | null,
            ) => {
              if (b.coordinatorSessionId && obsBySession.has(b.coordinatorSessionId)) {
                return obsBySession.get(b.coordinatorSessionId)!;
              }
              if (adv?.sessionId && obsBySession.has(adv.sessionId)) {
                return obsBySession.get(adv.sessionId)!;
              }
              const targetWs = normalizeWorkspaceKey(b.worktreeId) || normalizeWorkspaceKey(b.projectId);
              if (!targetWs) return null;
              const matches = allObservations.filter((o) => {
                if (o.correlation.model === '<synthetic>') return false;
                const obsWs =
                  normalizeWorkspaceKey(o.correlation.worktreeId) ||
                  normalizeWorkspaceKey(o.correlation.projectId);
                return obsWs === targetWs;
              });
              return matches.length === 1 ? matches[0]! : null;
            };

            const switchRules = cg?.switchRules ?? [];
            const switchOrigins = cg?.switchOrigins ?? [];
            const switchOriginByKey = new Map(
              switchOrigins.map((o) => [`${o.projectId}::${o.worktreeId}`, o]),
            );
            const switchHistoryNewest = [...(cg?.switchHistory ?? [])].sort((a, b) => b.at - a.at);
            const upstreamCaps = cg?.upstreamCapabilities ?? [];
            const swDraft = read(ctxSwitchRuleDraftAtom);
            const manualSwDrafts = read(ctxManualSwitchDraftsAtom);
            const setSwDraft = (patch: Partial<SwitchRuleDraft>) => {
              set(ctxSwitchRuleDraftAtom, { ...read(ctxSwitchRuleDraftAtom), ...patch });
            };
            const switchProviderOptions = [
              { value: 'antigravity', label: formatProviderName('antigravity', lang) },
              { value: 'codex', label: formatProviderName('codex', lang) },
              { value: 'zai-glm', label: formatProviderName('zai-glm', lang) },
              { value: 'anthropic', label: formatProviderName('anthropic', lang) },
            ];
            const liveQuotaWindowOptions = Array.from(
              new Map(
                snap.usage.flatMap((u) =>
                  u.snapshot.windows.map((w) => [
                    w.quotaKey,
                    {
                      value: w.quotaKey,
                      label: `${formatProviderName(u.snapshot.provider, lang)} · ${formatWindowName(w.quotaKey, w.windowKind, w.windowMinutes, lang)}`,
                    },
                  ]),
                ),
              ).values(),
            );
            const triggerOptions: Array<{ value: SwitchTriggerKind; label: string }> = [
              { value: 'usage_threshold', label: L.ctxSwitchTrigLabels.usage_threshold },
              { value: 'quota_exhausted', label: L.ctxSwitchTrigLabels.quota_exhausted },
              { value: 'schedule_stop', label: L.ctxSwitchTrigLabels.schedule_stop },
              { value: 'quota_reset_return', label: L.ctxSwitchTrigLabels.quota_reset_return },
              { value: 'context_pressure', label: L.ctxSwitchTrigLabels.context_pressure },
            ];
            const loadRuleIntoDraft = (rule: CoordinatorSwitchRule): SwitchRuleDraft => ({
              open: true,
              id: rule.id,
              name: rule.name,
              enabled: rule.enabled,
              scope: rule.scope,
              projectKey: rule.projectKey ?? '',
              srcProvider: rule.source.provider ?? '',
              srcHarness: rule.source.harness ?? '',
              srcModel: rule.source.model ?? '',
              srcAccount: rule.source.accountFingerprint ?? '',
              triggerKind: rule.triggerKind,
              quotaKey: rule.quotaKey ?? '',
              thresholdPercent: rule.thresholdPercent !== null ? String(rule.thresholdPercent) : '80',
              candidates: rule.candidates.map((c) => ({
                harness: c.harness,
                provider: c.provider,
                accountFingerprint: c.accountFingerprint ?? '',
                model: c.model,
                effort: c.effort ?? '',
                minAvailableHeadroomPercent: String(c.minAvailableHeadroomPercent),
                allowPayAsYouGo: c.allowPayAsYouGo,
              })),
              autoReturnToOriginal: rule.autoReturnToOriginal,
              returnMaxUsedPercent: String(rule.returnMaxUsedPercent),
              cooldownMin: String(Math.round(rule.cooldownMs / 60_000)),
            });
            const defaultSwitchProviderForHarness = (h: string): string => {
              if (h === 'antigravity') return 'antigravity';
              if (h === 'codex') return 'codex';
              return 'zai-glm';
            };
            const canSaveSwitchRule =
              swDraft.name.trim().length > 0 &&
              (swDraft.scope === 'global' || swDraft.projectKey.trim().length > 0) &&
              swDraft.candidates.length > 0 &&
              swDraft.candidates.every((c) => c.harness.trim() && c.provider.trim() && c.model.trim());

            const renderProjectCard = (projKey: string) => {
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
              const mBadge = modeBadgeMeta(projMode);
              const canApply =
                Boolean(mig) &&
                status === 'dry_run_ready' &&
                projMode === 'active' &&
                ov?.approvedMigration === true &&
                !snap.config.dryRun;
              const applyHint =
                status === 'migrated'
                  ? null
                  : snap.config.dryRun
                    ? L.ctxApplyHintGlobalDryRun
                    : status !== 'dry_run_ready'
                      ? L.ctxApplyHintNeedDryRun
                      : projMode !== 'active' || ov?.approvedMigration !== true
                        ? L.ctxApplyHintNeedApprove
                        : null;

              const existingProjSc = ov?.semanticClassifier;
              const pDraft = projScDrafts[projKey];
              const pScMode: 'inherit' | 'enabled' | 'disabled' =
                pDraft?.mode ??
                (existingProjSc === undefined
                  ? 'inherit'
                  : existingProjSc.enabled
                    ? 'enabled'
                    : 'disabled');
              const pHarness = pDraft?.harness ?? existingProjSc?.policy.harness ?? scHarness;
              const pProvider =
                pDraft?.provider ??
                existingProjSc?.policy.provider ??
                defaultProviderForHarness(pHarness);
              const pModel = pDraft?.model ?? existingProjSc?.policy.model ?? scModel;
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
              const pMaxCalls = pDraft?.maxCalls ?? String(existingProjSc?.maxCallsPerRun ?? 5);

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
                <Box key={projKey} border radius="md" padding="sm">
                  <Stack gap="xs">
                    <Row justify="between" align="center" wrap>
                      <Text weight="semibold" size="sm">{labelName}</Text>
                      <Row gap="xs" wrap>
                        <Badge tone={mBadge.tone}>{mBadge.label}</Badge>
                        {status !== 'unscanned' ? (
                          <Badge tone={statusTone}>{L.ctxMigStatus[status]}</Badge>
                        ) : null}
                      </Row>
                    </Row>

                    {mig ? (
                      <Row gap="sm" wrap>
                        <Text size="xs" muted>
                          {mig.estimatedTokenSavings !== null
                            ? `${L.ctxEstSavings}: ${formatCompactTokens(mig.estimatedTokenSavings)} ${L.ctxTokensUnit}`
                            : `${L.ctxEstSavings}: —`}
                        </Text>
                        <Text size="xs" muted>
                          {`${L.ctxConflictsLabel}: ${mig.conflictsCount}`}
                        </Text>
                      </Row>
                    ) : null}

                    {mig?.lastError ? (
                      <Text size="xs" tone="warning">{mig.lastError}</Text>
                    ) : null}

                    <Select
                      label={L.ctxProjModeLabel}
                      value={projMode}
                      options={modeOptions}
                      onChange={(val) =>
                        void callWorker(
                          'context.setConfig',
                          { projectId: projKey, mode: val },
                          { successNotice: L.noticeSaved },
                        )
                      }
                    />

                    <Row gap="xs" wrap>
                      <Button
                        size="xs"
                        icon="search"
                        variant="outline"
                        disabled={busy}
                        onPress={() =>
                          void callWorker(
                            'context.runMigrationDryRun',
                            { projectRoot: projKey },
                            {
                              noticeTone: 'accent',
                              successNotice: (obj) => {
                                const sum = obj['dryRunPlanSummary'] as
                                  | { estimatedTokenSavings?: number; conflictsCount?: number }
                                  | undefined;
                                if (!sum) return L.noticeSaved;
                                const sav = formatCompactTokens(sum.estimatedTokenSavings ?? 0);
                                const conf = sum.conflictsCount ?? 0;
                                return lang === 'ja'
                                  ? `事前確認完了 (${labelName}): 削減見込み ${sav} ${L.ctxTokensUnit} / 要確認 ${conf}件`
                                  : `Preview complete (${labelName}): est. -${sav} ${L.ctxTokensUnit} / ${conf} needs review`;
                              },
                            },
                          )
                        }
                      >
                        {L.ctxDryRunBtn}
                      </Button>
                      <Button
                        size="xs"
                        icon="play"
                        variant={canApply ? 'solid' : 'outline'}
                        tone="accent"
                        disabled={busy || !canApply}
                        onPress={() =>
                          void callWorker(
                            'context.applyMigration',
                            { projectRoot: projKey },
                            { successNotice: L.noticeMigrationApplied },
                          )
                        }
                      >
                        {L.ctxApplyBtn}
                      </Button>
                      {mig?.backupManifestPath ? (
                        confirmKey === `rollback:${projKey}` ? (
                          <Row gap="xs" align="center">
                            <Button
                              size="xs"
                              icon="refresh"
                              variant="solid"
                              tone="warning"
                              disabled={busy}
                              onPress={() =>
                                void callWorker(
                                  'context.rollbackMigration',
                                  { projectRoot: projKey },
                                  { successNotice: L.noticeMigrationRolledBack },
                                )
                              }
                            >
                              {L.confirmRollbackBtn}
                            </Button>
                            <Button
                              size="xs"
                              variant="ghost"
                              disabled={busy}
                              onPress={() => set(confirmActionAtom, null)}
                            >
                              {L.cancelBtn}
                            </Button>
                          </Row>
                        ) : (
                          <Button
                            size="xs"
                            icon="refresh"
                            variant="outline"
                            tone="warning"
                            disabled={busy}
                            onPress={() => set(confirmActionAtom, `rollback:${projKey}`)}
                          >
                            {L.ctxRollbackBtn}
                          </Button>
                        )
                      ) : null}
                      <Button
                        size="xs"
                        icon="remove"
                        variant="ghost"
                        tone="neutral"
                        tooltip={L.ctxRemoveProjectTooltip}
                        disabled={busy}
                        onPress={() =>
                          void callWorker(
                            'context.hideProject',
                            { projectId: projKey },
                            { successNotice: L.noticeProjectRemoved },
                          )
                        }
                      >
                        {L.ctxRemoveProjectBtn}
                      </Button>
                    </Row>

                    {applyHint && projMode !== 'observe_only' && projMode !== 'paused' ? (
                      <Text size="xs" muted>{applyHint}</Text>
                    ) : null}

                    <Collapsible title={L.ctxProjAdvancedTitle} defaultOpen={false}>
                      <Stack gap="xs">
                        <Text size="xs" muted>{projKey}</Text>
                        <Stack gap="none">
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
                          <Text size="xs" muted>{L.ctxApprovedMigrationHint}</Text>
                        </Stack>
                        <Stack gap="none">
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
                          <Text size="xs" muted>{L.ctxAllowAutoRotationHint}</Text>
                        </Stack>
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
                      </Stack>
                    </Collapsible>
                  </Stack>
                </Box>
              );
            };

            return (
              <Stack gap="sm">
                {cg?.selfMonitor && cg.selfMonitor.activeAlerts.length > 0 ? (
                  <Callout
                    tone={
                      cg.selfMonitor.activeAlerts.some((a) => a.severity === 'critical')
                        ? 'danger'
                        : 'warning'
                    }
                    title={`${L.ctxHealthAlertTitle} (${cg.selfMonitor.activeAlerts.length})`}
                  >
                    <Stack gap="xs">
                      {cg.selfMonitor.activeAlerts.map((alert) => (
                        <Box key={alert.id} border radius="sm" padding="xs">
                          <Stack gap="xs">
                            <Row justify="between" align="center" wrap>
                              <Row gap="xs" align="center" wrap>
                                <Badge tone={alert.severity === 'critical' ? 'danger' : 'warning'}>
                                  {alert.projectName}
                                </Badge>
                                {alert.autoDemoted ? (
                                  <Badge tone="danger">{L.ctxHealthAutoDemoted}</Badge>
                                ) : null}
                              </Row>
                              <Button
                                size="xs"
                                variant="ghost"
                                disabled={busy}
                                onPress={() =>
                                  void callWorker('context.dismissHealthAlert', {
                                    alertId: alert.id,
                                  })
                                }
                              >
                                {L.ctxHealthDismissBtn}
                              </Button>
                            </Row>
                            <Text size="xs" weight="medium">{alert.summary}</Text>
                            <Text size="xs" muted>{alert.detail}</Text>
                          </Stack>
                        </Box>
                      ))}
                    </Stack>
                  </Callout>
                ) : null}

                {/* 1. OVERVIEW & GUIDE + KPI SUMMARY */}
                <Card title={L.ctxHeroTitle} description={L.ctxHeroDesc}>
                  <Stack gap="sm">
                    {cg?.selfMonitor ? (
                      <Row justify="between" align="center" wrap>
                        <Badge tone={cg.selfMonitor.healthy ? 'success' : 'warning'}>
                          {cg.selfMonitor.healthy
                            ? L.ctxHealthOkBadge
                            : `${L.ctxHealthAlertTitle}: ${cg.selfMonitor.activeAlerts.length}`}
                        </Badge>
                        <Text size="xs" muted>
                          {`${L.ctxHealthLedgerLabel}: ${(cg.selfMonitor.totalLedgerBytes / (1024 * 1024)).toFixed(1)} MiB`}
                        </Text>
                      </Row>
                    ) : null}
                    <Grid columns={2} gap="xs">
                      <Box border radius="sm" padding="xs" background="muted">
                        <Stack gap="none">
                          <Text size="xs" muted>{L.ctxActiveProjectsKpi}</Text>
                          <Text weight="semibold" size="sm">
                            {`${activeProjectCount} / ${primaryProjectKeys.length}`}
                          </Text>
                        </Stack>
                      </Box>
                      <Box border radius="sm" padding="xs" background="muted">
                        <Stack gap="none">
                          <Text size="xs" muted>{L.ctxEstSavings}</Text>
                          <Text weight="semibold" size="sm" tone={totalEstSavings > 0 ? 'accent' : 'neutral'}>
                            {`${formatCompactTokens(totalEstSavings)} ${L.ctxTokensUnit}`}
                          </Text>
                        </Stack>
                      </Box>
                      <Box border radius="sm" padding="xs" background="muted">
                        <Stack gap="none">
                          <Text size="xs" muted>{L.ctxZeroChangeSkips}</Text>
                          <Text weight="semibold" size="sm">
                            {String(cg?.efficacy.zeroChangeSkips ?? 0)}
                          </Text>
                        </Stack>
                      </Box>
                      <Box border radius="sm" padding="xs" background="muted">
                        <Stack gap="none">
                          <Text size="xs" muted>{L.ctxMonitoringAiCalls}</Text>
                          <Text weight="semibold" size="sm" tone="success">
                            {`${cg?.efficacy.monitoringAiCalls ?? 0}`}
                          </Text>
                        </Stack>
                      </Box>
                    </Grid>

                    <Collapsible
                      title={L.ctxGuideTitle}
                      defaultOpen={activeProjectCount === 0}
                    >
                      <Stack gap="xs">
                        <Text size="xs">{L.ctxGuideObs}</Text>
                        <Text size="xs">{L.ctxGuideDocs}</Text>
                        <Text size="xs">{L.ctxGuideRot}</Text>
                      </Stack>
                    </Collapsible>
                  </Stack>
                </Card>

                {/* 2. PER-PROJECT DOC CLEANUP & OPT-IN (MAIN ACTION AREA) */}
                <Card title={L.ctxMigrationCard} description={L.ctxMigrationDesc}>
                  <Stack gap="sm">
                    {primaryProjectKeys.length === 0 ? (
                      <Text size="xs" muted>{L.ctxNoMigrations}</Text>
                    ) : (
                      primaryProjectKeys.map(renderProjectCard)
                    )}

                    {tempWorktreeKeys.length > 0 ? (
                      <Collapsible
                        title={`${L.ctxWorkerWorktreesTitle} (${tempWorktreeKeys.length})`}
                        defaultOpen={false}
                      >
                        <Stack gap="xs">
                          {tempWorktreeKeys.map(renderProjectCard)}
                        </Stack>
                      </Collapsible>
                    ) : null}

                    <Collapsible title={L.ctxAddProjectTitle} defaultOpen={false}>
                      <Stack gap="sm">
                        {availableOrcaProjects.length > 0 ? (
                          <Row gap="xs" align="end">
                            <Box grow>
                              <Select
                                label={L.ctxAddFromOrcaLabel}
                                value={selectedAddPick}
                                options={availableOrcaProjects.map((p) => ({
                                  value: p.projectKey,
                                  label:
                                    p.workspaceName && p.workspaceName !== 'main' && p.workspaceName !== p.displayName
                                      ? `${p.displayName} (${p.workspaceName})`
                                      : p.displayName,
                                }))}
                                onChange={(val) => set(ctxAddProjectPickAtom, val)}
                              />
                            </Box>
                            <Button
                              size="sm"
                              icon="add"
                              variant="outline"
                              tone="accent"
                              disabled={busy || !selectedAddPick}
                              onPress={() => {
                                const target = selectedAddPick;
                                if (!target) return;
                                set(ctxAddProjectPickAtom, '');
                                void callWorker(
                                  'context.addProject',
                                  { projectRoot: target },
                                  { successNotice: L.noticeProjectAdded },
                                );
                              }}
                            >
                              {L.ctxAddProjectBtn}
                            </Button>
                          </Row>
                        ) : (
                          <Text size="xs" muted>{L.ctxNoAvailableOrcaProjects}</Text>
                        )}
                        <Separator />
                        <Row gap="xs" align="end">
                          <Box grow>
                            <Input
                              label={L.ctxAddByPathLabel}
                              value={projectPathDraft}
                              placeholder="/Volumes/Development/..."
                              disabled={busy}
                              onChange={(val) => set(ctxProjectPathAtom, val)}
                            />
                          </Box>
                          <Button
                            size="sm"
                            icon="add"
                            variant="outline"
                            disabled={busy || !projectPathDraft.trim()}
                            onPress={() => {
                              const target = projectPathDraft.trim();
                              if (!target) return;
                              set(ctxProjectPathAtom, '');
                              void callWorker(
                                'context.addProject',
                                { projectRoot: target },
                                { successNotice: L.noticeProjectAdded },
                              );
                            }}
                          >
                            {L.ctxAddProjectBtn}
                          </Button>
                        </Row>
                      </Stack>
                    </Collapsible>
                  </Stack>
                </Card>

                {/* 3. ACTIVE COORDINATORS & LIVE CONTEXT METRICS */}
                <Card title={L.ctxCoordinatorsCard} description={L.ctxCoordinatorsDesc}>
                  <Stack gap="xs">
                    {(cg?.coordinatorBindings?.length ?? 0) === 0 ? (
                      <Text size="xs" muted>{L.ctxNoCoordinators}</Text>
                    ) : (
                      (cg?.coordinatorBindings ?? []).map((b) => {
                        const key = `${b.projectId}::${b.runId}`;
                        const rot = activeRotByProjectRun.get(key) ?? null;
                        const adv = advisoryByProjectRun.get(key) ?? null;
                        const obs = resolveLiveObsForBinding(b, adv);
                        const coordView = snap.coordinators.find((c) => c.runId === b.runId);
                        const displayLabel = formatProjectDisplayLabel(
                          b.projectId,
                          b.projectName,
                          b.workspaceName,
                        );
                        const liveTokens = obs?.currentContextTokens ?? adv?.contextTokens ?? null;
                        const occText =
                          obs?.occupancyRatio !== null && obs?.occupancyRatio !== undefined
                            ? `${Math.round(obs.occupancyRatio * 100)}% (${formatCompactTokens(liveTokens)} ${L.ctxTokensUnit})`
                            : liveTokens !== null
                              ? `${formatCompactTokens(liveTokens)} ${L.ctxTokensUnit}`
                              : '—';
                        const liveCacheRatio = obs?.cache.cacheHitRatio ?? adv?.cacheHitRatio ?? null;
                        const cacheConf = obs?.cache.confidence ?? (liveCacheRatio !== null ? 'measured' : 'unknown');
                        const cacheText =
                          liveCacheRatio !== null
                            ? `${(liveCacheRatio * 100).toFixed(1)}% (${formatCacheConfidence(cacheConf, lang)})`
                            : formatCacheConfidence(cacheConf, lang);
                        const liveCompactions = obs?.compactionCount ?? adv?.compactionCount ?? null;
                        const liveModel = b.model ?? obs?.correlation.model ?? null;
                        const liveEffort = b.effort ?? obs?.correlation.effort ?? null;

                        const isActiveRot =
                          rot !== null &&
                          rot.phase !== 'committed' &&
                          rot.phase !== 'rolled_back';
                        const needsFenceConfirm =
                          rot?.phase === 'blocked' &&
                          rot.blockReason === 'native_chat_hard_fence_unavailable';
                        const originRec =
                          switchOriginByKey.get(`${b.projectId}::${b.worktreeId}`) ?? null;
                        const existingMSw = manualSwDrafts[key];
                        const mHarness = existingMSw?.harness ?? (b.harness === 'codex' ? 'antigravity' : 'codex');
                        const mProvider = existingMSw?.provider ?? defaultSwitchProviderForHarness(mHarness);
                        const mModel = existingMSw?.model ?? availableModels[mHarness]?.[0]?.id ?? '';
                        const mEffortUi = resolveEffortUi(mHarness, mModel);
                        const mEffort =
                          mEffortUi.kind === 'fixed'
                            ? null
                            : mEffortUi.efforts.includes(existingMSw?.effort ?? '')
                              ? (existingMSw?.effort ?? (mEffortUi.efforts[0] ?? 'medium'))
                              : (mEffortUi.efforts[0] ?? 'medium');
                        const mAccount = existingMSw?.accountFingerprint ?? '';
                        const mAllowPayg = existingMSw?.allowPayAsYouGo ?? false;
                        const setMSw = (
                          patch: Partial<{
                            harness: string;
                            provider: string;
                            model: string;
                            effort: string;
                            accountFingerprint: string;
                            allowPayAsYouGo: boolean;
                          }>,
                        ) => {
                          set(ctxManualSwitchDraftsAtom, {
                            ...read(ctxManualSwitchDraftsAtom),
                            [key]: {
                              harness: mHarness,
                              provider: mProvider,
                              model: mModel,
                              effort: mEffort ?? '',
                              accountFingerprint: mAccount,
                              allowPayAsYouGo: mAllowPayg,
                              ...patch,
                            },
                          });
                        };
                        const advBadge = adv ? formatAdvisoryAction(adv.action, lang) : null;

                        return (
                          <Box key={key} border radius="md" padding="sm">
                            <Stack gap="xs">
                              <Row justify="between" align="center" wrap>
                                <Text weight="semibold" size="sm">
                                  {displayLabel}
                                </Text>
                                <Row gap="xs" align="center" wrap>
                                  <Badge tone="neutral">
                                    {lang === 'ja' ? `第${b.generation}世代` : `Gen ${b.generation}`}
                                  </Badge>
                                  {originRec ? (
                                    <Badge tone="accent">
                                      {`${L.ctxSwitchOriginBadge}: ${originRec.original.provider}/${originRec.original.model}`}
                                    </Badge>
                                  ) : null}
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
                                {liveModel ? ` · ${liveModel}` : ''}
                                {b.effortSupport === 'unsupported_fixed'
                                  ? ` (${L.ctxEffortFixedShort})`
                                  : liveEffort
                                    ? ` (${liveEffort})`
                                    : ''}
                                {` · ${L.workerCountLabel} ${coordView?.activeWorkerCount ?? 0}`}
                              </Text>

                              <Grid columns={2} gap="xs">
                                <Box background="muted" radius="sm" padding="xs">
                                  <Stack gap="none">
                                    <Text size="xs" muted>{L.ctxOccupancyLabel}</Text>
                                    <Text size="xs" weight="semibold">{occText}</Text>
                                  </Stack>
                                </Box>
                                <Box background="muted" radius="sm" padding="xs">
                                  <Stack gap="none">
                                    <Text size="xs" muted>{L.ctxCacheLabel}</Text>
                                    <Text
                                      size="xs"
                                      weight="semibold"
                                      tone={cacheConf === 'measured' ? 'success' : 'neutral'}
                                    >
                                      {cacheText}
                                    </Text>
                                  </Stack>
                                </Box>
                              </Grid>

                              {liveCompactions !== null || advBadge ? (
                                <Row justify="between" align="center" wrap>
                                  {advBadge ? (
                                    <Badge tone={advBadge.tone}>{`${L.ctxAdviceLabel}: ${advBadge.label}`}</Badge>
                                  ) : (
                                    <Text size="xs" muted> </Text>
                                  )}
                                  {liveCompactions !== null ? (
                                    <Text size="xs" muted>
                                      {`${L.ctxCompactionsLabel}: ${liveCompactions}${lang === 'ja' ? '回' : ''}`}
                                    </Text>
                                  ) : null}
                                </Row>
                              ) : null}

                              {adv?.reason ? (
                                <Text size="xs" muted>{formatAdvisoryReason(adv.reason, lang)}</Text>
                              ) : null}

                              {rot ? (
                                <Box border="warning" radius="sm" padding="xs">
                                  <Stack gap="none">
                                    <Row justify="between" align="center" wrap>
                                      <Text size="xs" weight="medium">
                                        {`${L.ctxPhaseLabel}: ${formatRotationPhaseLabel(rot.phase, lang)}`}
                                      </Text>
                                      {rot.holdBothGenerations ? (
                                        <Badge tone="warning">{L.ctxHoldBothWarning}</Badge>
                                      ) : null}
                                    </Row>
                                    {rot.blockReason ? (
                                      <Text size="xs" tone="warning">
                                        {formatRotationBlockReasonLabel(rot.blockReason, lang)}
                                      </Text>
                                    ) : null}
                                  </Stack>
                                </Box>
                              ) : null}

                              <Collapsible title={L.ctxManualOpsTitle} defaultOpen={isActiveRot}>
                                <Stack gap="xs">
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

                                  {!isActiveRot && b.status === 'active' ? (
                                    <Stack gap="xs">
                                      <Separator />
                                      <Text size="xs" weight="semibold">{L.ctxSwitchManualTitle}</Text>
                                      <Select
                                        label={L.ctxSemanticHarness}
                                        value={mHarness}
                                        options={harnessOptions}
                                        onChange={(val) =>
                                          setMSw({
                                            harness: val,
                                            provider: defaultSwitchProviderForHarness(val),
                                            model: availableModels[val]?.[0]?.id ?? '',
                                          })
                                        }
                                      />
                                      <Select
                                        label={L.ctxSemanticProvider}
                                        value={mProvider}
                                        options={
                                          switchProviderOptions.some((o) => o.value === mProvider)
                                            ? switchProviderOptions
                                            : [
                                                { value: mProvider, label: mProvider },
                                                ...switchProviderOptions,
                                              ]
                                        }
                                        onChange={(val) => setMSw({ provider: val })}
                                      />
                                      <Select
                                        label={L.ctxSemanticModel}
                                        value={mModel}
                                        options={buildModelSelectOptions(mHarness, mModel)}
                                        onChange={(val) => setMSw({ model: val })}
                                      />
                                      {mEffortUi.kind === 'fixed' ? (
                                        <Row justify="between" align="center" wrap>
                                          <Text size="xs" muted>{L.ctxSemanticEffort}</Text>
                                          <Badge tone="neutral">{L.ctxSemanticEffortFixed}</Badge>
                                        </Row>
                                      ) : (
                                        <Select
                                          label={L.ctxSemanticEffort}
                                          value={mEffort ?? 'medium'}
                                          options={mEffortUi.efforts.map((e) => ({
                                            value: e,
                                            label: e,
                                          }))}
                                          onChange={(val) => setMSw({ effort: val })}
                                        />
                                      )}
                                      <Input
                                        label={L.ctxSwitchAccount}
                                        value={mAccount}
                                        disabled={busy}
                                        onChange={(val) => setMSw({ accountFingerprint: val })}
                                      />
                                      <Text size="xs" muted>{L.ctxSwitchAccountHint}</Text>
                                      <Switch
                                        label={L.ctxSwitchAllowPayg}
                                        checked={mAllowPayg}
                                        disabled={busy}
                                        onChange={(checked) => setMSw({ allowPayAsYouGo: checked })}
                                      />
                                      <Button
                                        size="xs"
                                        variant="outline"
                                        tone="accent"
                                        disabled={busy || !mModel.trim()}
                                        onPress={() =>
                                          void callWorker('context.requestSwitch', {
                                            projectId: b.projectId,
                                            runId: b.runId,
                                            target: {
                                              harness: mHarness,
                                              provider: mProvider,
                                              accountFingerprint: mAccount.trim() || null,
                                              model: mModel.trim(),
                                              effort: mEffort,
                                              minAvailableHeadroomPercent: 0,
                                              allowPayAsYouGo: mAllowPayg,
                                            },
                                          })
                                        }
                                      >
                                        {L.ctxSwitchManualBtn}
                                      </Button>
                                    </Stack>
                                  ) : null}
                                </Stack>
                              </Collapsible>
                            </Stack>
                          </Box>
                        );
                      })
                    )}
                  </Stack>
                </Card>

                {/* 4. GLOBAL DEFAULTS & OPTIONAL CLEANUP AI */}
                <Card title={L.ctxConfigCard} description={L.ctxConfigDesc}>
                  <Stack gap="sm">
                    <Field label={L.ctxModeLabel} description={L.ctxModeDesc}>
                      <Select
                        label={L.ctxModeLabel}
                        labelHidden
                        value={cgCfg.defaultMode}
                        options={modeOptions}
                        onChange={(val) =>
                          void callWorker(
                            'context.setConfig',
                            { defaultMode: val },
                            { successNotice: L.noticeSaved },
                          )
                        }
                      />
                    </Field>

                    <Field label={L.ctxBudgetLabel} description={L.ctxBudgetDesc}>
                      <Row gap="xs" align="center">
                        <Box grow>
                          <Input
                            label={L.ctxBudgetLabel}
                            labelHidden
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
                            void callWorker(
                              'context.setConfig',
                              { softHandoffTokenBudget: parsed },
                              { successNotice: L.noticeSaved },
                            );
                          }}
                        >
                          {L.ctxSaveBudget}
                        </Button>
                      </Row>
                    </Field>

                    <Separator />

                    <Collapsible
                      title={L.ctxSemanticCard}
                      description={
                        scEnabled
                          ? `${L.ctxSemanticDescOn} (${scModel})`
                          : L.ctxSemanticDescOff
                      }
                      defaultOpen={false}
                    >
                      <Stack gap="sm">
                        <Text size="xs" muted>{L.ctxSemanticHint}</Text>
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
                            void callWorker(
                              'context.setConfig',
                              {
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
                              },
                              { successNotice: L.noticeSaved },
                            );
                          }}
                        >
                          {L.ctxSemanticSave}
                        </Button>
                      </Stack>
                    </Collapsible>
                  </Stack>
                </Card>

                {/* 5. COORDINATOR AUTO-SWITCHING (USAGE-LINKED, HONEST STATUS + COLLAPSIBLE RULES/HISTORY) */}
                <Card title={L.ctxSwitchSectionCard} description={L.ctxSwitchSectionDesc}>
                  <Stack gap="sm">
                    <Callout tone="neutral" icon="info" title={L.ctxSwitchUpstreamTitle}>
                      <Text size="xs">{L.ctxSwitchUpstreamBody}</Text>
                    </Callout>

                    <Collapsible title={L.ctxSwitchUpstreamTechTitle} defaultOpen={false}>
                      <Stack gap="xs">
                        <Text size="xs" muted>{L.ctxSwitchUpstreamTechBody}</Text>
                        {upstreamCaps.length > 0 ? (
                          <Row gap="xs" wrap>
                            {upstreamCaps.map((cap) => (
                              <Badge
                                key={cap.harness}
                                tone={cap.productionAutoSwitchStatus === 'ready' ? 'success' : 'warning'}
                              >
                                {`${cap.harness}: ${
                                  cap.productionAutoSwitchStatus === 'ready'
                                    ? L.ctxSwitchReady
                                    : L.ctxSwitchBlockedUpstream
                                }`}
                              </Badge>
                            ))}
                          </Row>
                        ) : null}
                      </Stack>
                    </Collapsible>

                    <Separator />

                    <Collapsible
                      title={`${L.ctxSwitchRulesCard} (${switchRules.length})`}
                      description={L.ctxSwitchRulesDesc}
                      defaultOpen={switchRules.length > 0 || swDraft.open}
                    >
                      <Stack gap="sm">
                        {switchRules.length === 0 ? (
                          <Text size="xs" muted>{L.ctxSwitchNoRules}</Text>
                        ) : (
                          switchRules.map((rule) => (
                            <Box key={`${rule.scope}:${rule.projectKey ?? 'global'}:${rule.id}`} border radius="sm" padding="sm">
                              <Stack gap="xs">
                                <Row justify="between" align="center" wrap>
                                  <Text weight="semibold" size="xs">{rule.name}</Text>
                                  <Row gap="xs" wrap>
                                    <Badge tone="neutral">
                                      {rule.scope === 'global'
                                        ? L.ctxSwitchScopeGlobal
                                        : formatProjectDisplayLabel(rule.projectKey ?? '')}
                                    </Badge>
                                    <Badge tone={rule.enabled ? 'success' : 'neutral'}>
                                      {rule.enabled ? L.ctxSwitchToggleOn : L.ctxSwitchToggleOff}
                                    </Badge>
                                  </Row>
                                </Row>
                                <Text size="xs" muted>
                                  {`${rule.source.provider ?? L.ctxSwitchAny}${
                                    rule.source.harness ? `/${rule.source.harness}` : ''
                                  } → ${L.ctxSwitchTrigLabels[rule.triggerKind]}${
                                    rule.thresholdPercent !== null ? ` (${rule.thresholdPercent}%)` : ''
                                  } → ${rule.candidates.map((c) => `${c.provider}/${c.model}`).join(', ')}`}
                                </Text>
                                <Row justify="between" align="center" wrap>
                                  <Row gap="xs" wrap>
                                    {rule.autoReturnToOriginal ? (
                                      <Badge tone="accent">{`${L.ctxSwitchAutoReturn} ≤${rule.returnMaxUsedPercent}%`}</Badge>
                                    ) : null}
                                    <Badge tone="neutral">{`${Math.round(rule.cooldownMs / 60_000)}m`}</Badge>
                                  </Row>
                                  <Row gap="xs" wrap>
                                    <Button
                                      size="xs"
                                      variant="outline"
                                      disabled={busy}
                                      onPress={() =>
                                        void callWorker('context.saveSwitchRule', {
                                          ...rule,
                                          enabled: !rule.enabled,
                                        })
                                      }
                                    >
                                      {rule.enabled ? L.ctxSwitchToggleOff : L.ctxSwitchToggleOn}
                                    </Button>
                                    <Button
                                      size="xs"
                                      variant="outline"
                                      disabled={busy}
                                      onPress={() => set(ctxSwitchRuleDraftAtom, loadRuleIntoDraft(rule))}
                                    >
                                      {L.ctxSwitchEditRule}
                                    </Button>
                                    <Button
                                      size="xs"
                                      variant="ghost"
                                      tone="danger"
                                      disabled={busy}
                                      onPress={() =>
                                        void callWorker('context.deleteSwitchRule', {
                                          ruleId: rule.id,
                                          scope: rule.scope,
                                          projectKey: rule.projectKey,
                                        })
                                      }
                                    >
                                      {L.ctxSwitchDeleteRule}
                                    </Button>
                                  </Row>
                                </Row>
                              </Stack>
                            </Box>
                          ))
                        )}

                        {!swDraft.open ? (
                          <Button
                            size="sm"
                            icon="add"
                            variant="outline"
                            disabled={busy}
                            onPress={() =>
                              set(ctxSwitchRuleDraftAtom, {
                                ...EMPTY_SWITCH_RULE_DRAFT,
                                open: true,
                                projectKey: primaryProjectKeys[0] ?? allProjectKeys[0] ?? '',
                                candidates: [
                                  {
                                    ...DEFAULT_SWITCH_CANDIDATE,
                                    model: availableModels['codex']?.[0]?.id ?? '',
                                  },
                                ],
                              })
                            }
                          >
                            {L.ctxSwitchAddRule}
                          </Button>
                        ) : (
                          <Box border radius="sm" padding="sm">
                            <Stack gap="xs">
                              <Input
                                label={L.ctxSwitchRuleName}
                                value={swDraft.name}
                                disabled={busy}
                                onChange={(val) => setSwDraft({ name: val })}
                              />
                              <Switch
                                label={L.ctxSwitchRuleEnabled}
                                checked={swDraft.enabled}
                                disabled={busy}
                                onChange={(checked) => setSwDraft({ enabled: checked })}
                              />
                              <Select
                                label={L.ctxSwitchScope}
                                value={swDraft.scope}
                                options={[
                                  { value: 'global', label: L.ctxSwitchScopeGlobal },
                                  { value: 'project', label: L.ctxSwitchScopeProject },
                                ]}
                                onChange={(val) =>
                                  setSwDraft({
                                    scope: val === 'project' ? 'project' : 'global',
                                    projectKey: swDraft.projectKey || primaryProjectKeys[0] || '',
                                  })
                                }
                              />
                              {swDraft.scope === 'project' ? (
                                <Select
                                  label={L.ctxSwitchProject}
                                  value={swDraft.projectKey}
                                  options={allProjectKeys.map((pk) => ({
                                    value: pk,
                                    label: formatProjectDisplayLabel(pk),
                                  }))}
                                  onChange={(val) => setSwDraft({ projectKey: val })}
                                />
                              ) : null}
                              <Select
                                label={L.ctxSwitchSrcProvider}
                                value={swDraft.srcProvider}
                                options={[
                                  { value: '', label: L.ctxSwitchAny },
                                  ...switchProviderOptions,
                                ]}
                                onChange={(val) => setSwDraft({ srcProvider: val })}
                              />
                              <Select
                                label={L.ctxSwitchSrcHarness}
                                value={swDraft.srcHarness}
                                options={[{ value: '', label: L.ctxSwitchAny }, ...harnessOptions]}
                                onChange={(val) => setSwDraft({ srcHarness: val })}
                              />
                              <Input
                                label={L.ctxSwitchSrcModel}
                                value={swDraft.srcModel}
                                placeholder={L.ctxSwitchAny}
                                disabled={busy}
                                onChange={(val) => setSwDraft({ srcModel: val })}
                              />
                              <Input
                                label={L.ctxSwitchSrcAccount}
                                value={swDraft.srcAccount}
                                placeholder={L.ctxSwitchAny}
                                disabled={busy}
                                onChange={(val) => setSwDraft({ srcAccount: val })}
                              />
                              <Select
                                label={L.ctxSwitchTrigger}
                                value={swDraft.triggerKind}
                                options={triggerOptions}
                                onChange={(val) =>
                                  setSwDraft({ triggerKind: val as SwitchTriggerKind })
                                }
                              />
                              <Select
                                label={L.ctxSwitchQuotaWindow}
                                value={swDraft.quotaKey}
                                options={[
                                  { value: '', label: L.ctxSwitchAny },
                                  ...liveQuotaWindowOptions,
                                ]}
                                onChange={(val) => setSwDraft({ quotaKey: val })}
                              />
                              {swDraft.triggerKind === 'usage_threshold' ||
                              swDraft.triggerKind === 'context_pressure' ? (
                                <Input
                                  label={L.ctxSwitchThreshold}
                                  value={swDraft.thresholdPercent}
                                  disabled={busy}
                                  onChange={(val) => setSwDraft({ thresholdPercent: val })}
                                />
                              ) : null}

                              <Separator />
                              <Text weight="semibold" size="xs">{L.ctxSwitchCandidates}</Text>
                              {swDraft.candidates.map((cand, idx) => {
                                const candEffortUi = resolveEffortUi(cand.harness, cand.model);
                                const updateCand = (patch: Partial<SwitchCandidateDraft>) => {
                                  const next = swDraft.candidates.map((c, i) =>
                                    i === idx ? { ...c, ...patch } : c,
                                  );
                                  setSwDraft({ candidates: next });
                                };
                                const moveCand = (delta: number) => {
                                  const targetIdx = idx + delta;
                                  if (targetIdx < 0 || targetIdx >= swDraft.candidates.length) return;
                                  const next = [...swDraft.candidates];
                                  const [moved] = next.splice(idx, 1);
                                  if (!moved) return;
                                  next.splice(targetIdx, 0, moved);
                                  setSwDraft({ candidates: next });
                                };
                                return (
                                  <Box key={`cand-${idx}`} border radius="sm" padding="xs">
                                    <Stack gap="xs">
                                      <Row justify="between" align="center" wrap>
                                        <Badge tone="neutral">{`#${idx + 1}`}</Badge>
                                        <Row gap="xs">
                                          <Button
                                            size="xs"
                                            variant="ghost"
                                            disabled={busy || idx === 0}
                                            onPress={() => moveCand(-1)}
                                          >
                                            {L.ctxSwitchMoveUp}
                                          </Button>
                                          <Button
                                            size="xs"
                                            variant="ghost"
                                            disabled={busy || idx === swDraft.candidates.length - 1}
                                            onPress={() => moveCand(1)}
                                          >
                                            {L.ctxSwitchMoveDown}
                                          </Button>
                                          <Button
                                            size="xs"
                                            variant="ghost"
                                            tone="danger"
                                            disabled={busy || swDraft.candidates.length <= 1}
                                            onPress={() =>
                                              setSwDraft({
                                                candidates: swDraft.candidates.filter((_, i) => i !== idx),
                                              })
                                            }
                                          >
                                            {L.ctxSwitchRemove}
                                          </Button>
                                        </Row>
                                      </Row>
                                      <Select
                                        label={L.ctxSemanticHarness}
                                        value={cand.harness}
                                        options={harnessOptions}
                                        onChange={(val) => {
                                          const firstModel = availableModels[val]?.[0]?.id ?? '';
                                          updateCand({
                                            harness: val,
                                            provider: defaultSwitchProviderForHarness(val),
                                            model: firstModel,
                                          });
                                        }}
                                      />
                                      <Select
                                        label={L.ctxSemanticProvider}
                                        value={cand.provider}
                                        options={
                                          switchProviderOptions.some((o) => o.value === cand.provider)
                                            ? switchProviderOptions
                                            : [
                                                { value: cand.provider, label: cand.provider },
                                                ...switchProviderOptions,
                                              ]
                                        }
                                        onChange={(val) => updateCand({ provider: val })}
                                      />
                                      <Select
                                        label={L.ctxSemanticModel}
                                        value={cand.model}
                                        options={buildModelSelectOptions(cand.harness, cand.model)}
                                        onChange={(val) => updateCand({ model: val })}
                                      />
                                      {candEffortUi.kind === 'fixed' ? (
                                        <Row justify="between" align="center" wrap>
                                          <Text size="xs" muted>{L.ctxSemanticEffort}</Text>
                                          <Badge tone="neutral">{L.ctxSemanticEffortFixed}</Badge>
                                        </Row>
                                      ) : (
                                        <Select
                                          label={L.ctxSemanticEffort}
                                          value={
                                            candEffortUi.efforts.includes(cand.effort)
                                              ? cand.effort
                                              : (candEffortUi.efforts[0] ?? 'medium')
                                          }
                                          options={candEffortUi.efforts.map((e) => ({
                                            value: e,
                                            label: e,
                                          }))}
                                          onChange={(val) => updateCand({ effort: val })}
                                        />
                                      )}
                                      <Input
                                        label={L.ctxSwitchAccount}
                                        value={cand.accountFingerprint}
                                        disabled={busy}
                                        onChange={(val) => updateCand({ accountFingerprint: val })}
                                      />
                                      <Text size="xs" muted>{L.ctxSwitchAccountHint}</Text>
                                      <Input
                                        label={L.ctxSwitchMinHeadroom}
                                        value={cand.minAvailableHeadroomPercent}
                                        disabled={busy}
                                        onChange={(val) =>
                                          updateCand({ minAvailableHeadroomPercent: val })
                                        }
                                      />
                                      <Switch
                                        label={L.ctxSwitchAllowPayg}
                                        checked={cand.allowPayAsYouGo}
                                        disabled={busy}
                                        onChange={(checked) =>
                                          updateCand({ allowPayAsYouGo: checked })
                                        }
                                      />
                                    </Stack>
                                  </Box>
                                );
                              })}
                              <Button
                                size="xs"
                                variant="outline"
                                disabled={busy}
                                onPress={() =>
                                  setSwDraft({
                                    candidates: [
                                      ...swDraft.candidates,
                                      {
                                        ...DEFAULT_SWITCH_CANDIDATE,
                                        model: availableModels['codex']?.[0]?.id ?? '',
                                      },
                                    ],
                                  })
                                }
                              >
                                {L.ctxSwitchAddCandidate}
                              </Button>

                              <Separator />
                              <Switch
                                label={L.ctxSwitchAutoReturn}
                                checked={swDraft.autoReturnToOriginal}
                                disabled={busy}
                                onChange={(checked) => setSwDraft({ autoReturnToOriginal: checked })}
                              />
                              <Input
                                label={L.ctxSwitchReturnMaxUsed}
                                value={swDraft.returnMaxUsedPercent}
                                disabled={busy}
                                onChange={(val) => setSwDraft({ returnMaxUsedPercent: val })}
                              />
                              <Input
                                label={L.ctxSwitchCooldownMin}
                                value={swDraft.cooldownMin}
                                disabled={busy}
                                onChange={(val) => setSwDraft({ cooldownMin: val })}
                              />
                              <Row gap="xs" wrap>
                                <Button
                                  size="sm"
                                  tone="accent"
                                  disabled={busy || !canSaveSwitchRule}
                                  onPress={() => {
                                    const ruleId = swDraft.id ?? `rule_${Date.now()}`;
                                    const threshold =
                                      swDraft.triggerKind === 'usage_threshold' ||
                                      swDraft.triggerKind === 'context_pressure'
                                        ? Math.min(100, Math.max(1, Number(swDraft.thresholdPercent) || 80))
                                        : null;
                                    const candidates: SwitchTargetProfile[] = swDraft.candidates.map(
                                      (c) => {
                                        const eUi = resolveEffortUi(c.harness, c.model);
                                        const effort =
                                          eUi.kind === 'fixed'
                                            ? null
                                            : eUi.efforts.includes(c.effort)
                                              ? c.effort
                                              : (eUi.efforts[0] ?? 'medium');
                                        return {
                                          harness: c.harness.trim(),
                                          provider: c.provider.trim(),
                                          accountFingerprint: c.accountFingerprint.trim() || null,
                                          model: c.model.trim(),
                                          effort,
                                          minAvailableHeadroomPercent: Math.min(
                                            100,
                                            Math.max(0, Number(c.minAvailableHeadroomPercent) || 0),
                                          ),
                                          allowPayAsYouGo: c.allowPayAsYouGo,
                                        };
                                      },
                                    );
                                    const payload: CoordinatorSwitchRule = {
                                      id: ruleId,
                                      name: swDraft.name.trim(),
                                      enabled: swDraft.enabled,
                                      scope: swDraft.scope,
                                      projectKey:
                                        swDraft.scope === 'project'
                                          ? swDraft.projectKey.trim() || null
                                          : null,
                                      source: {
                                        provider: swDraft.srcProvider.trim() || null,
                                        harness: swDraft.srcHarness.trim() || null,
                                        model: swDraft.srcModel.trim() || null,
                                        accountFingerprint: swDraft.srcAccount.trim() || null,
                                      },
                                      triggerKind: swDraft.triggerKind,
                                      quotaKey: swDraft.quotaKey.trim() || null,
                                      thresholdPercent: threshold,
                                      candidates,
                                      autoReturnToOriginal: swDraft.autoReturnToOriginal,
                                      returnMaxUsedPercent: Math.min(
                                        100,
                                        Math.max(0, Number(swDraft.returnMaxUsedPercent) || 40),
                                      ),
                                      cooldownMs: Math.max(0, (Number(swDraft.cooldownMin) || 0) * 60_000),
                                      maxConsecutiveFailures: 2,
                                      maxSwitchesPerWindow: 4,
                                    };
                                    void (async () => {
                                      const ok = await callWorker('context.saveSwitchRule', payload, {
                                        successNotice: L.noticeSaved,
                                      });
                                      if (ok) {
                                        set(ctxSwitchRuleDraftAtom, EMPTY_SWITCH_RULE_DRAFT);
                                      }
                                    })();
                                  }}
                                >
                                  {L.ctxSwitchSaveRule}
                                </Button>
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  disabled={busy}
                                  onPress={() => set(ctxSwitchRuleDraftAtom, EMPTY_SWITCH_RULE_DRAFT)}
                                >
                                  {L.ctxSwitchCancel}
                                </Button>
                              </Row>
                            </Stack>
                          </Box>
                        )}
                      </Stack>
                    </Collapsible>

                    <Separator />

                    <Collapsible
                      title={`${L.ctxSwitchHistoryCard} (${switchHistoryNewest.length})`}
                      defaultOpen={false}
                    >
                      <Stack gap="xs">
                        {switchHistoryNewest.length === 0 ? (
                          <Text size="xs" muted>{L.ctxSwitchHistoryEmpty}</Text>
                        ) : (
                          switchHistoryNewest.map((entry, i) => {
                            const outTone =
                              entry.outcome === 'committed'
                                ? 'success'
                                : entry.outcome === 'failed' || entry.outcome === 'blocked'
                                  ? 'danger'
                                  : 'warning';
                            return (
                              <Box key={`sw-hist-${entry.at}-${i}`} border radius="sm" padding="xs">
                                <Stack gap="none">
                                  <Row justify="between" align="center" wrap>
                                    <Row gap="xs" wrap>
                                      <Badge tone="neutral">
                                        {L.ctxSwitchTrigLabels[entry.triggerKind]}
                                      </Badge>
                                      <Badge tone={outTone}>
                                        {L.ctxSwitchOutcomeLabels[entry.outcome]}
                                      </Badge>
                                      {entry.verificationLevel ? (
                                        <Badge
                                          tone={
                                            entry.verificationLevel === 'verified'
                                              ? 'success'
                                              : entry.verificationLevel === 'inferred_only' ||
                                                  entry.verificationLevel === 'unverified'
                                                ? 'danger'
                                                : 'warning'
                                          }
                                        >
                                          {L.ctxSwitchVerifyLabels[entry.verificationLevel]}
                                        </Badge>
                                      ) : null}
                                    </Row>
                                    <Text size="xs" muted>{formatDateTime(entry.at)}</Text>
                                  </Row>
                                  <Text size="xs">
                                    {`${entry.fromTarget.provider}/${entry.fromTarget.model ?? '—'} → ${entry.toTarget.provider}/${entry.toTarget.model ?? '—'}`}
                                  </Text>
                                  <Text size="xs" muted>{entry.reason}</Text>
                                </Stack>
                              </Box>
                            );
                          })
                        )}
                      </Stack>
                    </Collapsible>
                  </Stack>
                </Card>
              </Stack>
            );
          })()
      ) : null}

      {/* TAB 5: RESPONSIVE SUPPORT MATRIX (NO CLIPPING AT 250px) */}
      {tab === 'matrix' ? (
        (() => {
          const coreEntries = snap.supportMatrix.filter((e) => CORE_MATRIX_IDS.has(e.id));
          const otherEntries = snap.supportMatrix.filter((e) => !CORE_MATRIX_IDS.has(e.id));
          const renderMatrixEntry = (entry: DashboardSnapshot['supportMatrix'][number]) => (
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
          );
          return (
            <Stack gap="sm">
              <Callout tone="neutral" icon="info">
                <Text size="xs">{L.matrixNote}</Text>
              </Callout>
              <Card title={L.matrixCoreSection}>
                <Stack gap="xs">
                  {coreEntries.map(renderMatrixEntry)}
                </Stack>
              </Card>
              {otherEntries.length > 0 ? (
                <Collapsible
                  title={`${L.matrixOtherSection} (${otherEntries.length})`}
                  defaultOpen={false}
                >
                  <Stack gap="xs">
                    {otherEntries.map(renderMatrixEntry)}
                  </Stack>
                </Collapsible>
              ) : null}
            </Stack>
          );
        })()
      ) : null}

      {/* TAB 6: AUDIT LOG */}
      {tab === 'audit' ? (
          <Stack gap="sm">
            <Row justify="between" align="center" wrap>
              <Text weight="semibold" size="sm">{L.auditCard}</Text>
              {confirmKey === 'auditClear' ? (
                <Row gap="xs" align="center">
                  <Button
                    size="xs"
                    variant="solid"
                    tone="danger"
                    disabled={busy}
                    onPress={() =>
                      void callWorker('audit.clear', undefined, {
                        successNotice: L.noticeLogsCleared,
                      })
                    }
                  >
                    {L.confirmClearAudit}
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={busy}
                    onPress={() => set(confirmActionAtom, null)}
                  >
                    {L.cancelBtn}
                  </Button>
                </Row>
              ) : (
                <Button
                  size="xs"
                  variant="outline"
                  tone="danger"
                  disabled={busy || snap.auditEntries.length === 0}
                  onPress={() => set(confirmActionAtom, 'auditClear')}
                >
                  {L.clearAudit}
                </Button>
              )}
            </Row>
            <Row gap="xs" wrap>
              {(
                [
                  ['all', `${L.filterAll} (${auditCounts.all})`],
                  ['health', `${L.filterHealth} (${auditCounts.health})`],
                  ['control', `${L.filterControl} (${auditCounts.control})`],
                  ['errors', `${L.filterErrors} (${auditCounts.errors})`],
                ] as const
              ).map(([key, label]) => (
                <Button
                  key={key}
                  size="xs"
                  variant={auditFilter === key ? 'solid' : 'outline'}
                  tone={
                    auditFilter === key
                      ? key === 'errors' && auditCounts.errors > 0
                        ? 'danger'
                        : 'accent'
                      : key === 'errors' && auditCounts.errors > 0
                        ? 'warning'
                        : 'neutral'
                  }
                  onPress={() => set(auditFilterAtom, key)}
                >
                  {label}
                </Button>
              ))}
            </Row>
            <Row gap="xs" align="center">
              <Box grow>
                <Input
                  label={L.auditSearchPlaceholder}
                  labelHidden
                  placeholder={L.auditSearchPlaceholder}
                  value={auditSearch}
                  onChange={(val) => set(auditSearchAtom, val)}
                />
              </Box>
              {auditSearch.trim() ? (
                <Button
                  size="xs"
                  variant="ghost"
                  onPress={() => set(auditSearchAtom, '')}
                >
                  {L.presetClear}
                </Button>
              ) : null}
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
      ) : null}
    </Stack>
  );
}
