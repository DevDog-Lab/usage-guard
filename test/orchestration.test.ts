import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  checkLegacySkillConflict,
  parseLegacyLocalTimestamp,
} from '../src/adapters/execution/legacy-conflict.ts';
import { NativeChatExecutionAdapter } from '../src/adapters/execution/native-chat.ts';
import {
  canStopOrchestrationWorker,
  OrchestrationExecutionAdapter,
  OrchestrationMutationError,
  type OrchestrationCliBridge,
  type OrchestrationWorkerSnapshot,
  type TrackedOrchestrationWorker,
} from '../src/adapters/execution/orchestration.ts';
import type { PolicyEvaluation } from '../src/core/types.ts';

const stopPolicy: PolicyEvaluation = {
  activeStopReasons: [{ kind: 'quota', code: 'quota:zai-glm:default:session', detail: 'Latched at 90%' }],
  waivedStopReasons: [],
  shouldStop: true,
  eligibleForAutoResume: false,
  resumeBlockers: [],
};

const resumePolicy: PolicyEvaluation = {
  activeStopReasons: [],
  waivedStopReasons: [],
  shouldStop: false,
  eligibleForAutoResume: true,
  resumeBlockers: [],
};

function makeWorker(overrides: Partial<OrchestrationWorkerSnapshot> = {}): OrchestrationWorkerSnapshot {
  return {
    dispatchId: 'ctx_chat_worker_1',
    runId: 'run_tokuzo_1',
    taskId: 'task_1',
    worktreeId: 'repo::/worktree/tokuzo',
    agent: 'claude',
    model: 'glm-5.4[1m]',
    activity: 'working',
    outcome: 'in_progress',
    liveness: 'live',
    hostKind: 'local',
    role: 'worker',
    owned: true,
    ...overrides,
  };
}

class MockOrchestrationBridge implements OrchestrationCliBridge {
  effort = 'max';
  stopCalls: Array<{ dispatchId: string; retryRequestId: string | null }> = [];
  startCalls: Array<{ retryOf: string; effort: string | null; retryRequestId: string | null }> = [];
  nextStopError: Error | null = null;
  nextStartError: Error | null = null;
  nextReplacementId = 'ctx_chat_worker_2';

  async listWorkers() {
    return [];
  }

  async getWorkerLaunchEffort() {
    return this.effort;
  }

  async stopWorker(dispatchId: string, retryRequestId: string | null) {
    this.stopCalls.push({ dispatchId, retryRequestId });
    if (this.nextStopError) {
      const err = this.nextStopError;
      this.nextStopError = null;
      throw err;
    }
    return { state: 'stopped', processAction: 'closed_agent_terminal' };
  }

  async startWorkerRetry(params: {
    readonly runId: string;
    readonly taskId: string;
    readonly retryOfDispatchId: string;
    readonly worktreeId: string;
    readonly agent: string;
    readonly model: string | null;
    readonly effort: string | null;
    readonly retryRequestId: string | null;
  }) {
    this.startCalls.push({
      retryOf: params.retryOfDispatchId,
      effort: params.effort,
      retryRequestId: params.retryRequestId,
    });
    if (this.nextStartError) {
      const err = this.nextStartError;
      this.nextStartError = null;
      throw err;
    }
    return { dispatchId: this.nextReplacementId };
  }
}

describe('OrchestrationExecutionAdapter & LegacySkillConflictGuard', () => {
  it('detects active legacy com.devdoglab.usage-guard.host heartbeat read-only and blocks live mutations', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'usage-guard-legacy-test-'));
    try {
      const statePath = join(dir, 'state.json');
      const now = new Date(2026, 11, 2, 19, 30, 0).getTime();
      writeFileSync(statePath, JSON.stringify({ heartbeat: '2026-12-02 19:29:45' }));

      const activeCheck = await checkLegacySkillConflict({ statePath, now });
      assert.equal(activeCheck.active, true);
      assert.equal(activeCheck.reason, 'legacy_host_heartbeat_active');

      const expiredCheck = await checkLegacySkillConflict({
        statePath,
        now: now + 200_000,
      });
      assert.equal(expiredCheck.active, false);
      assert.equal(parseLegacyLocalTimestamp('invalid'), null);

      // Adapter must block live stop when legacySkillActive is true
      const bridge = new MockOrchestrationBridge();
      const adapter = new OrchestrationExecutionAdapter(bridge, {
        dryRun: false,
        autoResume: true,
        nowFn: () => now,
      });
      const res = await adapter.reconcileTick({
        workers: [makeWorker()],
        tracked: new Map(),
        policyForWorker: () => stopPolicy,
        policyForTracked: () => stopPolicy,
        legacySkillActive: true,
      });
      assert.equal(bridge.stopCalls.length, 0);
      assert.equal(res.events[0]?.kind, 'conflict_blocked');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('stops local owned Native Chat worker, preserves model/effort, and confirms two-phase replacement', async () => {
    let clock = 1_800_000_000_000;
    const bridge = new MockOrchestrationBridge();
    const adapter = new OrchestrationExecutionAdapter(bridge, {
      dryRun: false,
      autoResume: true,
      nowFn: () => clock,
    });

    const worker = makeWorker();
    assert.equal(canStopOrchestrationWorker(worker), true);
    assert.equal(canStopOrchestrationWorker(makeWorker({ role: 'coordinator' })), false);
    assert.equal(canStopOrchestrationWorker(makeWorker({ hostKind: 'ssh' })), false);

    // Tick 1: Stop worker & capture effort
    const t1 = await adapter.reconcileTick({
      workers: [worker],
      tracked: new Map(),
      policyForWorker: () => stopPolicy,
      policyForTracked: () => stopPolicy,
      legacySkillActive: false,
    });
    assert.equal(t1.events[0]?.kind, 'stop_confirmed');
    const tracked1 = t1.nextTracked.get('ctx_chat_worker_1')!;
    assert.equal(tracked1.effort, 'max');
    assert.ok(tracked1.stopConfirmedAt !== null);

    // Tick 2: Policy clears -> triggers worker-start --retry-of with preserved effort
    clock += 60_000;
    const stoppedWorker = makeWorker({ outcome: 'stopped', liveness: 'exited', activity: 'unknown' });
    const t2 = await adapter.reconcileTick({
      workers: [stoppedWorker],
      tracked: t1.nextTracked,
      policyForWorker: () => resumePolicy,
      policyForTracked: () => resumePolicy,
      legacySkillActive: false,
    });
    assert.equal(t2.events[0]?.kind, 'resume_requested');
    assert.equal(bridge.startCalls[0]?.effort, 'max');
    assert.equal(t2.nextTracked.get('ctx_chat_worker_1')?.replacementDispatchId, 'ctx_chat_worker_2');

    // Tick 3: Replacement confirmed working -> removes from tracked ledger
    clock += 30_000;
    const replacementLive = makeWorker({ dispatchId: 'ctx_chat_worker_2', activity: 'working' });
    const t3 = await adapter.reconcileTick({
      workers: [stoppedWorker, replacementLive],
      tracked: t2.nextTracked,
      policyForWorker: () => resumePolicy,
      policyForTracked: () => resumePolicy,
      legacySkillActive: false,
    });
    assert.equal(t3.events[0]?.kind, 'resume_confirmed');
    assert.equal(t3.nextTracked.size, 0);
  });

  it('replays stopRequestId on ambiguous stop error and fences uncertain resume timeout without duplicates', async () => {
    let clock = 1_800_000_000_000;
    const bridge = new MockOrchestrationBridge();
    bridge.nextStopError = new OrchestrationMutationError('timeout', 'req_stop_123', true);

    const adapter = new OrchestrationExecutionAdapter(bridge, {
      dryRun: false,
      autoResume: true,
      nowFn: () => clock,
    });

    // Tick 1: Ambiguous stop error records stopRequestId
    const t1 = await adapter.reconcileTick({
      workers: [makeWorker()],
      tracked: new Map(),
      policyForWorker: () => stopPolicy,
      policyForTracked: () => stopPolicy,
      legacySkillActive: false,
    });
    assert.equal(t1.events[0]?.kind, 'stop_failed');
    assert.equal(t1.nextTracked.get('ctx_chat_worker_1')?.stopRequestId, 'req_stop_123');

    // Tick 2: Worker shows stopped/exited -> replays exact stopRequestId to confirm receipt
    clock += 30_000;
    const t2 = await adapter.reconcileTick({
      workers: [makeWorker({ outcome: 'stopped', liveness: 'exited' })],
      tracked: t1.nextTracked,
      policyForWorker: () => stopPolicy,
      policyForTracked: () => stopPolicy,
      legacySkillActive: false,
    });
    assert.equal(bridge.stopCalls[1]?.retryRequestId, 'req_stop_123');
    assert.equal(t2.events[0]?.kind, 'stop_confirmed');

    // Tick 3: Resume times out WITHOUT requestId -> fences resumeUncertain=true and never retries again
    clock += 60_000;
    bridge.nextStartError = new OrchestrationMutationError('gateway timeout', null, true);
    const t3 = await adapter.reconcileTick({
      workers: [makeWorker({ outcome: 'stopped', liveness: 'exited' })],
      tracked: t2.nextTracked,
      policyForWorker: () => resumePolicy,
      policyForTracked: () => resumePolicy,
      legacySkillActive: false,
    });
    assert.equal(t3.events[0]?.kind, 'resume_uncertain');
    assert.equal(t3.nextTracked.get('ctx_chat_worker_1')?.resumeUncertain, true);

    // Tick 4: Even after retry gap, fenced entry is NOT re-started
    clock += 10 * 60_000;
    await adapter.reconcileTick({
      workers: [makeWorker({ outcome: 'stopped', liveness: 'exited' })],
      tracked: t3.nextTracked,
      policyForWorker: () => resumePolicy,
      policyForTracked: () => resumePolicy,
      legacySkillActive: false,
    });
    assert.equal(bridge.startCalls.length, 1);
  });

  it('prevents duplicate task launches when another worker already runs the same task', async () => {
    const bridge = new MockOrchestrationBridge();
    const adapter = new OrchestrationExecutionAdapter(bridge, {
      dryRun: false,
      autoResume: true,
    });
    const tracked = new Map<string, TrackedOrchestrationWorker>([
      [
        'ctx_old',
        {
          dispatchId: 'ctx_old',
          runId: 'run_1',
          taskId: 'task_dup',
          worktreeId: 'wt_1',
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
        },
      ],
    ]);

    const res = await adapter.reconcileTick({
      workers: [
        makeWorker({ dispatchId: 'ctx_old', taskId: 'task_dup', outcome: 'stopped', liveness: 'exited' }),
        makeWorker({ dispatchId: 'ctx_other', taskId: 'task_dup', outcome: 'in_progress', liveness: 'live' }),
      ],
      tracked,
      policyForWorker: () => resumePolicy,
      policyForTracked: () => resumePolicy,
      legacySkillActive: false,
    });
    assert.equal(res.events[0]?.kind, 'superseded');
    assert.equal(bridge.startCalls.length, 0);
    assert.equal(res.nextTracked.size, 0);
  });

  it('classifies standalone and coordinator Native Chat as read-only (Orca API gap)', () => {
    const chatAdapter = new NativeChatExecutionAdapter();
    const view = chatAdapter.classifySession({
      sessionId: 'chat_1',
      workspaceId: 'ws_1',
      agent: 'claude',
      state: 'working',
      isCoordinator: true,
    });
    assert.equal(view.role, 'coordinator_chat');
    assert.equal(view.controllable, false);
    assert.equal(view.limitationReason, 'orca_native_chat_api_gap');
  });
});
