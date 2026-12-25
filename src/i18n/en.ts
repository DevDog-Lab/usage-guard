export const EN_MESSAGES = {
  // Status Bar 11 distinct states
  statusNormal: 'Usage Guard: Active',
  statusStoppedUsage: 'Usage Guard: Stopped (Usage)',
  statusStoppedSchedule: 'Usage Guard: Stopped (Schedule)',
  statusStoppedMultiple: 'Usage Guard: Stopped (Multi)',
  statusWaitingReset: 'Usage Guard: Waiting Reset',
  statusResuming: 'Usage Guard: Resuming',
  statusStaleCache: 'Usage Guard: Stale Cache',
  statusLegacyConflict: 'Usage Guard: Legacy Skill Active',
  statusDryRun: 'Usage Guard: Dry-Run',
  statusUnsupported: 'Usage Guard: Unsupported Target',
  statusError: 'Usage Guard: Error',

  // Backward-compatible aliases
  statusActive: 'Usage Guard: Active',
  statusPaused: 'Usage Guard: Paused',
  statusConflict: 'Usage Guard: Legacy Skill Active',
  statusStale: 'Usage Guard: Stale Cache',

  // Tooltips
  tooltipTitle: 'Usage Guard',
  tooltipModeDryRun: 'Mode: Dry-Run (no live stops)',
  tooltipModeActive: 'Mode: Active',
  tooltipLegacyConflict:
    'Legacy com.devdoglab.usage-guard.host detected — live orchestration control blocked to prevent conflict.',
  tooltipStaleWarning: 'Warning: Usage cache is stale; auto-resume blocked.',
  tooltipReasonsLabel: 'Active stops',
  tooltipNoStops: 'No active stop rules',
  tooltipNextReset: 'Next reset',
  tooltipNextTransition: 'Next schedule change',
  tooltipClickToOpen: 'Click to open Usage Guard panel',

  // Context Guard
  contextGuardTitle: 'Context Guard',
  contextModeObserveOnly: 'Observe Only',
  contextModeDryRun: 'Dry-Run',
  contextModeActive: 'Active',
  contextModePaused: 'Paused',
  contextRotationBlockedNativeChat:
    'Native Chat hard fence is unavailable on Orca 1.4.321; operator confirmation is required before activating a new generation.',
  contextMigrationApprovalRequired:
    'Explicit project migration approval is required before applying changes.',
  contextEfficacyNegativeRoi:
    'Optimization increased total estimated cost (negative ROI); auto-apply suppressed.',
  contextMonitoringZeroAiCalls: 'Monitoring AI calls: 0 (deterministic)',
  contextSemanticAiTitle: 'Semantic Document Classification (Opt-In AI)',
  contextSemanticAiEnabled: 'Enable Semantic AI',
  contextSemanticAiInherit: 'Inherit Global',
  contextSemanticAiDisabled: 'Disabled',
  contextSemanticAiHarness: 'Harness',
  contextSemanticAiProvider: 'Provider',
  contextSemanticAiModel: 'Model',
  contextSemanticAiEffort: 'Effort',
  contextSemanticAiEffortFixed: 'Fixed / Not Supported',
  contextSemanticAiMaxCalls: 'Max AI Calls per Run',
  contextSemanticAiSave: 'Save Semantic AI',
  contextSemanticAiCustomModel: 'Custom Model ID',
} as const;

export type I18nKey = keyof typeof EN_MESSAGES;
export type I18nCatalog = Record<I18nKey, string>;
