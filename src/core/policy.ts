import { evaluateFreshness, DEFAULT_FRESHNESS_CONFIG } from './freshness.ts';
import { isReasonWaived } from './overrides.ts';
import { evaluateSchedules } from './schedule.ts';
import type {
  FreshnessConfig,
  PolicyEvaluation,
  QuotaLatchState,
  ScheduleRule,
  SessionIdentity,
  StopReason,
  TemporaryOverride,
  UsageSnapshot,
} from './types.ts';

export interface PolicyEvaluationInput {
  readonly sessionKey: string;
  readonly identity: SessionIdentity;
  readonly scheduleRules: readonly ScheduleRule[];
  /** Applicable quota latches for this target (e.g., 5h + weekly). */
  readonly quotaLatches: readonly QuotaLatchState[];
  /** Required quota keys configured for this target (Codex #8: missing bucket blocks auto-resume). */
  readonly requiredQuotaKeys?: readonly string[];
  /** Latest usage snapshot for this target's provider (if provider supports usage). */
  readonly usageSnapshot: UsageSnapshot | null;
  /** True when the target has quota rules configured (so freshness matters for auto-resume). */
  readonly hasQuotaRules: boolean;
  readonly manualPaused: boolean;
  readonly overrides: readonly TemporaryOverride[];
  readonly freshnessConfig?: FreshnessConfig;
  readonly now: number;
}

/**
 * Combines schedule, quota latches, stale-cache safety stop, manual pause, and temporary overrides.
 *
 * Rules:
 * - Stop reasons are OR-combined.
 * - Release requires AND (all effective stop reasons cleared).
 * - Unknown identity blocks provider-specific auto-resume.
 * - Stale/aging/unknown usage snapshot blocks auto-resume whenever quota rules exist.
 */
export function evaluateTargetPolicy(input: PolicyEvaluationInput): PolicyEvaluation {
  const freshnessCfg = input.freshnessConfig ?? DEFAULT_FRESHNESS_CONFIG;
  const rawReasons: StopReason[] = [];
  const resumeBlockers: string[] = [];

  // 1. Schedule rules (independent of usage support)
  const activeSchedules = evaluateSchedules(input.scheduleRules, input.identity, input.now);
  for (const rule of activeSchedules) {
    rawReasons.push({
      kind: 'schedule',
      code: `schedule:${rule.id}`,
      detail: rule.name,
    });
  }

  // 2. Quota latches (only if identity confidence is not unknown)
  if (input.identity.confidence === 'unknown') {
    resumeBlockers.push('unknown_session_identity');
  } else {
    for (const latch of input.quotaLatches) {
      if (latch.latched) {
        rawReasons.push({
          kind: 'quota',
          code: `quota:${latch.quotaKey}`,
          detail: `Latched at ${latch.latchedPercent ?? '?'}%`,
        });
      }
    }
  }

  // 3. Usage freshness & required bucket completeness evaluation (only when quota rules apply)
  if (input.hasQuotaRules) {
    const freshness = evaluateFreshness(input.usageSnapshot, input.now, freshnessCfg);
    if (!freshness.allowAutoResume) {
      resumeBlockers.push(`usage_freshness:${freshness.state}:${freshness.reason}`);
    }
    if (freshness.triggerStaleSafetyStop && input.identity.confidence !== 'unknown') {
      rawReasons.push({
        kind: 'stale_safety',
        code: `stale_safety:${input.identity.provider}`,
        detail: `Usage cache stale (${freshness.dataAgeMs ?? 'unknown'}ms)`,
      });
    }
    // Codex #8: If a required quota bucket is missing, invalid, or estimatedOnly, block auto-resume.
    if (input.requiredQuotaKeys && input.requiredQuotaKeys.length > 0 && input.usageSnapshot) {
      for (const reqKey of input.requiredQuotaKeys) {
        const w = input.usageSnapshot.windows.find((win) => win.quotaKey === reqKey);
        if (!w || w.usedPercent === null || w.estimatedOnly) {
          resumeBlockers.push(`missing_or_invalid_bucket:${reqKey}`);
        }
      }
    }
  }

  // 4. Manual pause
  if (input.manualPaused) {
    rawReasons.push({
      kind: 'manual_pause',
      code: `manual_pause:${input.sessionKey}`,
      detail: 'Paused manually by user',
    });
    resumeBlockers.push('manual_pause');
  }

  // 5. Apply active temporary overrides
  const activeStopReasons: StopReason[] = [];
  const waivedStopReasons: StopReason[] = [];
  const targetRef = {
    sessionKey: input.sessionKey,
    provider: input.identity.provider,
  };

  for (const reason of rawReasons) {
    if (isReasonWaived(reason.kind, input.overrides, targetRef, input.now)) {
      waivedStopReasons.push(reason);
    } else {
      activeStopReasons.push(reason);
    }
  }

  const shouldStop = activeStopReasons.length > 0;
  const eligibleForAutoResume = !shouldStop && resumeBlockers.length === 0;

  return {
    activeStopReasons,
    waivedStopReasons,
    shouldStop,
    eligibleForAutoResume,
    resumeBlockers,
  };
}
