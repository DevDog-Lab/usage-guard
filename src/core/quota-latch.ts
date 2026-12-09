import type {
  FreshnessAssessment,
  QuotaLatchState,
  QuotaRule,
  QuotaWindowReading,
  ResetDetectionCapability,
} from './types.ts';

export interface QuotaLatchEvaluationContext {
  readonly provider?: string;
  readonly accountFingerprint?: string | null;
  readonly sourceUpdatedAt?: number | null;
  readonly resetDetectionCapability?: ResetDetectionCapability;
}

export function createInitialLatch(quotaKey: string, now: number): QuotaLatchState {
  return {
    quotaKey,
    latched: false,
    latchedAt: null,
    latchedObservedAt: null,
    latchedPercent: null,
    expectedResetsAt: null,
    lastEvaluatedAt: now,
    lastReleaseReason: null,
  };
}

/**
 * Deterministic state transition for a single quota window latch.
 *
 * Formal Incident-Informed Policy (2026-12-02):
 * 1. Exact 0% is NO LONGER required (shared quotas often start a new window at 1% or 4%),
 *    AND observing 0% alone in the SAME window does NOT prove a window rollover!
 * 2. Latches when reading is valid (not unknown/estimatedOnly) and usedPercent >= stopThresholdPercent,
 *    recording the old window's `expectedResetsAt`, `latchedObservedAt`, `provider`, and `accountFingerprint`.
 * 3. Releases ONLY when ALL of the following hold:
 *    - `freshness.state === 'fresh'` (strictly fresh, non-stale, non-error, non-estimated)
 *    - Same provider & account fingerprint (if recorded on latch)
 *    - Observation timestamp `sourceUpdatedAt` is strictly newer than `latchedObservedAt` (and `<= now`)
 *    - Verified quota window rollover:
 *      (a) `resetDetectionCapability !== 'none'` & `!== 'reset_timestamp_unreliable'`,
 *          `prev.expectedResetsAt !== null`, `reading.resetsAt !== null`,
 *          `reading.resetsAt > prev.expectedResetsAt`, `reading.resetsAt > now`, AND
 *          `sourceUpdatedAt >= prev.expectedResetsAt`; OR
 *      (b) Antigravity unused-window case: `reading.usedPercent === 0 && reading.resetsAt === null`
 *          when `prev.expectedResetsAt !== null && sourceUpdatedAt >= prev.expectedResetsAt`
 *          (old window expired and new window has no active consumption yet).
 *    - `reading.usedPercent < rule.stopThresholdPercent` (strictly below user's stop threshold;
 *      if the new window already reached >= threshold, remain latched on the new window!).
 * 4. Passing `expectedResetsAt` alone WITHOUT a verified new window observation NEVER releases.
 */
export function evaluateQuotaLatch(
  previous: QuotaLatchState | undefined,
  rule: QuotaRule,
  reading: QuotaWindowReading | undefined,
  freshness: FreshnessAssessment,
  now: number,
  context?: QuotaLatchEvaluationContext,
): QuotaLatchState {
  const prev = previous ?? createInitialLatch(rule.quotaKey, now);

  if (!rule.enabled) {
    return {
      ...prev,
      latched: false,
      latchedAt: null,
      latchedObservedAt: null,
      latchedPercent: null,
      expectedResetsAt: null,
      lastEvaluatedAt: now,
      lastReleaseReason: prev.latched ? 'rule_disabled' : prev.lastReleaseReason,
    };
  }

  // Invalid, missing, or estimated-only reading: preserve existing latch state (never coerce to 0%).
  if (
    !reading ||
    reading.usedPercent === null ||
    !Number.isFinite(reading.usedPercent) ||
    reading.usedPercent < 0 ||
    reading.usedPercent > 100 ||
    reading.estimatedOnly
  ) {
    return {
      ...prev,
      lastEvaluatedAt: now,
    };
  }

  const observedAt = context?.sourceUpdatedAt ?? (freshness.dataAgeMs !== null ? now - freshness.dataAgeMs : null);
  const capability = context?.resetDetectionCapability ?? 'reset_timestamp_advance';

  // If threshold reached or exceeded: latch (or roll latch forward ONLY on fresh, same-account new window).
  if (freshness.state !== 'unknown' && reading.usedPercent >= rule.stopThresholdPercent) {
    const sameProvider = !prev.provider || !context?.provider || prev.provider === context.provider;
    const sameAccount =
      prev.accountFingerprint === undefined ||
      prev.accountFingerprint === null ||
      context?.accountFingerprint === undefined ||
      context.accountFingerprint === prev.accountFingerprint;

    // Never allow a stale or cross-account high reading to overwrite an existing latch's provenance!
    if (prev.latched && (!sameProvider || !sameAccount)) {
      return { ...prev, lastEvaluatedAt: now };
    }

    const rolledToNewWindow =
      prev.latched &&
      freshness.state === 'fresh' &&
      prev.expectedResetsAt !== null &&
      reading.resetsAt !== null &&
      reading.resetsAt > prev.expectedResetsAt;

    return {
      quotaKey: rule.quotaKey,
      ...(prev.latched && prev.provider !== undefined
        ? { provider: prev.provider }
        : context?.provider !== undefined
          ? { provider: context.provider }
          : {}),
      ...(prev.latched && prev.accountFingerprint !== undefined
        ? { accountFingerprint: prev.accountFingerprint }
        : context?.accountFingerprint !== undefined
          ? { accountFingerprint: context.accountFingerprint }
          : {}),
      latched: true,
      latchedAt: prev.latched && !rolledToNewWindow ? prev.latchedAt : now,
      latchedObservedAt:
        prev.latched && !rolledToNewWindow
          ? (prev.latchedObservedAt ?? observedAt)
          : observedAt,
      latchedPercent:
        prev.latched && !rolledToNewWindow
          ? Math.max(prev.latchedPercent ?? 0, reading.usedPercent)
          : reading.usedPercent,
      expectedResetsAt: rolledToNewWindow
        ? reading.resetsAt
        : (prev.expectedResetsAt ?? reading.resetsAt),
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

  // --- Currently latched: require strictly fresh data + verified window rollover ---
  if (freshness.state !== 'fresh') {
    return { ...prev, lastEvaluatedAt: now };
  }

  // Verify same provider & account if recorded on latch
  if (prev.provider && context?.provider && prev.provider !== context.provider) {
    return { ...prev, lastEvaluatedAt: now };
  }
  if (
    prev.accountFingerprint !== undefined &&
    prev.accountFingerprint !== null &&
    context?.accountFingerprint !== undefined &&
    context.accountFingerprint !== prev.accountFingerprint
  ) {
    return { ...prev, lastEvaluatedAt: now };
  }

  // Adapter must support reliable window rollover detection
  if (capability === 'none' || capability === 'reset_timestamp_unreliable') {
    return { ...prev, lastEvaluatedAt: now };
  }

  // Observation must be strictly newer than latch observation and not in the future
  const prevObserved = prev.latchedObservedAt ?? prev.latchedAt;
  if (observedAt === null || prevObserved === null || observedAt <= prevObserved || observedAt > now) {
    return { ...prev, lastEvaluatedAt: now };
  }

  // Require old window's reset timestamp to be known so we can prove rollover
  if (prev.expectedResetsAt === null) {
    return { ...prev, lastEvaluatedAt: now };
  }

  // Condition A: Standard verified window rollover (new resetsAt strictly advanced and in the future)
  const resetTimestampAdvanced =
    reading.resetsAt !== null &&
    reading.resetsAt > prev.expectedResetsAt &&
    reading.resetsAt > now &&
    observedAt >= prev.expectedResetsAt;

  // Condition B: Early verified reset (e.g. Codex Reset Ticket / credit consumed before original resetsAt).
  // Requires strict forward jump of resetsAt (> 60s past old expectedResetsAt) AND clearly reset low usage (<= 20%),
  // while preserving all same-provider, same-account, freshness, and observation-monotonicity checks above.
  const EARLY_RESET_MIN_ADVANCE_MS = 60_000;
  const EARLY_RESET_MAX_USED_PERCENT = 20;
  const earlyResetTicketRollover =
    reading.resetsAt !== null &&
    reading.resetsAt > prev.expectedResetsAt + EARLY_RESET_MIN_ADVANCE_MS &&
    reading.resetsAt > now &&
    reading.usedPercent <= EARLY_RESET_MAX_USED_PERCENT;

  // Condition C: Strictly scoped to adapters declaring `reset_timestamp_or_unused_null`
  // AND ONLY when the provider emitted an explicit unused-window sentinel (e.g. `1970-01-01T00:00:00Z`),
  // NEVER when reset_time is merely missing/unparseable/uninitialized!
  const unusedNewWindowZero =
    capability === 'reset_timestamp_or_unused_null' &&
    reading.usedPercent === 0 &&
    reading.resetsAt === null &&
    reading.unusedWindowSentinel === true &&
    observedAt >= prev.expectedResetsAt;

  if (resetTimestampAdvanced || earlyResetTicketRollover || unusedNewWindowZero) {
    return {
      quotaKey: rule.quotaKey,
      ...(prev.provider !== undefined ? { provider: prev.provider } : {}),
      ...(prev.accountFingerprint !== undefined ? { accountFingerprint: prev.accountFingerprint } : {}),
      latched: false,
      latchedAt: null,
      latchedObservedAt: null,
      latchedPercent: null,
      expectedResetsAt: null,
      lastEvaluatedAt: now,
      lastReleaseReason: resetTimestampAdvanced
        ? 'verified_new_quota_window'
        : earlyResetTicketRollover
          ? 'verified_early_quota_reset'
          : 'verified_unused_new_window_zero',
    };
  }

  // Otherwise (e.g., 80% -> 79%, or 0% observed in the SAME window, or clock passed reset without new window),
  // remain latched!
  return {
    ...prev,
    lastEvaluatedAt: now,
  };
}
