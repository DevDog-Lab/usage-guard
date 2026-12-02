export const EN_MESSAGES = {
  statusActive: 'Usage Guard: Active',
  statusDryRun: 'Usage Guard: Dry-Run',
  statusPaused: 'Usage Guard: Paused',
  statusConflict: 'Usage Guard: Legacy Skill Active (Safe Mode)',
  statusStale: 'Usage Guard: Stale Cache',
  tooltipTitle: 'Usage Guard',
  tooltipModeDryRun: 'Mode: Dry-Run (no live stops)',
  tooltipModeActive: 'Mode: Active',
  tooltipLegacyConflict: 'Legacy com.devdoglab.usage-guard.host detected — live orchestration control paused to prevent conflict.',
  tooltipStaleWarning: 'Warning: Usage cache is stale; auto-resume blocked.',
  tooltipReasonsLabel: 'Active stops',
  tooltipNoStops: 'No active stop rules',
} as const;

export type I18nKey = keyof typeof EN_MESSAGES;
export type I18nCatalog = Record<I18nKey, string>;
