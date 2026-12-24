import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  OrchestrationExecutionAdapter,
  type OrchestrationCliBridge,
  type OrchestrationWorkerSnapshot,
} from '../src/adapters/execution/orchestration.ts';
import { buildWorkerStartRetryArgs } from '../src/adapters/execution/orchestration-cli.ts';
import { parseAgyUsageJsonPayload } from '../src/adapters/usage/antigravity.ts';
import {
  parseCodexDirectUsage,
  parseZaiDirectUsage,
} from '../src/adapters/usage/direct-providers.ts';
import { resolveLaunchIdentity } from '../src/core/identity.ts';
import { evaluateQuotaLatch } from '../src/core/quota-latch.ts';
import { validateScheduleRule } from '../src/core/schedule.ts';
import type { FreshnessAssessment, PolicyEvaluation, QuotaRule } from '../src/core/types.ts';
import { evaluateFreshness } from '../src/core/freshness.ts';
import { createDefaultPersistedState, PersistentGuardStore } from '../src/core/store.ts';
import { resolveStatusBarStateKind } from '../src/ui/status-bar.ts';
import { inferOrchestrationWorkerIdentity } from '../src/worker.ts';

const stopPolicy: PolicyEvaluation = {
  activeStopReasons: [{ kind: 'quota', code: 'quota:codex:default:session', detail: '90%' }],
  waivedStopReasons: [],
  shouldStop: true,
  eligibleForAutoResume: false,
  resumeBlockers: [],
};

const clearPolicy: PolicyEvaluation = {
  activeStopReasons: [],
  waivedStopReasons: [],
  shouldStop: false,
  eligibleForAutoResume: true,
  resumeBlockers: [],
};

describe('Codex Independent Review Regression Tests', () => {
  it('Finding #1: omits rejected --setup flag on existing worktree worker-start --retry-of', () => {
    const args = buildWorkerStartRetryArgs({
      runId: 'run_1',
      taskId: 'task_1',
      retryOfDispatchId: 'ctx_old',
      worktreeId: 'repo::/wt/app',
      agent: 'claude',
      model: 'glm-5.4',
      effort: 'max',
      retryRequestId: 'req_1',
    });
    assert.equal(args.includes('--setup'), false);
    assert.ok(args.includes('--worktree'));
    assert.ok(args.includes('id:repo::/wt/app'));
    assert.ok(args.includes('--retry-of'));
    assert.ok(args.includes('--retry-request'));
  });

  it('Finding #2: blocks recursive stop when parent worker has a live helper outside stop policy', async () => {
    let stopCalled = false;
    const bridge: OrchestrationCliBridge = {
      async listWorkers() {
        return [];
      },
      async getWorkerLaunchEffort() {
        return null;
      },
      async stopWorker() {
        stopCalled = true;
        return { state: 'stopped', processAction: 'closed_agent_terminal' };
      },
      async startWorkerRetry() {
        return { dispatchId: 'ctx_new' };
      },
    };

    const parent: OrchestrationWorkerSnapshot = {
      dispatchId: 'ctx_parent_codex',
      runId: 'run_1',
      taskId: 'task_p',
      worktreeId: 'repo::/wt',
      agent: 'codex',
      model: 'gpt-6.2',
      activity: 'working',
      outcome: 'in_progress',
      liveness: 'live',
      hostKind: 'local',
      role: 'worker',
      owned: true,
    };
    const helper: OrchestrationWorkerSnapshot = {
      ...parent,
      dispatchId: 'ctx_helper_claude',
      taskId: 'task_h',
      parentDispatchId: 'ctx_parent_codex',
      agent: 'claude',
      model: 'claude-sonnet',
    };

    const adapter = new OrchestrationExecutionAdapter(bridge, { dryRun: false, autoResume: false });
    const res = await adapter.reconcileTick({
      workers: [parent, helper],
      tracked: new Map(),
      policyForWorker: (w) => (w.agent === 'codex' ? stopPolicy : clearPolicy),
      policyForTracked: () => stopPolicy,
      legacySkillActive: false,
    });

    assert.equal(stopCalled, false);
    assert.equal(res.events[0]?.kind, 'cascade_blocked');
  });

  it('Finding #3: enforces hostname suffix boundaries in resolveLaunchIdentity', () => {
    const spoofBigmodel = resolveLaunchIdentity({
      agent: 'claude',
      command: 'claude',
      env: { ANTHROPIC_BASE_URL: 'https://notbigmodel.cn/api' },
    });
    assert.notEqual(spoofBigmodel.provider, 'zai-glm');

    const spoofAnthropic = resolveLaunchIdentity({
      agent: 'claude',
      command: 'claude',
      env: { ANTHROPIC_BASE_URL: 'https://evil-anthropic.com/v1' },
    });
    assert.notEqual(spoofAnthropic.provider, 'anthropic');
  });

  it('Finding #4 & #5: persists before/after mutation and marks malformed start receipt as resumeUncertain', async () => {
    let journalCalls = 0;
    const bridge: OrchestrationCliBridge = {
      async listWorkers() {
        return [];
      },
      async getWorkerLaunchEffort() {
        return 'high';
      },
      async stopWorker() {
        return { state: 'stopped', processAction: 'closed_agent_terminal' };
      },
      async startWorkerRetry() {
        // Malformed post-send receipt (missing ctx_ prefix) -> MUST fence resumeUncertain=true
        return { dispatchId: 'unexpected_shape' };
      },
    };

    const adapter = new OrchestrationExecutionAdapter(bridge, { dryRun: false, autoResume: true });
    const worker: OrchestrationWorkerSnapshot = {
      dispatchId: 'ctx_w1',
      runId: 'run_1',
      taskId: 'task_1',
      worktreeId: 'repo::/wt',
      agent: 'codex',
      model: 'gpt-6.2',
      activity: 'working',
      outcome: 'in_progress',
      liveness: 'live',
      hostKind: 'local',
      role: 'worker',
      owned: true,
    };

    const t1 = await adapter.reconcileTick({
      workers: [worker],
      tracked: new Map(),
      policyForWorker: () => stopPolicy,
      policyForTracked: () => stopPolicy,
      legacySkillActive: false,
      onStateChange: async () => {
        journalCalls += 1;
      },
    });
    assert.equal(journalCalls, 2); // Before stop + after stop

    const t2 = await adapter.reconcileTick({
      workers: [{ ...worker, outcome: 'stopped', liveness: 'exited' }],
      tracked: t1.nextTracked,
      policyForWorker: () => clearPolicy,
      policyForTracked: () => clearPolicy,
      legacySkillActive: false,
    });
    assert.equal(t2.events[0]?.kind, 'resume_uncertain');
    assert.equal(t2.nextTracked.get('ctx_w1')?.resumeUncertain, true);
  });

  it('Finding #6: Antigravity tiny nonzero usage never rounds down to 0%', () => {
    const snap = parseAgyUsageJsonPayload(
      {
        status: 'SUCCESS',
        command: {
          data: {
            groups: [
              {
                buckets: [
                  { id: 'gemini-5h', remaining_fraction: 0.9999, reset_time: '2026-12-03T00:00:00Z' },
                  { id: '3p-5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
                ],
              },
            ],
          },
        },
      },
      1_800_000_000_000,
    );
    const g5h = snap.windows.find((w) => w.quotaKey.endsWith(':gemini-5h'))!;
    const p5h = snap.windows.find((w) => w.quotaKey.endsWith(':3p-5h'))!;
    assert.ok(g5h.usedPercent !== null && g5h.usedPercent > 0);
    assert.equal(p5h.usedPercent, 0);
    assert.equal(snap.serverTimestampAvailable, false);
  });

  it('Finding #13 & #15: dryRun status never shows stopped, and impossible dates like 2026-02-31 are rejected', () => {
    assert.equal(
      resolveStatusBarStateKind({
        dryRun: true,
        legacySkillActive: false,
        hasStaleCache: false,
        activeStopCodes: ['quota:codex:default:session'],
      }),
      'dry_run',
    );

    const invalidDate = validateScheduleRule({
      id: 'bad-feb',
      name: 'Feb 31',
      enabled: true,
      timezone: 'Asia/Tokyo',
      specificDates: ['2026-02-31'],
      allDay: true,
    });
    assert.equal(invalidDate.valid, false);
  });

  it('Round 2 Findings: preserves latch provenance against cross-account/stale high readings and scopes null-reset release', async () => {
    const { evaluateQuotaLatch } = await import('../src/core/quota-latch.ts');
    const { evaluateFreshness } = await import('../src/core/freshness.ts');
    const t0 = 1_800_000_000_000;
    const oldReset = t0 + 3_600_000;
    const rule = { id: 'r1', enabled: true, quotaKey: 'codex:acc1:session', stopThresholdPercent: 90 };
    const snap = {
      provider: 'codex',
      source: 'orca-cli',
      status: 'ok' as const,
      readAt: t0,
      sourceUpdatedAt: t0 - 1_000,
      serverTimestampAvailable: true,
      resetDetectionCapability: 'reset_timestamp_advance' as const,
      accountFingerprint: 'acc1',
      windows: [{ quotaKey: 'codex:acc1:session', windowKind: 'session' as const, windowMinutes: 300, usedPercent: 95, resetsAt: oldReset, estimatedOnly: false }],
    };
    const latched = evaluateQuotaLatch(undefined, rule, snap.windows[0], evaluateFreshness(snap, t0), t0, {
      provider: 'codex',
      accountFingerprint: 'acc1',
      sourceUpdatedAt: snap.sourceUpdatedAt,
      resetDetectionCapability: 'reset_timestamp_advance',
    });

    // Cross-account high reading must NOT overwrite latched accountFingerprint or expectedResetsAt
    const t1 = t0 + 60_000;
    const cross = evaluateQuotaLatch(
      latched,
      rule,
      { ...snap.windows[0]!, resetsAt: oldReset + 9_999_000, usedPercent: 98 },
      evaluateFreshness({ ...snap, readAt: t1, sourceUpdatedAt: t1 - 1_000 }, t1),
      t1,
      { provider: 'codex', accountFingerprint: 'acc2', sourceUpdatedAt: t1 - 1_000 },
    );
    assert.equal(cross.accountFingerprint, 'acc1');
    assert.equal(cross.expectedResetsAt, oldReset);

    // Generic `reset_timestamp_advance` adapter must NOT release on `0% + resetsAt: null`
    const t2 = oldReset + 60_000;
    const nullResetGeneric = evaluateQuotaLatch(
      latched,
      rule,
      { ...snap.windows[0]!, usedPercent: 0, resetsAt: null },
      evaluateFreshness({ ...snap, readAt: t2, sourceUpdatedAt: t2 - 1_000 }, t2),
      t2,
      {
        provider: 'codex',
        accountFingerprint: 'acc1',
        sourceUpdatedAt: t2 - 1_000,
        resetDetectionCapability: 'reset_timestamp_advance',
      },
    );
    assert.equal(nullResetGeneric.latched, true);
  });

  it('Antigravity Audit & Transaction Scoping: requires explicit epoch-0 sentinel and scopes resume tokens by taskId/runId', async () => {
    const { evaluateQuotaLatch } = await import('../src/core/quota-latch.ts');
    const { evaluateFreshness } = await import('../src/core/freshness.ts');
    const { ControlTransactionRegistry } = await import('../src/core/transactions.ts');

    const t0 = 1_800_000_000_000;
    const oldReset = t0 + 3_600_000;
    const rule = { id: 'agy-5h', enabled: true, quotaKey: 'antigravity:default:gemini-5h', stopThresholdPercent: 90 };
    const snapLatched = parseAgyUsageJsonPayload(
      {
        status: 'SUCCESS',
        command: {
          data: {
            groups: [
              { buckets: [{ id: 'gemini-5h', remaining_fraction: 0.05, reset_time: new Date(oldReset).toISOString() }] },
            ],
          },
        },
      },
      t0,
    );
    const latched = evaluateQuotaLatch(undefined, rule, snapLatched.windows[0], evaluateFreshness(snapLatched, t0), t0, {
      provider: 'antigravity',
      accountFingerprint: 'default',
      sourceUpdatedAt: t0,
      resetDetectionCapability: 'reset_timestamp_or_unused_null',
    });
    assert.equal(latched.latched, true);

    // Missing reset_time (NOT epoch-0 sentinel) MUST NOT release latch even at 0%
    const t1 = oldReset + 60_000;
    const snapMissingReset = parseAgyUsageJsonPayload(
      {
        status: 'SUCCESS',
        command: { data: { groups: [{ buckets: [{ id: 'gemini-5h', remaining_fraction: 1 }] }] } },
      },
      t1,
    );
    assert.equal(snapMissingReset.windows[0]?.unusedWindowSentinel, undefined);
    const heldMissing = evaluateQuotaLatch(
      latched,
      rule,
      snapMissingReset.windows[0],
      evaluateFreshness(snapMissingReset, t1),
      t1,
      {
        provider: 'antigravity',
        accountFingerprint: 'default',
        sourceUpdatedAt: t1,
        resetDetectionCapability: 'reset_timestamp_or_unused_null',
      },
    );
    assert.equal(heldMissing.latched, true);

    // Explicit epoch-0 sentinel (1970-01-01T00:00:00Z + remaining_fraction: 1) after oldReset releases latch
    const snapSentinel = parseAgyUsageJsonPayload(
      {
        status: 'SUCCESS',
        command: {
          data: {
            groups: [
              { buckets: [{ id: 'gemini-5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' }] },
            ],
          },
        },
      },
      t1,
    );
    assert.equal(snapSentinel.windows[0]?.unusedWindowSentinel, true);
    const releasedSentinel = evaluateQuotaLatch(
      latched,
      rule,
      snapSentinel.windows[0],
      evaluateFreshness(snapSentinel, t1),
      t1,
      {
        provider: 'antigravity',
        accountFingerprint: 'default',
        sourceUpdatedAt: t1,
        resetDetectionCapability: 'reset_timestamp_or_unused_null',
      },
    );
    assert.equal(releasedSentinel.latched, false);

    // ControlTransactionRegistry: token bound to task_1 must NOT exempt a concurrent launch for task_2
    const tx = new ControlTransactionRegistry();
    tx.register({ kind: 'resume', workspaceId: 'wt_1', agent: 'codex', runId: 'run_1', taskId: 'task_1', dispatchId: 'ctx_1' });
    assert.equal(
      tx.matchAndConsumeLaunch({ workspaceId: 'wt_1', agent: 'codex', runId: 'run_1', taskId: 'task_2' }),
      null,
    );
    assert.equal(
      tx.matchAndConsumeLaunch({ workspaceId: 'wt_1', agent: 'codex', runId: 'run_1', taskId: 'task_1', dispatchId: 'ctx_1' }),
      'resume',
    );
  });

  it('v0.1.0 Review Regressions: freshness clamp, corrupt storage health, stop-replay & post-journal gate', async () => {
    // 1. Freshness clamp: staleThresholdMs < freshThresholdMs must mark data stale, never fresh
    const now = 1_800_000_000_000;
    const snap = {
      provider: 'codex',
      source: 'orca-cli' as const,
      status: 'ok' as const,
      readAt: now,
      sourceUpdatedAt: now - 120_000,
      serverTimestampAvailable: true,
      resetDetectionCapability: 'reset_timestamp_advance' as const,
      accountFingerprint: 'default',
      windows: [],
    };
    const f = evaluateFreshness(snap, now, {
      freshThresholdMs: 300_000,
      staleThresholdMs: 60_000,
      staleSafetyAction: 'warn_and_block_resume',
    });
    assert.equal(f.state, 'stale');
    assert.equal(f.allowAutoResume, false);

    // 2. Store loadWithStatus: distinguishes missing key (healthy) from corrupt schema (unhealthy)
    const missingStore = new PersistentGuardStore({
      get: async () => undefined,
      set: async () => {},
    });
    assert.equal((await missingStore.loadWithStatus()).healthy, true);

    const corruptStore = new PersistentGuardStore({
      get: async () => ({ schemaVersion: 999, broken: true }),
      set: async () => {},
    });
    const corruptRes = await corruptStore.loadWithStatus();
    assert.equal(corruptRes.healthy, false);
    assert.equal(corruptRes.state.config.dryRun, true);
    assert.equal(corruptRes.state.config.autoResume, false);

    // 3. Orchestration stop replay must respect recheckCanMutate gate
    let stopCalls = 0;
    const bridge: OrchestrationCliBridge = {
      async listWorkers() {
        return [];
      },
      async getWorkerLaunchEffort() {
        return null;
      },
      async stopWorker() {
        stopCalls++;
        return { state: 'stopped', processAction: 'closed_agent_terminal' };
      },
      async startWorkerRetry() {
        throw new Error('should_not_resume');
      },
    };
    const adapter = new OrchestrationExecutionAdapter(bridge, { dryRun: false, autoResume: true });
    const replayRes = await adapter.reconcileTick({
      workers: [
        {
          dispatchId: 'ctx_replay',
          runId: 'run_blocked',
          taskId: 'task_1',
          worktreeId: 'wt_1',
          agent: 'codex',
          model: 'gpt-6.2-sol',
          activity: 'unknown',
          outcome: 'stopped',
          liveness: 'exited',
          hostKind: 'local',
          role: 'worker',
          owned: true,
        },
      ],
      tracked: new Map([
        [
          'ctx_replay',
          {
            dispatchId: 'ctx_replay',
            runId: 'run_blocked',
            taskId: 'task_1',
            worktreeId: 'wt_1',
            agent: 'codex',
            model: 'gpt-6.2-sol',
            effort: 'low',
            stopStartedAt: now - 10_000,
            stopConfirmedAt: null,
            stopRequestId: 'req_1',
            stopError: null,
            attempts: 0,
            lastAttemptAt: null,
            retryFromDispatchId: null,
            replacementDispatchId: null,
            resumeRequestId: null,
            resumeError: null,
            resumeUncertain: false,
            resumeFailed: false,
          },
        ],
      ]),
      policyForWorker: () => clearPolicy,
      policyForTracked: () => clearPolicy,
      legacySkillActive: false,
      recheckCanMutate: async (runId) => runId !== 'run_blocked',
    });
    assert.equal(stopCalls, 0);
    assert.equal(replayRes.events.some((e) => e.kind === 'conflict_blocked'), true);
  });

  it('24/7 Direct Usage Parsers & Auto-Bind Vacant Run / Coordinator Wake', async () => {
    const now = 1_800_000_000_000;
    // 1. Codex direct API parser
    const codexSnap = parseCodexDirectUsage(
      {
        rate_limit: {
          primary_window: { used_percent: 2, limit_window_seconds: 18000, reset_at: 1796268759 },
          secondary_window: { used_percent: 26, limit_window_seconds: 604800, reset_at: 1796791580 },
        },
      },
      now,
    );
    assert.ok(codexSnap);
    assert.equal(codexSnap.source, 'codex-direct-api');
    assert.equal(codexSnap.windows.find((w) => w.quotaKey === 'codex:default:session')?.usedPercent, 2);
    assert.equal(codexSnap.windows.find((w) => w.quotaKey === 'codex:default:weekly')?.usedPercent, 26);

    // 2. Z.ai GLM direct API parser
    const zaiSnap = parseZaiDirectUsage(
      {
        code: 200,
        data: {
          limits: [
            { type: 'TOKENS_LIMIT', number: 5, percentage: 47, nextResetTime: 1796262338867 },
            { type: 'TIME_LIMIT', usage: 4000, currentValue: 357, percentage: 8, nextResetTime: 1798180404983 },
          ],
        },
      },
      now,
    );
    assert.ok(zaiSnap);
    assert.equal(zaiSnap.source, 'zai-direct-api');
    assert.equal(zaiSnap.windows.find((w) => w.quotaKey === 'zai-glm:default:session')?.usedPercent, 47);

    // 3. Auto-bind vacant Run on auto-resume
    let provisionedRun: string | null = null;
    let usedCaller: string | null = null;
    const bridgeVacant: OrchestrationCliBridge = {
      async listWorkers() {
        return [];
      },
      async getWorkerLaunchEffort() {
        return null;
      },
      async getTaskStatus() {
        return 'dispatched';
      },
      async getRunAuthority() {
        return { status: 'active', coordinatorHandle: null, worktreeExists: true };
      },
      async stopWorker() {
        return { state: 'stopped', processAction: 'closed_agent_terminal' };
      },
      async startWorkerRetry(p) {
        usedCaller = p.callerHandle ?? null;
        return { dispatchId: 'ctx_auto_resumed' };
      },
    };
    const adapterVacant = new OrchestrationExecutionAdapter(bridgeVacant, {
      dryRun: false,
      autoResume: true,
      provisionVacantRunCaller: async (runId) => {
        provisionedRun = runId;
        return 'term_auto_1';
      },
    });
    const resVacant = await adapterVacant.reconcileTick({
      workers: [],
      tracked: new Map([
        [
          'ctx_old',
          {
            dispatchId: 'ctx_old',
            runId: 'run_vacant_1',
            taskId: 'task_1',
            worktreeId: 'wt_1',
            agent: 'claude',
            model: 'glm-5.4[1m]',
            effort: 'max',
            stopStartedAt: now - 60_000,
            stopConfirmedAt: now - 50_000,
            stopRequestId: 'req_s1',
            stopError: null,
            attempts: 0,
            lastAttemptAt: null,
            retryFromDispatchId: null,
            replacementDispatchId: null,
            resumeRequestId: null,
            resumeError: null,
            resumeUncertain: false,
            resumeFailed: false,
          },
        ],
      ]),
      policyForWorker: () => clearPolicy,
      policyForTracked: () => clearPolicy,
      legacySkillActive: false,
    });
    assert.equal(provisionedRun, 'run_vacant_1');
    assert.equal(usedCaller, 'term_auto_1');
    assert.equal(resVacant.events.some((e) => e.kind === 'resume_requested'), true);

    // 4. Active AI coordinator present -> wakeRunCoordinator called ONCE, never usurped
    let wakeCalls = 0;
    const bridgeActiveCoord: OrchestrationCliBridge = {
      ...bridgeVacant,
      async getRunAuthority() {
        return { status: 'active', coordinatorHandle: 'chat_coord_1', worktreeExists: true };
      },
      async wakeRunCoordinator() {
        wakeCalls++;
        return true;
      },
    };
    const adapterCoord = new OrchestrationExecutionAdapter(bridgeActiveCoord, {
      dryRun: false,
      autoResume: true,
    });
    const resCoord = await adapterCoord.reconcileTick({
      workers: [],
      tracked: new Map([
        [
          'ctx_old2',
          {
            dispatchId: 'ctx_old2',
            runId: 'run_coord_1',
            taskId: 'task_2',
            worktreeId: 'wt_2',
            agent: 'codex',
            model: 'gpt-6.2-sol',
            effort: 'low',
            stopStartedAt: now - 60_000,
            stopConfirmedAt: now - 50_000,
            stopRequestId: 'req_s2',
            stopError: null,
            attempts: 0,
            lastAttemptAt: null,
            retryFromDispatchId: null,
            replacementDispatchId: null,
            resumeRequestId: null,
            resumeError: null,
            resumeUncertain: false,
            resumeFailed: false,
          },
        ],
      ]),
      policyForWorker: () => clearPolicy,
      policyForTracked: () => clearPolicy,
      legacySkillActive: false,
    });
    assert.equal(wakeCalls, 1);
    assert.equal(resCoord.nextTracked.get('ctx_old2')?.holdReason, 'coordinator_woken');
  });

  it('Native Chat coordinator preservation: wakes without run-use, waits 180s + working check before fallback', async () => {
    let clock = 1_800_000_000_000;
    let wakeCalls = 0;
    let bindCalls = 0;
    let startCalls = 0;
    let coordinatorWorking = true;
    const bridge: OrchestrationCliBridge = {
      async listWorkers() {
        return [];
      },
      async getWorkerLaunchEffort() {
        return null;
      },
      async getTaskStatus() {
        return 'dispatched';
      },
      async getRunAuthority() {
        return { status: 'active', coordinatorHandle: null, worktreeExists: true };
      },
      async wakeRunCoordinator() {
        wakeCalls++;
        return true;
      },
      async stopWorker() {
        return { state: 'stopped', processAction: 'closed_agent_terminal' };
      },
      async startWorkerRetry() {
        startCalls++;
        return { dispatchId: 'ctx_fallback_resumed' };
      },
    };
    const adapter = new OrchestrationExecutionAdapter(bridge, {
      dryRun: false,
      autoResume: true,
      nowFn: () => clock,
      isRunCoordinatorWorking: () => coordinatorWorking,
      provisionVacantRunCaller: async () => {
        bindCalls++;
        return 'term_fallback_1';
      },
    });
    const initial = new Map([
      [
        'ctx_nc_1',
        {
          dispatchId: 'ctx_nc_1',
          runId: 'run_nc_1',
          taskId: 'task_nc_1',
          worktreeId: 'wt_nc_1',
          agent: 'claude',
          model: 'glm-5.4[1m]',
          effort: 'max',
          stopStartedAt: clock - 60_000,
          stopConfirmedAt: clock - 50_000,
          stopRequestId: 'req_nc',
          stopError: null,
          attempts: 0,
          lastAttemptAt: null,
          retryFromDispatchId: null,
          replacementDispatchId: null,
          resumeRequestId: null,
          resumeError: null,
          resumeUncertain: false,
          resumeFailed: false,
        },
      ],
    ]);

    // Tick 1: wakes Native Chat coordinator WITHOUT stealing run-use
    const r1 = await adapter.reconcileTick({
      workers: [],
      tracked: initial,
      policyForWorker: () => clearPolicy,
      policyForTracked: () => clearPolicy,
      legacySkillActive: false,
    });
    assert.equal(wakeCalls, 1);
    assert.equal(bindCalls, 0);
    assert.equal(startCalls, 0);
    assert.equal(r1.nextTracked.get('ctx_nc_1')?.holdReason, 'coordinator_woken');

    // Tick 2 (+90s): still inside 180s grace period -> does NOT steal run-use
    clock += 90_000;
    const r2 = await adapter.reconcileTick({
      workers: [],
      tracked: r1.nextTracked,
      policyForWorker: () => clearPolicy,
      policyForTracked: () => clearPolicy,
      legacySkillActive: false,
    });
    assert.equal(wakeCalls, 1);
    assert.equal(bindCalls, 0);
    assert.equal(startCalls, 0);

    // Tick 3 (+190s, past 180s) BUT coordinator is still working -> STILL does NOT steal run-use!
    clock += 100_000;
    const r3 = await adapter.reconcileTick({
      workers: [],
      tracked: r2.nextTracked,
      policyForWorker: () => clearPolicy,
      policyForTracked: () => clearPolicy,
      legacySkillActive: false,
    });
    assert.equal(bindCalls, 0);
    assert.equal(startCalls, 0);

    // Tick 4 (+205s, coordinator idle/absent) -> falls back to auto-bind + direct resume
    coordinatorWorking = false;
    clock += 15_000;
    const r4 = await adapter.reconcileTick({
      workers: [],
      tracked: r3.nextTracked,
      policyForWorker: () => clearPolicy,
      policyForTracked: () => clearPolicy,
      legacySkillActive: false,
    });
    assert.equal(bindCalls, 1);
    assert.equal(startCalls, 1);
    assert.equal(r4.events.some((e) => e.kind === 'resume_requested'), true);
  });

  it('2026-12-09 Incident Regression: never steals run-use when coordinator started another worker or Native Chat coordinator exists', async () => {
    let clock = 1_800_000_000_000;
    let bindCalls = 0;
    let startCalls = 0;
    let hasCoordinator = true;
    const bridge: OrchestrationCliBridge = {
      async listWorkers() {
        return [];
      },
      async getWorkerLaunchEffort() {
        return null;
      },
      async getTaskStatus() {
        return 'dispatched';
      },
      async getRunAuthority() {
        return { status: 'active', coordinatorHandle: null, worktreeExists: true };
      },
      async wakeRunCoordinator() {
        return true;
      },
      async stopWorker() {
        return { state: 'stopped', processAction: 'closed_agent_terminal' };
      },
      async startWorkerRetry() {
        startCalls++;
        return { dispatchId: 'ctx_should_not_start' };
      },
    };
    const adapter = new OrchestrationExecutionAdapter(bridge, {
      dryRun: false,
      autoResume: true,
      nowFn: () => clock,
      isRunCoordinatorWorking: () => false,
      hasLiveCoordinatorSession: () => hasCoordinator,
      provisionVacantRunCaller: async () => {
        bindCalls++;
        return 'term_stolen';
      },
    });
    const initial = new Map([
      [
        'ctx_deferred_2',
        {
          dispatchId: 'ctx_deferred_2',
          runId: 'run_calc',
          taskId: 'task_t008',
          worktreeId: 'wt_calc',
          agent: 'claude',
          model: 'opus',
          effort: 'max',
          stopStartedAt: clock - 60_000,
          stopConfirmedAt: clock - 50_000,
          stopRequestId: 'req_1',
          stopError: null,
          attempts: 0,
          lastAttemptAt: null,
          retryFromDispatchId: null,
          replacementDispatchId: null,
          resumeRequestId: null,
          resumeError: null,
          resumeUncertain: false,
          resumeFailed: false,
        },
      ],
    ]);

    // Tick 1: wakes coordinator
    const r1 = await adapter.reconcileTick({
      workers: [],
      tracked: initial,
      policyForWorker: () => clearPolicy,
      policyForTracked: () => clearPolicy,
      legacySkillActive: false,
    });
    assert.equal(bindCalls, 0);

    // Tick 2 (+200s): coordinator exists (holding intentionally) -> NEVER steals run-use
    clock += 200_000;
    const r2 = await adapter.reconcileTick({
      workers: [],
      tracked: r1.nextTracked,
      policyForWorker: () => clearPolicy,
      policyForTracked: () => clearPolicy,
      legacySkillActive: false,
    });
    assert.equal(bindCalls, 0);
    assert.equal(startCalls, 0);

    // Tick 3 (+220s): even if hasCoordinator were false, another active worker in same Run -> defers without stealing run-use
    hasCoordinator = false;
    clock += 20_000;
    const r3 = await adapter.reconcileTick({
      workers: [
        {
          dispatchId: 'ctx_doc_active',
          runId: 'run_calc',
          taskId: 'task_doc',
          worktreeId: 'wt_doc',
          agent: 'claude',
          model: 'opus',
          activity: 'working',
          outcome: 'in_progress',
          liveness: 'live',
          hostKind: 'local',
          role: 'worker',
          owned: true,
        },
      ],
      tracked: r2.nextTracked,
      policyForWorker: () => clearPolicy,
      policyForTracked: () => clearPolicy,
      legacySkillActive: false,
    });
    assert.equal(bindCalls, 0);
    assert.equal(startCalls, 0);
    assert.equal(r3.nextTracked.has('ctx_deferred_2'), false);
    assert.equal(r3.events.some((e) => e.kind === 'superseded'), true);
  });

  it('2026-12-10 Incident Regression: Codex early reset ticket (resetsAt jumps forward + 0% before old expectedResetsAt) releases weekly latch', () => {
    const tLatch = Date.parse('2026-12-09T13:57:00Z');
    const oldExpectedReset = Date.parse('2026-12-12T03:19:16Z');
    const tAfterTicket = Date.parse('2026-12-09T22:35:00Z'); // 2+ days BEFORE oldExpectedReset
    const newReset = Date.parse('2026-12-16T16:19:38Z'); // jumped 4.5 days forward

    const rule: QuotaRule = {
      id: 'codex-weekly',
      enabled: true,
      quotaKey: 'codex:default:weekly',
      stopThresholdPercent: 90,
    };
    const fresh: FreshnessAssessment = {
      state: 'fresh',
      dataAgeMs: 5_000,
      allowAutoResume: true,
      triggerStaleSafetyStop: false,
      reason: 'within_fresh_threshold',
    };

    const latched = evaluateQuotaLatch(
      undefined,
      rule,
      {
        quotaKey: rule.quotaKey,
        windowKind: 'weekly',
        windowMinutes: 10080,
        usedPercent: 95,
        resetsAt: oldExpectedReset,
        estimatedOnly: false,
      },
      fresh,
      tLatch,
      { provider: 'codex', accountFingerprint: 'default', sourceUpdatedAt: tLatch - 2_000 },
    );
    assert.equal(latched.latched, true);

    // Early reset ticket consumed -> 0% and resetsAt jumped to 12/17 while clock is still 12/10
    const released = evaluateQuotaLatch(
      latched,
      rule,
      {
        quotaKey: rule.quotaKey,
        windowKind: 'weekly',
        windowMinutes: 10080,
        usedPercent: 0,
        resetsAt: newReset,
        estimatedOnly: false,
      },
      fresh,
      tAfterTicket,
      { provider: 'codex', accountFingerprint: 'default', sourceUpdatedAt: tAfterTicket - 2_000 },
    );
    assert.equal(released.latched, false);
    assert.equal(released.lastReleaseReason, 'verified_early_quota_reset');
  });

  it('2026-12-11 Incident Regression: Z.ai 5h reset to unused 0% with null nextResetTime after expectedResetsAt releases latch', () => {
    const tLatch = Date.parse('2026-12-11T08:02:00Z');
    const oldExpectedReset = Date.parse('2026-12-11T09:21:11Z');
    const tAfterReset = Date.parse('2026-12-11T09:39:25Z');

    const rule: QuotaRule = {
      id: 'zai-glm-5h',
      enabled: true,
      quotaKey: 'zai-glm:default:session',
      stopThresholdPercent: 85,
    };
    const fresh: FreshnessAssessment = {
      state: 'fresh',
      dataAgeMs: 2_000,
      allowAutoResume: true,
      triggerStaleSafetyStop: false,
      reason: 'within_fresh_threshold',
    };

    const latched = evaluateQuotaLatch(
      undefined,
      rule,
      {
        quotaKey: rule.quotaKey,
        windowKind: 'session',
        windowMinutes: 300,
        usedPercent: 90,
        resetsAt: oldExpectedReset,
        estimatedOnly: false,
      },
      fresh,
      tLatch,
      {
        provider: 'zai-glm',
        accountFingerprint: 'default',
        sourceUpdatedAt: tLatch - 1_000,
        resetDetectionCapability: 'reset_timestamp_or_unused_null',
      },
    );
    assert.equal(latched.latched, true);

    const parsedAfterReset = parseZaiDirectUsage(
      {
        code: 200,
        success: true,
        data: {
          limits: [{ type: 'TOKENS_LIMIT', unit: 3, number: 5, percentage: 0 }],
        },
      },
      tAfterReset,
    );
    assert.ok(parsedAfterReset);
    assert.equal(parsedAfterReset.resetDetectionCapability, 'reset_timestamp_or_unused_null');
    const sessionWin = parsedAfterReset.windows.find((w) => w.quotaKey === 'zai-glm:default:session');
    assert.equal(sessionWin?.unusedWindowSentinel, true);

    const released = evaluateQuotaLatch(
      latched,
      rule,
      sessionWin,
      fresh,
      tAfterReset,
      {
        provider: parsedAfterReset.provider,
        accountFingerprint: parsedAfterReset.accountFingerprint,
        sourceUpdatedAt: parsedAfterReset.sourceUpdatedAt,
        ...(parsedAfterReset.resetDetectionCapability !== undefined
          ? { resetDetectionCapability: parsedAfterReset.resetDetectionCapability }
          : {}),
      },
    );
    assert.equal(released.latched, false);
    assert.equal(released.lastReleaseReason, 'verified_unused_new_window_zero');
  });

  it('2026-12-07 Incident Regression: transient storage failure surfaces error (never silent dry_run), recovers on retry, and attributes claude opus alias to zai-glm', async () => {
    const base = createDefaultPersistedState();
    const persisted = {
      ...base,
      config: {
        ...base.config,
        dryRun: false,
        autoResume: true,
        quotaRules: base.config.quotaRules.map((r) =>
          r.id === 'zai-glm-5h' ? { ...r, stopThresholdPercent: 85 } : r,
        ),
      },
    };

    let failReads = true;
    const store = new PersistentGuardStore({
      async get() {
        if (failReads) {
          throw new Error('transient_host_reapproval_race');
        }
        return persisted;
      },
      async set() {},
    });

    // Attempt 1 (activate): transient host error -> fail-safe dryRun + unhealthy + visible error status
    const first = await store.loadWithStatus();
    assert.equal(first.healthy, false);
    assert.equal(first.state.config.dryRun, true);
    assert.equal(first.state.config.autoResume, false);
    assert.ok(first.error && first.error.includes('transient_host_reapproval_race'));

    const statusWhileUnhealthy = resolveStatusBarStateKind({
      dryRun: first.state.config.dryRun,
      legacySkillActive: false,
      hasStaleCache: false,
      hasError: first.error !== null,
      activeStopCodes: [],
    });
    assert.equal(statusWhileUnhealthy, 'error');

    // Attempt 2 (subsequent tick retry): storage succeeds -> full production state restored
    failReads = false;
    const retried = await store.loadWithStatus();
    assert.equal(retried.healthy, true);
    assert.equal(retried.error, null);
    assert.equal(retried.state.config.dryRun, false);
    assert.equal(retried.state.config.autoResume, true);
    assert.equal(
      retried.state.config.quotaRules.find((r) => r.id === 'zai-glm-5h')?.stopThresholdPercent,
      85,
    );

    const statusAfterRecovery = resolveStatusBarStateKind({
      dryRun: retried.state.config.dryRun,
      legacySkillActive: false,
      hasStaleCache: false,
      hasError: false,
      activeStopCodes: ['quota:zai-glm:default:session'],
    });
    assert.equal(statusAfterRecovery, 'stopped_usage');

    // Identity attribution for Claude alias routed to Z.ai vs Anthropic
    assert.equal(inferOrchestrationWorkerIdentity('claude', 'opus', true).provider, 'zai-glm');
    assert.equal(inferOrchestrationWorkerIdentity('claude', 'sonnet', true).provider, 'zai-glm');
    assert.equal(inferOrchestrationWorkerIdentity('claude', 'haiku', true).provider, 'zai-glm');
    assert.equal(inferOrchestrationWorkerIdentity('claude', 'opus', false).provider, 'anthropic');
    assert.equal(inferOrchestrationWorkerIdentity('claude', null, true).provider, 'zai-glm');
    assert.equal(inferOrchestrationWorkerIdentity('claude', null, false).provider, 'anthropic');
  });

  it('prunes finished Task, ended Run, or missing worktree even while held on weekly quota latch', async () => {
    const now = Date.UTC(2026, 11, 16, 14, 30, 0);
    const heldPolicy: PolicyEvaluation = {
      activeStopReasons: [
        { kind: 'quota', code: 'quota:codex:default:weekly', detail: '95%' },
      ],
      waivedStopReasons: [],
      shouldStop: true,
      eligibleForAutoResume: false,
      resumeBlockers: ['quota:codex:default:weekly'],
    };

    const makeTracked = (dispatchId: string, taskId: string, runId: string) => ({
      dispatchId,
      runId,
      taskId,
      worktreeId: `/wt/${dispatchId}`,
      agent: 'codex',
      model: 'gpt-5.4',
      effort: 'high',
      stopStartedAt: now - 300_000,
      stopConfirmedAt: now - 290_000,
      stopRequestId: `req_${dispatchId}`,
      stopError: null,
      attempts: 0,
      lastAttemptAt: null,
      retryFromDispatchId: null,
      replacementDispatchId: null,
      resumeRequestId: null,
      resumeError: null,
      resumeUncertain: false,
      resumeFailed: false,
    });

    const bridge: OrchestrationCliBridge = {
      async listWorkers() {
        return [];
      },
      async getWorkerLaunchEffort() {
        return null;
      },
      async getTaskStatus(_runId, taskId) {
        if (taskId === 'task_done') return 'completed';
        if (taskId === 'task_cancelled') return 'cancelled';
        return 'blocked';
      },
      async getRunAuthority(runId) {
        if (runId === 'run_ended') {
          return { status: 'completed', coordinatorHandle: null, worktreeExists: true };
        }
        if (runId === 'run_missing_wt') {
          return { status: 'active', coordinatorHandle: null, worktreeExists: false };
        }
        return { status: 'active', coordinatorHandle: null, worktreeExists: true };
      },
      async stopWorker() {
        return { state: 'stopped', processAction: 'terminated' };
      },
      async startWorkerRetry() {
        return { dispatchId: 'ctx_never' };
      },
    };

    const adapter = new OrchestrationExecutionAdapter(bridge, {
      dryRun: false,
      autoResume: true,
      nowFn: () => now,
    });

    const res = await adapter.reconcileTick({
      workers: [],
      tracked: new Map([
        ['ctx_task_done', makeTracked('ctx_task_done', 'task_done', 'run_active')],
        ['ctx_task_cancel', makeTracked('ctx_task_cancel', 'task_cancelled', 'run_active')],
        ['ctx_run_ended', makeTracked('ctx_run_ended', 'task_blocked_1', 'run_ended')],
        ['ctx_wt_gone', makeTracked('ctx_wt_gone', 'task_blocked_2', 'run_missing_wt')],
        ['ctx_legit_hold', makeTracked('ctx_legit_hold', 'task_blocked_3', 'run_active')],
      ]),
      policyForWorker: () => heldPolicy,
      policyForTracked: () => heldPolicy,
      legacySkillActive: false,
    });

    assert.equal(res.nextTracked.has('ctx_task_done'), false);
    assert.equal(res.nextTracked.has('ctx_task_cancel'), false);
    assert.equal(res.nextTracked.has('ctx_run_ended'), false);
    assert.equal(res.nextTracked.has('ctx_wt_gone'), false);
    assert.equal(res.nextTracked.has('ctx_legit_hold'), true);
    assert.equal(res.nextTracked.get('ctx_legit_hold')?.holdReason, 'quota:codex:default:weekly');
    assert.ok(res.events.some((e) => e.dispatchId === 'ctx_task_done' && e.kind === 'task_already_finished'));
    assert.ok(res.events.some((e) => e.dispatchId === 'ctx_run_ended' && e.kind === 'run_already_ended'));
    assert.ok(res.events.some((e) => e.dispatchId === 'ctx_wt_gone' && e.kind === 'worker_vanished'));
  });

  it('re-wakes an idle Native Chat coordinator once after 5 minutes and clears stale manual_pause holdReason', async () => {
    const t0 = Date.UTC(2026, 11, 24, 15, 0, 0);
    let now = t0;
    let wakeCalls = 0;
    const clearPolicy: PolicyEvaluation = {
      activeStopReasons: [],
      waivedStopReasons: [],
      shouldStop: false,
      eligibleForAutoResume: true,
      resumeBlockers: [],
    };
    const bridge: OrchestrationCliBridge = {
      async listWorkers() {
        return [];
      },
      async getWorkerLaunchEffort() {
        return null;
      },
      async getTaskStatus() {
        return 'blocked';
      },
      async getRunAuthority() {
        return { status: 'active', coordinatorHandle: null, worktreeExists: true };
      },
      async wakeRunCoordinator() {
        wakeCalls += 1;
        return true;
      },
      async stopWorker() {
        return { state: 'stopped', processAction: 'terminated' };
      },
      async startWorkerRetry() {
        return { dispatchId: 'ctx_never' };
      },
    };
    const adapter = new OrchestrationExecutionAdapter(bridge, {
      dryRun: false,
      autoResume: true,
      hasLiveCoordinatorSession: () => true,
      isRunCoordinatorWorking: () => false,
      nowFn: () => now,
    });

    const initial = new Map([
      [
        'ctx_stuck',
        {
          dispatchId: 'ctx_stuck',
          runId: 'run_1',
          taskId: 'task_1',
          worktreeId: '/wt/1',
          agent: 'claude',
          model: 'glm-5.4',
          effort: 'high',
          stopStartedAt: t0 - 600_000,
          stopConfirmedAt: t0 - 590_000,
          stopRequestId: 'req_1',
          stopError: null,
          attempts: 0,
          lastAttemptAt: null,
          retryFromDispatchId: null,
          replacementDispatchId: null,
          resumeRequestId: null,
          resumeError: null,
          resumeUncertain: false,
          resumeFailed: false,
          holdReason: 'manual_pause',
          coordinatorWokenAt: t0 - 301_000,
          coordinatorWakeAttempts: 1,
        },
      ],
    ]);

    // After 5m idle: sends 1 re-wake (attempt 2/2) and clears stale manual_pause holdReason
    const r1 = await adapter.reconcileTick({
      workers: [],
      tracked: initial,
      policyForWorker: () => clearPolicy,
      policyForTracked: () => clearPolicy,
      legacySkillActive: false,
    });
    assert.equal(wakeCalls, 1);
    assert.equal(r1.nextTracked.get('ctx_stuck')?.holdReason, 'coordinator_woken');
    assert.equal(r1.nextTracked.get('ctx_stuck')?.coordinatorWakeAttempts, 2);

    // Another 10m later: capped at 2 attempts, does NOT spam
    now = t0 + 600_000;
    const r2 = await adapter.reconcileTick({
      workers: [],
      tracked: r1.nextTracked,
      policyForWorker: () => clearPolicy,
      policyForTracked: () => clearPolicy,
      legacySkillActive: false,
    });
    assert.equal(wakeCalls, 1);
    assert.equal(r2.nextTracked.get('ctx_stuck')?.holdReason, 'coordinator_woken');
  });
});
