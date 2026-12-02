import type {
  FreshnessAssessment,
  QuotaLatchState,
  QuotaRule,
  QuotaWindowReading,
} from './types.ts';

export function createInitialLatch(quotaKey: string, now: number): QuotaLatchState {
  return {
    quotaKey,
    latched: false,
    latchedAt: null,
    latchedPercent: null,
    expectedResetsAt: null,
    lastEvaluatedAt: now,
    lastReleaseReason: null,
  };
}

/**
 * Deterministic state transition for a single quota window latch.
 *
 * Invariants:
 * 1. Latches when reading is valid (not unknown/estimatedOnly) and usedPercent >= stopThresholdPercent.
 * 2. Never releases on a mere percentage dip (e.g. 80% -> 79%) without a verified fresh reset.
 * 3. Never releases when freshness !== 'fresh', reading is null/invalid, or estimatedOnly === true.
 * 4. Releases on fresh usedPercent === 0, OR (if configured) when resetsAt strictly advanced past
 *    expectedResetsAt AND now >= expectedResetsAt AND usedPercent <= resetAdvanceMaxUsedPercent.
 */
export function evaluateQuotaLatch(
  previous: QuotaLatchState | undefined,
  rule: QuotaRule,
  reading: QuotaWindowReading | undefined,
  freshness: FreshnessAssessment,
  now: number,
): QuotaLatchState {
  const prev = previous ?? createInitialLatch(rule.quotaKey, now);

  if (!rule.enabled) {
    return {
      ...prev,
      latched: false,
      latchedAt: null,
      latchedPercent: null,
      expectedResetsAt: null,
      lastEvaluatedAt: now,
      lastReleaseReason: prev.latched ? 'rule_disabled' : prev.lastReleaseReason,
    };
  }

  // If no valid numeric reading, preserve existing latch state (never coerce to 0%).
  if (
    !reading ||
    reading.usedPercent === null ||
    !Number.isFinite(reading.usedPercent) ||
    reading.usedPercent < 0 ||
    reading.usedPercent > 100
  ) {
    return {
      ...prev,
      lastEvaluatedAt: now,
    };
  }

  // Estimated-only readings (e.g., local token counters) never release a latch
  // and do not act as authoritative percentage latches.
  if (reading.estimatedOnly) {
    return {
      ...prev,
      lastEvaluatedAt: now,
    };
  }

  // Trigger latch when threshold reached or exceeded (even on aging/stale data, fail-safe stop).
  if (freshness.state !== 'unknown' && reading.usedPercent >= rule.stopThresholdPercent) {
    return {
      quotaKey: rule.quotaKey,
      latched: true,
      latchedAt: prev.latched ? prev.latchedAt : now,
      latchedPercent: prev.latched
        ? Math.max(prev.latchedPercent ?? 0, reading.usedPercent)
        : reading.usedPercent,
      expectedResetsAt: reading.resetsAt ?? prev.expectedResetsAt,
      lastEvaluatedAt: now,
      lastReleaseReason: null,
    };
  }

  // Not latched previously and below threshold -> stay unlatched.
  if (!prev.latched) {
    return {
      ...prev,
      lastEvaluatedAt: now,
    };
  }

  // Currently latched: require strictly fresh data to consider release.
  if (freshness.state !== 'fresh') {
    return {
      ...prev,
      lastEvaluatedAt: now,
    };
  }

  // Primary release condition: verified fresh 0% usage.
  if (reading.usedPercent === 0) {
    return {
      quotaKey: rule.quotaKey,
      latched: false,
      latchedAt: null,
      latchedPercent: null,
      expectedResetsAt: null,
      lastEvaluatedAt: now,
      lastReleaseReason: 'fresh_zero_percent_reset',
    };
  }

  // Optional secondary release condition: reset timestamp strictly advanced past previous window
  // AND current time has passed the old expectedResetsAt AND usedPercent is within guard.
  const guardMax = rule.resetAdvanceMaxUsedPercent;
  if (
    guardMax !== null &&
    guardMax !== undefined &&
    prev.expectedResetsAt !== null &&
    reading.resetsAt !== null &&
    now >= prev.expectedResetsAt &&
    reading.resetsAt > prev.expectedResetsAt &&
    reading.usedPercent <= guardMax
  ) {
    return {
      quotaKey: rule.quotaKey,
      latched: false,
      latchedAt: null,
      latchedPercent: null,
      expectedResetsAt: null,
      lastEvaluatedAt: now,
      lastReleaseReason: 'fresh_reset_timestamp_advanced',
    };
  }

  // Otherwise (e.g. 80% -> 79% dip with no reset), remain latched!
  return {
    ...prev,
    lastEvaluatedAt: now,
  };
}
