import type {
  FreshnessAssessment,
  FreshnessConfig,
  UsageSnapshot,
} from './types.ts';

export const DEFAULT_FRESHNESS_CONFIG: FreshnessConfig = {
  freshThresholdMs: 5 * 60 * 1000,
  staleThresholdMs: 15 * 60 * 1000,
  staleSafetyAction: 'warn_and_block_resume',
};

/**
 * Evaluates usage snapshot freshness using sourceUpdatedAt (actual data timestamp),
 * NEVER readAt (CLI poll timestamp).
 */
export function evaluateFreshness(
  snapshot: UsageSnapshot | null | undefined,
  now: number,
  config: FreshnessConfig = DEFAULT_FRESHNESS_CONFIG,
): FreshnessAssessment {
  if (!snapshot) {
    return {
      state: 'unknown',
      dataAgeMs: null,
      allowAutoResume: false,
      triggerStaleSafetyStop: false,
      reason: 'no_snapshot',
    };
  }

  if (snapshot.status !== 'ok') {
    return {
      state: 'unknown',
      dataAgeMs: null,
      allowAutoResume: false,
      triggerStaleSafetyStop: false,
      reason: `snapshot_status_${snapshot.status}`,
    };
  }

  if (
    snapshot.sourceUpdatedAt === null ||
    !Number.isFinite(snapshot.sourceUpdatedAt) ||
    snapshot.sourceUpdatedAt <= 0
  ) {
    return {
      state: 'unknown',
      dataAgeMs: null,
      allowAutoResume: false,
      triggerStaleSafetyStop: false,
      reason: 'missing_source_updated_at',
    };
  }

  const rawAge = now - snapshot.sourceUpdatedAt;
  // Reject future timestamps skewed more than 2 minutes ahead of local clock.
  if (rawAge < -120_000) {
    return {
      state: 'unknown',
      dataAgeMs: rawAge,
      allowAutoResume: false,
      triggerStaleSafetyStop: false,
      reason: 'clock_skew_future_timestamp',
    };
  }

  const dataAgeMs = Math.max(0, rawAge);
  const effectiveFreshThresholdMs = Math.min(config.freshThresholdMs, config.staleThresholdMs);

  if (dataAgeMs <= effectiveFreshThresholdMs) {
    return {
      state: 'fresh',
      dataAgeMs,
      allowAutoResume: true,
      triggerStaleSafetyStop: false,
      reason: 'within_fresh_threshold',
    };
  }

  if (dataAgeMs <= config.staleThresholdMs) {
    return {
      state: 'aging',
      dataAgeMs,
      allowAutoResume: false,
      triggerStaleSafetyStop: false,
      reason: 'aging_blocks_auto_resume',
    };
  }

  return {
    state: 'stale',
    dataAgeMs,
    allowAutoResume: false,
    triggerStaleSafetyStop: config.staleSafetyAction === 'fail_safe_stop',
    reason: 'exceeded_stale_threshold',
  };
}
