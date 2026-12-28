import { t, type I18nKey, type SupportedLocale } from '../i18n/index.ts';

export const MAX_ORCA_STATUSBAR_TEXT_LENGTH = 64;
export const MAX_ORCA_TOOLTIP_LENGTH = 250;

export type StatusBarDisplayMode = 'icon_only' | 'compact' | 'detailed';

export type StatusBarStateKind =
  | 'normal'
  | 'stopped_usage'
  | 'stopped_schedule'
  | 'stopped_multiple'
  | 'waiting_reset'
  | 'resuming'
  | 'stale_cache'
  | 'legacy_conflict'
  | 'dry_run'
  | 'unsupported'
  | 'error';

export type StatusBarIconName =
  | 'gauge'
  | 'pause'
  | 'activity'
  | 'warning'
  | 'error'
  | 'info';

export interface StatusBarViewModel {
  readonly locale: SupportedLocale;
  readonly displayMode?: StatusBarDisplayMode;
  readonly stateKind?: StatusBarStateKind;
  readonly dryRun: boolean;
  readonly legacySkillActive: boolean;
  readonly hasStaleCache: boolean;
  readonly activeStopCodes: readonly string[];
  readonly stoppedWorkerCount?: number;
  readonly usageSummary: string | null;
  readonly nextResetLabel?: string | null;
  readonly nextTransitionLabel?: string | null;
  readonly errorDetail?: string | null;
  /** Optional paired remote host label when operating in Remote Control Mode. */
  readonly remoteTargetLabel?: string | null;
}

export interface StatusBarPayload {
  readonly id: 'status';
  readonly text: string;
  readonly icon: StatusBarIconName;
  readonly tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger';
  readonly tooltip: string;
  readonly visible: true;
}

const STATE_SPEC: Record<
  StatusBarStateKind,
  {
    readonly key: I18nKey;
    readonly compactText: string;
    readonly icon: StatusBarIconName;
    readonly tone: StatusBarPayload['tone'];
  }
> = {
  normal: { key: 'statusNormal', compactText: 'Usage Guard', icon: 'gauge', tone: 'success' },
  stopped_usage: { key: 'statusStoppedUsage', compactText: 'Usage Guard · Stopped', icon: 'pause', tone: 'danger' },
  stopped_schedule: { key: 'statusStoppedSchedule', compactText: 'Usage Guard · Schedule', icon: 'pause', tone: 'warning' },
  stopped_multiple: { key: 'statusStoppedMultiple', compactText: 'Usage Guard · Stopped', icon: 'pause', tone: 'danger' },
  waiting_reset: { key: 'statusWaitingReset', compactText: 'Usage Guard · Wait', icon: 'pause', tone: 'warning' },
  resuming: { key: 'statusResuming', compactText: 'Usage Guard · Resuming', icon: 'activity', tone: 'accent' },
  stale_cache: { key: 'statusStaleCache', compactText: 'Usage Guard · Stale', icon: 'warning', tone: 'warning' },
  legacy_conflict: { key: 'statusLegacyConflict', compactText: 'Usage Guard · Conflict', icon: 'warning', tone: 'warning' },
  dry_run: { key: 'statusDryRun', compactText: 'Usage Guard · Dry Run', icon: 'gauge', tone: 'neutral' },
  unsupported: { key: 'statusUnsupported', compactText: 'Usage Guard', icon: 'info', tone: 'neutral' },
  error: { key: 'statusError', compactText: 'Usage Guard · Error', icon: 'error', tone: 'danger' },
};

/**
 * Resolves the highest-priority StatusBarStateKind when not explicitly provided.
 */
export function resolveStatusBarStateKind(vm: {
  readonly dryRun: boolean;
  readonly legacySkillActive: boolean;
  readonly hasStaleCache: boolean;
  readonly hasError?: boolean;
  readonly isResuming?: boolean;
  readonly waitingReset?: boolean;
  readonly unsupportedOnly?: boolean;
  readonly activeStopCodes: readonly string[];
}): StatusBarStateKind {
  if (vm.hasError) return 'error';
  if (vm.legacySkillActive) return 'legacy_conflict';
  if (vm.dryRun) return 'dry_run';
  if (vm.isResuming) return 'resuming';

  const hasUsageStop = vm.activeStopCodes.some((c) => c.startsWith('quota:'));
  const hasScheduleStop = vm.activeStopCodes.some((c) => c.startsWith('schedule:'));
  const hasStaleStop = vm.activeStopCodes.some((c) => c.startsWith('stale_safety:'));
  const hasManualStop = vm.activeStopCodes.some((c) => c.startsWith('manual_pause:'));

  const activeCategories = [hasUsageStop, hasScheduleStop, hasStaleStop, hasManualStop].filter(Boolean).length;
  if (activeCategories >= 2) {
    return 'stopped_multiple';
  }
  if (hasUsageStop || hasManualStop) return 'stopped_usage';
  if (hasScheduleStop) return 'stopped_schedule';
  if (hasStaleStop || vm.hasStaleCache) return 'stale_cache';
  if (vm.waitingReset) return 'waiting_reset';
  if (vm.unsupportedOnly) return 'unsupported';
  return 'normal';
}

/**
 * Formats the Orca status bar item in one of 3 display modes:
 * - `icon_only`: colored status icon only (zero text width)
 * - `compact` (default): icon + short state text (e.g. `Usage Guard · Dry Run`, `Usage Guard · Conflict`, `Usage Guard · 2`)
 * - `detailed`: icon + state + live usage summary
 *
 * Enforces Orca's <= 64 character text limit and <= 250 character tooltip limit.
 */
export function buildStatusBarPayload(vm: StatusBarViewModel): StatusBarPayload {
  const { locale } = vm;
  const mode: StatusBarDisplayMode = vm.displayMode ?? 'compact';
  const kind = vm.stateKind ?? resolveStatusBarStateKind(vm);
  const spec = STATE_SPEC[kind];

  let text = '';
  if (mode === 'icon_only') {
    text = '';
  } else if (mode === 'compact') {
    const isStoppedKind =
      kind === 'stopped_usage' ||
      kind === 'stopped_schedule' ||
      kind === 'stopped_multiple' ||
      kind === 'waiting_reset';
    if (isStoppedKind && (vm.stoppedWorkerCount ?? 0) > 0) {
      text = `Usage Guard · ${vm.stoppedWorkerCount}`;
    } else if (kind === 'normal' && vm.remoteTargetLabel?.trim()) {
      text = `Usage Guard · ${vm.remoteTargetLabel.trim()}`;
    } else {
      text = spec.compactText;
    }
  } else {
    text = t(locale, spec.key);
    if (vm.usageSummary) {
      text = `${text} | ${vm.usageSummary}`;
    }
  }

  if (text.length > MAX_ORCA_STATUSBAR_TEXT_LENGTH) {
    text = `${text.slice(0, MAX_ORCA_STATUSBAR_TEXT_LENGTH - 1)}…`;
  }

  const remoteTag = vm.remoteTargetLabel?.trim()
    ? locale === 'ja'
      ? `[リモート: ${vm.remoteTargetLabel.trim()}]`
      : `[Remote: ${vm.remoteTargetLabel.trim()}]`
    : null;
  const lines: string[] = [
    remoteTag ? `${t(locale, 'tooltipTitle')} ${remoteTag}` : t(locale, 'tooltipTitle'),
    vm.dryRun ? t(locale, 'tooltipModeDryRun') : t(locale, 'tooltipModeActive'),
  ];

  if (vm.usageSummary) {
    lines.push(vm.usageSummary);
  }
  if (vm.legacySkillActive) {
    lines.push(t(locale, 'tooltipLegacyConflict'));
  }
  if (vm.hasStaleCache) {
    lines.push(t(locale, 'tooltipStaleWarning'));
  }
  if (vm.errorDetail) {
    lines.push(vm.errorDetail);
  }
  if (vm.activeStopCodes.length > 0) {
    lines.push(`${t(locale, 'tooltipReasonsLabel')}: ${vm.activeStopCodes.join(', ')}`);
  } else {
    lines.push(t(locale, 'tooltipNoStops'));
  }
  if (vm.nextResetLabel) {
    lines.push(`${t(locale, 'tooltipNextReset')}: ${vm.nextResetLabel}`);
  }
  if (vm.nextTransitionLabel) {
    lines.push(`${t(locale, 'tooltipNextTransition')}: ${vm.nextTransitionLabel}`);
  }

  let tooltip = lines.join(' | ');
  if (tooltip.length > MAX_ORCA_TOOLTIP_LENGTH) {
    tooltip = `${tooltip.slice(0, MAX_ORCA_TOOLTIP_LENGTH - 1)}…`;
  }

  return {
    id: 'status',
    text,
    icon: spec.icon,
    tone: spec.tone,
    tooltip,
    visible: true,
  };
}
