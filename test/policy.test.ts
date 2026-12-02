import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DEFAULT_FRESHNESS_CONFIG, evaluateFreshness } from '../src/core/freshness.ts';
import { evaluateTargetPolicy } from '../src/core/policy.ts';
import { createInitialLatch, evaluateQuotaLatch } from '../src/core/quota-latch.ts';
import type {
  QuotaRule,
  ScheduleRule,
  SessionIdentity,
  TemporaryOverride,
  UsageSnapshot,
} from '../src/core/types.ts';

const verifiedGlm: SessionIdentity = {
  harness: 'claude',
  surface: 'terminal',
  provider: 'zai-glm',
  accountFingerprint: 'default',
  model: 'glm-4.7',
  confidence: 'verified',
};

const weekdaySchedule: ScheduleRule = {
  id: 'weekday-peak',
  name: 'Weekday 15:00-19:00',
  enabled: true,
  targetProviders: ['zai-glm'],
  timezone: 'Asia/Tokyo',
  weekdays: [1, 2, 3, 4, 5],
  startTime: '15:00',
  endTime: '19:00',
};

const fiveHourRule: QuotaRule = {
  id: 'q-5h',
  enabled: true,
  quotaKey: 'zai-glm:default:session',
  stopThresholdPercent: 80,
};

const weeklyRule: QuotaRule = {
  id: 'q-weekly',
  enabled: true,
  quotaKey: 'zai-glm:default:weekly',
  stopThresholdPercent: 90,
};

function makeSnapshot(
  now: number,
  sourceUpdatedAt: number | null,
  sessionUsed: number | null,
  weeklyUsed: number | null = 20,
  status: UsageSnapshot['status'] = 'ok',
  estimatedOnly = false,
): UsageSnapshot {
  return {
    provider: 'zai-glm',
    source: 'orca-cli',
    status,
    readAt: now,
    sourceUpdatedAt,
    serverTimestampAvailable: true,
    accountFingerprint: 'default',
    windows: [
      {
        quotaKey: 'zai-glm:default:session',
        windowKind: 'session',
        windowMinutes: 300,
        usedPercent: sessionUsed,
        resetsAt: now + 3_600_000,
        estimatedOnly,
      },
      {
        quotaKey: 'zai-glm:default:weekly',
        windowKind: 'weekly',
        windowMinutes: 10080,
        usedPercent: weeklyUsed,
        resetsAt: now + 86_400_000,
        estimatedOnly,
      },
    ],
  };
}

describe('Freshness, QuotaLatch & PolicyEvaluator', () => {
  it('distinguishes CLI readAt from stale sourceUpdatedAt and supports optional fail_safe_stop', () => {
    const now = Date.parse('2026-12-07T12:00:00+09:00');
    // CLI was just polled (readAt = now), but Orca cached data is 20 minutes old!
    const staleSnap = makeSnapshot(now, now - 20 * 60_000, 0);

    const warnMode = evaluateFreshness(staleSnap, now, DEFAULT_FRESHNESS_CONFIG);
    assert.equal(warnMode.state, 'stale');
    assert.equal(warnMode.allowAutoResume, false);
    assert.equal(warnMode.triggerStaleSafetyStop, false);

    const failSafeMode = evaluateFreshness(staleSnap, now, {
      ...DEFAULT_FRESHNESS_CONFIG,
      staleSafetyAction: 'fail_safe_stop',
    });
    assert.equal(failSafeMode.state, 'stale');
    assert.equal(failSafeMode.allowAutoResume, false);
    assert.equal(failSafeMode.triggerStaleSafetyStop, true);

    const policy = evaluateTargetPolicy({
      sessionKey: 's1',
      identity: verifiedGlm,
      scheduleRules: [],
      quotaLatches: [],
      usageSnapshot: staleSnap,
      hasQuotaRules: true,
      manualPaused: false,
      overrides: [],
      freshnessConfig: { ...DEFAULT_FRESHNESS_CONFIG, staleSafetyAction: 'fail_safe_stop' },
      now,
    });
    assert.equal(policy.shouldStop, true);
    assert.equal(policy.activeStopReasons[0]?.kind, 'stale_safety');
    assert.equal(policy.eligibleForAutoResume, false);
  });

  it('latches at >= 80%, refuses release on dip to 79% or same-window 0%, and releases on verified new quota window', () => {
    const t0 = Date.parse('2026-12-07T10:00:00+09:00');
    const oldReset = t0 + 3_600_000;
    const snap80 = makeSnapshot(t0, t0 - 10_000, 80);
    const fresh0 = evaluateFreshness(snap80, t0);
    const latched = evaluateQuotaLatch(undefined, fiveHourRule, snap80.windows[0], fresh0, t0, {
      provider: 'zai-glm',
      accountFingerprint: 'default',
      sourceUpdatedAt: snap80.sourceUpdatedAt,
      resetDetectionCapability: 'reset_timestamp_advance',
    });
    assert.equal(latched.latched, true);
    assert.equal(latched.expectedResetsAt, oldReset);

    // Dip to 79% without reset -> MUST stay latched
    const t1 = t0 + 60_000;
    const snap79 = makeSnapshot(t1, t1 - 10_000, 79);
    const stillLatched = evaluateQuotaLatch(
      latched,
      fiveHourRule,
      snap79.windows[0],
      evaluateFreshness(snap79, t1),
      t1,
      {
        provider: 'zai-glm',
        accountFingerprint: 'default',
        sourceUpdatedAt: snap79.sourceUpdatedAt,
        resetDetectionCapability: 'reset_timestamp_advance',
      },
    );
    assert.equal(stillLatched.latched, true);

    // Stale new window -> MUST NOT release latch
    const t2 = oldReset + 120_000;
    const staleNewWindow = makeSnapshot(t2, t2 - 20 * 60_000, 1);
    const blockedByStale = evaluateQuotaLatch(
      stillLatched,
      fiveHourRule,
      staleNewWindow.windows[0],
      evaluateFreshness(staleNewWindow, t2),
      t2,
      {
        provider: 'zai-glm',
        accountFingerprint: 'default',
        sourceUpdatedAt: staleNewWindow.sourceUpdatedAt,
        resetDetectionCapability: 'reset_timestamp_advance',
      },
    );
    assert.equal(blockedByStale.latched, true);

    // Fresh new quota window (resetsAt advanced & in future, used 1% < 80%) -> releases latch
    const t3 = oldReset + 180_000;
    const freshNewWindow = makeSnapshot(t3, t3 - 5_000, 1);
    const released = evaluateQuotaLatch(
      blockedByStale,
      fiveHourRule,
      freshNewWindow.windows[0],
      evaluateFreshness(freshNewWindow, t3),
      t3,
      {
        provider: 'zai-glm',
        accountFingerprint: 'default',
        sourceUpdatedAt: freshNewWindow.sourceUpdatedAt,
        resetDetectionCapability: 'reset_timestamp_advance',
      },
    );
    assert.equal(released.latched, false);
    assert.equal(released.lastReleaseReason, 'verified_new_quota_window');
  });

  it('keeps stopped when 5h resets to 0% while weekly latch or schedule window remains active', () => {
    const mon1700 = Date.parse('2026-12-07T17:00:00+09:00');
    const mon1900 = Date.parse('2026-12-07T19:00:00+09:00');

    const freshSnap = makeSnapshot(mon1700, mon1700 - 5_000, 0, 95);
    const fiveHourCleared = createInitialLatch('zai-glm:default:session', mon1700);
    const weeklyLatched = evaluateQuotaLatch(
      undefined,
      weeklyRule,
      freshSnap.windows[1],
      evaluateFreshness(freshSnap, mon1700),
      mon1700,
    );
    assert.equal(weeklyLatched.latched, true);

    // At 17:00, both schedule and weekly latch block
    const at1700 = evaluateTargetPolicy({
      sessionKey: 's1',
      identity: verifiedGlm,
      scheduleRules: [weekdaySchedule],
      quotaLatches: [fiveHourCleared, weeklyLatched],
      usageSnapshot: freshSnap,
      hasQuotaRules: true,
      manualPaused: false,
      overrides: [],
      now: mon1700,
    });
    assert.equal(at1700.shouldStop, true);
    assert.equal(at1700.activeStopReasons.length, 2);

    // At 19:00, schedule clears, but weekly latch STILL keeps stopped
    const freshSnap1900 = makeSnapshot(mon1900, mon1900 - 5_000, 0, 95);
    const at1900 = evaluateTargetPolicy({
      sessionKey: 's1',
      identity: verifiedGlm,
      scheduleRules: [weekdaySchedule],
      quotaLatches: [fiveHourCleared, weeklyLatched],
      usageSnapshot: freshSnap1900,
      hasQuotaRules: true,
      manualPaused: false,
      overrides: [],
      now: mon1900,
    });
    assert.equal(at1900.shouldStop, true);
    assert.equal(at1900.activeStopReasons[0]?.code, 'quota:zai-glm:default:weekly');
    assert.equal(at1900.eligibleForAutoResume, false);
  });

  it('never treats null, error, or estimated-only readings as valid 0% for auto-resume', () => {
    const now = Date.parse('2026-12-07T12:00:00+09:00');
    const errorSnap = makeSnapshot(now, now - 5_000, 0, 0, 'error');
    const estSnap = makeSnapshot(now, now - 5_000, 0, 0, 'ok', true);

    const pError = evaluateTargetPolicy({
      sessionKey: 's1',
      identity: verifiedGlm,
      scheduleRules: [],
      quotaLatches: [],
      usageSnapshot: errorSnap,
      hasQuotaRules: true,
      manualPaused: false,
      overrides: [],
      now,
    });
    assert.equal(pError.eligibleForAutoResume, false);

    // Estimated-only 0% must NOT release an existing latch
    const prevLatched = {
      ...createInitialLatch('zai-glm:default:session', now - 10_000),
      latched: true,
      latchedAt: now - 10_000,
      latchedPercent: 85,
    };
    const afterEst = evaluateQuotaLatch(
      prevLatched,
      fiveHourRule,
      estSnap.windows[0],
      evaluateFreshness(estSnap, now),
      now,
    );
    assert.equal(afterEst.latched, true);
  });

  it('applies time-boxed temporary overrides and re-blocks immediately upon expiry', () => {
    const mon1600 = Date.parse('2026-12-07T16:00:00+09:00');
    const override: TemporaryOverride = {
      id: 'ov-1',
      createdAt: mon1600,
      expiresAt: mon1600 + 30 * 60_000,
      targetScope: 'provider',
      targetId: 'zai-glm',
      waives: ['schedule'],
      reason: 'Urgent hotfix',
    };

    const during = evaluateTargetPolicy({
      sessionKey: 's1',
      identity: verifiedGlm,
      scheduleRules: [weekdaySchedule],
      quotaLatches: [],
      usageSnapshot: makeSnapshot(mon1600, mon1600 - 5_000, 10),
      hasQuotaRules: true,
      manualPaused: false,
      overrides: [override],
      now: mon1600 + 10 * 60_000,
    });
    assert.equal(during.shouldStop, false);
    assert.equal(during.waivedStopReasons.length, 1);

    const afterExpiry = evaluateTargetPolicy({
      sessionKey: 's1',
      identity: verifiedGlm,
      scheduleRules: [weekdaySchedule],
      quotaLatches: [],
      usageSnapshot: makeSnapshot(mon1600 + 30 * 60_000, mon1600 + 30 * 60_000 - 5_000, 10),
      hasQuotaRules: true,
      manualPaused: false,
      overrides: [override],
      now: mon1600 + 30 * 60_000,
    });
    assert.equal(afterExpiry.shouldStop, true);
    assert.equal(afterExpiry.waivedStopReasons.length, 0);
  });
});
