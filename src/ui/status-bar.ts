import { t, type I18nKey, type SupportedLocale } from '../i18n/index.ts';

export const MAX_ORCA_STATUSBAR_TEXT_LENGTH = 64;
export const MAX_ORCA_TOOLTIP_LENGTH = 250;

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

export interface StatusBarViewModel {
  readonly locale: SupportedLocale;
  readonly stateKind?: StatusBarStateKind;
  readonly dryRun: boolean;
  readonly legacySkillActive: boolean;
  readonly hasStaleCache: boolean;
  readonly activeStopCodes: readonly string[];
  readonly usageSummary: string | null;
  readonly nextResetLabel?: string | null;
  readonly nextTransitionLabel?: string | null;
  readonly errorDetail?: string | null;
}

export interface StatusBarPayload {
  readonly id: 'status';
  readonly text: string;
  readonly tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger';
  readonly tooltip: string;
  readonly visible: true;
}

const STATE_LABEL_MAP: Record<
  StatusBarStateKind,
  { readonly key: I18nKey; readonly tone: StatusBarPayload['tone'] }
> = {
  normal: { key: 'statusNormal', tone: 'success' },
  stopped_usage: { key: 'statusStoppedUsage', tone: 'danger' },
  stopped_schedule: { key: 'statusStoppedSchedule', tone: 'warning' },
  stopped_multiple: { key: 'statusStoppedMultiple', tone: 'danger' },
  waiting_reset: { key: 'statusWaitingReset', tone: 'warning' },
  resuming: { key: 'statusResuming', tone: 'accent' },
  stale_cache: { key: 'statusStaleCache', tone: 'warning' },
  legacy_conflict: { key: 'statusLegacyConflict', tone: 'warning' },
  dry_run: { key: 'statusDryRun', tone: 'neutral' },
  unsupported: { key: 'statusUnsupported', tone: 'neutral' },
  error: { key: 'statusError', tone: 'danger' },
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
 * Formats the Orca status bar item and enforces the <= 250 character tooltip limit
 * required by Orca >= 1.4.284.
 */
export function buildStatusBarPayload(vm: StatusBarViewModel): StatusBarPayload {
  const { locale } = vm;
  const kind = vm.stateKind ?? resolveStatusBarStateKind(vm);
  const spec = STATE_LABEL_MAP[kind];

  let text = t(locale, spec.key);
  if (vm.usageSummary) {
    text = `${text} | ${vm.usageSummary}`;
  }
  if (text.length > MAX_ORCA_STATUSBAR_TEXT_LENGTH) {
    text = `${text.slice(0, MAX_ORCA_STATUSBAR_TEXT_LENGTH - 1)}…`;
  }

  const lines: string[] = [
    t(locale, 'tooltipTitle'),
    vm.dryRun ? t(locale, 'tooltipModeDryRun') : t(locale, 'tooltipModeActive'),
  ];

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
    tone: spec.tone,
    tooltip,
    visible: true,
  };
}
