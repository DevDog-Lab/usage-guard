import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createDefaultHealthMonitorState,
  evaluatePostResetHealthChecks,
  getNextResetHealthCheckAt,
  getScheduledResetChecks,
  hasDueResetHealthCheck,
  RESET_CHECK_DELAY_MS,
} from '../src/core/health-monitor.ts';
import { createDefaultPersistedState, hydratePersistedState } from '../src/core/store.ts';
import type { FreshnessAssessment, UsageSnapshot } from '../src/core/types.ts';

function makeSnapshot(
  provider: string,
  quotaKey: string,
  usedPercent: number,
  resetsAt: number | null,
  now: number,
  status: UsageSnapshot['status'] = 'ok',
): UsageSnapshot {
  return {
    provider,
    source: 'test',
    status,
    readAt: now,
    sourceUpdatedAt: now - 10_000,
    serverTimestampAvailable: true,
    accountFingerprint: 'default',
    windows: [
      {
        quotaKey,
        windowKind: 'session',
        windowMinutes: 300,
        usedPercent,
        resetsAt,
        estimatedOnly: false,
      },
    ],
  };
}

const FRESH: FreshnessAssessment = {
  state: 'fresh',
  dataAgeMs: 10_000,
  allowAutoResume: true,
  triggerStaleSafetyStop: false,
  reason: 'within_fresh_threshold',
};

const STALE: FreshnessAssessment = {
  state: 'stale',
  dataAgeMs: 1_200_000,
  allowAutoResume: false,
  triggerStaleSafetyStop: false,
  reason: 'exceeded_stale_threshold',
};

test('registers 5h resetsAt targets and fires silent OK check at resetsAt + 1m', () => {
  const t0 = 1_700_000_000_000;
  const resetAt = t0 + 3_600_000;

  // Step 1: discover upcoming reset target
  const r1 = evaluatePostResetHealthChecks({
    prevState: createDefaultHealthMonitorState(),
    snapshots: [makeSnapshot('zai-glm', 'zai-glm:default:session', 42, resetAt, t0)],
    freshnessByProvider: new Map([['zai-glm', FRESH]]),
    trackedWorkers: [],
    storageHealthy: true,
    effectiveError: null,
    configEnabled: true,
    dryRun: false,
    now: t0,
  });

  assert.equal(r1.events.length, 0);
  assert.equal(hasDueResetHealthCheck(r1.nextState, resetAt + 30_000), false);
  assert.equal(hasDueResetHealthCheck(r1.nextState, resetAt + RESET_CHECK_DELAY_MS), true);
  assert.equal(getNextResetHealthCheckAt(r1.nextState, t0), resetAt + RESET_CHECK_DELAY_MS);

  // Step 2: 1 minute after reset -> healthy check fires silently (shouldNotify: false) and registers next window
  const tAfter = resetAt + RESET_CHECK_DELAY_MS;
  const nextResetAt = tAfter + 5 * 3_600_000;
  const r2 = evaluatePostResetHealthChecks({
    prevState: r1.nextState,
    snapshots: [makeSnapshot('zai-glm', 'zai-glm:default:session', 1, nextResetAt, tAfter)],
    freshnessByProvider: new Map([['zai-glm', FRESH]]),
    trackedWorkers: [],
    storageHealthy: true,
    effectiveError: null,
    configEnabled: true,
    dryRun: false,
    now: tAfter,
  });

  assert.equal(r2.events.length, 1);
  assert.equal(r2.events[0]?.severity, 'ok');
  assert.equal(r2.events[0]?.shouldNotify, false);
  assert.equal(r2.nextState.lastResetCheckAt, tAfter);
  assert.equal(r2.nextState.lastResetCheckStatus, 'ok');
  // Next window target is now scheduled
  assert.equal(getNextResetHealthCheckAt(r2.nextState, tAfter), nextResetAt + RESET_CHECK_DELAY_MS);

  // Step 3: immediate subsequent tick does not duplicate the event
  const r3 = evaluatePostResetHealthChecks({
    prevState: r2.nextState,
    snapshots: [makeSnapshot('zai-glm', 'zai-glm:default:session', 2, nextResetAt, tAfter + 15_000)],
    freshnessByProvider: new Map([['zai-glm', FRESH]]),
    trackedWorkers: [],
    storageHealthy: true,
    effectiveError: null,
    configEnabled: true,
    dryRun: false,
    now: tAfter + 15_000,
  });
  assert.equal(r3.events.length, 0);
});

test('notifies on post-reset anomaly (stale cache, storage failure, or failed resume)', () => {
  const t0 = 1_700_000_000_000;
  const resetAt = t0 + 60_000;

  const r1 = evaluatePostResetHealthChecks({
    prevState: createDefaultHealthMonitorState(),
    snapshots: [makeSnapshot('zai-glm', 'zai-glm:default:session', 85, resetAt, t0)],
    freshnessByProvider: new Map([['zai-glm', FRESH]]),
    trackedWorkers: [],
    storageHealthy: true,
    effectiveError: null,
    configEnabled: true,
    dryRun: false,
    now: t0,
  });

  const tAfter = resetAt + RESET_CHECK_DELAY_MS;
  const r2 = evaluatePostResetHealthChecks({
    prevState: r1.nextState,
    snapshots: [makeSnapshot('zai-glm', 'zai-glm:default:session', 85, resetAt, tAfter)],
    freshnessByProvider: new Map([['zai-glm', STALE]]),
    trackedWorkers: [
      {
        dispatchId: 'ctx_stuck',
        provider: 'zai-glm',
        stopConfirmedAt: t0,
        replacementDispatchId: null,
        resumeUncertain: true,
        resumeError: 'coordinator_not_bound',
      },
    ],
    storageHealthy: false,
    effectiveError: 'storage_read_failed',
    configEnabled: true,
    dryRun: true,
    now: tAfter,
  });

  assert.equal(r2.events.length, 1);
  assert.equal(r2.events[0]?.severity, 'error');
  assert.equal(r2.events[0]?.shouldNotify, true);
  assert.ok(r2.events[0]?.reasonCodes.includes('storage_unhealthy'));
  assert.ok(r2.events[0]?.reasonCodes.includes('worker_error'));
  assert.ok(r2.events[0]?.reasonCodes.includes('resume_failed_or_uncertain'));
  assert.ok(r2.events[0]?.reasonCodes.includes('freshness_stale'));
});

test('hydratePersistedState safely restores healthMonitor and defaults when absent', () => {
  const legacyRaw = { ...createDefaultPersistedState() } as Record<string, unknown>;
  delete legacyRaw['healthMonitor'];
  const hydratedLegacy = hydratePersistedState(legacyRaw);
  assert.deepEqual(hydratedLegacy.healthMonitor, createDefaultHealthMonitorState());

  const withMonitor = {
    ...createDefaultPersistedState(),
    healthMonitor: {
      resetTargets: {
        'zai-glm:default:session': {
          quotaKey: 'zai-glm:default:session',
          provider: 'zai-glm',
          resetsAt: 1_700_005_000_000,
          peakUsedPercent: 100,
          checkedAt: null,
        },
      },
      lastResetCheckAt: 1_700_000_000_000,
      lastResetCheckStatus: 'ok' as const,
      lastResetCheckSummary: 'Post-reset check OK',
    },
  };
  const hydrated = hydratePersistedState(withMonitor);
  assert.equal(hydrated.healthMonitor?.lastResetCheckStatus, 'ok');
  assert.equal(
    hydrated.healthMonitor?.resetTargets['zai-glm:default:session']?.resetsAt,
    1_700_005_000_000,
  );
  assert.equal(
    hydrated.healthMonitor?.resetTargets['zai-glm:default:session']?.peakUsedPercent,
    100,
  );
});

test('emits coordinator wake requests after reset when peak hit >= threshold and untracked idle workers exist', () => {
  const t0 = 1_700_000_000_000;
  const resetAt = t0 + 300_000;
  const thresholds = new Map([['zai-glm:default:session', 85]]);

  // Window reaches 100%
  const r1 = evaluatePostResetHealthChecks({
    prevState: createDefaultHealthMonitorState(),
    snapshots: [makeSnapshot('zai-glm', 'zai-glm:default:session', 100, resetAt, t0)],
    freshnessByProvider: new Map([['zai-glm', FRESH]]),
    trackedWorkers: [],
    thresholdByQuotaKey: thresholds,
    storageHealthy: true,
    effectiveError: null,
    configEnabled: true,
    dryRun: false,
    now: t0,
  });

  // Reset + 1m: 2 untracked idle zai-glm workers in run_A, 1 codex worker in run_B
  const tAfter = resetAt + RESET_CHECK_DELAY_MS;
  const r2 = evaluatePostResetHealthChecks({
    prevState: r1.nextState,
    snapshots: [makeSnapshot('zai-glm', 'zai-glm:default:session', 1, tAfter + 18_000_000, tAfter)],
    freshnessByProvider: new Map([['zai-glm', FRESH]]),
    trackedWorkers: [],
    untrackedIdleWorkers: [
      { dispatchId: 'ctx_1', runId: 'run_A', worktreeId: 'wt_1', taskId: 't1', provider: 'zai-glm' },
      { dispatchId: 'ctx_2', runId: 'run_A', worktreeId: 'wt_1', taskId: 't2', provider: 'zai-glm' },
      { dispatchId: 'ctx_3', runId: 'run_B', worktreeId: 'wt_2', taskId: 't3', provider: 'codex' },
    ],
    thresholdByQuotaKey: thresholds,
    storageHealthy: true,
    effectiveError: null,
    configEnabled: true,
    dryRun: false,
    now: tAfter,
  });

  assert.equal(r2.coordinatorWakeRequests.length, 1);
  assert.equal(r2.coordinatorWakeRequests[0]?.runId, 'run_A');
  assert.deepEqual(r2.coordinatorWakeRequests[0]?.dispatchIds, ['ctx_1', 'ctx_2']);
  assert.equal(r2.coordinatorWakeRequests[0]?.peakUsedPercent, 100);
});

test('does not wake coordinators after reset when peak stayed below threshold', () => {
  const t0 = 1_700_000_000_000;
  const resetAt = t0 + 300_000;
  const thresholds = new Map([['zai-glm:default:session', 85]]);

  const r1 = evaluatePostResetHealthChecks({
    prevState: createDefaultHealthMonitorState(),
    snapshots: [makeSnapshot('zai-glm', 'zai-glm:default:session', 30, resetAt, t0)],
    freshnessByProvider: new Map([['zai-glm', FRESH]]),
    trackedWorkers: [],
    thresholdByQuotaKey: thresholds,
    storageHealthy: true,
    effectiveError: null,
    configEnabled: true,
    dryRun: false,
    now: t0,
  });

  const tAfter = resetAt + RESET_CHECK_DELAY_MS;
  const r2 = evaluatePostResetHealthChecks({
    prevState: r1.nextState,
    snapshots: [makeSnapshot('zai-glm', 'zai-glm:default:session', 0, tAfter + 18_000_000, tAfter)],
    freshnessByProvider: new Map([['zai-glm', FRESH]]),
    trackedWorkers: [],
    untrackedIdleWorkers: [
      { dispatchId: 'ctx_1', runId: 'run_A', worktreeId: 'wt_1', taskId: 't1', provider: 'zai-glm' },
    ],
    thresholdByQuotaKey: thresholds,
    storageHealthy: true,
    effectiveError: null,
    configEnabled: true,
    dryRun: false,
    now: tAfter,
  });

  assert.equal(r2.coordinatorWakeRequests.length, 0);
});

test('getScheduledResetChecks returns all configured providers including unused null resetsAt', () => {
  const t0 = 1_700_000_000_000;
  const rows = getScheduledResetChecks({
    monitorState: {
      resetTargets: {
        'zai-glm:default:session': {
          quotaKey: 'zai-glm:default:session',
          provider: 'zai-glm',
          resetsAt: t0 + 7_200_000,
          peakUsedPercent: 40,
          checkedAt: null,
        },
        'antigravity:default:gemini-5h': {
          quotaKey: 'antigravity:default:gemini-5h',
          provider: 'antigravity',
          resetsAt: t0 + 1_800_000,
          peakUsedPercent: 10,
          checkedAt: null,
        },
      },
      lastResetCheckAt: null,
      lastResetCheckStatus: null,
      lastResetCheckSummary: null,
    },
    snapshots: [makeSnapshot('codex', 'codex:default:session', 0, null, t0)],
    enabledQuotaKeys: [
      'codex:default:session',
      'antigravity:default:gemini-5h',
      'antigravity:default:3p-weekly',
      'zai-glm:default:session',
    ],
    now: t0,
  });

  assert.equal(rows.length, 4);
  assert.equal(rows[0]?.provider, 'antigravity');
  assert.equal(rows[0]?.windowKind, 'session');
  assert.equal(rows[0]?.nextCheckAt, t0 + 1_800_000 + RESET_CHECK_DELAY_MS);
  assert.equal(rows[1]?.provider, 'zai-glm');
  assert.equal(rows[1]?.windowKind, 'session');
  assert.equal(rows[1]?.nextCheckAt, t0 + 7_200_000 + RESET_CHECK_DELAY_MS);
  const weekly = rows.find((r) => r.quotaKey === 'antigravity:default:3p-weekly');
  assert.equal(weekly?.windowKind, 'weekly');
  const codex = rows.find((r) => r.quotaKey === 'codex:default:session');
  assert.equal(codex?.windowKind, 'session');
  assert.equal(codex?.nextCheckAt, null);
});
