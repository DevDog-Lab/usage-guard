import { t, type SupportedLocale } from '../i18n/index.ts';

export const MAX_ORCA_TOOLTIP_LENGTH = 250;

export interface StatusBarViewModel {
  readonly locale: SupportedLocale;
  readonly dryRun: boolean;
  readonly legacySkillActive: boolean;
  readonly hasStaleCache: boolean;
  readonly activeStopCodes: readonly string[];
  readonly usageSummary: string | null;
}

export interface StatusBarPayload {
  readonly id: 'status';
  readonly text: string;
  readonly tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger';
  readonly tooltip: string;
  readonly visible: true;
}

/**
 * Formats the Orca status bar item and enforces the <= 250 character tooltip limit
 * required by Orca >= 1.4.284.
 */
export function buildStatusBarPayload(vm: StatusBarViewModel): StatusBarPayload {
  const { locale } = vm;

  let text = vm.dryRun ? t(locale, 'statusDryRun') : t(locale, 'statusActive');
  let tone: StatusBarPayload['tone'] = vm.dryRun ? 'neutral' : 'success';

  if (vm.legacySkillActive) {
    text = t(locale, 'statusConflict');
    tone = 'warning';
  } else if (vm.activeStopCodes.length > 0) {
    text = t(locale, 'statusPaused');
    tone = 'danger';
  } else if (vm.hasStaleCache) {
    text = t(locale, 'statusStale');
    tone = 'warning';
  }

  if (vm.usageSummary) {
    text = `${text} | ${vm.usageSummary}`;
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
  if (vm.activeStopCodes.length > 0) {
    lines.push(`${t(locale, 'tooltipReasonsLabel')}: ${vm.activeStopCodes.join(', ')}`);
  } else {
    lines.push(t(locale, 'tooltipNoStops'));
  }

  let tooltip = lines.join(' | ');
  if (tooltip.length > MAX_ORCA_TOOLTIP_LENGTH) {
    tooltip = `${tooltip.slice(0, MAX_ORCA_TOOLTIP_LENGTH - 1)}…`;
  }

  return {
    id: 'status',
    text,
    tone,
    tooltip,
    visible: true,
  };
}
