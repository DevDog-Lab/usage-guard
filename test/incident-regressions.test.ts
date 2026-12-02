import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { checkLegacySkillConflict } from '../src/adapters/execution/legacy-conflict.ts';
import {
  OrchestrationExecutionAdapter,
  OrchestrationMutationError,
  type OrchestrationCliBridge,
  type OrchestrationWorkerSnapshot,
  type RunAuthorityInfo,
  type TrackedOrchestrationWorker,
} from '../src/adapters/execution/orchestration.ts';
import { evaluateFreshness } from '../src/core/freshness.ts';
import { evaluateTargetPolicy } from '../src/core/policy.ts';
import { evaluateQuotaLatch } from '../src/core/quota-latch.ts';
import type {
  PolicyEvaluation,
  QuotaRule,
  QuotaWindowReading,
  ScheduleRule,
  SessionIdentity,
  UsageSnapshot,
} from '../src/core/types.ts';

const rule5h: QuotaRule = {
  id: 'glm-5h',
  enabled: true,
  quotaKey: 'zai-glm:default:session',
  stopThresholdPercent: 90,
};

const ruleWeekly: QuotaRule = {
  id: 'glm-weekly',
  enabled: true,
  quotaKey: 'zai-glm:default:weekly',
  stopThresholdPercent: 90,
};

const verifiedGlm: SessionIdentity = {
  harness: 'claude',
  surface: 'chat',
  provider: 'zai-glm',
  accountFingerprint: 'default',
  model: 'glm-5.4',
  confidence: 'verified',
};

function makeSnap(
  now: number,
  sourceUpdatedAt: number | null,
  used5h: number,
  resets5h: number,
  usedWeekly = 10,
  status: UsageSnapshot['status'] = 'ok',
): UsageSnapshot {
  const w5h: QuotaWindowReading = {
    quotaKey: 'zai-glm:default:session',
    windowKind: 'session',
    windowMinutes: 300,
    usedPercent: used5h,
    resetsAt: resets5h,
    estimatedOnly: false,
  };
  const wWeekly: QuotaWindowReading = {
    quotaKey: 'zai-glm:default:weekly',
    windowKind: 'weekly',
    windowMinutes: 10080,
    usedPercent: usedWeekly,
    resetsAt: now + 86_400_000,
    estimatedOnly: false,
  };
  return {
    provider: 'zai-glm',
    source: 'orca-cli',
    status,
    readAt: now,
    sourceUpdatedAt,
    serverTimestampAvailable: true,
    resetDetectionCapability: 'reset_timestamp_advance',
    accountFingerprint: 'default',
    windows: [w5h, wWeekly],
  };
}

function makeTracked(overrides: Partial<TrackedOrchestrationWorker> = {}): TrackedOrchestrationWorker {
  return {
    dispatchId: 'ctx_stopped_1',
    runId: 'run_1',
    taskId: 'task_1',
    worktreeId: 'repo::/wt/app',
    agent: 'claude',
    model: 'glm-5.4',
    effort: 'max',
    stopStartedAt: 1000,
    stopConfirmedAt: 1000,
    stopRequestId: null,
    stopError: null,
    attempts: 0,
    lastAttemptAt: null,
    retryFromDispatchId: null,
    replacementDispatchId: null,
    resumeRequestId: null,
    resumeError: null,
    resumeUncertain: false,
    resumeFailed: false,
    ...overrides,
  };
}

function makeStoppedWorker(overrides: Partial<OrchestrationWorkerSnapshot> = {}): OrchestrationWorkerSnapshot {
  return {
    dispatchId: 'ctx_stopped_1',
    runId: 'run_1',
    taskId: 'task_1',
    worktreeId: 'repo::/wt/app',
    agent: 'claude',
    model: 'glm-5.4',
    activity: 'unknown',
    outcome: 'stopped',
    liveness: 'exited',
    hostKind: 'local',
    role: 'worker',
    owned: false,
    ...overrides,
  };
}

const clearPolicy: PolicyEvaluation = {
  activeStopReasons: [],
  waivedStopReasons: [],
  shouldStop: false,
  eligibleForAutoResume: true,
  resumeBlockers: [],
};

describe('2026-12-02 Incident Regression Suite (All 17 Cases)', () => {
  const tLatch = Date.parse('2026-12-02T19:40:00+09:00');
  const oldReset = Date.parse('2026-12-02T19:42:57+09:00');
  const newReset = Date.parse('2026-12-03T00:44:26+09:00');

  function latchAt100() {
    const snap = makeSnap(tLatch, tLatch - 10_000, 100, oldReset);
    return evaluateQuotaLatch(undefined, rule5h, snap.windows[0], evaluateFreshness(snap, tLatch), tLatch, {
      provider: snap.provider,
      accountFingerprint: snap.accountFingerprint,
      sourceUpdatedAt: snap.sourceUpdatedAt,
      resetDetectionCapability: 'reset_timestamp_advance',
    });
  }

  it('Case 1 & 2: old window 100% -> new window first observed at 1% or 4% releases latch', () => {
    const latched = latchAt100();
    assert.equal(latched.latched, true);

    const t1 = Date.parse('2026-12-02T19:46:54+09:00');
    const snap1 = makeSnap(t1, t1 - 5_000, 1, newReset);
    const rel1 = evaluateQuotaLatch(latched, rule5h, snap1.windows[0], evaluateFreshness(snap1, t1), t1, {
      provider: snap1.provider,
      accountFingerprint: snap1.accountFingerprint,
      sourceUpdatedAt: snap1.sourceUpdatedAt,
      resetDetectionCapability: 'reset_timestamp_advance',
    });
    assert.equal(rel1.latched, false);
    assert.equal(rel1.lastReleaseReason, 'verified_new_quota_window');

    const t4 = Date.parse('2026-12-02T20:00:38+09:00');
    const snap4 = makeSnap(t4, t4 - 5_000, 4, newReset);
    const rel4 = evaluateQuotaLatch(latched, rule5h, snap4.windows[0], evaluateFreshness(snap4, t4), t4, {
      provider: snap4.provider,
      accountFingerprint: snap4.accountFingerprint,
      sourceUpdatedAt: snap4.sourceUpdatedAt,
      resetDetectionCapability: 'reset_timestamp_advance',
    });
    assert.equal(rel4.latched, false);
  });

  it('Case 3: observing 0% in the SAME window without rollover does NOT release', () => {
    const latched = latchAt100();
    const tSame = Date.parse('2026-12-02T19:41:30+09:00');
    const snapSameZero = makeSnap(tSame, tSame - 2_000, 0, oldReset);
    const still = evaluateQuotaLatch(
      latched,
      rule5h,
      snapSameZero.windows[0],
      evaluateFreshness(snapSameZero, tSame),
      tSame,
      {
        provider: snapSameZero.provider,
        accountFingerprint: snapSameZero.accountFingerprint,
        sourceUpdatedAt: snapSameZero.sourceUpdatedAt,
        resetDetectionCapability: 'reset_timestamp_advance',
      },
    );
    assert.equal(still.latched, true);
  });

  it('Case 4: passing old expectedResetsAt alone without new window does NOT release', () => {
    const latched = latchAt100();
    const tPast = Date.parse('2026-12-02T19:44:15+09:00'); // After 19:42:57, but resetsAt still 19:42:57!
    const snapStillOld = makeSnap(tPast, tPast - 5_000, 10, oldReset);
    const still = evaluateQuotaLatch(
      latched,
      rule5h,
      snapStillOld.windows[0],
      evaluateFreshness(snapStillOld, tPast),
      tPast,
      {
        provider: snapStillOld.provider,
        accountFingerprint: snapStillOld.accountFingerprint,
        sourceUpdatedAt: snapStillOld.sourceUpdatedAt,
        resetDetectionCapability: 'reset_timestamp_advance',
      },
    );
    assert.equal(still.latched, true);
  });

  it('Case 5: new window already >= stopThresholdPercent (90%) stays latched on new window', () => {
    const latched = latchAt100();
    const tNewHigh = Date.parse('2026-12-02T19:50:00+09:00');
    const snapHigh = makeSnap(tNewHigh, tNewHigh - 5_000, 92, newReset);
    const still = evaluateQuotaLatch(
      latched,
      rule5h,
      snapHigh.windows[0],
      evaluateFreshness(snapHigh, tNewHigh),
      tNewHigh,
      {
        provider: snapHigh.provider,
        accountFingerprint: snapHigh.accountFingerprint,
        sourceUpdatedAt: snapHigh.sourceUpdatedAt,
        resetDetectionCapability: 'reset_timestamp_advance',
      },
    );
    assert.equal(still.latched, true);
    assert.equal(still.expectedResetsAt, newReset);
  });

  it('Case 6 & 7: stale cache or fetch error does NOT release', () => {
    const latched = latchAt100();
    const tNew = Date.parse('2026-12-02T19:50:00+09:00');
    const staleSnap = makeSnap(tNew, tNew - 20 * 60_000, 1, newReset);
    const resStale = evaluateQuotaLatch(
      latched,
      rule5h,
      staleSnap.windows[0],
      evaluateFreshness(staleSnap, tNew),
      tNew,
      { provider: 'zai-glm', accountFingerprint: 'default', sourceUpdatedAt: staleSnap.sourceUpdatedAt },
    );
    assert.equal(resStale.latched, true);

    const errSnap = makeSnap(tNew, tNew - 5_000, 1, newReset, 10, 'error');
    const resErr = evaluateQuotaLatch(
      latched,
      rule5h,
      errSnap.windows[0],
      evaluateFreshness(errSnap, tNew),
      tNew,
      { provider: 'zai-glm', accountFingerprint: 'default', sourceUpdatedAt: errSnap.sourceUpdatedAt },
    );
    assert.equal(resErr.latched, true);
  });

  it('Case 8 & 9: weekly latch or active schedule prevents resume even after 5h window resets', () => {
    const tNew = Date.parse('2026-12-07T16:00:00+09:00'); // Monday 16:00 JST
    const snap = makeSnap(tNew, tNew - 5_000, 1, tNew + 5 * 3600_000, 95);
    const weeklyLatched = evaluateQuotaLatch(
      undefined,
      ruleWeekly,
      snap.windows[1],
      evaluateFreshness(snap, tNew),
      tNew,
      { provider: 'zai-glm', accountFingerprint: 'default', sourceUpdatedAt: snap.sourceUpdatedAt },
    );
    const sched: ScheduleRule = {
      id: 'peak',
      name: 'Weekday 15-19',
      enabled: true,
      targetProviders: ['zai-glm'],
      timezone: 'Asia/Tokyo',
      weekdays: [1, 2, 3, 4, 5],
      startTime: '15:00',
      endTime: '19:00',
    };

    const pWeekly = evaluateTargetPolicy({
      sessionKey: 's1',
      identity: verifiedGlm,
      scheduleRules: [],
      quotaLatches: [weeklyLatched],
      usageSnapshot: snap,
      hasQuotaRules: true,
      manualPaused: false,
      overrides: [],
      now: tNew,
    });
    assert.equal(pWeekly.eligibleForAutoResume, false);

    const pSched = evaluateTargetPolicy({
      sessionKey: 's1',
      identity: verifiedGlm,
      scheduleRules: [sched],
      quotaLatches: [],
      usageSnapshot: snap,
      hasQuotaRules: true,
      manualPaused: false,
      overrides: [],
      now: tNew,
    });
    assert.equal(pSched.eligibleForAutoResume, false);
  });

  it('Case 10 & 11: completed Task is dropped (not resumed); same Task already in_progress is not duplicated', async () => {
    let startCalls = 0;
    const bridge: OrchestrationCliBridge = {
      async listWorkers() {
        return [];
      },
      async getWorkerLaunchEffort() {
        return null;
      },
      async getTaskStatus() {
        return 'completed';
      },
      async stopWorker() {
        return { state: 'stopped', processAction: 'closed_agent_terminal' };
      },
      async startWorkerRetry() {
        startCalls++;
        return { dispatchId: 'ctx_new' };
      },
    };
    const adapter = new OrchestrationExecutionAdapter(bridge, { dryRun: false, autoResume: true });
    const resCompleted = await adapter.reconcileTick({
      workers: [makeStoppedWorker()],
      tracked: new Map([['ctx_stopped_1', makeTracked()]]),
      policyForWorker: () => clearPolicy,
      policyForTracked: () => clearPolicy,
      legacySkillActive: false,
    });
    assert.equal(startCalls, 0);
    assert.equal(resCompleted.events[0]?.kind, 'task_already_finished');
    assert.equal(resCompleted.nextTracked.size, 0);

    // Case 11: another dispatch running same task
    const resDup = await adapter.reconcileTick({
      workers: [
        makeStoppedWorker(),
        makeStoppedWorker({ dispatchId: 'ctx_other', outcome: 'in_progress', liveness: 'live' }),
      ],
      tracked: new Map([['ctx_stopped_1', makeTracked()]]),
      policyForWorker: () => clearPolicy,
      policyForTracked: () => clearPolicy,
      legacySkillActive: false,
    });
    assert.equal(startCalls, 0);
    assert.equal(resDup.events[0]?.kind, 'superseded');
  });

  it('Case 12 & 13: missing authority holds resume; existing coordinator is NEVER usurped', async () => {
    let startCalls = 0;
    let authResponse: RunAuthorityInfo = { status: 'active', coordinatorHandle: null };
    const bridge: OrchestrationCliBridge = {
      async listWorkers() {
        return [];
      },
      async getWorkerLaunchEffort() {
        return null;
      },
      async getTaskStatus() {
        return 'in_progress';
      },
      async getRunAuthority() {
        return authResponse;
      },
      async stopWorker() {
        return { state: 'stopped', processAction: 'closed_agent_terminal' };
      },
      async startWorkerRetry() {
        startCalls++;
        return { dispatchId: 'ctx_new' };
      },
    };

    const adapter = new OrchestrationExecutionAdapter(bridge, { dryRun: false, autoResume: true });

    // Case 12: vacant Run with no authorized Usage Guard caller handle -> held
    const rVacant = await adapter.reconcileTick({
      workers: [makeStoppedWorker()],
      tracked: new Map([['ctx_stopped_1', makeTracked()]]),
      policyForWorker: () => clearPolicy,
      policyForTracked: () => clearPolicy,
      legacySkillActive: false,
    });
    assert.equal(startCalls, 0);
    assert.equal(rVacant.events[0]?.kind, 'resume_held');
    assert.equal(rVacant.nextTracked.get('ctx_stopped_1')?.holdReason, 'authority_missing_vacant_run');

    // Case 13: existing coordinator owns Run -> held without takeover
    authResponse = { status: 'active', coordinatorHandle: 'chat_existing_coord' };
    const rCoord = await adapter.reconcileTick({
      workers: [makeStoppedWorker()],
      tracked: new Map([['ctx_stopped_1', makeTracked()]]),
      policyForWorker: () => clearPolicy,
      policyForTracked: () => clearPolicy,
      legacySkillActive: false,
    });
    assert.equal(startCalls, 0);
    assert.equal(rCoord.events[0]?.kind, 'resume_held');
    assert.equal(rCoord.nextTracked.get('ctx_stopped_1')?.holdReason, 'authority_coordinator_present');
  });

  it('Case 14: legacy skill in --resume-only mode still blocks resume conflict', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'usage-guard-resume-only-'));
    try {
      const statePath = join(dir, 'state.json');
      const plistPath = join(dir, 'host.plist');
      const now = new Date(2026, 11, 2, 20, 15, 0).getTime();
      writeFileSync(statePath, JSON.stringify({ heartbeat: '2026-12-02 20:14:50' }));
      writeFileSync(plistPath, '<plist><string>host-run</string><string>--resume-only</string></plist>');

      const check = await checkLegacySkillConflict({ statePath, plistPath, now, checkLaunchAgent: false });
      assert.equal(check.active, true);
      assert.equal(check.legacyStopActive, false);
      assert.equal(check.legacyResumeActive, true);
      assert.ok(check.reason.endsWith(':resume_only'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Case 15, 16 & 17: uncertain resume prevents duplicates; Orca outage holds safely & reconciles on reconnect', async () => {
    let orcaDown = true;
    let startCalls = 0;
    const bridge: OrchestrationCliBridge = {
      async listWorkers() {
        return [];
      },
      async getWorkerLaunchEffort() {
        return null;
      },
      async getTaskStatus() {
        if (orcaDown) throw new Error('runtime_unavailable');
        return 'in_progress';
      },
      async getRunAuthority() {
        if (orcaDown) throw new Error('runtime_unavailable');
        return { status: 'active', coordinatorHandle: 'term_guard_approved' };
      },
      async stopWorker() {
        return { state: 'stopped', processAction: 'closed_agent_terminal' };
      },
      async startWorkerRetry() {
        startCalls++;
        if (startCalls === 1) {
          throw new OrchestrationMutationError('timeout', null, true);
        }
        return { dispatchId: 'ctx_reconnected' };
      },
    };

    const adapter = new OrchestrationExecutionAdapter(bridge, {
      dryRun: false,
      autoResume: true,
      authorizedCallerForRun: () => 'term_guard_approved',
    });

    // Case 16: Orca unreachable -> safely held, tracked record preserved
    const rDown = await adapter.reconcileTick({
      workers: [makeStoppedWorker()],
      tracked: new Map([['ctx_stopped_1', makeTracked()]]),
      policyForWorker: () => clearPolicy,
      policyForTracked: () => clearPolicy,
      legacySkillActive: false,
    });
    assert.equal(startCalls, 0);
    assert.equal(rDown.events[0]?.kind, 'resume_held');
    assert.ok(rDown.nextTracked.get('ctx_stopped_1')?.holdReason?.startsWith('orca_unreachable'));

    // Case 17 + Case 15: Orca reconnects -> attempts resume, times out without requestId -> fenced resumeUncertain=true
    orcaDown = false;
    const rReconnect = await adapter.reconcileTick({
      workers: [makeStoppedWorker()],
      tracked: rDown.nextTracked,
      policyForWorker: () => clearPolicy,
      policyForTracked: () => clearPolicy,
      legacySkillActive: false,
    });
    assert.equal(startCalls, 1);
    assert.equal(rReconnect.events[0]?.kind, 'resume_uncertain');
    assert.equal(rReconnect.nextTracked.get('ctx_stopped_1')?.resumeUncertain, true);

    // Subsequent tick MUST NOT duplicate-start
    await adapter.reconcileTick({
      workers: [makeStoppedWorker()],
      tracked: rReconnect.nextTracked,
      policyForWorker: () => clearPolicy,
      policyForTracked: () => clearPolicy,
      legacySkillActive: false,
    });
    assert.equal(startCalls, 1);
  });
});
