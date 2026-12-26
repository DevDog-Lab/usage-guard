import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { HookGuard } from '../src/adapters/execution/hook-guard.ts';
import {
  buildAgentLaunchArgs,
  buildGateListArgs,
  buildRunCreateArgs,
  buildTaskListArgs,
  buildWorkerReleaseArgs,
  OrcaOrchestrationCliBridge,
  parseAgentModelsResponse,
  parseManagedAccountsPayload,
  parseOrchestrationGateList,
  parseOrchestrationTaskList,
} from '../src/adapters/execution/orchestration-cli.ts';
import { isValidSwitchHistoryEntry } from '../src/core/coordinator-switch.ts';
import { OrchestrationMutationError } from '../src/adapters/execution/orchestration.ts';
import {
  COOPERATIVE_RETIREMENT_MAX_STOP_ATTEMPTS,
  COOPERATIVE_RETIREMENT_STOP_RETRY_INTERVAL_MS,
  COORDINATOR_RETIREMENT_PROMPT,
  evaluateSharedSafetyGate,
  evaluateWorkerGenerationDecision,
  GenerationRotationEngine,
  isVerifiedNonWorkingSessionState,
  makeCoordinatorBindingKey,
  SAFETY_GATE_PRECEDENCE,
  validateCandidateIntegrity,
  verifyLaunchedSessionSettings,
  type CoordinatorGenerationBinding,
  type RotationCandidateSpec,
  type SharedSafetyGateInput,
} from '../src/core/generation-rotation.ts';
import {
  createDefaultPersistedState,
  hydratePersistedState,
  PersistentGuardStore,
  STORAGE_KEYS,
  STORE_SCHEMA_VERSION,
  type StorageBackend,
} from '../src/core/store.ts';
import { ControlTransactionRegistry } from '../src/core/transactions.ts';
import type { PolicyEvaluation } from '../src/core/types.ts';

function allowedSafetyGate(overrides?: Partial<SharedSafetyGateInput>): SharedSafetyGateInput {
  return {
    operation: 'rotation',
    manualPaused: false,
    legacyConflictActive: false,
    quotaLatched: false,
    scheduleStopped: false,
    staleSafetyActive: false,
    dryRun: false,
    projectMode: 'active',
    projectAllowAutoRotation: true,
    projectApprovedMigration: true,
    capabilitySupported: true,
    ...overrides,
  };
}

function makeBinding(overrides?: Partial<CoordinatorGenerationBinding>): CoordinatorGenerationBinding {
  return {
    projectId: 'proj-alpha',
    worktreeId: 'repo::/wt/alpha',
    runId: 'run_gen1',
    coordinatorSessionId: 'sess_coord_1',
    coordinatorHandle: 'term_coord_1',
    harness: 'claude',
    provider: 'anthropic',
    accountFingerprint: 'acct:fp1',
    model: 'claude-sonnet-4',
    effort: 'high',
    surface: 'terminal',
    generation: 1,
    status: 'active',
    updatedAt: 1_000,
    ...overrides,
  };
}

function makeCandidate(overrides?: Partial<RotationCandidateSpec>): RotationCandidateSpec {
  return {
    projectId: 'proj-alpha',
    worktreeId: 'repo::/wt/alpha',
    harness: 'claude',
    provider: 'anthropic',
    accountFingerprint: 'acct:fp1',
    model: 'claude-sonnet-4',
    effort: 'high',
    surface: 'terminal',
    handoffPath: '.usage-guard/handoff.md',
    handoffHash: 'sha256:abc123def456',
    uncommittedStateVerified: true,
    hasUncommittedConflicts: false,
    safeRetirementFenceCapability: 'verified_hard_fence',
    launchPromptRef: '.usage-guard/boot.md',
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

const quotaBlockedPolicy: PolicyEvaluation = {
  activeStopReasons: [{ kind: 'quota', code: 'quota:codex:default:session', detail: 'Latched at 95%' }],
  waivedStopReasons: [],
  shouldStop: true,
  eligibleForAutoResume: false,
  resumeBlockers: ['quota_latched'],
};

describe('Worker Generation Policy (REQ-02)', () => {
  it('launches fresh worker (never --retry-of) for independent new tasks', () => {
    const d = evaluateWorkerGenerationDecision({
      taskRelatedness: 'independent_task',
      taskStatus: 'new',
      keepOpen: false,
      inFlightVerification: false,
      hasUncommittedChanges: false,
      atSafeCheckpoint: true,
      contextHealthy: true,
      cacheBeneficial: true,
      compactionCount: 0,
    });
    assert.equal(d.action, 'launch_fresh_worker');
    assert.equal(d.useRetryOf, false);
  });

  it('reuses existing worker for same-task with healthy context and beneficial cache', () => {
    const d = evaluateWorkerGenerationDecision({
      taskRelatedness: 'same_task',
      taskStatus: 'in_progress',
      keepOpen: false,
      inFlightVerification: false,
      hasUncommittedChanges: true,
      atSafeCheckpoint: false,
      contextHealthy: true,
      cacheBeneficial: true,
      compactionCount: 0,
    });
    assert.equal(d.action, 'reuse_existing_worker');
    assert.equal(d.useRetryOf, false);
  });

  it('releases settled completed worker unless kept open or mid-verification', () => {
    const release = evaluateWorkerGenerationDecision({
      taskRelatedness: 'same_task',
      taskStatus: 'settled_completed',
      keepOpen: false,
      inFlightVerification: false,
      hasUncommittedChanges: false,
      atSafeCheckpoint: true,
      contextHealthy: true,
      cacheBeneficial: false,
      compactionCount: 1,
    });
    assert.equal(release.action, 'release_worker');

    const kept = evaluateWorkerGenerationDecision({
      taskRelatedness: 'same_task',
      taskStatus: 'settled_completed',
      keepOpen: true,
      inFlightVerification: false,
      hasUncommittedChanges: false,
      atSafeCheckpoint: true,
      contextHealthy: true,
      cacheBeneficial: false,
      compactionCount: 1,
    });
    assert.equal(kept.action, 'hold_safe');

    const verifying = evaluateWorkerGenerationDecision({
      taskRelatedness: 'same_task',
      taskStatus: 'settled_completed',
      keepOpen: false,
      inFlightVerification: true,
      hasUncommittedChanges: false,
      atSafeCheckpoint: true,
      contextHealthy: true,
      cacheBeneficial: false,
      compactionCount: 1,
    });
    assert.equal(verifying.action, 'hold_safe');
  });

  it('allows compact and continue mid-execution with repeated compactions when unsafe to rotate', () => {
    const d = evaluateWorkerGenerationDecision({
      taskRelatedness: 'same_task',
      taskStatus: 'in_progress',
      keepOpen: false,
      inFlightVerification: true,
      hasUncommittedChanges: true,
      atSafeCheckpoint: false,
      contextHealthy: false,
      cacheBeneficial: false,
      compactionCount: 3,
      maxCompactionsBeforeReeval: 2,
    });
    assert.equal(d.action, 'allow_compact_and_continue');
    assert.equal(d.useRetryOf, false);
  });

  it('rotates fresh at clean safe checkpoint when context is unhealthy', () => {
    const d = evaluateWorkerGenerationDecision({
      taskRelatedness: 'same_task',
      taskStatus: 'in_progress',
      keepOpen: false,
      inFlightVerification: false,
      hasUncommittedChanges: false,
      atSafeCheckpoint: true,
      contextHealthy: false,
      cacheBeneficial: false,
      compactionCount: 2,
    });
    assert.equal(d.action, 'launch_fresh_worker');
    assert.equal(d.useRetryOf, false);
  });
});

describe('Shared Safety Priority Gate (REQ-06)', () => {
  it('enforces exact precedence ordering across all 8 gate reasons', () => {
    const allActive = evaluateSharedSafetyGate({
      operation: 'rotation',
      manualPaused: true,
      legacyConflictActive: true,
      quotaLatched: true,
      scheduleStopped: true,
      staleSafetyActive: true,
      dryRun: true,
      projectMode: 'observe_only',
      capabilitySupported: false,
    });
    assert.equal(allActive.allowed, false);
    assert.equal(allActive.blockingReason, 'manual_pause');
    assert.equal(allActive.holdBothGenerations, true);
    assert.deepEqual(allActive.allBlockingReasons, SAFETY_GATE_PRECEDENCE);

    const legacyBeatsQuota = evaluateSharedSafetyGate(
      allowedSafetyGate({ legacyConflictActive: true, quotaLatched: true, scheduleStopped: true }),
    );
    assert.equal(legacyBeatsQuota.blockingReason, 'legacy_conflict');
    assert.equal(legacyBeatsQuota.holdBothGenerations, true);

    const quotaBeatsSchedule = evaluateSharedSafetyGate(
      allowedSafetyGate({ quotaLatched: true, scheduleStopped: true, staleSafetyActive: true }),
    );
    assert.equal(quotaBeatsSchedule.blockingReason, 'quota_latch');

    const scheduleBeatsStale = evaluateSharedSafetyGate(
      allowedSafetyGate({ scheduleStopped: true, staleSafetyActive: true, dryRun: true }),
    );
    assert.equal(scheduleBeatsStale.blockingReason, 'schedule_stop');

    const staleBeatsDryRun = evaluateSharedSafetyGate(
      allowedSafetyGate({ staleSafetyActive: true, dryRun: true }),
    );
    assert.equal(staleBeatsDryRun.blockingReason, 'stale_safety');

    const dryRunBeatsOptIn = evaluateSharedSafetyGate(
      allowedSafetyGate({ dryRun: true, projectMode: 'observe_only', capabilitySupported: false }),
    );
    assert.equal(dryRunBeatsOptIn.blockingReason, 'dry_run');
    assert.equal(dryRunBeatsOptIn.holdBothGenerations, false);

    const optInBeatsCap = evaluateSharedSafetyGate(
      allowedSafetyGate({ projectAllowAutoRotation: false, capabilitySupported: false }),
    );
    assert.equal(optInBeatsCap.blockingReason, 'project_opt_in_not_active');

    const capLast = evaluateSharedSafetyGate(
      allowedSafetyGate({ capabilitySupported: false }),
    );
    assert.equal(capLast.blockingReason, 'capability_unsupported');

    const policyMerged = evaluateSharedSafetyGate(
      allowedSafetyGate({ policyEvaluation: quotaBlockedPolicy }),
    );
    assert.equal(policyMerged.blockingReason, 'quota_latch');
    assert.equal(policyMerged.holdBothGenerations, true);
  });
});

describe('Strict CLI Wrappers & Arg Builders (Gap #2)', () => {
  it('builds deterministic arguments, omits --prompt when empty, and enforces --effort only with --model', () => {
    const withModel = buildAgentLaunchArgs({
      agent: 'codex',
      worktreeId: 'repo::/wt',
      surface: 'chat',
      model: 'gpt-6-astra',
      effort: 'high',
      prompt: 'Boot from handoff',
      retryLaunchOperationId: 'op_123',
    });
    assert.deepEqual(withModel, [
      'agent',
      'launch',
      '--environment',
      'local',
      '--agent',
      'codex',
      '--worktree',
      'id:repo::/wt',
      '--surface',
      'chat',
      '--model',
      'gpt-6-astra',
      '--effort',
      'high',
      '--prompt',
      'Boot from handoff',
      '--retry-launch',
      'op_123',
      '--json',
    ]);

    const emptyPrompt = buildAgentLaunchArgs({
      agent: 'codex',
      worktreeId: 'repo::/wt',
      surface: 'chat',
      model: 'gpt-6-astra',
      effort: 'high',
      prompt: '',
    });
    assert.equal(emptyPrompt.includes('--prompt'), false);

    const undefPrompt = buildAgentLaunchArgs({
      agent: 'codex',
      worktreeId: 'repo::/wt',
      surface: 'chat',
      model: 'gpt-6-astra',
      effort: 'high',
    });
    assert.equal(undefPrompt.includes('--prompt'), false);

    const effortWithoutModel = buildAgentLaunchArgs({
      agent: 'codex',
      worktreeId: 'repo::/wt',
      effort: 'high',
    });
    assert.equal(effortWithoutModel.includes('--effort'), false);
    assert.equal(effortWithoutModel.includes('--model'), false);

    assert.deepEqual(buildWorkerReleaseArgs('ctx_1', 'req_1'), [
      'orchestration',
      'worker-release',
      '--environment',
      'local',
      '--dispatch',
      'ctx_1',
      '--retry-request',
      'req_1',
      '--json',
    ]);

    assert.deepEqual(buildRunCreateArgs('Gen 2 objective', 'term_1', 'req_run_1'), [
      'orchestration',
      'run-create',
      '--environment',
      'local',
      '--objective',
      'Gen 2 objective',
      '--from',
      'term_1',
      '--retry-request',
      'req_run_1',
      '--json',
    ]);

    assert.deepEqual(buildTaskListArgs('run_1'), [
      'orchestration',
      'task-list',
      '--environment',
      'local',
      '--run',
      'run_1',
      '--json',
    ]);

    assert.deepEqual(buildGateListArgs('run_1'), [
      'orchestration',
      'gate-list',
      '--environment',
      'local',
      '--run',
      'run_1',
      '--json',
    ]);

    const tasks = parseOrchestrationTaskList({
      result: {
        tasks: [{ id: 'task_a', status: 'pending', title: 'Do A', dependsOn: ['task_b'] }],
      },
    });
    assert.deepEqual(tasks, [{ id: 'task_a', status: 'pending', title: 'Do A', dependsOn: ['task_b'] }]);

    const gates = parseOrchestrationGateList({
      result: {
        gates: [{ id: 'gate_1', task_id: 'task_a', status: 'open', title: 'Approve A' }],
      },
    });
    assert.deepEqual(gates, [{ id: 'gate_1', taskId: 'task_a', status: 'open', title: 'Approve A' }]);
  });

  it('strict list wrappers return ok=false on CLI error and preserve operationId on ambiguous launch errors', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'usage-guard-mock-orca-'));
    try {
      const mockBin = join(dir, 'mock-orca.mjs');
      writeFileSync(
        mockBin,
        `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'agent' && args[1] === 'launch') {
  process.stdout.write(JSON.stringify({
    ok: false,
    error: { message: 'launch_reply_lost', data: { operationId: 'op_retry_999' } }
  }));
  process.exit(1);
}
process.stderr.write('simulated cli failure');
process.exit(1);
`,
      );
      chmodSync(mockBin, 0o755);

      const bridge = new OrcaOrchestrationCliBridge({ orcaBin: mockBin, timeoutMs: 5_000 });

      const sessions = await bridge.listAgentSessionMetadataStrict();
      assert.equal(sessions.ok, false);
      if (!sessions.ok) assert.ok(sessions.error.length > 0);

      const tasks = await bridge.listRunTasksStrict('run_1');
      assert.equal(tasks.ok, false);

      const gates = await bridge.listRunGatesStrict('run_1');
      assert.equal(gates.ok, false);

      await assert.rejects(
        () => bridge.launchFreshAgent({ agent: 'codex', worktreeId: 'wt_1' }),
        (err: unknown) => {
          assert.ok(err instanceof OrchestrationMutationError);
          assert.equal(err.requestId, 'op_retry_999');
          return true;
        },
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('GenerationRotationEngine (Gap #1, Gap #2, AC-C, AC-A)', () => {
  it('persists coordinator binding across activeWorkers === 0 (Gap #1) and round-trips state', () => {
    const engine = new GenerationRotationEngine();
    const binding = makeBinding();
    engine.registerCoordinatorBinding(binding);

    // Even after drain sees 0 workers, coordinator binding MUST survive.
    const req = engine.requestRotation({
      rotationId: 'rot_zero_workers',
      projectId: binding.projectId,
      worktreeId: binding.worktreeId,
      role: 'coordinator',
      oldRunId: binding.runId,
      oldSessionId: binding.coordinatorSessionId,
      oldHandle: binding.coordinatorHandle,
      fromGeneration: 1,
      launchOperationId: 'op_1',
      fenceRequestId: 'fence_1',
      safetyGate: allowedSafetyGate(),
      now: 2_000,
    });
    assert.equal(req.ok, true);
    engine.startDrain({ rotationId: 'rot_zero_workers', generation: 1, safetyGate: allowedSafetyGate(), now: 2_100 });
    const drain = engine.evaluateDrain({
      rotationId: 'rot_zero_workers',
      generation: 1,
      safetyGate: allowedSafetyGate(),
      workerListResult: { ok: true, items: [] },
      sessionListResult: { ok: true, items: [] },
      taskListResult: { ok: true, items: [] },
      gateListResult: { ok: true, items: [] },
      now: 2_200,
    });
    assert.equal(drain.ok, true);
    assert.equal(drain.record?.phase, 'checkpoint_verified');

    const persisted = engine.exportState();
    const restored = new GenerationRotationEngine(persisted);
    const restoredBinding = restored.getCoordinatorBinding(binding.projectId, binding.runId);
    assert.ok(restoredBinding !== null);
    assert.equal(restoredBinding.coordinatorSessionId, 'sess_coord_1');
    assert.equal(restoredBinding.status, 'draining');
  });

  it('blocks drain completion when strict list fails, descendants are active, gates open, or verification runs', () => {
    const engine = new GenerationRotationEngine();
    engine.registerCoordinatorBinding(makeBinding());
    engine.requestRotation({
      rotationId: 'rot_drain',
      projectId: 'proj-alpha',
      worktreeId: 'repo::/wt/alpha',
      role: 'coordinator',
      oldRunId: 'run_gen1',
      oldSessionId: 'sess_coord_1',
      oldHandle: 'term_coord_1',
      fromGeneration: 1,
      launchOperationId: 'op_drain',
      fenceRequestId: 'fence_drain',
      safetyGate: allowedSafetyGate(),
      now: 1_000,
    });
    engine.startDrain({ rotationId: 'rot_drain', generation: 1, safetyGate: allowedSafetyGate(), now: 1_100 });

    // Failed worker list MUST block (never treated as 0 workers).
    const badWorkers = engine.evaluateDrain({
      rotationId: 'rot_drain',
      generation: 1,
      safetyGate: allowedSafetyGate(),
      workerListResult: { ok: false, error: 'orca_timeout' },
      sessionListResult: { ok: true, items: [] },
      taskListResult: { ok: true, items: [] },
      gateListResult: { ok: true, items: [] },
      now: 1_200,
    });
    assert.equal(badWorkers.ok, false);
    assert.equal(badWorkers.record?.phase, 'draining');
    assert.ok(badWorkers.reason.startsWith('strict_list_failed:workers:'));

    // Failed session list MUST block.
    const badSessions = engine.evaluateDrain({
      rotationId: 'rot_drain',
      generation: 1,
      safetyGate: allowedSafetyGate(),
      workerListResult: { ok: true, items: [] },
      sessionListResult: { ok: false, error: 'agent_list_failed' },
      taskListResult: { ok: true, items: [] },
      gateListResult: { ok: true, items: [] },
      now: 1_250,
    });
    assert.equal(badSessions.ok, false);
    assert.ok(badSessions.reason.startsWith('strict_list_failed:sessions:'));

    // Active descendant worker (different runId, linked via parentDispatchId) + open gate MUST block.
    const waiting = engine.evaluateDrain({
      rotationId: 'rot_drain',
      generation: 1,
      safetyGate: allowedSafetyGate(),
      workerListResult: {
        ok: true,
        items: [
          {
            dispatchId: 'ctx_parent',
            runId: 'run_gen1',
            taskId: 'task_1',
            outcome: 'succeeded',
            activity: 'idle',
            liveness: 'exited',
            keepOpen: true,
          },
          {
            dispatchId: 'ctx_grandchild',
            runId: 'run_child',
            taskId: 'task_2',
            parentDispatchId: 'ctx_parent',
            outcome: 'in_progress',
            activity: 'working',
            liveness: 'live',
          },
        ],
      },
      sessionListResult: { ok: true, items: [] },
      taskListResult: {
        ok: true,
        items: [
          { id: 'task_done', status: 'completed' },
          { id: 'task_todo', status: 'pending', dependsOn: ['task_done'] },
          { id: 'task_blocked', status: 'blocked', dependsOn: ['task_todo'] },
        ],
      },
      gateListResult: {
        ok: true,
        items: [{ id: 'gate_open', taskId: 'task_todo', status: 'open' }],
      },
      pendingQuestionsCount: 1,
      inFlightVerification: true,
      now: 1_300,
    });
    assert.equal(waiting.ok, false);
    assert.equal(waiting.reason, 'drain_waiting');
    assert.deepEqual(waiting.pendingWorkerDispatchIds, ['ctx_grandchild']);
    assert.deepEqual(waiting.openGateIds, ['gate_open']);
    assert.deepEqual(waiting.preservedKeepOpenDispatchIds, ['ctx_parent']);

    // Once grandchild settles, gate resolves, questions=0, verification=false -> checkpoint_verified.
    // Completed task excluded from carriedBacklogTaskIds; settled keepOpen preserved!
    const settled = engine.evaluateDrain({
      rotationId: 'rot_drain',
      generation: 1,
      safetyGate: allowedSafetyGate(),
      workerListResult: {
        ok: true,
        items: [
          {
            dispatchId: 'ctx_parent',
            runId: 'run_gen1',
            taskId: 'task_1',
            outcome: 'succeeded',
            activity: 'idle',
            liveness: 'exited',
            keepOpen: true,
          },
          {
            dispatchId: 'ctx_grandchild',
            runId: 'run_child',
            taskId: 'task_2',
            parentDispatchId: 'ctx_parent',
            outcome: 'succeeded',
            activity: 'idle',
            liveness: 'exited',
          },
        ],
      },
      sessionListResult: { ok: true, items: [] },
      taskListResult: {
        ok: true,
        items: [
          { id: 'task_done', status: 'completed' },
          { id: 'task_todo', status: 'pending', dependsOn: ['task_done'] },
          { id: 'task_blocked', status: 'blocked', dependsOn: ['task_todo'] },
        ],
      },
      gateListResult: {
        ok: true,
        items: [{ id: 'gate_open', taskId: 'task_todo', status: 'resolved' }],
      },
      pendingQuestionsCount: 0,
      inFlightVerification: false,
      now: 1_400,
    });
    assert.equal(settled.ok, true);
    assert.equal(settled.record?.phase, 'checkpoint_verified');
    assert.deepEqual(settled.record?.completedTaskIds, ['task_done']);
    assert.deepEqual(settled.record?.carriedBacklogTaskIds, ['task_todo', 'task_blocked']);
    assert.deepEqual(settled.record?.carriedDependencies, {
      task_todo: ['task_done'],
      task_blocked: ['task_todo'],
    });
    assert.deepEqual(settled.preservedKeepOpenDispatchIds, ['ctx_parent']);
  });

  it('executes full happy-path rotation with verified hard fence', () => {
    const engine = new GenerationRotationEngine();
    engine.registerCoordinatorBinding(makeBinding());

    const r1 = engine.requestRotation({
      rotationId: 'rot_happy',
      projectId: 'proj-alpha',
      worktreeId: 'repo::/wt/alpha',
      role: 'coordinator',
      oldRunId: 'run_gen1',
      oldSessionId: 'sess_coord_1',
      oldHandle: 'term_coord_1',
      fromGeneration: 1,
      launchOperationId: 'op_happy',
      fenceRequestId: 'fence_happy',
      safetyGate: allowedSafetyGate(),
      now: 100,
    });
    assert.equal(r1.record?.phase, 'requested');

    const r2 = engine.startDrain({
      rotationId: 'rot_happy',
      generation: 1,
      safetyGate: allowedSafetyGate(),
      now: 200,
    });
    assert.equal(r2.record?.phase, 'draining');
    assert.equal(engine.checkDispatchFence({ terminalId: 'term_coord_1' })?.fenced, true);

    const r3 = engine.evaluateDrain({
      rotationId: 'rot_happy',
      generation: 1,
      safetyGate: allowedSafetyGate(),
      workerListResult: { ok: true, items: [] },
      sessionListResult: { ok: true, items: [] },
      taskListResult: {
        ok: true,
        items: [
          { id: 't1', status: 'completed' },
          { id: 't2', status: 'pending' },
        ],
      },
      gateListResult: { ok: true, items: [] },
      now: 300,
    });
    assert.equal(r3.record?.phase, 'checkpoint_verified');

    const r4 = engine.prepareCandidate({
      rotationId: 'rot_happy',
      generation: 1,
      safetyGate: allowedSafetyGate(),
      candidate: makeCandidate(),
      now: 400,
    });
    assert.equal(r4.record?.phase, 'candidate_prepared');

    // Dual-execution invariant: cannot activate before old generation is fenced.
    const prematureActivate = engine.activateNewGeneration({
      rotationId: 'rot_happy',
      generation: 1,
      launchOperationId: 'op_happy',
      safetyGate: allowedSafetyGate(),
      launchResult: { kind: 'launched', newRunId: 'run_gen2', newSessionId: 'sess_2', newHandle: 'term_2' },
      now: 450,
    });
    assert.equal(prematureActivate.ok, false);
    assert.equal(prematureActivate.reason, 'dual_execution_prevented:old_generation_not_fenced');

    const r5 = engine.fenceOldGeneration({
      rotationId: 'rot_happy',
      generation: 1,
      safetyGate: allowedSafetyGate(),
      fenceVerified: true,
      now: 500,
    });
    assert.equal(r5.record?.phase, 'old_fenced');
    assert.equal(engine.getCoordinatorBinding('proj-alpha', 'run_gen1')?.status, 'fenced');

    const r6 = engine.activateNewGeneration({
      rotationId: 'rot_happy',
      generation: 1,
      launchOperationId: 'op_happy',
      safetyGate: allowedSafetyGate(),
      launchResult: { kind: 'launched', newRunId: 'run_gen2', newSessionId: 'sess_2', newHandle: 'term_2' },
      now: 600,
    });
    assert.equal(r6.record?.phase, 'new_active');
    assert.equal(engine.getCoordinatorBinding('proj-alpha', 'run_gen2')?.generation, 2);
    assert.equal(engine.getCoordinatorBinding('proj-alpha', 'run_gen2')?.status, 'active');

    // Old coordinator remains fenced during new_active; new coordinator is allowed.
    assert.equal(engine.checkDispatchFence({ terminalId: 'term_coord_1' })?.fenced, true);
    assert.equal(engine.checkDispatchFence({ runId: 'run_gen1' })?.fenced, true);
    assert.equal(engine.checkDispatchFence({ terminalId: 'term_2' }), null);
    assert.equal(engine.checkDispatchFence({ runId: 'run_gen2' }), null);
    // Workspace-only launch (no runId/terminalId) is NOT blocked by retiring old gen once new gen is active.
    assert.equal(engine.checkDispatchFence({ workspaceId: 'repo::/wt/alpha', agent: 'claude' }), null);

    // Old-generation beginCleanup/commitRotation MUST be rejected (must match toGeneration === 2).
    const badCleanup = engine.beginCleanup({ rotationId: 'rot_happy', generation: 1, now: 650 });
    assert.equal(badCleanup.ok, false);
    assert.equal(badCleanup.reason, 'stale_event_rejected:obsolete_generation');

    const r7 = engine.beginCleanup({ rotationId: 'rot_happy', generation: 2, now: 700 });
    assert.equal(r7.record?.phase, 'cleanup_pending');

    const badCommit = engine.commitRotation({ rotationId: 'rot_happy', generation: 1, now: 750 });
    assert.equal(badCommit.ok, false);
    assert.equal(badCommit.reason, 'stale_event_rejected:obsolete_generation');

    const r8 = engine.commitRotation({ rotationId: 'rot_happy', generation: 2, now: 800 });
    assert.equal(r8.record?.phase, 'committed');
    assert.equal(engine.getCoordinatorBinding('proj-alpha', 'run_gen1')?.status, 'retired');
    assert.equal(engine.getCoordinatorBinding('proj-alpha', 'run_gen2')?.status, 'active');
    assert.equal(r8.record?.events.length, 8);
    // Retired old Run ID remains permanently fenced even AFTER commit!
    assert.equal(engine.checkDispatchFence({ runId: 'run_gen1' })?.fenced, true);
    assert.match(engine.checkDispatchFence({ runId: 'run_gen1' })?.reason ?? '', /retired_run_fenced/);
    assert.equal(engine.checkDispatchFence({ runId: 'run_gen2' }), null);
  });

  it('fails closed on Native Chat when hard fence is unavailable until explicit operator confirmation', () => {
    const engine = new GenerationRotationEngine();
    engine.registerCoordinatorBinding(makeBinding({ surface: 'chat', coordinatorHandle: null }));

    engine.requestRotation({
      rotationId: 'rot_chat',
      projectId: 'proj-alpha',
      worktreeId: 'repo::/wt/alpha',
      role: 'coordinator',
      oldRunId: 'run_gen1',
      oldSessionId: 'sess_coord_1',
      oldHandle: null,
      fromGeneration: 1,
      launchOperationId: 'op_chat',
      fenceRequestId: 'fence_chat',
      safetyGate: allowedSafetyGate(),
      now: 100,
    });
    engine.startDrain({ rotationId: 'rot_chat', generation: 1, safetyGate: allowedSafetyGate(), now: 200 });
    engine.evaluateDrain({
      rotationId: 'rot_chat',
      generation: 1,
      safetyGate: allowedSafetyGate(),
      workerListResult: { ok: true, items: [] },
      sessionListResult: { ok: true, items: [] },
      taskListResult: { ok: true, items: [] },
      gateListResult: { ok: true, items: [] },
      now: 300,
    });
    engine.prepareCandidate({
      rotationId: 'rot_chat',
      generation: 1,
      safetyGate: allowedSafetyGate(),
      candidate: makeCandidate({
        surface: 'chat',
        safeRetirementFenceCapability: 'manual_confirmation_required',
      }),
      now: 400,
    });

    const blocked = engine.fenceOldGeneration({
      rotationId: 'rot_chat',
      generation: 1,
      safetyGate: allowedSafetyGate(),
      fenceVerified: false,
      now: 500,
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.record?.phase, 'blocked');
    assert.equal(blocked.record?.blockReason, 'native_chat_hard_fence_unavailable');

    // Safety hold clear MUST NOT bypass native_chat_hard_fence_unavailable.
    const bypass = engine.resumeFromSafetyHold({
      rotationId: 'rot_chat',
      generation: 1,
      safetyGate: allowedSafetyGate(),
      now: 520,
    });
    assert.equal(bypass.ok, false);
    assert.equal(bypass.reason, 'native_chat_hard_fence_unavailable');

    // Refuse operator confirmation while old Native Chat is working or unknown!
    const workingReject = engine.confirmOldGenerationFenced({
      rotationId: 'rot_chat',
      generation: 1,
      operatorId: 'user-1',
      oldSessionState: 'working',
      safetyGate: allowedSafetyGate(),
      now: 550,
    });
    assert.equal(workingReject.ok, false);
    assert.equal(workingReject.reason, 'old_session_still_working');

    const unknownReject = engine.confirmOldGenerationFenced({
      rotationId: 'rot_chat',
      generation: 1,
      operatorId: 'user-1',
      oldSessionState: 'unknown',
      safetyGate: allowedSafetyGate(),
      now: 560,
    });
    assert.equal(unknownReject.ok, false);
    assert.equal(unknownReject.reason, 'old_session_state_unknown');

    // Explicit operator confirmation with verified non-working state unblocks old_fenced -> new_active.
    const confirmed = engine.confirmOldGenerationFenced({
      rotationId: 'rot_chat',
      generation: 1,
      operatorId: 'user-1',
      oldSessionState: 'idle',
      safetyGate: allowedSafetyGate(),
      now: 600,
    });
    assert.equal(confirmed.ok, true);
    assert.equal(confirmed.record?.phase, 'old_fenced');
    assert.equal(confirmed.record?.operatorFenceConfirmed, true);

    const activated = engine.activateNewGeneration({
      rotationId: 'rot_chat',
      generation: 1,
      launchOperationId: 'op_chat',
      safetyGate: allowedSafetyGate(),
      launchResult: { kind: 'launched', newRunId: 'run_chat_2', newSessionId: 'sess_chat_2', newHandle: null },
      now: 700,
    });
    assert.equal(activated.ok, true);
    assert.equal(activated.record?.phase, 'new_active');
  });

  it('preempts mid-rotation on all hard stop reasons and holds BOTH generations safely', () => {
    const stopReasons: Array<keyof SharedSafetyGateInput> = [
      'manualPaused',
      'legacyConflictActive',
      'quotaLatched',
      'scheduleStopped',
      'staleSafetyActive',
    ];

    for (const stopKey of stopReasons) {
      const engine = new GenerationRotationEngine();
      engine.registerCoordinatorBinding(makeBinding());
      engine.requestRotation({
        rotationId: `rot_stop_${stopKey}`,
        projectId: 'proj-alpha',
        worktreeId: 'repo::/wt/alpha',
        role: 'coordinator',
        oldRunId: 'run_gen1',
        oldSessionId: 'sess_coord_1',
        oldHandle: 'term_coord_1',
        fromGeneration: 1,
        launchOperationId: `op_${stopKey}`,
        fenceRequestId: `fence_${stopKey}`,
        safetyGate: allowedSafetyGate(),
        now: 100,
      });
      engine.startDrain({
        rotationId: `rot_stop_${stopKey}`,
        generation: 1,
        safetyGate: allowedSafetyGate(),
        now: 200,
      });
      engine.evaluateDrain({
        rotationId: `rot_stop_${stopKey}`,
        generation: 1,
        safetyGate: allowedSafetyGate(),
        workerListResult: { ok: true, items: [] },
        sessionListResult: { ok: true, items: [] },
        taskListResult: { ok: true, items: [] },
        gateListResult: { ok: true, items: [] },
        now: 300,
      });
      engine.prepareCandidate({
        rotationId: `rot_stop_${stopKey}`,
        generation: 1,
        safetyGate: allowedSafetyGate(),
        candidate: makeCandidate(),
        now: 400,
      });

      const preempted = engine.fenceOldGeneration({
        rotationId: `rot_stop_${stopKey}`,
        generation: 1,
        safetyGate: allowedSafetyGate({ [stopKey]: true }),
        fenceVerified: true,
        now: 500,
      });
      assert.equal(preempted.ok, false);
      assert.equal(preempted.record?.phase, 'blocked');
      assert.equal(preempted.record?.holdBothGenerations, true);

      // Even operator confirmation MUST NOT bypass an active safety stop!
      const blockedConfirm = engine.confirmOldGenerationFenced({
        rotationId: `rot_stop_${stopKey}`,
        generation: 1,
        safetyGate: allowedSafetyGate({ [stopKey]: true }),
        now: 550,
      });
      assert.equal(blockedConfirm.ok, false);
      assert.equal(blockedConfirm.record?.holdBothGenerations, true);

      const fences = engine.getActiveDispatchFences();
      assert.ok(fences.some((f) => f.scope === 'both_generations'));

      // After stop clears, resumeFromSafetyHold restores candidate_prepared.
      const resumed = engine.resumeFromSafetyHold({
        rotationId: `rot_stop_${stopKey}`,
        generation: 1,
        safetyGate: allowedSafetyGate(),
        now: 600,
      });
      assert.equal(resumed.ok, true);
      assert.equal(resumed.record?.phase, 'candidate_prepared');
      assert.equal(resumed.record?.holdBothGenerations, false);
    }
  });

  it('fences uncertain launch outcomes permanently against auto-relaunch, handles rollback safely, and rejects stale events', () => {
    const engine = new GenerationRotationEngine();
    engine.registerCoordinatorBinding(makeBinding());
    engine.requestRotation({
      rotationId: 'rot_uncertain',
      projectId: 'proj-alpha',
      worktreeId: 'repo::/wt/alpha',
      role: 'coordinator',
      oldRunId: 'run_gen1',
      oldSessionId: 'sess_coord_1',
      oldHandle: 'term_coord_1',
      fromGeneration: 1,
      launchOperationId: 'op_uncertain',
      fenceRequestId: 'fence_uncertain',
      safetyGate: allowedSafetyGate(),
      now: 100,
    });
    engine.startDrain({ rotationId: 'rot_uncertain', generation: 1, safetyGate: allowedSafetyGate(), now: 200 });
    engine.evaluateDrain({
      rotationId: 'rot_uncertain',
      generation: 1,
      safetyGate: allowedSafetyGate(),
      workerListResult: { ok: true, items: [] },
      sessionListResult: { ok: true, items: [] },
      taskListResult: { ok: true, items: [] },
      gateListResult: { ok: true, items: [] },
      now: 300,
    });
    engine.prepareCandidate({
      rotationId: 'rot_uncertain',
      generation: 1,
      safetyGate: allowedSafetyGate(),
      candidate: makeCandidate(),
      now: 400,
    });
    engine.fenceOldGeneration({
      rotationId: 'rot_uncertain',
      generation: 1,
      safetyGate: allowedSafetyGate(),
      fenceVerified: true,
      now: 500,
    });

    const uncertain = engine.activateNewGeneration({
      rotationId: 'rot_uncertain',
      generation: 1,
      launchOperationId: 'op_uncertain',
      safetyGate: allowedSafetyGate(),
      launchResult: { kind: 'uncertain', error: 'timeout_after_send', operationId: 'op_uncertain' },
      now: 600,
    });
    assert.equal(uncertain.ok, false);
    assert.equal(uncertain.record?.launchOutcomeUncertain, true);
    assert.equal(uncertain.record?.phase, 'blocked');
    assert.equal(engine.getActiveDispatchFences()[0]?.scope, 'uncertain_launch');

    // Attempted relaunch MUST be rejected.
    const relaunch = engine.activateNewGeneration({
      rotationId: 'rot_uncertain',
      generation: 1,
      launchOperationId: 'op_uncertain',
      safetyGate: allowedSafetyGate(),
      launchResult: { kind: 'launched', newRunId: 'dup_run', newSessionId: 'dup_s', newHandle: 'dup_t' },
      now: 700,
    });
    assert.equal(relaunch.ok, false);
    assert.equal(relaunch.reason, 'launch_outcome_uncertain_fenced');

    // Late event from older generation (0 < 1) MUST be rejected.
    const staleGen = engine.beginCleanup({ rotationId: 'rot_uncertain', generation: 0, now: 800 });
    assert.equal(staleGen.ok, false);
    assert.equal(staleGen.reason, 'stale_event_rejected:obsolete_generation');

    // Rollback after fence holds safely (does NOT re-enable old generation).
    const rbAfterFence = engine.rollbackRotation({
      rotationId: 'rot_uncertain',
      generation: 1,
      reason: 'operator_abort',
      now: 900,
    });
    assert.equal(rbAfterFence.ok, true);
    assert.equal(rbAfterFence.record?.holdBothGenerations, true);
    assert.equal(engine.getCoordinatorBinding('proj-alpha', 'run_gen1')?.status, 'fenced');

    // Rollback BEFORE fence re-enables old generation cleanly.
    const engine2 = new GenerationRotationEngine();
    engine2.registerCoordinatorBinding(makeBinding());
    engine2.requestRotation({
      rotationId: 'rot_pre_fence',
      projectId: 'proj-alpha',
      worktreeId: 'repo::/wt/alpha',
      role: 'coordinator',
      oldRunId: 'run_gen1',
      oldSessionId: 'sess_coord_1',
      oldHandle: 'term_coord_1',
      fromGeneration: 1,
      launchOperationId: 'op_pre',
      fenceRequestId: 'fence_pre',
      safetyGate: allowedSafetyGate(),
      now: 100,
    });
    engine2.startDrain({ rotationId: 'rot_pre_fence', generation: 1, safetyGate: allowedSafetyGate(), now: 200 });
    const rbBefore = engine2.rollbackRotation({
      rotationId: 'rot_pre_fence',
      generation: 1,
      reason: 'cancelled_before_fence',
      now: 300,
    });
    assert.equal(rbBefore.ok, true);
    assert.equal(rbBefore.record?.holdBothGenerations, false);
    assert.equal(engine2.getCoordinatorBinding('proj-alpha', 'run_gen1')?.status, 'active');
    assert.equal(engine2.checkDispatchFence({ terminalId: 'term_coord_1' }), null);
  });
});

describe('HookGuard + RotationFence Priority Invariants', () => {
  it('blocks fenced old coordinator while self-exempting Usage Guard transactions and keeping policy priority above fence', () => {
    const engine = new GenerationRotationEngine();
    engine.registerCoordinatorBinding(makeBinding());
    engine.requestRotation({
      rotationId: 'rot_hook',
      projectId: 'proj-alpha',
      worktreeId: 'repo::/wt/alpha',
      role: 'coordinator',
      oldRunId: 'run_gen1',
      oldSessionId: 'sess_coord_1',
      oldHandle: 'term_coord_1',
      fromGeneration: 1,
      launchOperationId: 'op_hook',
      fenceRequestId: 'fence_hook',
      safetyGate: allowedSafetyGate(),
      now: 100,
    });
    engine.startDrain({ rotationId: 'rot_hook', generation: 1, safetyGate: allowedSafetyGate(), now: 200 });

    const tx = new ControlTransactionRegistry();
    let currentPolicy: PolicyEvaluation = clearPolicy;
    const guard = new HookGuard({
      dryRun: false,
      transactions: tx,
      getPolicyForTerminal: () => currentPolicy,
      getPolicyForLaunch: () => currentPolicy,
      getRotationFence: (target) => engine.checkDispatchFence(target),
    });

    // Fenced old coordinator send/prompt/launch/tool are denied synchronously.
    assert.equal(
      guard.onTerminalSend({ terminalId: 'term_coord_1', text: 'dispatch more', enter: true }).action,
      'deny',
    );
    assert.equal(
      guard.onAgentPromptBefore({ terminalId: 'term_coord_1', prompt: 'keep going' }).action,
      'deny',
    );
    assert.equal(
      guard.onAgentLaunchBefore({ workspaceId: 'repo::/wt/alpha', agent: 'claude', runId: 'run_gen1' }).action,
      'deny',
    );
    assert.equal(
      guard.onAgentToolBefore({ terminalId: 'term_coord_1', agent: 'claude' }).action,
      'deny',
    );

    // Self-origin Usage Guard transaction MUST still pass through.
    tx.register({
      kind: 'resume',
      workspaceId: 'repo::/wt/alpha',
      agent: 'claude',
      runId: 'run_gen2',
    });
    const selfLaunch = guard.onAgentLaunchBefore({
      workspaceId: 'repo::/wt/alpha',
      agent: 'claude',
      runId: 'run_gen2',
    });
    assert.equal(selfLaunch.action, 'allow');
    assert.equal(selfLaunch.reason, 'self_origin_resume');

    // PolicyEvaluation stop (quota) MUST take priority over rotation fence message.
    currentPolicy = quotaBlockedPolicy;
    const quotaDeny = guard.onTerminalSend({ terminalId: 'term_coord_1', text: 'hi', enter: true });
    assert.equal(quotaDeny.action, 'deny');
    if (quotaDeny.action === 'deny') {
      assert.ok(quotaDeny.deny.includes('quota:codex:default:session'));
    }

    // dryRun=true reports dryRunWouldDeny without hard blocking.
    const dryGuard = new HookGuard({
      dryRun: true,
      transactions: new ControlTransactionRegistry(),
      getPolicyForTerminal: () => clearPolicy,
      getPolicyForLaunch: () => clearPolicy,
      getRotationFence: (target) => engine.checkDispatchFence(target),
    });
    const dryDecision = dryGuard.onTerminalSend({ terminalId: 'term_coord_1', text: 'hi', enter: true });
    assert.equal(dryDecision.action, 'allow');
    assert.equal(dryDecision.dryRunWouldDeny, true);
  });
});

describe('PersistentGuardStore v1 -> v2 Seamless Migration', () => {
  it('migrates v1 state with healthy=true, persists v2 fields, and still rejects corrupt/unknown versions', async () => {
    const v1State = {
      schemaVersion: 1,
      config: {
        enabled: true,
        dryRun: false,
        autoResume: true,
        allowContinuationPrompt: false,
        continuationPromptTemplate: '',
        readIntervalSeconds: 30,
        freshness: {
          freshThresholdMs: 300_000,
          staleThresholdMs: 900_000,
          staleSafetyAction: 'warn_and_block_resume',
        },
        locale: 'ja',
        statusBarMode: 'detailed',
        providers: [{ providerId: 'codex', enabled: true }],
        quotaRules: [],
        scheduleRules: [],
        authorizedCallersByRun: { run_1: 'term_1' },
        autoBindVacantRuns: true,
        allowedRunIds: ['run_1'],
      },
      quotaLatches: {},
      activeScheduleStops: {},
      trackedOrchestration: {},
      sessionLedger: {},
      observedIdentities: {},
      manualPausedTargets: ['codex'],
      overrides: [],
      auditEntries: [],
      lastReconciledAt: 1_700_000_000_000,
    };

    const mem = new Map<string, unknown>([[STORAGE_KEYS.state, v1State]]);
    const backend: StorageBackend = {
      async get(key) {
        return mem.get(key) ?? null;
      },
      async set(key, value) {
        mem.set(key, JSON.parse(JSON.stringify(value)));
      },
    };

    const store = new PersistentGuardStore(backend);
    const loaded = await store.loadWithStatus();
    assert.equal(loaded.healthy, true);
    assert.equal(loaded.error, null);
    assert.equal(loaded.state.schemaVersion, STORE_SCHEMA_VERSION);
    assert.equal(STORE_SCHEMA_VERSION, 2);
    // All v1 fields preserved!
    assert.equal(loaded.state.config.dryRun, false);
    assert.equal(loaded.state.config.autoResume, true);
    assert.equal(loaded.state.config.readIntervalSeconds, 30);
    assert.equal(loaded.state.config.locale, 'ja');
    assert.deepEqual(loaded.state.manualPausedTargets, ['codex']);
    assert.deepEqual(loaded.state.config.authorizedCallersByRun, { run_1: 'term_1' });
    // Opt-in safe defaults added!
    assert.equal(loaded.state.config.contextGuard?.defaultMode, 'observe_only');
    assert.deepEqual(loaded.state.config.contextGuard?.projectOverrides, {});
    assert.deepEqual(loaded.state.coordinatorGenerations, {});
    assert.deepEqual(loaded.state.activeRotations, {});
    assert.deepEqual(loaded.state.projectMigrations, {});

    // Persist v2 fields and reload.
    const binding = makeBinding();
    const bindingKey = makeCoordinatorBindingKey(binding.projectId, binding.runId);
    const engine = new GenerationRotationEngine();
    engine.registerCoordinatorBinding(binding);
    const exported = engine.exportState();

    await store.save({
      ...loaded.state,
      coordinatorGenerations: exported.coordinatorGenerations,
      activeRotations: exported.activeRotations,
      projectMigrations: {
        'proj-alpha': {
          projectRoot: '/wt/alpha',
          lastDryRunAt: 1_000,
          lastAppliedAt: null,
          backupManifestPath: null,
          lastHandoffHash: 'sha256:xyz',
          status: 'dry_run_ready',
          lastError: null,
        },
      },
    });
    const reloaded = await store.loadWithStatus();
    assert.equal(reloaded.healthy, true);
    assert.equal(reloaded.state.coordinatorGenerations?.[bindingKey]?.coordinatorSessionId, 'sess_coord_1');
    assert.equal(reloaded.state.projectMigrations?.['proj-alpha']?.status, 'dry_run_ready');

    // Corrupt / unknown schema versions MUST still fail safe!
    for (const bad of [{ schemaVersion: 0 }, { schemaVersion: 99 }, { schemaVersion: '2' }, 'corrupt']) {
      mem.set(STORAGE_KEYS.state, bad);
      const res = await store.loadWithStatus();
      assert.equal(res.healthy, false);
      assert.equal(res.error, 'storage_schema_mismatch_or_corrupt');
      assert.equal(res.state.config.dryRun, true);
      assert.equal(res.state.config.autoResume, false);
      assert.deepEqual(res.state.trackedOrchestration, createDefaultPersistedState().trackedOrchestration);
      const direct = hydratePersistedState(bad);
      assert.equal(direct.config.dryRun, true);
      assert.equal(direct.config.autoResume, false);
    }
  });

  it('H1 P1-8: rejects corrupt v2 shapes (activeRotations null entry / array / bad retiredRunIds)', async () => {
    const mem = new Map<string, unknown>();
    const backend: StorageBackend = {
      async get(key) {
        return mem.get(key) ?? null;
      },
      async set(key, value) {
        mem.set(key, JSON.parse(JSON.stringify(value)));
      },
    };
    const store = new PersistentGuardStore(backend);
    const badV2Payloads = [
      { schemaVersion: 2, activeRotations: { x: null } },
      { schemaVersion: 2, activeRotations: [] },
      { schemaVersion: 2, coordinatorGenerations: [] },
      { schemaVersion: 2, projectMigrations: { p: null } },
      { schemaVersion: 2, retiredRunIds: 'run_1' },
      { schemaVersion: 2, retiredRunIds: [123] },
    ];
    for (const payload of badV2Payloads) {
      mem.set(STORAGE_KEYS.state, payload);
      const res = await store.loadWithStatus();
      assert.equal(res.healthy, false, `Expected corrupt payload rejected: ${JSON.stringify(payload)}`);
      assert.equal(res.error, 'storage_schema_mismatch_or_corrupt');
      assert.equal(res.state.config.dryRun, true);
      assert.equal(res.state.config.autoResume, false);
    }

    // GenerationRotationEngine tolerates corrupt input without throwing TypeError.
    assert.doesNotThrow(() => new GenerationRotationEngine({ activeRotations: { x: null }, coordinatorGenerations: [] }));
    assert.doesNotThrow(() => new GenerationRotationEngine(null));
  });
});

describe('H1 Rotation & CLI Hardening (P1-7, P2-1, P2-2)', () => {
  it('treats unknown gate status as OPEN and fences workspace across different candidate Run IDs while launchOutcomeUncertain', () => {
    const engine = new GenerationRotationEngine();
    engine.registerCoordinatorBinding(makeBinding());
    engine.requestRotation({
      rotationId: 'rot_h1',
      projectId: 'proj-alpha',
      worktreeId: 'repo::/wt/alpha',
      role: 'coordinator',
      oldRunId: 'run_gen1',
      oldSessionId: 'sess_coord_1',
      oldHandle: 'term_coord_1',
      fromGeneration: 1,
      launchOperationId: 'op_h1',
      fenceRequestId: 'fence_h1',
      safetyGate: allowedSafetyGate(),
      now: 100,
    });
    engine.startDrain({ rotationId: 'rot_h1', generation: 1, safetyGate: allowedSafetyGate(), now: 200 });

    // Unknown gate status MUST be treated as OPEN (blocking drain)!
    const unknownGate = engine.evaluateDrain({
      rotationId: 'rot_h1',
      generation: 1,
      safetyGate: allowedSafetyGate(),
      workerListResult: { ok: true, items: [] },
      sessionListResult: { ok: true, items: [] },
      taskListResult: { ok: true, items: [] },
      gateListResult: { ok: true, items: [{ id: 'g_weird', taskId: null, status: 'mystery_state' }] },
      now: 250,
    });
    assert.equal(unknownGate.ok, false);
    assert.equal(unknownGate.reason, 'drain_waiting');
    assert.deepEqual(unknownGate.openGateIds, ['g_weird']);

    // Explicitly closed gate settles drain
    const closedGate = engine.evaluateDrain({
      rotationId: 'rot_h1',
      generation: 1,
      safetyGate: allowedSafetyGate(),
      workerListResult: { ok: true, items: [] },
      sessionListResult: { ok: true, items: [] },
      taskListResult: { ok: true, items: [] },
      gateListResult: { ok: true, items: [{ id: 'g_weird', taskId: null, status: 'approved' }] },
      now: 300,
    });
    assert.equal(closedGate.ok, true);

    engine.prepareCandidate({
      rotationId: 'rot_h1',
      generation: 1,
      safetyGate: allowedSafetyGate(),
      candidate: makeCandidate(),
      now: 350,
    });
    engine.fenceOldGeneration({
      rotationId: 'rot_h1',
      generation: 1,
      safetyGate: allowedSafetyGate(),
      fenceVerified: true,
      now: 400,
    });

    // Durable pre-launch journal marks uncertainty BEFORE external launch side effect
    const pending = engine.markLaunchPending('rot_h1', 'op_h1', 420);
    assert.equal(pending.ok, true);
    assert.equal(pending.record?.launchOutcomeUncertain, true);

    // While launchOutcomeUncertain === true, workspace MUST be fenced EVEN for a different candidate runId!
    const crossRunFence = engine.checkDispatchFence({
      workspaceId: 'repo::/wt/alpha',
      runId: 'run_different_candidate',
      agent: 'claude',
    });
    assert.equal(crossRunFence?.fenced, true);

    // Verified launch receipt clears uncertainty from pending journal
    const activated = engine.activateNewGeneration({
      rotationId: 'rot_h1',
      generation: 1,
      launchOperationId: 'op_h1',
      safetyGate: allowedSafetyGate(),
      launchResult: { kind: 'launched', newRunId: 'run_gen2', newSessionId: 'sess_2', newHandle: 'term_2' },
      verifiedLaunchReceipt: true,
      now: 450,
    });
    assert.equal(activated.ok, true);
    assert.equal(activated.record?.launchOutcomeUncertain, false);
  });

  it('strict CLI parsers reject malformed success payloads missing agents/tasks/gates arrays', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'usage-guard-malformed-orca-'));
    try {
      const mockBin = join(dir, 'mock-orca.mjs');
      writeFileSync(
        mockBin,
        `#!/usr/bin/env node
process.stdout.write(JSON.stringify({ ok: true, result: { unexpected: true } }));
`,
      );
      chmodSync(mockBin, 0o755);
      const bridge = new OrcaOrchestrationCliBridge({ orcaBin: mockBin, timeoutMs: 5_000 });

      const sessions = await bridge.listAgentSessionMetadataStrict();
      assert.equal(sessions.ok, false);
      if (!sessions.ok) assert.equal(sessions.error, 'malformed_response_shape');

      const tasks = await bridge.listRunTasksStrict('run_1');
      assert.equal(tasks.ok, false);
      if (!tasks.ok) assert.equal(tasks.error, 'malformed_response_shape');

      const gates = await bridge.listRunGatesStrict('run_1');
      assert.equal(gates.ok, false);
      if (!gates.ok) assert.equal(gates.error, 'malformed_response_shape');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Option B Cooperative Auto-Rotation & Store v2 retiredSessionIds', () => {
  it('verifies non-working states, permanently fences oldRunId & oldSessionId on cooperative fence, and preserves fences on partial hydrate', () => {
    assert.equal(isVerifiedNonWorkingSessionState('done'), true);
    assert.equal(isVerifiedNonWorkingSessionState('idle'), true);
    assert.equal(isVerifiedNonWorkingSessionState('exited'), true);
    assert.equal(isVerifiedNonWorkingSessionState('closed'), true);
    assert.equal(isVerifiedNonWorkingSessionState('missing'), true);
    assert.equal(isVerifiedNonWorkingSessionState('working'), false);
    assert.equal(isVerifiedNonWorkingSessionState('waiting'), false);
    assert.equal(isVerifiedNonWorkingSessionState('unknown'), false);
    assert.equal(isVerifiedNonWorkingSessionState(null), false);
    assert.ok(COORDINATOR_RETIREMENT_PROMPT.includes('RETIRED'));

    const engine = new GenerationRotationEngine();
    engine.registerCoordinatorBinding(makeBinding({ surface: 'chat', coordinatorHandle: null }));
    engine.requestRotation({
      rotationId: 'rot_coop_ok',
      projectId: 'proj-alpha',
      worktreeId: 'repo::/wt/alpha',
      role: 'coordinator',
      oldRunId: 'run_gen1',
      oldSessionId: 'sess_coord_1',
      oldHandle: null,
      fromGeneration: 1,
      launchOperationId: 'op_coop_ok',
      fenceRequestId: 'fence_coop_ok',
      safetyGate: allowedSafetyGate(),
      now: 1_000,
    });
    engine.startDrain({ rotationId: 'rot_coop_ok', generation: 1, safetyGate: allowedSafetyGate(), now: 1_100 });
    engine.evaluateDrain({
      rotationId: 'rot_coop_ok',
      generation: 1,
      safetyGate: allowedSafetyGate(),
      workerListResult: { ok: true, items: [] },
      sessionListResult: { ok: true, items: [] },
      taskListResult: { ok: true, items: [] },
      gateListResult: { ok: true, items: [] },
      now: 1_200,
    });
    engine.prepareCandidate({
      rotationId: 'rot_coop_ok',
      generation: 1,
      safetyGate: allowedSafetyGate(),
      candidate: makeCandidate({ surface: 'chat', safeRetirementFenceCapability: 'cooperative_now_fence' }),
      now: 1_300,
    });

    const fenced = engine.fenceOldGeneration({
      rotationId: 'rot_coop_ok',
      generation: 1,
      safetyGate: allowedSafetyGate(),
      fenceVerified: true,
      oldSessionState: 'done',
      now: 1_400,
    });
    assert.equal(fenced.ok, true);
    assert.equal(fenced.record?.phase, 'old_fenced');
    // Reversible pre-commit fence: oldRunId / oldSessionId are fenced via the active rotation,
    // NOT permanently retired until activateNewGeneration confirms verification and enters new_active.
    assert.equal(engine.isRunRetired('run_gen1'), false);
    assert.equal(engine.isSessionRetired('sess_coord_1'), false);
    assert.equal(engine.checkDispatchFence({ runId: 'run_gen1' })?.fenced, true);
    assert.equal(engine.checkDispatchFence({ sessionId: 'sess_coord_1' })?.fenced, true);
    assert.equal(engine.checkDispatchFence({ terminalId: 'sess_coord_1' })?.fenced, true);

    const activated = engine.activateNewGeneration({
      rotationId: 'rot_coop_ok',
      generation: 1,
      launchOperationId: 'op_coop_ok',
      safetyGate: allowedSafetyGate(),
      launchResult: {
        kind: 'launched',
        newRunId: 'run_gen2',
        newSessionId: 'sess_coord_2',
        newHandle: null,
      },
      verifiedLaunchReceipt: true,
      now: 1_500,
    });
    assert.equal(activated.ok, true);
    assert.equal(activated.record?.phase, 'new_active');
    assert.equal(engine.isRunRetired('run_gen1'), true);
    assert.equal(engine.isSessionRetired('sess_coord_1'), true);

    // Partial re-hydration omitting retired arrays must NOT clear permanent fences.
    const exported = engine.exportState();
    engine.hydrateState({
      coordinatorGenerations: exported.coordinatorGenerations,
      activeRotations: exported.activeRotations,
    });
    assert.equal(engine.checkDispatchFence({ runId: 'run_gen1' })?.fenced, true);
    assert.equal(engine.checkDispatchFence({ sessionId: 'sess_coord_1' })?.fenced, true);
    assert.equal(engine.checkDispatchFence({ terminalId: 'sess_coord_1' })?.fenced, true);
    assert.match(engine.checkDispatchFence({ sessionId: 'sess_coord_1' })?.reason ?? '', /retired_session_fenced/);

    // Full export -> new engine restores retiredSessionIds & retiredRunIds.
    const restored = new GenerationRotationEngine(exported);
    assert.equal(restored.isSessionRetired('sess_coord_1'), true);
    assert.equal(restored.isRunRetired('run_gen1'), true);
  });

  it('enforces max 2 --now stop attempts with 60s gap and falls back to Option A when unverified', () => {
    const engine = new GenerationRotationEngine();
    engine.registerCoordinatorBinding(makeBinding({ surface: 'chat', coordinatorHandle: null }));
    engine.requestRotation({
      rotationId: 'rot_coop_fb',
      projectId: 'proj-alpha',
      worktreeId: 'repo::/wt/alpha',
      role: 'coordinator',
      oldRunId: 'run_gen1',
      oldSessionId: 'sess_coord_1',
      oldHandle: null,
      fromGeneration: 1,
      launchOperationId: 'op_coop_fb',
      fenceRequestId: 'fence_coop_fb',
      safetyGate: allowedSafetyGate(),
      now: 10_000,
    });
    engine.startDrain({ rotationId: 'rot_coop_fb', generation: 1, safetyGate: allowedSafetyGate(), now: 10_100 });
    engine.evaluateDrain({
      rotationId: 'rot_coop_fb',
      generation: 1,
      safetyGate: allowedSafetyGate(),
      workerListResult: { ok: true, items: [] },
      sessionListResult: { ok: true, items: [] },
      taskListResult: { ok: true, items: [] },
      gateListResult: { ok: true, items: [] },
      now: 10_200,
    });
    engine.prepareCandidate({
      rotationId: 'rot_coop_fb',
      generation: 1,
      safetyGate: allowedSafetyGate(),
      candidate: makeCandidate({ surface: 'chat', safeRetirementFenceCapability: 'cooperative_now_fence' }),
      now: 10_300,
    });

    const a1 = engine.recordRetirementStopAttempt({
      rotationId: 'rot_coop_fb',
      generation: 1,
      safetyGate: allowedSafetyGate(),
      now: 20_000,
    });
    assert.equal(a1.ok, true);
    assert.equal(a1.record?.retirementStopAttempts, 1);

    const tooSoon = engine.recordRetirementStopAttempt({
      rotationId: 'rot_coop_fb',
      generation: 1,
      safetyGate: allowedSafetyGate(),
      now: 20_000 + COOPERATIVE_RETIREMENT_STOP_RETRY_INTERVAL_MS - 1,
    });
    assert.equal(tooSoon.ok, false);
    assert.equal(tooSoon.reason, 'retirement_stop_retry_too_soon');

    const a2 = engine.recordRetirementStopAttempt({
      rotationId: 'rot_coop_fb',
      generation: 1,
      safetyGate: allowedSafetyGate(),
      now: 20_000 + COOPERATIVE_RETIREMENT_STOP_RETRY_INTERVAL_MS,
    });
    assert.equal(a2.ok, true);
    assert.equal(a2.record?.retirementStopAttempts, COOPERATIVE_RETIREMENT_MAX_STOP_ATTEMPTS);

    const exhausted = engine.recordRetirementStopAttempt({
      rotationId: 'rot_coop_fb',
      generation: 1,
      safetyGate: allowedSafetyGate(),
      now: 20_000 + COOPERATIVE_RETIREMENT_STOP_RETRY_INTERVAL_MS * 2,
    });
    assert.equal(exhausted.ok, false);
    assert.equal(exhausted.reason, 'retirement_stop_attempts_exhausted');

    // Falling back sets blocked + native_chat_hard_fence_unavailable + fallbackToManualReason.
    const blocked = engine.fenceOldGeneration({
      rotationId: 'rot_coop_fb',
      generation: 1,
      safetyGate: allowedSafetyGate(),
      fenceVerified: false,
      oldSessionState: 'working',
      now: 200_000,
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.record?.phase, 'blocked');
    assert.equal(blocked.record?.blockReason, 'native_chat_hard_fence_unavailable');
    assert.equal(blocked.record?.fallbackToManualReason, 'old_session_still_working_after_stop');
    assert.equal(engine.isSessionRetired('sess_coord_1'), false);

    // Once operator confirms with non-working state, Option A completes cleanly.
    const confirmed = engine.confirmOldGenerationFenced({
      rotationId: 'rot_coop_fb',
      generation: 1,
      operatorId: 'op-user',
      oldSessionState: 'done',
      safetyGate: allowedSafetyGate(),
      now: 210_000,
    });
    assert.equal(confirmed.ok, true);
    assert.equal(confirmed.record?.phase, 'old_fenced');
    assert.equal(confirmed.record?.operatorFenceConfirmed, true);
  });

  it('persists valid retiredSessionIds in v2 store and rejects corrupt shapes fail-closed', async () => {
    const mem = new Map<string, unknown>();
    const backend: StorageBackend = {
      async get(key) {
        return mem.get(key) ?? null;
      },
      async set(key, value) {
        mem.set(key, JSON.parse(JSON.stringify(value)));
      },
    };
    const store = new PersistentGuardStore(backend);
    const validState = {
      ...createDefaultPersistedState(),
      retiredRunIds: ['run_old_1'],
      retiredSessionIds: ['sess_old_1', 'sess_old_2'],
    };
    await store.save(validState);
    const loaded = await store.loadWithStatus();
    assert.equal(loaded.healthy, true);
    assert.deepEqual(loaded.state.retiredSessionIds, ['sess_old_1', 'sess_old_2']);
    assert.deepEqual(loaded.state.retiredRunIds, ['run_old_1']);

    for (const badPayload of [
      { schemaVersion: 2, retiredSessionIds: 'sess_old_1' },
      { schemaVersion: 2, retiredSessionIds: [42] },
      { schemaVersion: 2, retiredSessionIds: ['   '] },
    ]) {
      mem.set(STORAGE_KEYS.state, badPayload);
      const bad = await store.loadWithStatus();
      assert.equal(bad.healthy, false, `Expected corrupt retiredSessionIds rejected: ${JSON.stringify(badPayload)}`);
      assert.equal(bad.error, 'storage_schema_mismatch_or_corrupt');
      assert.equal(bad.state.config.dryRun, true);
      assert.equal(bad.state.config.autoResume, false);
    }
  });
});

describe('Task R1: Reversible pre-commit fence & safe rollback continuity', () => {
  const prepareAtOldFenced = (engine: GenerationRotationEngine, rotationId: string, opId: string) => {
    engine.registerCoordinatorBinding(makeBinding({ surface: 'chat', coordinatorHandle: null }));
    engine.requestRotation({
      rotationId,
      projectId: 'proj-alpha',
      worktreeId: 'repo::/wt/alpha',
      role: 'coordinator',
      oldRunId: 'run_gen1',
      oldSessionId: 'sess_coord_1',
      oldHandle: null,
      fromGeneration: 1,
      launchOperationId: opId,
      fenceRequestId: `fence_${rotationId}`,
      safetyGate: allowedSafetyGate(),
      now: 1_000,
    });
    engine.startDrain({ rotationId, generation: 1, safetyGate: allowedSafetyGate(), now: 1_100 });
    engine.evaluateDrain({
      rotationId,
      generation: 1,
      safetyGate: allowedSafetyGate(),
      workerListResult: { ok: true, items: [] },
      sessionListResult: { ok: true, items: [] },
      taskListResult: { ok: true, items: [] },
      gateListResult: { ok: true, items: [] },
      now: 1_200,
    });
    engine.prepareCandidate({
      rotationId,
      generation: 1,
      safetyGate: allowedSafetyGate(),
      candidate: makeCandidate({ surface: 'chat', safeRetirementFenceCapability: 'cooperative_now_fence' }),
      now: 1_300,
    });
    const fenced = engine.fenceOldGeneration({
      rotationId,
      generation: 1,
      safetyGate: allowedSafetyGate(),
      fenceVerified: true,
      oldSessionState: 'done',
      now: 1_400,
    });
    assert.equal(fenced.ok, true);
    assert.equal(engine.isRunRetired('run_gen1'), false);
    assert.equal(engine.isSessionRetired('sess_coord_1'), false);
    assert.equal(engine.checkDispatchFence({ runId: 'run_gen1' })?.fenced, true);
  };

  it('rolls back post-launch verification failure safely while keeping newSessionId permanently fenced', () => {
    const engine = new GenerationRotationEngine();
    prepareAtOldFenced(engine, 'rot_rb_plv', 'op_rb_plv');

    const activated = engine.activateNewGeneration({
      rotationId: 'rot_rb_plv',
      generation: 1,
      launchOperationId: 'op_rb_plv',
      safetyGate: allowedSafetyGate(),
      launchResult: { kind: 'launched', newRunId: 'run_gen2', newSessionId: 'sess_bad_2', newHandle: 'term_bad_2' },
      postLaunchVerification: {
        ok: false,
        mismatches: [],
        missingRequiredFields: ['missing_model', 'missing_effort_or_unverified'],
        inferredOnlyFields: [],
        configuredOnlyFields: [],
        fieldVerifications: [],
        verificationLevel: 'unverified',
        checkedFields: ['sessionId', 'worktreeId', 'harness', 'provider', 'model', 'effort'],
      },
      now: 1_500,
    });
    assert.equal(activated.ok, false);
    assert.equal(activated.reason, 'post_launch_settings_unverified');
    assert.equal(engine.isRunRetired('run_gen1'), false);
    assert.equal(engine.isSessionRetired('sess_coord_1'), false);

    // Refused when new session is NOT confirmed inactive!
    const refused = engine.rollbackFailedLaunchToOldCoordinator({
      rotationId: 'rot_rb_plv',
      generation: 1,
      reason: 'post_launch_settings_unverified',
      newSessionConfirmedInactive: false,
      now: 1_550,
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.reason, 'new_session_not_confirmed_inactive');
    assert.equal(refused.record?.phase, 'blocked');
    assert.equal(refused.record?.holdBothGenerations, true);

    // Accepted when new session IS confirmed inactive: old coordinator restored, new stays fenced!
    const rolled = engine.rollbackFailedLaunchToOldCoordinator({
      rotationId: 'rot_rb_plv',
      generation: 1,
      reason: 'post_launch_settings_unverified',
      newSessionConfirmedInactive: true,
      now: 1_600,
    });
    assert.equal(rolled.ok, true);
    assert.equal(rolled.record?.phase, 'rolled_back');
    assert.equal(rolled.record?.holdBothGenerations, false);
    assert.equal(rolled.record?.oldGenerationFenced, false);
    assert.equal(rolled.record?.rollbackReason, 'post_launch_settings_unverified');
    assert.equal(engine.getCoordinatorBinding('proj-alpha', 'run_gen1')?.status, 'active');
    assert.equal(engine.checkDispatchFence({ runId: 'run_gen1' }), null);
    assert.equal(engine.checkDispatchFence({ sessionId: 'sess_coord_1' }), null);
    assert.deepEqual(engine.checkDispatchFence({ sessionId: 'sess_bad_2' }), {
      fenced: true,
      reason: 'post_launch_settings_blocked',
    });

    // Export -> hydrate preserves fencedMismatchedSessionIds and keeps old unfenced.
    const restored = new GenerationRotationEngine(engine.exportState());
    assert.equal(restored.checkDispatchFence({ runId: 'run_gen1' }), null);
    assert.deepEqual(restored.checkDispatchFence({ sessionId: 'sess_bad_2' }), {
      fenced: true,
      reason: 'post_launch_settings_blocked',
    });
  });

  it('refuses rollback on uncertain launch and supports rollback on definitive launch failure', () => {
    const engUnc = new GenerationRotationEngine();
    prepareAtOldFenced(engUnc, 'rot_rb_unc', 'op_rb_unc');
    engUnc.markLaunchPending('rot_rb_unc', 'op_rb_unc', 1_450);
    engUnc.activateNewGeneration({
      rotationId: 'rot_rb_unc',
      generation: 1,
      launchOperationId: 'op_rb_unc',
      safetyGate: allowedSafetyGate(),
      launchResult: { kind: 'uncertain', error: 'timeout' },
      now: 1_500,
    });
    const refusedUnc = engUnc.rollbackFailedLaunchToOldCoordinator({
      rotationId: 'rot_rb_unc',
      generation: 1,
      reason: 'attempt_rollback',
      newSessionConfirmedInactive: true,
      now: 1_600,
    });
    assert.equal(refusedUnc.ok, false);
    assert.equal(refusedUnc.reason, 'launch_outcome_uncertain_fenced');
    assert.equal(refusedUnc.record?.holdBothGenerations, true);
    assert.equal(engUnc.checkDispatchFence({ runId: 'run_gen1' })?.fenced, true);

    const engFail = new GenerationRotationEngine();
    prepareAtOldFenced(engFail, 'rot_rb_fail', 'op_rb_fail');
    engFail.markLaunchPending('rot_rb_fail', 'op_rb_fail', 1_450);
    const failedAct = engFail.activateNewGeneration({
      rotationId: 'rot_rb_fail',
      generation: 1,
      launchOperationId: 'op_rb_fail',
      safetyGate: allowedSafetyGate(),
      launchResult: { kind: 'failed', error: 'spawn_enoent' },
      now: 1_500,
    });
    assert.equal(failedAct.record?.launchOutcomeUncertain, false);
    const rolledFail = engFail.rollbackFailedLaunchToOldCoordinator({
      rotationId: 'rot_rb_fail',
      generation: 1,
      reason: 'candidate_launch_failed:spawn_enoent',
      newSessionConfirmedInactive: true,
      now: 1_600,
    });
    assert.equal(rolledFail.ok, true);
    assert.equal(rolledFail.record?.phase, 'rolled_back');
    assert.equal(rolledFail.record?.holdBothGenerations, false);
    assert.equal(engFail.getCoordinatorBinding('proj-alpha', 'run_gen1')?.status, 'active');
    assert.equal(engFail.checkDispatchFence({ runId: 'run_gen1' }), null);
  });

  it('Task A1: buildAgentLaunchArgs omits unsupported flags by default and passes them when enabled', () => {
    const defaultArgs = buildAgentLaunchArgs({
      agent: 'codex',
      worktreeId: 'repo::/wt/a',
      surface: 'chat',
      provider: 'codex',
      account: 'acct_personal',
      model: 'gpt-6.2-sol',
      effort: 'high',
    });
    assert.equal(defaultArgs.includes('--provider'), false);
    assert.equal(defaultArgs.includes('--account'), false);

    const enabledArgs = buildAgentLaunchArgs({
      agent: 'codex',
      worktreeId: 'repo::/wt/a',
      surface: 'chat',
      provider: 'codex',
      account: 'acct_personal',
      supportsLaunchProviderFlag: true,
      supportsLaunchAccountFlag: true,
      model: 'gpt-6.2-sol',
      effort: 'high',
    });
    assert.ok(enabledArgs.includes('--provider'));
    assert.equal(enabledArgs[enabledArgs.indexOf('--provider') + 1], 'codex');
    assert.ok(enabledArgs.includes('--account'));
    assert.equal(enabledArgs[enabledArgs.indexOf('--account') + 1], 'acct_personal');
  });

  it('Task A1: parseManagedAccountsPayload strips PII and fails closed on malformed shapes', () => {
    const parsed = parseManagedAccountsPayload({
      ok: true,
      result: {
        codex: {
          activeAccountId: 'acct_a',
          accounts: [
            {
              id: 'acct_a',
              label: 'Work',
              email: 'secret@example.com',
              token: 'sk-secret',
              plan: 'pro',
              authMode: 'oauth',
            },
            { id: 'acct_b', label: 'Personal', active: false, email: 'private@example.com' },
          ],
        },
        claude: { activeAccountId: null, accounts: [] },
        rateLimits: { codex: { status: 'ok' } },
      },
    });
    assert.equal(parsed.ok, true);
    if (parsed.ok) {
      assert.equal(parsed.byAgent['codex']?.activeAccountId, 'acct_a');
      assert.equal(parsed.byAgent['codex']?.accounts.length, 2);
      assert.equal(parsed.byAgent['codex']?.accounts[0]?.active, true);
      assert.equal(parsed.byAgent['codex']?.accounts[0]?.plan, 'pro');
      const serialized = JSON.stringify(parsed);
      assert.equal(serialized.includes('secret@example.com'), false);
      assert.equal(serialized.includes('sk-secret'), false);
      assert.equal(serialized.includes('private@example.com'), false);
      assert.equal('rateLimits' in parsed.byAgent, false);
    }

    const singleAgent = parseManagedAccountsPayload(
      { ok: true, result: { activeAccountId: 'acct_c', accounts: [{ id: 'acct_c', label: 'Main' }] } },
      'claude',
    );
    assert.equal(singleAgent.ok, true);
    if (singleAgent.ok) {
      assert.equal(singleAgent.byAgent['claude']?.activeAccountId, 'acct_c');
    }

    assert.equal(parseManagedAccountsPayload({ ok: true, result: {} }).ok, false);
    assert.equal(parseManagedAccountsPayload(null).ok, false);
  });

  it('Task A4: [P1-1]/[P2-3] parseManagedAccountsPayload fails closed on malformed rows/arrays, strips email labels, and redacts CLI errors', async () => {
    // Non-array accounts field
    assert.deepEqual(
      parseManagedAccountsPayload({ ok: true, result: { codex: { accounts: 'oops' } } }),
      { ok: false, error: 'malformed_managed_accounts_payload' },
    );
    // Malformed row (not an object) inside accounts array
    assert.deepEqual(
      parseManagedAccountsPayload({
        ok: true,
        result: { codex: { activeAccountId: 'acct_1', accounts: [{ id: 'acct_1' }, 'bad_row'] } },
      }),
      { ok: false, error: 'malformed_managed_accounts_payload' },
    );
    // Missing or empty id inside accounts array
    assert.deepEqual(
      parseManagedAccountsPayload({
        ok: true,
        result: { codex: { accounts: [{ id: 'acct_1' }, { id: '   ', label: 'Bad' }] } },
      }),
      { ok: false, error: 'malformed_managed_accounts_payload' },
    );
    assert.deepEqual(
      parseManagedAccountsPayload({
        ok: true,
        result: { codex: { accounts: [{ label: 'MissingId' }] } },
      }),
      { ok: false, error: 'malformed_managed_accounts_payload' },
    );

    // Email as label is stripped to null; non-email label with secret is redacted.
    const sanitized = parseManagedAccountsPayload({
      ok: true,
      result: {
        codex: {
          activeAccountId: 'acct_1',
          accounts: [
            { id: 'acct_1', label: 'alice@example.com', plan: 'pro' },
            { id: 'acct_2', label: 'Team sk-1234567890abcdef', type: 'pay-as-you-go' },
          ],
        },
      },
    });
    assert.equal(sanitized.ok, true);
    if (sanitized.ok) {
      assert.equal(sanitized.byAgent['codex']?.accounts[0]?.label, null);
      assert.equal(sanitized.byAgent['codex']?.accounts[1]?.label, 'Team [REDACTED]');
      assert.equal(sanitized.byAgent['codex']?.accounts[1]?.plan, 'pay-as-you-go');
      assert.equal(JSON.stringify(sanitized).includes('alice@example.com'), false);
      assert.equal(JSON.stringify(sanitized).includes('sk-1234567890abcdef'), false);
    }

    // listManagedAccounts redacts raw CLI errors
    const dir = mkdtempSync(join(tmpdir(), 'ug-a4-cli-err-'));
    try {
      const mockBin = join(dir, 'orca');
      writeFileSync(
        mockBin,
        `#!/usr/bin/env node
process.stdout.write(JSON.stringify({
  ok: false,
  error: { message: 'auth failed for alice@example.com token=sk-supersecret123456' }
}));
process.exit(1);
`,
      );
      chmodSync(mockBin, 0o755);
      const bridge = new OrcaOrchestrationCliBridge({ orcaBin: mockBin, timeoutMs: 5_000 });
      const res = await bridge.listManagedAccounts('codex');
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.error.includes('alice@example.com'), false);
        assert.equal(res.error.includes('sk-supersecret123456'), false);
        assert.ok(res.error.includes('[REDACTED]'));
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Task A4: [P1-3] showAgentSession & launchFreshAgent treat runtime.source="admitted" or absent as receipt_admitted', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ug-a4-rt-src-'));
    try {
      const mockBin = join(dir, 'orca');
      writeFileSync(
        mockBin,
        `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'agent' && args[1] === 'show') {
  const isObserved = args.includes('orca_session_id:sess_obs');
  const isAdmitted = args.includes('orca_session_id:sess_adm');
  const runtimeObj = {
    model: 'glm-5.4',
    effort: 'high',
    provider: 'zai-glm',
    accountFingerprint: 'acct_1',
    ...(isObserved ? { source: 'observed' } : isAdmitted ? { source: 'admitted' } : {}),
  };
  process.stdout.write(JSON.stringify({
    ok: true,
    result: {
      orcaSessionId: isObserved ? 'sess_obs' : isAdmitted ? 'sess_adm' : 'sess_nosrc',
      places: [{
        orcaSessionId: isObserved ? 'sess_obs' : isAdmitted ? 'sess_adm' : 'sess_nosrc',
        agent: 'claude',
        state: 'idle',
        worktreeId: 'repo::/wt/main',
        settings: { runtime: runtimeObj },
      }],
    },
  }));
} else if (args[0] === 'agent' && args[1] === 'launch') {
  const isAdmitted = args.includes('--prompt');
  process.stdout.write(JSON.stringify({
    ok: true,
    result: {
      orcaSessionId: 'sess_l',
      outcome: { kind: 'launched' },
      session: {
        agent: 'claude',
        worktreeId: 'repo::/wt/main',
        settings: {
          runtime: {
            model: 'glm-5.4',
            effort: 'high',
            provider: 'zai-glm',
            accountFingerprint: 'acct_1',
            source: isAdmitted ? 'admitted' : 'runtime',
          },
        },
      },
    },
  }));
} else {
  process.exit(1);
}
`,
      );
      chmodSync(mockBin, 0o755);
      const bridge = new OrcaOrchestrationCliBridge({ orcaBin: mockBin, timeoutMs: 5_000 });

      const obsShow = await bridge.showAgentSession('sess_obs');
      assert.equal(obsShow.ok, true);
      if (obsShow.ok) {
        assert.equal(obsShow.session.modelSource, 'runtime');
        assert.equal(obsShow.session.effortSource, 'runtime');
        assert.equal(obsShow.session.providerSource, 'runtime');
        assert.equal(obsShow.session.accountSource, 'runtime');
      }

      const admShow = await bridge.showAgentSession('sess_adm');
      assert.equal(admShow.ok, true);
      if (admShow.ok) {
        assert.equal(admShow.session.modelSource, 'receipt_admitted');
        assert.equal(admShow.session.effortSource, 'receipt_admitted');
        assert.equal(admShow.session.providerSource, 'receipt_admitted');
        assert.equal(admShow.session.accountSource, 'receipt_admitted');
      }

      const noSrcShow = await bridge.showAgentSession('sess_nosrc');
      assert.equal(noSrcShow.ok, true);
      if (noSrcShow.ok) {
        assert.equal(noSrcShow.session.modelSource, 'receipt_admitted');
        assert.equal(noSrcShow.session.effortSource, 'receipt_admitted');
        assert.equal(noSrcShow.session.providerSource, 'receipt_admitted');
        assert.equal(noSrcShow.session.accountSource, 'receipt_admitted');
      }

      const admLaunch = await bridge.launchFreshAgent({
        agent: 'claude',
        worktreeId: 'repo::/wt/main',
        model: 'glm-5.4',
        effort: 'high',
        prompt: 'hello',
      });
      assert.equal(admLaunch.modelSource, 'receipt_admitted');
      assert.equal(admLaunch.effortSource, 'receipt_admitted');
      assert.equal(admLaunch.providerSource, 'receipt_admitted');
      assert.equal(admLaunch.accountSource, 'receipt_admitted');

      const rtLaunch = await bridge.launchFreshAgent({
        agent: 'claude',
        worktreeId: 'repo::/wt/main',
        model: 'glm-5.4',
        effort: 'high',
      });
      assert.equal(rtLaunch.modelSource, 'runtime');
      assert.equal(rtLaunch.effortSource, 'runtime');
      assert.equal(rtLaunch.providerSource, 'runtime');
      assert.equal(rtLaunch.accountSource, 'runtime');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Task A4: [P1-4]/[P2-1] configured_intent fails closed (ok=false) and empty candidate account still requires accountFingerprint', () => {
    const emptyAcctCandidate = makeCandidate({
      projectId: 'proj-a4-cfg',
      harness: 'codex',
      provider: 'codex',
      accountFingerprint: '',
      model: 'gpt-6.2-sol',
      effort: 'high',
      effortSupport: 'supported',
    });

    const missingAcct = verifyLaunchedSessionSettings(emptyAcctCandidate, {
      sessionId: 'sess_1',
      worktreeId: 'repo::/wt/alpha',
      harness: 'codex',
      provider: 'codex',
      accountFingerprint: null,
      model: 'gpt-6.2-sol',
      effort: 'high',
      effortVerificationStatus: 'verified',
    });
    assert.equal(missingAcct.ok, false);
    assert.ok(missingAcct.checkedFields.includes('accountFingerprint'));
    assert.ok(missingAcct.missingRequiredFields.includes('missing_account_fingerprint'));

    const inferredAcct = verifyLaunchedSessionSettings(emptyAcctCandidate, {
      sessionId: 'sess_1',
      worktreeId: 'repo::/wt/alpha',
      harness: 'codex',
      provider: 'codex',
      accountFingerprint: 'acct_x',
      model: 'gpt-6.2-sol',
      effort: 'high',
      effortVerificationStatus: 'verified',
      fieldProvenance: { accountFingerprint: 'inferred_usage' },
    });
    assert.equal(inferredAcct.ok, false);
    assert.equal(inferredAcct.verificationLevel, 'inferred_only');
    assert.deepEqual(inferredAcct.inferredOnlyFields, ['inferred_account_fingerprint']);

    const cfgAcct = verifyLaunchedSessionSettings(emptyAcctCandidate, {
      sessionId: 'sess_1',
      worktreeId: 'repo::/wt/alpha',
      harness: 'codex',
      provider: 'codex',
      accountFingerprint: 'acct_x',
      model: 'gpt-6.2-sol',
      effort: 'high',
      effortVerificationStatus: 'verified',
      fieldProvenance: { accountFingerprint: 'configured_intent' },
    });
    assert.equal(cfgAcct.ok, false);
    assert.equal(cfgAcct.verificationLevel, 'configured_only');
    assert.deepEqual(cfgAcct.configuredOnlyFields, ['configured_only_account_fingerprint']);

    // activateNewGeneration must block configured_only results with post_launch_settings_unverified
    const engine = new GenerationRotationEngine();
    engine.registerCoordinatorBinding({
      projectId: 'proj-a4-cfg',
      worktreeId: 'repo::/wt/alpha',
      runId: 'run_1',
      coordinatorSessionId: 'sess_old',
      coordinatorHandle: null,
      harness: 'codex',
      provider: 'codex',
      accountFingerprint: 'acct_a',
      model: 'gpt-6.2-sol',
      effort: 'high',
      effortSupport: 'supported',
      surface: 'chat',
      generation: 1,
      status: 'active',
      updatedAt: 1_000,
    });
    engine.requestRotation({
      rotationId: 'rot_a4_cfg',
      projectId: 'proj-a4-cfg',
      worktreeId: 'repo::/wt/alpha',
      role: 'coordinator',
      oldRunId: 'run_1',
      oldSessionId: 'sess_old',
      oldHandle: null,
      fromGeneration: 1,
      launchOperationId: 'op_a4_cfg',
      fenceRequestId: 'fence_a4_cfg',
      safetyGate: allowedSafetyGate(),
      now: 1_000,
    });
    engine.startDrain({
      rotationId: 'rot_a4_cfg',
      generation: 1,
      safetyGate: allowedSafetyGate(),
      now: 1_050,
    });
    engine.evaluateDrain({
      rotationId: 'rot_a4_cfg',
      generation: 1,
      safetyGate: allowedSafetyGate(),
      workerListResult: { ok: true, items: [] },
      sessionListResult: { ok: true, items: [{ orcaSessionId: 'sess_old', state: 'done' }] },
      taskListResult: { ok: true, items: [] },
      gateListResult: { ok: true, items: [] },
      now: 1_100,
    });
    engine.prepareCandidate({
      rotationId: 'rot_a4_cfg',
      generation: 1,
      safetyGate: allowedSafetyGate(),
      candidate: { ...emptyAcctCandidate, safeRetirementFenceCapability: 'verified_hard_fence' },
      now: 1_200,
    });
    const fenced = engine.fenceOldGeneration({
      rotationId: 'rot_a4_cfg',
      generation: 1,
      safetyGate: allowedSafetyGate(),
      fenceVerified: true,
      oldSessionState: 'done',
      now: 1_300,
    });
    assert.equal(fenced.ok, true);
    engine.markLaunchPending('rot_a4_cfg', 'op_a4_cfg', 1_400);
    const blocked = engine.activateNewGeneration({
      rotationId: 'rot_a4_cfg',
      generation: 1,
      launchOperationId: 'op_a4_cfg',
      safetyGate: allowedSafetyGate(),
      launchResult: { kind: 'launched', newRunId: 'run_2', newSessionId: 'sess_new', newHandle: null },
      postLaunchVerification: cfgAcct,
      now: 1_500,
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.reason, 'post_launch_settings_unverified');
    assert.match(blocked.record?.holdReason ?? '', /configured_only_account_fingerprint/);
  });

  it('Task A1: verifyLaunchedSessionSettings tracks per-field provenance and fails closed on inferred_usage', () => {
    const candidate = makeCandidate({
      harness: 'codex',
      provider: 'codex',
      accountFingerprint: 'acct_a',
      model: 'gpt-6.2-sol',
      effort: 'high',
      effortSupport: 'supported',
    });

    const inferredRes = verifyLaunchedSessionSettings(candidate, {
      sessionId: 'sess_inf',
      worktreeId: 'repo::/wt/alpha',
      harness: 'codex',
      provider: 'codex',
      accountFingerprint: 'acct_a',
      model: 'gpt-6.2-sol',
      effort: 'high',
      effortVerificationStatus: 'verified',
      fieldProvenance: {
        sessionId: 'observed_runtime',
        worktreeId: 'observed_runtime',
        harness: 'observed_runtime',
        provider: 'observed_runtime',
        accountFingerprint: 'inferred_usage',
        model: 'observed_runtime',
        effort: 'observed_runtime',
      },
    });
    assert.equal(inferredRes.ok, false);
    assert.equal(inferredRes.verificationLevel, 'inferred_only');
    assert.deepEqual(inferredRes.inferredOnlyFields, ['inferred_account_fingerprint']);
    assert.equal(inferredRes.fieldVerifications.length, 7);

    const configuredRes = verifyLaunchedSessionSettings(candidate, {
      sessionId: 'sess_cfg',
      worktreeId: 'repo::/wt/alpha',
      harness: 'codex',
      provider: 'codex',
      accountFingerprint: 'acct_a',
      model: 'gpt-6.2-sol',
      effort: 'high',
      effortVerificationStatus: 'verified',
      fieldProvenance: {
        sessionId: 'observed_runtime',
        worktreeId: 'observed_runtime',
        harness: 'observed_runtime',
        provider: 'configured_intent',
        accountFingerprint: 'observed_runtime',
        model: 'observed_runtime',
        effort: 'observed_runtime',
      },
    });
    assert.equal(configuredRes.ok, false);
    assert.equal(configuredRes.verificationLevel, 'configured_only');
    assert.deepEqual(configuredRes.configuredOnlyFields, ['configured_only_provider']);

    const admittedRes = verifyLaunchedSessionSettings(candidate, {
      sessionId: 'sess_adm',
      worktreeId: 'repo::/wt/alpha',
      harness: 'codex',
      provider: 'codex',
      accountFingerprint: 'acct_a',
      model: 'gpt-6.2-sol',
      effort: 'high',
      effortVerificationStatus: 'verified',
      fieldProvenance: {
        sessionId: 'observed_runtime',
        worktreeId: 'observed_runtime',
        harness: 'observed_runtime',
        provider: 'admitted_launch',
        accountFingerprint: 'observed_runtime',
        model: 'observed_runtime',
        effort: 'observed_runtime',
      },
    });
    assert.equal(admittedRes.ok, true);
    assert.equal(admittedRes.verificationLevel, 'admitted_only');

    assert.equal(
      isValidSwitchHistoryEntry({
        at: 1000,
        projectId: 'p1',
        fromRunId: 'r1',
        toRunId: 'r2',
        triggerKind: 'manual',
        ruleId: null,
        fromTarget: { harness: 'codex', provider: 'codex', model: 'm1', effort: 'high', accountFingerprint: 'default' },
        toTarget: { harness: 'codex', provider: 'codex', model: 'm2', effort: 'high', accountFingerprint: 'default' },
        outcome: 'committed',
        reason: 'test',
        verificationLevel: 'configured_only',
      }),
      true,
    );
    assert.equal(
      isValidSwitchHistoryEntry({
        at: 1000,
        projectId: 'p1',
        fromRunId: 'r1',
        toRunId: 'r2',
        triggerKind: 'manual',
        ruleId: null,
        fromTarget: { harness: 'codex', provider: 'codex', model: 'm1', effort: 'high', accountFingerprint: 'default' },
        toTarget: { harness: 'codex', provider: 'codex', model: 'm2', effort: 'high', accountFingerprint: 'default' },
        outcome: 'held',
        reason: 'test',
        verificationLevel: 'inferred_only',
      }),
      true,
    );
  });
});

describe('G1: Candidate Inheritance Gate, Post-Launch Verification, Dynamic Models/Session CLI & Handoff Store v2', () => {
  it('enforces strict candidate inheritance gate (explicit model, effort vs unsupported_fixed, non-unknown harness/provider)', () => {
    const base = makeCandidate();
    assert.equal(validateCandidateIntegrity(base), null);
    assert.match(
      validateCandidateIntegrity({ ...base, harness: 'unknown' }) ?? '',
      /^missing_harness$/,
    );
    assert.match(
      validateCandidateIntegrity({ ...base, provider: 'unknown' }) ?? '',
      /^missing_provider$/,
    );
    assert.equal(validateCandidateIntegrity({ ...base, model: null }), 'missing_model');
    assert.equal(validateCandidateIntegrity({ ...base, model: '   ' }), 'missing_model');
    assert.equal(
      validateCandidateIntegrity({ ...base, effort: null, effortSupport: 'unknown' }),
      'missing_effort_or_unverified',
    );
    assert.equal(
      validateCandidateIntegrity({ ...base, effort: null, effortSupport: 'supported' }),
      'missing_effort_or_unverified',
    );
    assert.equal(
      validateCandidateIntegrity({ ...base, effort: null }),
      'missing_effort_or_unverified',
    );
    assert.equal(
      validateCandidateIntegrity({ ...base, effort: 'high', effortSupport: 'unsupported_fixed' }),
      'effort_unsupported_by_model',
    );
    // Accepted ONLY when effort is null AND effortSupport is explicitly unsupported_fixed.
    assert.equal(
      validateCandidateIntegrity({ ...base, effort: null, effortSupport: 'unsupported_fixed' }),
      null,
    );

    // Prepare candidate through engine also fails closed on missing_model & accepts unsupported_fixed.
    const engine = new GenerationRotationEngine();
    engine.registerCoordinatorBinding(makeBinding());
    engine.requestRotation({
      rotationId: 'rot_gate_fail',
      projectId: 'proj-alpha',
      worktreeId: 'repo::/wt/alpha',
      role: 'coordinator',
      oldRunId: 'run_gen1',
      oldSessionId: 'sess_coord_1',
      oldHandle: 'term_coord_1',
      fromGeneration: 1,
      launchOperationId: 'op_gf',
      fenceRequestId: 'fence_gf',
      safetyGate: allowedSafetyGate(),
      now: 100,
    });
    engine.startDrain({ rotationId: 'rot_gate_fail', generation: 1, safetyGate: allowedSafetyGate(), now: 110 });
    engine.evaluateDrain({
      rotationId: 'rot_gate_fail',
      generation: 1,
      safetyGate: allowedSafetyGate(),
      workerListResult: { ok: true, items: [] },
      sessionListResult: { ok: true, items: [] },
      taskListResult: { ok: true, items: [] },
      gateListResult: { ok: true, items: [] },
      now: 120,
    });
    const rejected = engine.prepareCandidate({
      rotationId: 'rot_gate_fail',
      generation: 1,
      safetyGate: allowedSafetyGate(),
      candidate: makeCandidate({ model: null }),
      now: 130,
    });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.record?.phase, 'blocked');
    assert.equal(rejected.reason, 'candidate_integrity_check_failed:missing_model');
  });

  it('verifies launched session settings strictly fail-closed and fences mismatched/unverified sessions', () => {
    const candidate = makeCandidate({
      provider: 'zai-glm',
      accountFingerprint: 'acct:fp1',
      model: 'glm-5.4',
      effort: 'high',
      effortSupport: 'supported',
      projectName: 'Alpha Project',
      workspaceName: 'main',
    });

    const verified = verifyLaunchedSessionSettings(candidate, {
      sessionId: 'sess_new',
      worktreeId: 'repo::/wt/alpha',
      harness: 'claude',
      provider: 'zai-glm',
      accountFingerprint: 'acct:fp1',
      model: 'glm-5.4',
      effort: 'high',
      effortVerificationStatus: 'verified',
    });
    assert.equal(verified.ok, true);
    assert.deepEqual(verified.mismatches, []);
    assert.deepEqual(verified.missingRequiredFields, []);
    assert.equal(verified.verificationLevel, 'verified');

    // Missing ANY required field MUST fail closed (never silently pass).
    const baseValid = {
      sessionId: 'sess_new',
      worktreeId: 'repo::/wt/alpha',
      harness: 'claude',
      provider: 'zai-glm',
      accountFingerprint: 'acct:fp1',
      model: 'glm-5.4',
      effort: 'high',
      effortVerificationStatus: 'verified' as const,
    };
    for (const [patch, expectedMissing] of [
      [{ sessionId: '' }, 'missing_session_id'],
      [{ worktreeId: null }, 'missing_worktree_id'],
      [{ harness: null }, 'missing_harness'],
      [{ provider: null }, 'missing_or_unknown_provider'],
      [{ provider: 'unknown' }, 'missing_or_unknown_provider'],
      [{ accountFingerprint: null }, 'missing_account_fingerprint'],
      [{ model: null }, 'missing_model'],
      [{ effort: null }, 'missing_effort_or_unverified'],
    ] as const) {
      const res = verifyLaunchedSessionSettings(candidate, { ...baseValid, ...patch });
      assert.equal(res.ok, false, `Expected missing ${expectedMissing} to fail closed`);
      assert.ok(
        res.missingRequiredFields.includes(expectedMissing),
        `Expected ${expectedMissing} in ${JSON.stringify(res.missingRequiredFields)}`,
      );
    }

    // effortVerificationStatus='unverified' MUST fail closed even when effort string matches.
    const unverifiedStatus = verifyLaunchedSessionSettings(candidate, {
      ...baseValid,
      effortVerificationStatus: 'unverified',
    });
    assert.equal(unverifiedStatus.ok, false);
    assert.ok(unverifiedStatus.missingRequiredFields.includes('effort_unverified'));
    assert.equal(unverifiedStatus.verificationLevel, 'unverified');

    // effortSupport='unknown' with missing effort MUST fail closed.
    const unknownSupportMissingEffort = verifyLaunchedSessionSettings(
      makeCandidate({
        provider: 'zai-glm',
        accountFingerprint: 'acct:fp1',
        model: 'glm-5.4',
        effort: 'high',
        effortSupport: 'unknown',
      }),
      { ...baseValid, effort: null },
    );
    assert.equal(unknownSupportMissingEffort.ok, false);
    assert.ok(unknownSupportMissingEffort.missingRequiredFields.includes('missing_effort_or_unverified'));

    // Preserve admitted_only honestly (ok=true, NEVER 'verified').
    const admittedOnly = verifyLaunchedSessionSettings(candidate, {
      ...baseValid,
      effortVerificationStatus: 'admitted_only',
    });
    assert.equal(admittedOnly.ok, true);
    assert.equal(admittedOnly.verificationLevel, 'admitted_only');

    // [P2-1] Unbound candidate (accountFingerprint=null) MUST still fail closed when observed account is absent.
    const unboundMissing = verifyLaunchedSessionSettings(
      makeCandidate({
        provider: 'zai-glm',
        accountFingerprint: null,
        model: 'glm-5.4',
        effort: 'high',
        effortSupport: 'supported',
      }),
      { ...baseValid, accountFingerprint: null },
    );
    assert.equal(unboundMissing.ok, false);
    assert.ok(unboundMissing.checkedFields.includes('accountFingerprint'));
    assert.ok(unboundMissing.missingRequiredFields.includes('missing_account_fingerprint'));

    // Omitted effortVerificationStatus MUST NEVER claim 'verified'.
    const omittedStatus = verifyLaunchedSessionSettings(candidate, {
      sessionId: 'sess_new',
      worktreeId: 'repo::/wt/alpha',
      harness: 'claude',
      provider: 'zai-glm',
      accountFingerprint: 'acct:fp1',
      model: 'glm-5.4',
      effort: 'high',
    });
    assert.notEqual(omittedStatus.verificationLevel, 'verified');

    // Fixed-effort model passes with effort=null and reports verified; unexpected effort fails closed.
    const fixedCandidate = makeCandidate({
      provider: 'zai-glm',
      accountFingerprint: 'acct:fp1',
      model: 'fixed-model',
      effort: null,
      effortSupport: 'unsupported_fixed',
    });
    const fixedVerified = verifyLaunchedSessionSettings(fixedCandidate, {
      sessionId: 'sess_fixed',
      worktreeId: 'repo::/wt/alpha',
      harness: 'claude',
      provider: 'zai-glm',
      accountFingerprint: 'acct:fp1',
      model: 'fixed-model',
      effort: null,
    });
    assert.equal(fixedVerified.ok, true);
    assert.equal(fixedVerified.verificationLevel, 'verified');

    const fixedUnexpectedEffort = verifyLaunchedSessionSettings(fixedCandidate, {
      sessionId: 'sess_fixed',
      worktreeId: 'repo::/wt/alpha',
      harness: 'claude',
      provider: 'zai-glm',
      accountFingerprint: 'acct:fp1',
      model: 'fixed-model',
      effort: 'high',
    });
    assert.equal(fixedUnexpectedEffort.ok, false);
    assert.ok(
      fixedUnexpectedEffort.mismatches.some((m) => m.startsWith('unexpected_effort_for_fixed_model:')),
    );

    // Mismatches on sessionId, worktreeId, harness, provider, accountFingerprint, model, effort all fail closed.
    const mismatched = verifyLaunchedSessionSettings(candidate, {
      sessionId: '',
      worktreeId: 'repo::/wt/wrong',
      harness: 'codex',
      provider: 'anthropic',
      accountFingerprint: 'acct:wrong',
      model: 'wrong-model',
      effort: 'low',
    });
    assert.equal(mismatched.ok, false);
    assert.ok(mismatched.mismatches.includes('missing_session_id'));
    assert.ok(mismatched.mismatches.some((m) => m.startsWith('worktree_mismatch:')));
    assert.ok(mismatched.mismatches.some((m) => m.startsWith('harness_mismatch:')));
    assert.ok(mismatched.mismatches.some((m) => m.startsWith('provider_mismatch:')));
    assert.ok(mismatched.mismatches.some((m) => m.startsWith('account_mismatch:')));
    assert.ok(mismatched.mismatches.some((m) => m.startsWith('model_mismatch:')));
    assert.ok(mismatched.mismatches.some((m) => m.startsWith('effort_mismatch:')));

    // Missing-only verification failure blocks as post_launch_settings_unverified and fences newSessionId.
    const makeEngineAtOldFenced = (rotationId: string, opId: string) => {
      const eng = new GenerationRotationEngine();
      eng.registerCoordinatorBinding(makeBinding());
      eng.requestRotation({
        rotationId,
        projectId: 'proj-alpha',
        worktreeId: 'repo::/wt/alpha',
        role: 'coordinator',
        oldRunId: 'run_gen1',
        oldSessionId: 'sess_coord_1',
        oldHandle: 'term_coord_1',
        fromGeneration: 1,
        launchOperationId: opId,
        fenceRequestId: `fence_${rotationId}`,
        safetyGate: allowedSafetyGate(),
        now: 100,
      });
      eng.startDrain({ rotationId, generation: 1, safetyGate: allowedSafetyGate(), now: 110 });
      eng.evaluateDrain({
        rotationId,
        generation: 1,
        safetyGate: allowedSafetyGate(),
        workerListResult: { ok: true, items: [] },
        sessionListResult: { ok: true, items: [] },
        taskListResult: { ok: true, items: [] },
        gateListResult: { ok: true, items: [] },
        now: 120,
      });
      eng.prepareCandidate({
        rotationId,
        generation: 1,
        safetyGate: allowedSafetyGate(),
        candidate,
        now: 130,
      });
      eng.fenceOldGeneration({
        rotationId,
        generation: 1,
        safetyGate: allowedSafetyGate(),
        fenceVerified: true,
        now: 140,
      });
      return eng;
    };

    const unverifiedEngine = makeEngineAtOldFenced('rot_unv', 'op_unv');
    const missingModelOnly = verifyLaunchedSessionSettings(candidate, { ...baseValid, model: null });
    const blockedUnv = unverifiedEngine.activateNewGeneration({
      rotationId: 'rot_unv',
      generation: 1,
      launchOperationId: 'op_unv',
      safetyGate: allowedSafetyGate(),
      launchResult: { kind: 'launched', newRunId: 'run_gen2', newSessionId: 'sess_unv', newHandle: 'term_unv' },
      postLaunchVerification: missingModelOnly,
      now: 150,
    });
    assert.equal(blockedUnv.ok, false);
    assert.equal(blockedUnv.reason, 'post_launch_settings_unverified');
    assert.equal(blockedUnv.record?.phase, 'blocked');
    assert.equal(blockedUnv.record?.blockReason, 'post_launch_settings_unverified');
    assert.notEqual(blockedUnv.record?.launchState, 'verified');
    assert.equal(unverifiedEngine.getCoordinatorBinding('proj-alpha', 'run_gen2'), null);
    assert.deepEqual(unverifiedEngine.checkDispatchFence({ sessionId: 'sess_unv' }), {
      fenced: true,
      reason: 'post_launch_settings_blocked',
    });
    assert.deepEqual(unverifiedEngine.checkDispatchFence({ terminalId: 'term_unv' }), {
      fenced: true,
      reason: 'post_launch_settings_blocked',
    });
    assert.equal(
      unverifiedEngine.resumeFromSafetyHold({
        rotationId: 'rot_unv',
        generation: 1,
        safetyGate: allowedSafetyGate(),
        now: 160,
      }).reason,
      'post_launch_settings_unverified',
    );

    // activateNewGeneration fails closed on postLaunchVerification.ok === false (mismatch) and fences session.
    const engine = makeEngineAtOldFenced('rot_plv', 'op_plv');
    const blockedAct = engine.activateNewGeneration({
      rotationId: 'rot_plv',
      generation: 1,
      launchOperationId: 'op_plv',
      safetyGate: allowedSafetyGate(),
      launchResult: { kind: 'launched', newRunId: 'run_gen2', newSessionId: 'sess_2', newHandle: 'term_2' },
      postLaunchVerification: mismatched,
      now: 150,
    });
    assert.equal(blockedAct.ok, false);
    assert.equal(blockedAct.reason, 'post_launch_settings_mismatch');
    assert.equal(blockedAct.record?.phase, 'blocked');
    assert.equal(blockedAct.record?.blockReason, 'post_launch_settings_mismatch');
    assert.notEqual(blockedAct.record?.launchState, 'verified');
    assert.equal(blockedAct.record?.holdBothGenerations, true);
    assert.equal(engine.getCoordinatorBinding('proj-alpha', 'run_gen2'), null);
    assert.deepEqual(engine.checkDispatchFence({ sessionId: 'sess_2' }), {
      fenced: true,
      reason: 'post_launch_settings_blocked',
    });
    assert.deepEqual(blockedAct.record?.postLaunchVerification, mismatched);

    // Fence survives exportState -> hydrateState round-trip.
    const rehydrated = new GenerationRotationEngine(engine.exportState());
    assert.deepEqual(rehydrated.checkDispatchFence({ sessionId: 'sess_2' }), {
      fenced: true,
      reason: 'post_launch_settings_blocked',
    });

    // resumeFromSafetyHold MUST NOT clear post_launch_settings_mismatch.
    const noBypass = engine.resumeFromSafetyHold({
      rotationId: 'rot_plv',
      generation: 1,
      safetyGate: allowedSafetyGate(),
      now: 160,
    });
    assert.equal(noBypass.ok, false);
    assert.equal(noBypass.reason, 'post_launch_settings_mismatch');
  });

  it('parses agent models distinguishing effortsKnown true vs false and wraps agent models/show/launch receipt fields', async () => {
    const parsed = parseAgentModelsResponse(
      {
        result: {
          agent: 'antigravity',
          models: [
            {
              id: 'gemini-helium',
              resolvedModel: 'gemini-helium-resolved',
              label: 'Gemini Helium',
              isDefault: true,
              efforts: [{ value: 'low', label: 'Low' }, 'high'],
            },
            {
              id: 'fixed-known-model',
              label: 'Fixed Known',
              isDefault: false,
              efforts: [],
              effortsKnown: true,
            },
            {
              id: 'unknown-effort-model',
              label: 'Unknown Effort',
              isDefault: false,
              efforts: [],
              effortsKnown: false,
            },
          ],
        },
      },
      'antigravity',
    );
    assert.equal(parsed.length, 3);
    assert.deepEqual(parsed[0], {
      id: 'gemini-helium',
      resolvedModel: 'gemini-helium-resolved',
      label: 'Gemini Helium',
      isDefault: true,
      efforts: ['low', 'high'],
      effortsKnown: true,
    });
    assert.deepEqual(parsed[1]?.efforts, []);
    assert.equal(parsed[1]?.effortsKnown, true);
    assert.deepEqual(parsed[2]?.efforts, []);
    assert.equal(parsed[2]?.effortsKnown, false);

    // Mismatched agent returns empty array (never cross-contaminates models).
    assert.deepEqual(
      parseAgentModelsResponse({ result: { agent: 'codex', models: [{ id: 'gpt-6' }] } }, 'claude'),
      [],
    );

    const dir = mkdtempSync(join(tmpdir(), 'usage-guard-g1-cli-'));
    try {
      const mockBin = join(dir, 'mock-orca.mjs');
      writeFileSync(
        mockBin,
        `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'agent' && args[1] === 'models') {
  process.stdout.write(JSON.stringify({
    ok: true,
    result: {
      agent: 'claude',
      models: [
        { id: 'glm-5.4', resolvedModel: 'glm-5.4', label: 'GLM 5.4', isDefault: true, efforts: [{ value: 'high', label: 'High' }] }
      ]
    }
  }));
} else if (args[0] === 'agent' && args[1] === 'show') {
  process.stdout.write(JSON.stringify({
    ok: true,
    result: {
      orcaSessionId: 'sess_123',
      places: [{
        orcaSessionId: 'sess_123',
        agent: 'claude',
        state: 'idle',
        worktreeId: 'repo::/wt/main',
        repo: 'usage-guard',
        workspace: 'main',
        title: 'Test Thread',
        model: 'glm-5.4',
        effort: 'high'
      }]
    }
  }));
} else if (args[0] === 'agent' && args[1] === 'launch') {
  process.stdout.write(JSON.stringify({
    ok: true,
    result: {
      orcaSessionId: 'sess_launched',
      operationId: 'op_l1',
      outcome: { kind: 'launched' },
      receipt: { detail: 'ok', effective: { model: 'glm-5.4', effort: 'high' } },
      session: { worktreeId: 'repo::/wt/main', agent: 'claude' }
    }
  }));
} else {
  process.exit(1);
}
`,
      );
      chmodSync(mockBin, 0o755);
      const bridge = new OrcaOrchestrationCliBridge({ orcaBin: mockBin, timeoutMs: 5_000 });

      const modelsRes = await bridge.listAgentModels('claude');
      assert.equal(modelsRes.ok, true);
      if (modelsRes.ok) {
        assert.equal(modelsRes.models[0]?.id, 'glm-5.4');
      }

      const showRes = await bridge.showAgentSession('sess_123');
      assert.equal(showRes.ok, true);
      if (showRes.ok) {
        assert.deepEqual(showRes.session, {
          orcaSessionId: 'sess_123',
          agent: 'claude',
          state: 'idle',
          worktreeId: 'repo::/wt/main',
          repo: 'usage-guard',
          workspace: 'main',
          title: 'Test Thread',
          model: 'glm-5.4',
          modelSource: 'receipt_admitted',
          effort: 'high',
          effortSource: 'receipt_admitted',
          provider: null,
          providerSource: 'none',
          accountFingerprint: null,
          accountSource: 'none',
        });
      }

      const launchRes = await bridge.launchFreshAgent({
        agent: 'claude',
        worktreeId: 'repo::/wt/main',
        model: 'glm-5.4',
        effort: 'high',
      });
      assert.equal(launchRes.orcaSessionId, 'sess_launched');
      assert.equal(launchRes.model, 'glm-5.4');
      assert.equal(launchRes.modelSource, 'receipt_admitted');
      assert.equal(launchRes.effort, 'high');
      assert.equal(launchRes.effortSource, 'receipt_admitted');
      assert.equal(launchRes.worktreeId, 'repo::/wt/main');
      assert.equal(launchRes.agent, 'claude');
      assert.equal(launchRes.provider, null);
      assert.equal(launchRes.providerSource, 'none');
      assert.equal(launchRes.accountFingerprint, null);
      assert.equal(launchRes.accountSource, 'none');

      // Verify settings.runtime vs settings.configured, provider, and accountFingerprint extraction.
      writeFileSync(
        mockBin,
        `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'agent' && args[1] === 'show') {
  if (args.includes('orca_session_id:sess_rt')) {
    process.stdout.write(JSON.stringify({
      ok: true,
      result: {
        orcaSessionId: 'sess_rt',
        places: [{
          orcaSessionId: 'sess_rt',
          agent: 'claude',
          state: 'idle',
          worktreeId: 'repo::/wt/main',
          settings: {
            runtime: { source: 'observed', model: 'glm-5.4', effort: 'high', provider: 'zai-glm', accountFingerprint: 'acct_rt' },
            configured: { model: 'other', effort: 'low', provider: 'anthropic' }
          }
        }]
      }
    }));
  } else {
    process.stdout.write(JSON.stringify({
      ok: true,
      result: {
        orcaSessionId: 'sess_cfg',
        places: [{
          orcaSessionId: 'sess_cfg',
          agent: 'claude',
          state: 'idle',
          worktreeId: 'repo::/wt/main',
          settings: {
            configured: { model: 'glm-5.4', effort: 'medium', provider: 'zai-glm' }
          }
        }]
      }
    }));
  }
} else if (args[0] === 'agent' && args[1] === 'launch') {
  process.stdout.write(JSON.stringify({
    ok: true,
    result: {
      orcaSessionId: 'sess_rt_launch',
      outcome: { kind: 'launched' },
      session: {
        agent: 'claude',
        worktreeId: 'repo::/wt/main',
        settings: {
          runtime: { source: 'observed', model: 'glm-5.4', effort: 'high', provider: 'zai-glm', accountFingerprint: 'acct_rt' }
        }
      }
    }
  }));
} else {
  process.exit(1);
}
`,
      );
      chmodSync(mockBin, 0o755);

      const rtShow = await bridge.showAgentSession('sess_rt');
      assert.equal(rtShow.ok, true);
      if (rtShow.ok) {
        assert.equal(rtShow.session.modelSource, 'runtime');
        assert.equal(rtShow.session.effort, 'high');
        assert.equal(rtShow.session.effortSource, 'runtime');
        assert.equal(rtShow.session.provider, 'zai-glm');
        assert.equal(rtShow.session.providerSource, 'runtime');
        assert.equal(rtShow.session.accountFingerprint, 'acct_rt');
        assert.equal(rtShow.session.accountSource, 'runtime');
      }

      const cfgShow = await bridge.showAgentSession('sess_cfg');
      assert.equal(cfgShow.ok, true);
      if (cfgShow.ok) {
        assert.equal(cfgShow.session.modelSource, 'configured');
        assert.equal(cfgShow.session.effort, 'medium');
        assert.equal(cfgShow.session.effortSource, 'configured');
        assert.equal(cfgShow.session.provider, 'zai-glm');
        assert.equal(cfgShow.session.providerSource, 'configured');
        assert.equal(cfgShow.session.accountFingerprint, null);
        assert.equal(cfgShow.session.accountSource, 'none');
      }

      const rtLaunch = await bridge.launchFreshAgent({
        agent: 'claude',
        worktreeId: 'repo::/wt/main',
        model: 'glm-5.4',
        effort: 'high',
        prompt: '',
      });
      assert.equal(rtLaunch.modelSource, 'runtime');
      assert.equal(rtLaunch.effortSource, 'runtime');
      assert.equal(rtLaunch.provider, 'zai-glm');
      assert.equal(rtLaunch.providerSource, 'runtime');
      assert.equal(rtLaunch.accountFingerprint, 'acct_rt');
      assert.equal(rtLaunch.accountSource, 'runtime');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('round-trips projectHandoffStates & nullable classifier effort in v2 store and fails closed on corruption', async () => {
    const mem = new Map<string, unknown>();
    const backend: StorageBackend = {
      async get(key) {
        return mem.get(key) ?? null;
      },
      async set(key, value) {
        mem.set(key, JSON.parse(JSON.stringify(value)));
      },
    };
    const store = new PersistentGuardStore(backend);

    const validHandoff = {
      goal: 'Keep continuity',
      currentPosition: 'In verification',
      completedItems: [{ id: 'T1', title: 'Done', status: 'completed' as const }],
      inProgressItems: [],
      todoItems: [],
      nextPriorityTasks: [],
      dependenciesAndBlockers: ['none'],
      decisionsWithRationale: [{ decision: 'd1', rationale: 'r1' }],
      userConstraintsAndProhibitions: ['No secrets'],
      changedFilesAndRefs: [{ title: 'store.ts', path: 'src/core/store.ts' }],
      verificationStatus: { passedTests: ['typecheck'], remainingChecks: [] },
      uncommittedState: 'clean',
      resumeInstructions: 'Continue from T2',
    };

    const defaults = createDefaultPersistedState();
    await store.save({
      ...defaults,
      config: {
        ...defaults.config,
        contextGuard: {
          defaultMode: 'observe_only',
          softHandoffTokenBudget: 8_000,
          projectOverrides: {},
          semanticClassifier: {
            enabled: false,
            policy: {
              harness: 'antigravity',
              provider: 'google',
              model: 'gemini-pro-orchestrator-neon',
              effort: null,
            },
          },
        },
      },
      projectHandoffStates: { 'proj-alpha': validHandoff },
    });

    const loaded = await store.loadWithStatus();
    assert.equal(loaded.healthy, true);
    assert.equal(loaded.state.projectHandoffStates?.['proj-alpha']?.goal, 'Keep continuity');
    assert.equal(loaded.state.config.contextGuard?.semanticClassifier?.policy.effort, null);

    // Corrupt projectHandoffStates & invalid classifier effort MUST fail closed!
    for (const badPayload of [
      { schemaVersion: 2, projectHandoffStates: [] },
      { schemaVersion: 2, projectHandoffStates: { p: null } },
      { schemaVersion: 2, projectHandoffStates: { p: { ...validHandoff, goal: 123 } } },
      { schemaVersion: 2, projectHandoffStates: { p: { ...validHandoff, completedItems: 'bad' } } },
      { schemaVersion: 2, projectHandoffStates: { p: { ...validHandoff, dependenciesAndBlockers: [99] } } },
      {
        schemaVersion: 2,
        config: {
          contextGuard: {
            semanticClassifier: {
              enabled: false,
              policy: { harness: 'claude', provider: 'zai-glm', model: 'glm-5.3-flash' },
            },
          },
        },
      },
    ]) {
      mem.set(STORAGE_KEYS.state, badPayload);
      const bad = await store.loadWithStatus();
      assert.equal(bad.healthy, false, `Expected corrupt payload rejected: ${JSON.stringify(badPayload)}`);
      assert.equal(bad.error, 'storage_schema_mismatch_or_corrupt');
      assert.equal(bad.state.config.dryRun, true);
      assert.equal(bad.state.config.autoResume, false);
    }
  });

  it('[P1-1] does not record invalid switchOrigin when switching from binding with model=null so restart preserves retired fences', async () => {
    const mem = new Map<string, unknown>();
    const backend: StorageBackend = {
      async get(key) { return mem.get(key); },
      async set(key, value) { mem.set(key, value); },
    };
    const store = new PersistentGuardStore(backend);

    const engine = new GenerationRotationEngine();
    engine.registerCoordinatorBinding({
      projectId: 'proj-null-model',
      worktreeId: 'repo::/wt/null-model',
      runId: 'run_old_null',
      coordinatorSessionId: 'sess_old_null',
      coordinatorHandle: null,
      harness: 'antigravity',
      provider: 'antigravity',
      accountFingerprint: 'acct_agy_1',
      model: null,
      effort: null,
      surface: 'chat',
      generation: 1,
      status: 'active',
      updatedAt: 1_000,
    });

    const gate = allowedSafetyGate();
    engine.requestRotation({
      rotationId: 'rot_null_model',
      projectId: 'proj-null-model',
      worktreeId: 'repo::/wt/null-model',
      role: 'coordinator',
      oldRunId: 'run_old_null',
      oldSessionId: 'sess_old_null',
      oldHandle: null,
      fromGeneration: 1,
      launchOperationId: 'op_null_1',
      fenceRequestId: 'fence_null_1',
      safetyGate: gate,
      switchTriggerKind: 'quota_exhausted',
      switchRuleId: 'rule-1',
      requestedTarget: {
        harness: 'codex',
        provider: 'codex',
        accountFingerprint: 'acct_codex_1',
        model: 'gpt-6.2-sol',
        effort: 'medium',
        effortSupport: 'supported',
      },
      now: 1_100,
    });
    engine.startDrain({ rotationId: 'rot_null_model', generation: 1, safetyGate: gate, now: 1_150 });
    engine.evaluateDrain({
      rotationId: 'rot_null_model',
      generation: 1,
      safetyGate: gate,
      workerListResult: { ok: true, items: [] },
      sessionListResult: { ok: true, items: [{ orcaSessionId: 'sess_old_null', state: 'idle' }] },
      taskListResult: { ok: true, items: [] },
      gateListResult: { ok: true, items: [] },
      now: 1_200,
    });
    engine.prepareCandidate({
      rotationId: 'rot_null_model',
      generation: 1,
      safetyGate: gate,
      candidate: makeCandidate({
        projectId: 'proj-null-model',
        worktreeId: 'repo::/wt/null-model',
        harness: 'codex',
        provider: 'codex',
        accountFingerprint: 'acct_codex_1',
        model: 'gpt-6.2-sol',
        effort: 'medium',
        effortSupport: 'supported',
      }),
      now: 1_300,
    });
    engine.fenceOldGeneration({
      rotationId: 'rot_null_model',
      generation: 1,
      safetyGate: gate,
      fenceVerified: true,
      oldSessionState: 'idle',
      now: 1_400,
    });
    engine.activateNewGeneration({
      rotationId: 'rot_null_model',
      generation: 1,
      launchOperationId: 'op_null_1',
      safetyGate: gate,
      launchResult: {
        kind: 'launched',
        newRunId: 'run_new_codex',
        newSessionId: 'sess_new_codex',
        newHandle: null,
      },
      verifiedLaunchReceipt: true,
      postLaunchVerification: {
        ok: true,
        mismatches: [],
        missingRequiredFields: [],
        inferredOnlyFields: [],
        configuredOnlyFields: [],
        fieldVerifications: [],
        verificationLevel: 'verified',
        checkedFields: ['sessionId', 'worktreeId', 'harness', 'provider', 'accountFingerprint', 'model', 'effort'],
      },
      now: 1_500,
    });
    engine.beginCleanup({ rotationId: 'rot_null_model', generation: 2, safetyGate: gate, now: 1_600 });
    const committed = engine.commitRotation({ rotationId: 'rot_null_model', generation: 2, now: 1_700 });
    assert.equal(committed.ok, true);
    assert.equal(engine.listSwitchOrigins().length, 0);

    const exported = engine.exportState();
    await store.save({
      ...createDefaultPersistedState(),
      coordinatorGenerations: exported.coordinatorGenerations,
      activeRotations: exported.activeRotations,
      retiredRunIds: exported.retiredRunIds ?? [],
      retiredSessionIds: exported.retiredSessionIds ?? [],
      switchOrigins: exported.switchOrigins ?? {},
      switchHistory: exported.switchHistory ?? [],
    });

    const loaded = await store.loadWithStatus();
    assert.equal(loaded.healthy, true);
    assert.ok(loaded.state.retiredRunIds?.includes('run_old_null'));
    assert.ok(loaded.state.retiredSessionIds?.includes('sess_old_null'));
  });

  it('[P1-5] holdRotationBothGenerations fences old binding and blocks dispatch for both generations', () => {
    const engine = new GenerationRotationEngine();
    engine.registerCoordinatorBinding({
      projectId: 'proj-hold',
      worktreeId: 'repo::/wt/hold',
      runId: 'run_old',
      coordinatorSessionId: 'sess_old',
      coordinatorHandle: null,
      harness: 'antigravity',
      provider: 'antigravity',
      accountFingerprint: 'acct_agy_1',
      model: 'gemini-helium',
      effort: 'high',
      surface: 'chat',
      generation: 1,
      status: 'active',
      updatedAt: 1_000,
    });
    const gate = allowedSafetyGate();
    engine.requestRotation({
      rotationId: 'rot_hold',
      projectId: 'proj-hold',
      worktreeId: 'repo::/wt/hold',
      role: 'coordinator',
      oldRunId: 'run_old',
      oldSessionId: 'sess_old',
      oldHandle: null,
      fromGeneration: 1,
      launchOperationId: 'op_hold',
      fenceRequestId: 'fence_hold',
      safetyGate: gate,
      now: 1_100,
    });
    const held = engine.holdRotationBothGenerations({
      rotationId: 'rot_hold',
      generation: 1,
      reason: 'launch_failed:rollback_continue_held_unsafe',
      detail: 'old_provider_stopped:antigravity',
      now: 1_200,
    });
    assert.equal(held.ok, true);
    assert.equal(held.record?.phase, 'blocked');
    assert.equal(held.record?.holdBothGenerations, true);
    assert.equal(held.record?.oldGenerationFenced, true);
    assert.equal(engine.getCoordinatorBinding('proj-hold', 'run_old')?.status, 'fenced');
    assert.equal(engine.checkDispatchFence({ runId: 'run_old' })?.fenced, true);
    assert.equal(engine.checkDispatchFence({ sessionId: 'sess_old' })?.fenced, true);
  });

  it('[P2-1] recordSwitchHistory evicts oldest blocked entries before committed/failed/held entries', () => {
    const engine = new GenerationRotationEngine();
    const baseTarget = {
      harness: 'codex',
      provider: 'codex',
      model: 'gpt-6.2-sol',
      effort: 'medium',
      accountFingerprint: 'acct_1',
    };
    engine.recordSwitchHistory({
      at: 1_000,
      projectId: 'proj-a',
      fromRunId: 'run_a1',
      toRunId: 'run_a2',
      triggerKind: 'usage_threshold',
      ruleId: 'r1',
      fromTarget: { ...baseTarget, harness: 'antigravity', provider: 'antigravity' },
      toTarget: baseTarget,
      outcome: 'committed',
      reason: 'committed:1->2',
    });
    engine.recordSwitchHistory({
      at: 1_500,
      projectId: 'proj-a',
      fromRunId: 'run_a2',
      toRunId: null,
      triggerKind: 'usage_threshold',
      ruleId: 'r1',
      fromTarget: baseTarget,
      toTarget: { ...baseTarget, harness: 'antigravity', provider: 'antigravity' },
      outcome: 'held',
      reason: 'rollback_unsafe',
    });
    for (let i = 0; i < 60; i += 1) {
      engine.recordSwitchHistory({
        at: 2_000 + i,
        projectId: 'proj-b',
        fromRunId: 'run_b1',
        toRunId: null,
        triggerKind: 'usage_threshold',
        ruleId: 'r2',
        fromTarget: baseTarget,
        toTarget: baseTarget,
        outcome: 'blocked',
        reason: `blocked_${i}`,
      });
    }
    const hist = engine.listSwitchHistory();
    assert.equal(hist.length, 50);
    assert.ok(hist.some((e) => e.projectId === 'proj-a' && e.outcome === 'committed'), 'committed entry must survive blocked flood');
    assert.ok(hist.some((e) => e.projectId === 'proj-a' && e.outcome === 'held'), 'held entry must survive blocked flood');
  });

  it('[P2-3] hydratePersistedState caps global and per-project switchRules at 20 without dropping fences', () => {
    const mkRule = (id: string, scope: 'global' | 'project', projectKey: string | null) => ({
      id,
      name: `Rule ${id}`,
      enabled: true,
      scope,
      projectKey,
      source: { provider: 'antigravity', harness: 'antigravity', model: null, accountFingerprint: null },
      triggerKind: 'usage_threshold' as const,
      quotaKey: null,
      thresholdPercent: 80,
      candidates: [
        {
          harness: 'codex',
          provider: 'codex',
          accountFingerprint: 'acct_1',
          model: 'gpt-6.2-sol',
          effort: 'medium',
          minAvailableHeadroomPercent: 20,
          allowPayAsYouGo: false,
        },
      ],
      autoReturnToOriginal: false,
      returnMaxUsedPercent: 20,
      cooldownMs: 600_000,
      maxConsecutiveFailures: 2,
      maxSwitchesPerWindow: 3,
    });
    const hydrated = hydratePersistedState({
      ...createDefaultPersistedState(),
      retiredRunIds: ['run_retired_keep'],
      config: {
        ...createDefaultPersistedState().config,
        contextGuard: {
          defaultMode: 'observe_only',
          softHandoffTokenBudget: 8_000,
          switchRules: Array.from({ length: 25 }, (_, i) => mkRule(`g_${i}`, 'global', null)),
          projectOverrides: {
            'proj-cap': {
              mode: 'active',
              approvedMigration: false,
              allowAutoRotation: true,
              switchRules: Array.from({ length: 25 }, (_, i) => mkRule(`p_${i}`, 'project', 'proj-cap')),
            },
          },
        },
      },
    });
    assert.equal(hydrated.config.contextGuard?.switchRules?.length, 20);
    assert.equal(hydrated.config.contextGuard?.projectOverrides['proj-cap']?.switchRules?.length, 20);
    assert.ok(hydrated.retiredRunIds?.includes('run_retired_keep'));
  });
});

describe('Task R1: Reversible pre-commit fence & safe rollback continuity', () => {
  const prepareAtOldFenced = (engine: GenerationRotationEngine, rotationId: string, opId: string) => {
    engine.registerCoordinatorBinding(makeBinding({ surface: 'chat', coordinatorHandle: null }));
    engine.requestRotation({
      rotationId,
      projectId: 'proj-alpha',
      worktreeId: 'repo::/wt/alpha',
      role: 'coordinator',
      oldRunId: 'run_gen1',
      oldSessionId: 'sess_coord_1',
      oldHandle: null,
      fromGeneration: 1,
      launchOperationId: opId,
      fenceRequestId: `fence_${rotationId}`,
      safetyGate: allowedSafetyGate(),
      now: 1_000,
    });
    engine.startDrain({ rotationId, generation: 1, safetyGate: allowedSafetyGate(), now: 1_100 });
    engine.evaluateDrain({
      rotationId,
      generation: 1,
      safetyGate: allowedSafetyGate(),
      workerListResult: { ok: true, items: [] },
      sessionListResult: { ok: true, items: [] },
      taskListResult: { ok: true, items: [] },
      gateListResult: { ok: true, items: [] },
      now: 1_200,
    });
    engine.prepareCandidate({
      rotationId,
      generation: 1,
      safetyGate: allowedSafetyGate(),
      candidate: makeCandidate({ surface: 'chat', safeRetirementFenceCapability: 'cooperative_now_fence' }),
      now: 1_300,
    });
    const fenced = engine.fenceOldGeneration({
      rotationId,
      generation: 1,
      safetyGate: allowedSafetyGate(),
      fenceVerified: true,
      oldSessionState: 'done',
      now: 1_400,
    });
    assert.equal(fenced.ok, true);
    assert.equal(engine.isRunRetired('run_gen1'), false);
    assert.equal(engine.isSessionRetired('sess_coord_1'), false);
    assert.equal(engine.checkDispatchFence({ runId: 'run_gen1' })?.fenced, true);
  };

  it('rolls back post-launch verification failure safely while keeping newSessionId permanently fenced', () => {
    const engine = new GenerationRotationEngine();
    prepareAtOldFenced(engine, 'rot_rb_plv', 'op_rb_plv');

    const activated = engine.activateNewGeneration({
      rotationId: 'rot_rb_plv',
      generation: 1,
      launchOperationId: 'op_rb_plv',
      safetyGate: allowedSafetyGate(),
      launchResult: { kind: 'launched', newRunId: 'run_gen2', newSessionId: 'sess_bad_2', newHandle: 'term_bad_2' },
      postLaunchVerification: {
        ok: false,
        mismatches: [],
        missingRequiredFields: ['missing_model', 'missing_effort_or_unverified'],
        inferredOnlyFields: [],
        configuredOnlyFields: [],
        fieldVerifications: [],
        verificationLevel: 'unverified',
        checkedFields: ['sessionId', 'worktreeId', 'harness', 'provider', 'model', 'effort'],
      },
      now: 1_500,
    });
    assert.equal(activated.ok, false);
    assert.equal(activated.reason, 'post_launch_settings_unverified');
    assert.equal(engine.isRunRetired('run_gen1'), false);
    assert.equal(engine.isSessionRetired('sess_coord_1'), false);

    // Refused when new session is NOT confirmed inactive!
    const refused = engine.rollbackFailedLaunchToOldCoordinator({
      rotationId: 'rot_rb_plv',
      generation: 1,
      reason: 'post_launch_settings_unverified',
      newSessionConfirmedInactive: false,
      now: 1_550,
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.reason, 'new_session_not_confirmed_inactive');
    assert.equal(refused.record?.phase, 'blocked');
    assert.equal(refused.record?.holdBothGenerations, true);

    // Accepted when new session IS confirmed inactive: old coordinator restored, new stays fenced!
    const rolled = engine.rollbackFailedLaunchToOldCoordinator({
      rotationId: 'rot_rb_plv',
      generation: 1,
      reason: 'post_launch_settings_unverified',
      newSessionConfirmedInactive: true,
      now: 1_600,
    });
    assert.equal(rolled.ok, true);
    assert.equal(rolled.record?.phase, 'rolled_back');
    assert.equal(rolled.record?.holdBothGenerations, false);
    assert.equal(rolled.record?.oldGenerationFenced, false);
    assert.equal(rolled.record?.rollbackReason, 'post_launch_settings_unverified');
    assert.equal(engine.getCoordinatorBinding('proj-alpha', 'run_gen1')?.status, 'active');
    assert.equal(engine.checkDispatchFence({ runId: 'run_gen1' }), null);
    assert.equal(engine.checkDispatchFence({ sessionId: 'sess_coord_1' }), null);
    assert.deepEqual(engine.checkDispatchFence({ sessionId: 'sess_bad_2' }), {
      fenced: true,
      reason: 'post_launch_settings_blocked',
    });

    // Export -> hydrate preserves fencedMismatchedSessionIds and keeps old unfenced.
    const restored = new GenerationRotationEngine(engine.exportState());
    assert.equal(restored.checkDispatchFence({ runId: 'run_gen1' }), null);
    assert.deepEqual(restored.checkDispatchFence({ sessionId: 'sess_bad_2' }), {
      fenced: true,
      reason: 'post_launch_settings_blocked',
    });
  });

  it('refuses rollback on uncertain launch and supports rollback on definitive launch failure', () => {
    const engUnc = new GenerationRotationEngine();
    prepareAtOldFenced(engUnc, 'rot_rb_unc', 'op_rb_unc');
    engUnc.markLaunchPending('rot_rb_unc', 'op_rb_unc', 1_450);
    engUnc.activateNewGeneration({
      rotationId: 'rot_rb_unc',
      generation: 1,
      launchOperationId: 'op_rb_unc',
      safetyGate: allowedSafetyGate(),
      launchResult: { kind: 'uncertain', error: 'timeout' },
      now: 1_500,
    });
    const refusedUnc = engUnc.rollbackFailedLaunchToOldCoordinator({
      rotationId: 'rot_rb_unc',
      generation: 1,
      reason: 'attempt_rollback',
      newSessionConfirmedInactive: true,
      now: 1_600,
    });
    assert.equal(refusedUnc.ok, false);
    assert.equal(refusedUnc.reason, 'launch_outcome_uncertain_fenced');
    assert.equal(refusedUnc.record?.holdBothGenerations, true);
    assert.equal(engUnc.checkDispatchFence({ runId: 'run_gen1' })?.fenced, true);

    const engFail = new GenerationRotationEngine();
    prepareAtOldFenced(engFail, 'rot_rb_fail', 'op_rb_fail');
    engFail.markLaunchPending('rot_rb_fail', 'op_rb_fail', 1_450);
    const failedAct = engFail.activateNewGeneration({
      rotationId: 'rot_rb_fail',
      generation: 1,
      launchOperationId: 'op_rb_fail',
      safetyGate: allowedSafetyGate(),
      launchResult: { kind: 'failed', error: 'spawn_enoent' },
      now: 1_500,
    });
    assert.equal(failedAct.record?.launchOutcomeUncertain, false);
    const rolledFail = engFail.rollbackFailedLaunchToOldCoordinator({
      rotationId: 'rot_rb_fail',
      generation: 1,
      reason: 'candidate_launch_failed:spawn_enoent',
      newSessionConfirmedInactive: true,
      now: 1_600,
    });
    assert.equal(rolledFail.ok, true);
    assert.equal(rolledFail.record?.phase, 'rolled_back');
    assert.equal(rolledFail.record?.holdBothGenerations, false);
    assert.equal(engFail.getCoordinatorBinding('proj-alpha', 'run_gen1')?.status, 'active');
    assert.equal(engFail.checkDispatchFence({ runId: 'run_gen1' }), null);
  });

  it('Task A1: buildAgentLaunchArgs omits unsupported flags by default and passes them when enabled', () => {
    const defaultArgs = buildAgentLaunchArgs({
      agent: 'codex',
      worktreeId: 'repo::/wt/a',
      surface: 'chat',
      provider: 'codex',
      account: 'acct_personal',
      model: 'gpt-6.2-sol',
      effort: 'high',
    });
    assert.equal(defaultArgs.includes('--provider'), false);
    assert.equal(defaultArgs.includes('--account'), false);

    const enabledArgs = buildAgentLaunchArgs({
      agent: 'codex',
      worktreeId: 'repo::/wt/a',
      surface: 'chat',
      provider: 'codex',
      account: 'acct_personal',
      supportsLaunchProviderFlag: true,
      supportsLaunchAccountFlag: true,
      model: 'gpt-6.2-sol',
      effort: 'high',
    });
    assert.ok(enabledArgs.includes('--provider'));
    assert.equal(enabledArgs[enabledArgs.indexOf('--provider') + 1], 'codex');
    assert.ok(enabledArgs.includes('--account'));
    assert.equal(enabledArgs[enabledArgs.indexOf('--account') + 1], 'acct_personal');
  });

  it('Task A1: parseManagedAccountsPayload strips PII and fails closed on malformed shapes', () => {
    const parsed = parseManagedAccountsPayload({
      ok: true,
      result: {
        codex: {
          activeAccountId: 'acct_a',
          accounts: [
            {
              id: 'acct_a',
              label: 'Work',
              email: 'secret@example.com',
              token: 'sk-secret',
              plan: 'pro',
              authMode: 'oauth',
            },
            { id: 'acct_b', label: 'Personal', active: false, email: 'private@example.com' },
          ],
        },
        claude: { activeAccountId: null, accounts: [] },
        rateLimits: { codex: { status: 'ok' } },
      },
    });
    assert.equal(parsed.ok, true);
    if (parsed.ok) {
      assert.equal(parsed.byAgent['codex']?.activeAccountId, 'acct_a');
      assert.equal(parsed.byAgent['codex']?.accounts.length, 2);
      assert.equal(parsed.byAgent['codex']?.accounts[0]?.active, true);
      assert.equal(parsed.byAgent['codex']?.accounts[0]?.plan, 'pro');
      const serialized = JSON.stringify(parsed);
      assert.equal(serialized.includes('secret@example.com'), false);
      assert.equal(serialized.includes('sk-secret'), false);
      assert.equal(serialized.includes('private@example.com'), false);
      assert.equal('rateLimits' in parsed.byAgent, false);
    }

    const singleAgent = parseManagedAccountsPayload(
      { ok: true, result: { activeAccountId: 'acct_c', accounts: [{ id: 'acct_c', label: 'Main' }] } },
      'claude',
    );
    assert.equal(singleAgent.ok, true);
    if (singleAgent.ok) {
      assert.equal(singleAgent.byAgent['claude']?.activeAccountId, 'acct_c');
    }

    assert.equal(parseManagedAccountsPayload({ ok: true, result: {} }).ok, false);
    assert.equal(parseManagedAccountsPayload(null).ok, false);
  });

  it('Task A4: [P1-1]/[P2-3] parseManagedAccountsPayload fails closed on malformed rows/arrays, strips email labels, and redacts CLI errors', async () => {
    // Non-array accounts field
    assert.deepEqual(
      parseManagedAccountsPayload({ ok: true, result: { codex: { accounts: 'oops' } } }),
      { ok: false, error: 'malformed_managed_accounts_payload' },
    );
    // Malformed row (not an object) inside accounts array
    assert.deepEqual(
      parseManagedAccountsPayload({
        ok: true,
        result: { codex: { activeAccountId: 'acct_1', accounts: [{ id: 'acct_1' }, 'bad_row'] } },
      }),
      { ok: false, error: 'malformed_managed_accounts_payload' },
    );
    // Missing or empty id inside accounts array
    assert.deepEqual(
      parseManagedAccountsPayload({
        ok: true,
        result: { codex: { accounts: [{ id: 'acct_1' }, { id: '   ', label: 'Bad' }] } },
      }),
      { ok: false, error: 'malformed_managed_accounts_payload' },
    );
    assert.deepEqual(
      parseManagedAccountsPayload({
        ok: true,
        result: { codex: { accounts: [{ label: 'MissingId' }] } },
      }),
      { ok: false, error: 'malformed_managed_accounts_payload' },
    );

    // Email as label is stripped to null; non-email label with secret is redacted.
    const sanitized = parseManagedAccountsPayload({
      ok: true,
      result: {
        codex: {
          activeAccountId: 'acct_1',
          accounts: [
            { id: 'acct_1', label: 'alice@example.com', plan: 'pro' },
            { id: 'acct_2', label: 'Team sk-1234567890abcdef', type: 'pay-as-you-go' },
          ],
        },
      },
    });
    assert.equal(sanitized.ok, true);
    if (sanitized.ok) {
      assert.equal(sanitized.byAgent['codex']?.accounts[0]?.label, null);
      assert.equal(sanitized.byAgent['codex']?.accounts[1]?.label, 'Team [REDACTED]');
      assert.equal(sanitized.byAgent['codex']?.accounts[1]?.plan, 'pay-as-you-go');
      assert.equal(JSON.stringify(sanitized).includes('alice@example.com'), false);
      assert.equal(JSON.stringify(sanitized).includes('sk-1234567890abcdef'), false);
    }

    // listManagedAccounts redacts raw CLI errors
    const dir = mkdtempSync(join(tmpdir(), 'ug-a4-cli-err-'));
    try {
      const mockBin = join(dir, 'orca');
      writeFileSync(
        mockBin,
        `#!/usr/bin/env node
process.stdout.write(JSON.stringify({
  ok: false,
  error: { message: 'auth failed for alice@example.com token=sk-supersecret123456' }
}));
process.exit(1);
`,
      );
      chmodSync(mockBin, 0o755);
      const bridge = new OrcaOrchestrationCliBridge({ orcaBin: mockBin, timeoutMs: 5_000 });
      const res = await bridge.listManagedAccounts('codex');
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.error.includes('alice@example.com'), false);
        assert.equal(res.error.includes('sk-supersecret123456'), false);
        assert.ok(res.error.includes('[REDACTED]'));
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Task A4: [P1-3] showAgentSession & launchFreshAgent treat runtime.source="admitted" or absent as receipt_admitted', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ug-a4-rt-src-'));
    try {
      const mockBin = join(dir, 'orca');
      writeFileSync(
        mockBin,
        `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'agent' && args[1] === 'show') {
  const isObserved = args.includes('orca_session_id:sess_obs');
  const isAdmitted = args.includes('orca_session_id:sess_adm');
  const runtimeObj = {
    model: 'glm-5.4',
    effort: 'high',
    provider: 'zai-glm',
    accountFingerprint: 'acct_1',
    ...(isObserved ? { source: 'observed' } : isAdmitted ? { source: 'admitted' } : {}),
  };
  process.stdout.write(JSON.stringify({
    ok: true,
    result: {
      orcaSessionId: isObserved ? 'sess_obs' : isAdmitted ? 'sess_adm' : 'sess_nosrc',
      places: [{
        orcaSessionId: isObserved ? 'sess_obs' : isAdmitted ? 'sess_adm' : 'sess_nosrc',
        agent: 'claude',
        state: 'idle',
        worktreeId: 'repo::/wt/main',
        settings: { runtime: runtimeObj },
      }],
    },
  }));
} else if (args[0] === 'agent' && args[1] === 'launch') {
  const isAdmitted = args.includes('--prompt');
  process.stdout.write(JSON.stringify({
    ok: true,
    result: {
      orcaSessionId: 'sess_l',
      outcome: { kind: 'launched' },
      session: {
        agent: 'claude',
        worktreeId: 'repo::/wt/main',
        settings: {
          runtime: {
            model: 'glm-5.4',
            effort: 'high',
            provider: 'zai-glm',
            accountFingerprint: 'acct_1',
            source: isAdmitted ? 'admitted' : 'runtime',
          },
        },
      },
    },
  }));
} else {
  process.exit(1);
}
`,
      );
      chmodSync(mockBin, 0o755);
      const bridge = new OrcaOrchestrationCliBridge({ orcaBin: mockBin, timeoutMs: 5_000 });

      const obsShow = await bridge.showAgentSession('sess_obs');
      assert.equal(obsShow.ok, true);
      if (obsShow.ok) {
        assert.equal(obsShow.session.modelSource, 'runtime');
        assert.equal(obsShow.session.effortSource, 'runtime');
        assert.equal(obsShow.session.providerSource, 'runtime');
        assert.equal(obsShow.session.accountSource, 'runtime');
      }

      const admShow = await bridge.showAgentSession('sess_adm');
      assert.equal(admShow.ok, true);
      if (admShow.ok) {
        assert.equal(admShow.session.modelSource, 'receipt_admitted');
        assert.equal(admShow.session.effortSource, 'receipt_admitted');
        assert.equal(admShow.session.providerSource, 'receipt_admitted');
        assert.equal(admShow.session.accountSource, 'receipt_admitted');
      }

      const noSrcShow = await bridge.showAgentSession('sess_nosrc');
      assert.equal(noSrcShow.ok, true);
      if (noSrcShow.ok) {
        assert.equal(noSrcShow.session.modelSource, 'receipt_admitted');
        assert.equal(noSrcShow.session.effortSource, 'receipt_admitted');
        assert.equal(noSrcShow.session.providerSource, 'receipt_admitted');
        assert.equal(noSrcShow.session.accountSource, 'receipt_admitted');
      }

      const admLaunch = await bridge.launchFreshAgent({
        agent: 'claude',
        worktreeId: 'repo::/wt/main',
        model: 'glm-5.4',
        effort: 'high',
        prompt: 'hello',
      });
      assert.equal(admLaunch.modelSource, 'receipt_admitted');
      assert.equal(admLaunch.effortSource, 'receipt_admitted');
      assert.equal(admLaunch.providerSource, 'receipt_admitted');
      assert.equal(admLaunch.accountSource, 'receipt_admitted');

      const rtLaunch = await bridge.launchFreshAgent({
        agent: 'claude',
        worktreeId: 'repo::/wt/main',
        model: 'glm-5.4',
        effort: 'high',
      });
      assert.equal(rtLaunch.modelSource, 'runtime');
      assert.equal(rtLaunch.effortSource, 'runtime');
      assert.equal(rtLaunch.providerSource, 'runtime');
      assert.equal(rtLaunch.accountSource, 'runtime');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Task A4: [P1-4]/[P2-1] configured_intent fails closed (ok=false) and empty candidate account still requires accountFingerprint', () => {
    const emptyAcctCandidate = makeCandidate({
      projectId: 'proj-a4-cfg',
      harness: 'codex',
      provider: 'codex',
      accountFingerprint: '',
      model: 'gpt-6.2-sol',
      effort: 'high',
      effortSupport: 'supported',
    });

    const missingAcct = verifyLaunchedSessionSettings(emptyAcctCandidate, {
      sessionId: 'sess_1',
      worktreeId: 'repo::/wt/alpha',
      harness: 'codex',
      provider: 'codex',
      accountFingerprint: null,
      model: 'gpt-6.2-sol',
      effort: 'high',
      effortVerificationStatus: 'verified',
    });
    assert.equal(missingAcct.ok, false);
    assert.ok(missingAcct.checkedFields.includes('accountFingerprint'));
    assert.ok(missingAcct.missingRequiredFields.includes('missing_account_fingerprint'));

    const inferredAcct = verifyLaunchedSessionSettings(emptyAcctCandidate, {
      sessionId: 'sess_1',
      worktreeId: 'repo::/wt/alpha',
      harness: 'codex',
      provider: 'codex',
      accountFingerprint: 'acct_x',
      model: 'gpt-6.2-sol',
      effort: 'high',
      effortVerificationStatus: 'verified',
      fieldProvenance: { accountFingerprint: 'inferred_usage' },
    });
    assert.equal(inferredAcct.ok, false);
    assert.equal(inferredAcct.verificationLevel, 'inferred_only');
    assert.deepEqual(inferredAcct.inferredOnlyFields, ['inferred_account_fingerprint']);

    const cfgAcct = verifyLaunchedSessionSettings(emptyAcctCandidate, {
      sessionId: 'sess_1',
      worktreeId: 'repo::/wt/alpha',
      harness: 'codex',
      provider: 'codex',
      accountFingerprint: 'acct_x',
      model: 'gpt-6.2-sol',
      effort: 'high',
      effortVerificationStatus: 'verified',
      fieldProvenance: { accountFingerprint: 'configured_intent' },
    });
    assert.equal(cfgAcct.ok, false);
    assert.equal(cfgAcct.verificationLevel, 'configured_only');
    assert.deepEqual(cfgAcct.configuredOnlyFields, ['configured_only_account_fingerprint']);

    // activateNewGeneration must block configured_only results with post_launch_settings_unverified
    const engine = new GenerationRotationEngine();
    engine.registerCoordinatorBinding({
      projectId: 'proj-a4-cfg',
      worktreeId: 'repo::/wt/alpha',
      runId: 'run_1',
      coordinatorSessionId: 'sess_old',
      coordinatorHandle: null,
      harness: 'codex',
      provider: 'codex',
      accountFingerprint: 'acct_a',
      model: 'gpt-6.2-sol',
      effort: 'high',
      effortSupport: 'supported',
      surface: 'chat',
      generation: 1,
      status: 'active',
      updatedAt: 1_000,
    });
    engine.requestRotation({
      rotationId: 'rot_a4_cfg',
      projectId: 'proj-a4-cfg',
      worktreeId: 'repo::/wt/alpha',
      role: 'coordinator',
      oldRunId: 'run_1',
      oldSessionId: 'sess_old',
      oldHandle: null,
      fromGeneration: 1,
      launchOperationId: 'op_a4_cfg',
      fenceRequestId: 'fence_a4_cfg',
      safetyGate: allowedSafetyGate(),
      now: 1_000,
    });
    engine.startDrain({
      rotationId: 'rot_a4_cfg',
      generation: 1,
      safetyGate: allowedSafetyGate(),
      now: 1_050,
    });
    engine.evaluateDrain({
      rotationId: 'rot_a4_cfg',
      generation: 1,
      safetyGate: allowedSafetyGate(),
      workerListResult: { ok: true, items: [] },
      sessionListResult: { ok: true, items: [{ orcaSessionId: 'sess_old', state: 'done' }] },
      taskListResult: { ok: true, items: [] },
      gateListResult: { ok: true, items: [] },
      now: 1_100,
    });
    engine.prepareCandidate({
      rotationId: 'rot_a4_cfg',
      generation: 1,
      safetyGate: allowedSafetyGate(),
      candidate: { ...emptyAcctCandidate, safeRetirementFenceCapability: 'verified_hard_fence' },
      now: 1_200,
    });
    const fenced = engine.fenceOldGeneration({
      rotationId: 'rot_a4_cfg',
      generation: 1,
      safetyGate: allowedSafetyGate(),
      fenceVerified: true,
      oldSessionState: 'done',
      now: 1_300,
    });
    assert.equal(fenced.ok, true);
    engine.markLaunchPending('rot_a4_cfg', 'op_a4_cfg', 1_400);
    const blocked = engine.activateNewGeneration({
      rotationId: 'rot_a4_cfg',
      generation: 1,
      launchOperationId: 'op_a4_cfg',
      safetyGate: allowedSafetyGate(),
      launchResult: { kind: 'launched', newRunId: 'run_2', newSessionId: 'sess_new', newHandle: null },
      postLaunchVerification: cfgAcct,
      now: 1_500,
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.reason, 'post_launch_settings_unverified');
    assert.match(blocked.record?.holdReason ?? '', /configured_only_account_fingerprint/);
  });

  it('Task A1: verifyLaunchedSessionSettings tracks per-field provenance and fails closed on inferred_usage', () => {
    const candidate = makeCandidate({
      harness: 'codex',
      provider: 'codex',
      accountFingerprint: 'acct_a',
      model: 'gpt-6.2-sol',
      effort: 'high',
      effortSupport: 'supported',
    });

    const inferredRes = verifyLaunchedSessionSettings(candidate, {
      sessionId: 'sess_inf',
      worktreeId: 'repo::/wt/alpha',
      harness: 'codex',
      provider: 'codex',
      accountFingerprint: 'acct_a',
      model: 'gpt-6.2-sol',
      effort: 'high',
      effortVerificationStatus: 'verified',
      fieldProvenance: {
        sessionId: 'observed_runtime',
        worktreeId: 'observed_runtime',
        harness: 'observed_runtime',
        provider: 'observed_runtime',
        accountFingerprint: 'inferred_usage',
        model: 'observed_runtime',
        effort: 'observed_runtime',
      },
    });
    assert.equal(inferredRes.ok, false);
    assert.equal(inferredRes.verificationLevel, 'inferred_only');
    assert.deepEqual(inferredRes.inferredOnlyFields, ['inferred_account_fingerprint']);
    assert.equal(inferredRes.fieldVerifications.length, 7);

    const configuredRes = verifyLaunchedSessionSettings(candidate, {
      sessionId: 'sess_cfg',
      worktreeId: 'repo::/wt/alpha',
      harness: 'codex',
      provider: 'codex',
      accountFingerprint: 'acct_a',
      model: 'gpt-6.2-sol',
      effort: 'high',
      effortVerificationStatus: 'verified',
      fieldProvenance: {
        sessionId: 'observed_runtime',
        worktreeId: 'observed_runtime',
        harness: 'observed_runtime',
        provider: 'configured_intent',
        accountFingerprint: 'observed_runtime',
        model: 'observed_runtime',
        effort: 'observed_runtime',
      },
    });
    assert.equal(configuredRes.ok, false);
    assert.equal(configuredRes.verificationLevel, 'configured_only');
    assert.deepEqual(configuredRes.configuredOnlyFields, ['configured_only_provider']);

    const admittedRes = verifyLaunchedSessionSettings(candidate, {
      sessionId: 'sess_adm',
      worktreeId: 'repo::/wt/alpha',
      harness: 'codex',
      provider: 'codex',
      accountFingerprint: 'acct_a',
      model: 'gpt-6.2-sol',
      effort: 'high',
      effortVerificationStatus: 'verified',
      fieldProvenance: {
        sessionId: 'observed_runtime',
        worktreeId: 'observed_runtime',
        harness: 'observed_runtime',
        provider: 'admitted_launch',
        accountFingerprint: 'observed_runtime',
        model: 'observed_runtime',
        effort: 'observed_runtime',
      },
    });
    assert.equal(admittedRes.ok, true);
    assert.equal(admittedRes.verificationLevel, 'admitted_only');

    assert.equal(
      isValidSwitchHistoryEntry({
        at: 1000,
        projectId: 'p1',
        fromRunId: 'r1',
        toRunId: 'r2',
        triggerKind: 'manual',
        ruleId: null,
        fromTarget: { harness: 'codex', provider: 'codex', model: 'm1', effort: 'high', accountFingerprint: 'default' },
        toTarget: { harness: 'codex', provider: 'codex', model: 'm2', effort: 'high', accountFingerprint: 'default' },
        outcome: 'committed',
        reason: 'test',
        verificationLevel: 'configured_only',
      }),
      true,
    );
    assert.equal(
      isValidSwitchHistoryEntry({
        at: 1000,
        projectId: 'p1',
        fromRunId: 'r1',
        toRunId: 'r2',
        triggerKind: 'manual',
        ruleId: null,
        fromTarget: { harness: 'codex', provider: 'codex', model: 'm1', effort: 'high', accountFingerprint: 'default' },
        toTarget: { harness: 'codex', provider: 'codex', model: 'm2', effort: 'high', accountFingerprint: 'default' },
        outcome: 'held',
        reason: 'test',
        verificationLevel: 'inferred_only',
      }),
      true,
    );
  });
});
