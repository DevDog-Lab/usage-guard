import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { HookGuard } from '../src/adapters/execution/hook-guard.ts';
import { AGENT_CAPABILITY_MATRIX } from '../src/adapters/usage/types.ts';
import { AuditLogger } from '../src/core/audit.ts';
import {
  evaluateSharedSafetyGate,
  GenerationRotationEngine,
  makeCoordinatorBindingKey,
  type CoordinatorGenerationBinding,
} from '../src/core/generation-rotation.ts';
import {
  createDefaultPersistedState,
  hydratePersistedState,
  PersistentGuardStore,
  type PersistedGuardState,
  type StorageBackend,
} from '../src/core/store.ts';
import { ControlTransactionRegistry } from '../src/core/transactions.ts';
import type { PolicyEvaluation } from '../src/core/types.ts';
import { EN_MESSAGES } from '../src/i18n/en.ts';
import { JA_MESSAGES } from '../src/i18n/ja.ts';
import type { DashboardSnapshot } from '../src/protocol.ts';
import { MAX_ORCA_TOOLTIP_LENGTH } from '../src/ui/status-bar.ts';
import {
  createContextGuardRuntime,
  evaluateEfficacyComparison,
  extractWorkspacePathFromWorktreeId,
  reconcileActiveRotationsWithSafetyGate,
  sanitizeRotationReason,
  validateAllowedProjectRoot,
} from '../src/worker.ts';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function createMemoryStorage(): { backend: StorageBackend; dump: () => unknown } {
  let saved: unknown = undefined;
  return {
    backend: {
      async get() {
        return saved;
      },
      async set(_key, value) {
        saved = structuredClone(value);
      },
    },
    dump: () => saved,
  };
}

function makeTestHarness(opts: {
  allowedRoots: readonly string[];
  dryRun?: boolean;
  safetyFlags?: Partial<{
    manualPaused: boolean;
    legacyConflictActive: boolean;
    quotaLatched: boolean;
    scheduleStopped: boolean;
    staleSafetyActive: boolean;
    dryRun: boolean;
  }>;
  sessionsStrictOk?: boolean;
  workersStrictOk?: boolean;
  antigravitySessionsDir?: string;
  claudeProjectsDir?: string;
  codexSessionsDir?: string;
}) {
  const mem = createMemoryStorage();
  const store = new PersistentGuardStore(mem.backend);
  const rotationEngine = new GenerationRotationEngine();
  let state: PersistedGuardState = {
    ...createDefaultPersistedState(),
    config: {
      ...createDefaultPersistedState().config,
      dryRun: opts.dryRun ?? false,
    },
  };
  const audit = new AuditLogger({ nowFn: () => 1_800_000_000_000 });
  const safetyFlags = {
    manualPaused: false,
    legacyConflictActive: false,
    quotaLatched: false,
    scheduleStopped: false,
    staleSafetyActive: false,
    dryRun: opts.dryRun ?? false,
    ...opts.safetyFlags,
  };
  let now = 1_800_000_000_000;

  const buildDashboard = (ts: number): DashboardSnapshot => ({
    generatedAt: ts,
    statusKind: 'normal',
    health: {
      healthy: true,
      storageHealthy: true,
      startedAt: ts,
      lastTickAt: ts,
      lastUsageReadAt: ts,
      lastResetCheckAt: null,
      lastResetCheckStatus: null,
      lastResetCheckSummary: null,
      nextResetCheckAt: null,
      nextResetCheckProvider: null,
      scheduledResetChecks: [],
    },
    config: state.config,
    legacyConflict: {
      active: safetyFlags.legacyConflictActive,
      legacyStopActive: false,
      legacyResumeActive: false,
      launchAgentLoaded: false,
      heartbeatAgeMs: null,
      pendingLegacyHolds: [],
      reason: safetyFlags.legacyConflictActive ? 'legacy_active' : 'inactive',
    },
    usage: [],
    latches: [],
    workers: [],
    coordinators: [],
    overrides: [],
    manualPausedTargets: [],
    nextTransitionAt: null,
    supportMatrix: AGENT_CAPABILITY_MATRIX,
    auditEntries: audit.list(),
    lastError: null,
    contextGuard: runtime.buildSummary(),
  });

  const runtime = createContextGuardRuntime({
    getState: () => state,
    setState: (next) => {
      state = next;
    },
    persistState: async () => {
      state = { ...state, auditEntries: audit.list() };
      await store.save(state);
    },
    getAudit: () => audit,
    rotationEngine,
    getAllowedWorkspaceRoots: () => opts.allowedRoots,
    getSafetyFlagsForProject: () => ({ ...safetyFlags }),
    listWorkersStrict: async () =>
      opts.workersStrictOk === false
        ? { ok: false, error: 'worker_list_timeout' }
        : { ok: true, items: [] },
    listSessionsStrict: async () =>
      opts.sessionsStrictOk === false
        ? { ok: false, error: 'agent_list_timeout' }
        : { ok: true, items: [] },
    listRunTasksStrict: async () => ({ ok: true, items: [] }),
    listRunGatesStrict: async () => ({ ok: true, items: [] }),
    buildDashboard,
    ...(opts.antigravitySessionsDir ? { antigravitySessionsDir: opts.antigravitySessionsDir } : {}),
    ...(opts.claudeProjectsDir ? { claudeProjectsDir: opts.claudeProjectsDir } : {}),
    ...(opts.codexSessionsDir ? { codexSessionsDir: opts.codexSessionsDir } : {}),
    nowFn: () => {
      now += 100;
      return now;
    },
  });

  return {
    runtime,
    rotationEngine,
    audit,
    safetyFlags,
    getState: () => state,
    getSavedDump: mem.dump,
    setSafetyFlags: (patch: Partial<typeof safetyFlags>) => {
      Object.assign(safetyFlags, patch);
    },
  };
}

describe('W3 Worker & Context Guard integration', () => {
  it('AC-A: maintains strict EN/JA key parity and concise tooltip messages', () => {
    assert.deepEqual(Object.keys(EN_MESSAGES).sort(), Object.keys(JA_MESSAGES).sort());
    assert.ok(EN_MESSAGES.contextGuardTitle.length > 0);
    assert.ok(JA_MESSAGES.contextGuardTitle.length > 0);
    assert.ok(EN_MESSAGES.contextRotationBlockedNativeChat.length <= MAX_ORCA_TOOLTIP_LENGTH);
    assert.ok(JA_MESSAGES.contextRotationBlockedNativeChat.length <= MAX_ORCA_TOOLTIP_LENGTH);
  });

  it('AC-A: redacts secrets in Context Guard RPC audit entries', async () => {
    const projectDir = createTempDir('ug-redact-');
    const h = makeTestHarness({ allowedRoots: [projectDir] });

    await h.runtime.handleSetConfig({
      projectId: 'proj_secret api_key=sk-supersecret1234567890 user@example.com',
      mode: 'active',
      approvedMigration: true,
    });

    const entries = h.audit.list();
    assert.ok(entries.length >= 1);
    const last = entries[entries.length - 1]!;
    assert.equal(last.targetRef.includes('sk-supersecret'), false);
    assert.equal(last.targetRef.includes('user@example.com'), false);
    assert.equal(last.targetRef.includes('[REDACTED]'), true);
  });

  it('AC-A: priority gate blocks migration and rotation on every Usage Guard stop condition even when opted in', () => {
    const stopConditions = [
      { key: 'manualPaused', expected: 'manual_pause' },
      { key: 'legacyConflictActive', expected: 'legacy_conflict' },
      { key: 'quotaLatched', expected: 'quota_latch' },
      { key: 'scheduleStopped', expected: 'schedule_stop' },
      { key: 'staleSafetyActive', expected: 'stale_safety' },
      { key: 'dryRun', expected: 'dry_run' },
    ] as const;

    for (const op of ['migration', 'rotation'] as const) {
      for (const cond of stopConditions) {
        const res = evaluateSharedSafetyGate({
          operation: op,
          manualPaused: cond.key === 'manualPaused',
          legacyConflictActive: cond.key === 'legacyConflictActive',
          quotaLatched: cond.key === 'quotaLatched',
          scheduleStopped: cond.key === 'scheduleStopped',
          staleSafetyActive: cond.key === 'staleSafetyActive',
          dryRun: cond.key === 'dryRun',
          projectMode: 'active',
          projectApprovedMigration: true,
          projectAllowAutoRotation: true,
          capabilitySupported: true,
        });
        assert.equal(res.allowed, false, `${op} must be blocked by ${cond.key}`);
        assert.equal(res.blockingReason, cond.expected);
      }
    }
  });

  it('Gap #1 & #2: persists coordinator bindings across activeWorkers=0 and strict CLI failures', async () => {
    const projectDir = createTempDir('ug-coord-');
    const h = makeTestHarness({
      allowedRoots: [projectDir],
      sessionsStrictOk: false,
    });

    const binding: CoordinatorGenerationBinding = {
      projectId: 'usage-guard',
      worktreeId: `wt::${projectDir}`,
      runId: 'run_001',
      coordinatorSessionId: 'orca_sess_001',
      coordinatorHandle: null,
      harness: 'claude',
      provider: 'zai-glm',
      accountFingerprint: 'default',
      model: 'glm-4.7',
      effort: null,
      surface: 'chat',
      generation: 2,
      status: 'active',
      updatedAt: 1_800_000_000_000,
    };
    h.rotationEngine.registerCoordinatorBinding(binding);

    // Enable project opt-in so rotation reaches strict drain check
    await h.runtime.handleSetConfig({
      projectId: 'usage-guard',
      mode: 'active',
      allowAutoRotation: true,
    });

    const rotRes = await h.runtime.handleRequestRotation({
      projectId: 'usage-guard',
      runId: 'run_001',
    });

    // Strict session list error MUST fail closed and MUST NOT wipe coordinator binding
    assert.equal(rotRes.ok, false);
    assert.match(rotRes.reason, /strict_list_failed:sessions/);
    const stillBound = h.rotationEngine.getCoordinatorBinding('usage-guard', 'run_001');
    assert.ok(stillBound !== null);
    assert.equal(stillBound.generation, 2);

    // Verify v2 store round-trip preserves coordinatorGenerations
    const hydrated = hydratePersistedState(h.getSavedDump());
    const key = makeCoordinatorBindingKey('usage-guard', 'run_001');
    assert.equal(hydrated.coordinatorGenerations?.[key]?.generation, 2);
    assert.equal(hydrated.coordinatorGenerations?.[key]?.coordinatorSessionId, 'orca_sess_001');
  });

  it('HookGuard: enforces rotation fence strictly below self-exemption and PolicyEvaluation', () => {
    const engine = new GenerationRotationEngine();
    const txs = new ControlTransactionRegistry();
    const projectDir = '/tmp/ug-fence-test';
    engine.registerCoordinatorBinding({
      projectId: 'proj',
      worktreeId: `wt::${projectDir}`,
      runId: 'run_old',
      coordinatorSessionId: 'sess_old',
      coordinatorHandle: 'term_old',
      harness: 'claude',
      provider: 'zai-glm',
      accountFingerprint: null,
      model: null,
      effort: null,
      surface: 'terminal',
      generation: 1,
      status: 'active',
      updatedAt: 1000,
    });
    engine.requestRotation({
      rotationId: 'rot_1',
      projectId: 'proj',
      worktreeId: `wt::${projectDir}`,
      role: 'coordinator',
      oldRunId: 'run_old',
      oldSessionId: 'sess_old',
      oldHandle: 'term_old',
      fromGeneration: 1,
      launchOperationId: 'op_1',
      fenceRequestId: 'fence_1',
      safetyGate: {
        operation: 'rotation',
        manualPaused: false,
        legacyConflictActive: false,
        quotaLatched: false,
        scheduleStopped: false,
        staleSafetyActive: false,
        dryRun: false,
        projectMode: 'active',
        projectAllowAutoRotation: true,
        capabilitySupported: true,
      },
      now: 1000,
    });
    engine.startDrain({
      rotationId: 'rot_1',
      generation: 1,
      safetyGate: {
        operation: 'rotation',
        manualPaused: false,
        legacyConflictActive: false,
        quotaLatched: false,
        scheduleStopped: false,
        staleSafetyActive: false,
        dryRun: false,
        projectMode: 'active',
        projectAllowAutoRotation: true,
        capabilitySupported: true,
      },
      now: 1100,
    });

    const quotaPolicy: PolicyEvaluation = {
      activeStopReasons: [
        { kind: 'quota', code: 'quota:zai-glm:default:session', detail: '95%' },
      ],
      waivedStopReasons: [],
      shouldStop: true,
      eligibleForAutoResume: false,
      resumeBlockers: ['quota_latched'],
    };

    const guard = new HookGuard({
      dryRun: false,
      transactions: txs,
      getPolicyForTerminal: (id) => (id === 'term_quota' ? quotaPolicy : null),
      getPolicyForLaunch: () => null,
      getRotationFence: (target) => engine.checkDispatchFence(target),
    });

    // 1. Policy stop beats rotation fence
    const policyRes = guard.onTerminalSend({ terminalId: 'term_quota', text: 'hi', enter: true });
    assert.equal(policyRes.action, 'deny');
    assert.match(policyRes.deny, /quota:zai-glm/);

    // 2. Rotation fence blocks fenced old terminal when policy is clear
    const fencedRes = guard.onTerminalSend({ terminalId: 'term_old', text: 'hi', enter: true });
    assert.equal(fencedRes.action, 'deny');
    assert.match(fencedRes.deny, /fenced generation/);

    // 3. ControlTransactionRegistry self-exemption beats rotation fence
    txs.register({ kind: 'interrupt', terminalId: 'term_old', expectedPayload: '\x03' });
    const selfRes = guard.onTerminalSend({ terminalId: 'term_old', text: '\x03', enter: false });
    assert.equal(selfRes.action, 'allow');
    assert.match(selfRes.reason, /^self_origin_/);
  });

  it('Migration RPC flow: dryRun -> fail-closed unapproved/dryRun apply -> approved apply -> rollback', async () => {
    const projectDir = createTempDir('ug-mig-');
    const outsideDir = createTempDir('ug-outside-');
    writeFileSync(
      join(projectDir, 'AGENTS.md'),
      '# Agent Instructions\n\n- Never delete user files.\n',
      'utf8',
    );
    writeFileSync(
      join(projectDir, 'docs-status.md'),
      [
        '# Project Status',
        '',
        '## Decisions & Rationale',
        '- Keep migrations reversible.',
        '',
        '## [x] Completed Phase 1',
        '- [x] Initialized schema',
        '- [x] ' + 'Completed detailed notes '.repeat(40),
        '',
      ].join('\n'),
      'utf8',
    );

    // Security check: reject root outside known workspaces
    const outsideCheck = validateAllowedProjectRoot(outsideDir, [projectDir]);
    assert.equal(outsideCheck.ok, false);
    assert.equal(outsideCheck.reason, 'project_root_outside_known_workspaces');
    assert.equal(
      extractWorkspacePathFromWorktreeId(`abc::${projectDir}`),
      projectDir,
    );

    const h = makeTestHarness({ allowedRoots: [projectDir], dryRun: false });

    // 1. Dry-run (read-only, zero AI calls)
    const dryRes = await h.runtime.handleRunMigrationDryRun({ projectRoot: projectDir });
    assert.equal(dryRes.dryRunPlanSummary.aiCallsMade, 0);
    assert.ok(dryRes.dryRunPlanSummary.actionsCount >= 2);
    assert.equal(existsSync(join(projectDir, 'docs', 'DOC_INDEX.md')), false);

    // 2. Fail closed when unapproved
    const unapprovedRes = await h.runtime.handleApplyMigration({ projectRoot: projectDir });
    assert.equal(unapprovedRes.result.ok, false);
    assert.equal(unapprovedRes.result.status, 'rejected_unapproved');
    assert.equal(existsSync(join(projectDir, 'docs', 'DOC_INDEX.md')), false);

    // 3. Opt in, but fail closed when quota latch stop gate is active
    await h.runtime.handleSetConfig({
      projectId: dryRes.dryRunPlanSummary.projectRoot,
      mode: 'active',
      approvedMigration: true,
    });
    h.setSafetyFlags({ quotaLatched: true });
    const latchedRes = await h.runtime.handleApplyMigration({ projectRoot: projectDir });
    assert.equal(latchedRes.result.ok, false);
    assert.match(latchedRes.result.error ?? '', /quota_latch/);
    h.setSafetyFlags({ quotaLatched: false });

    // 4. Approved apply with clear gates succeeds
    const applyRes = await h.runtime.handleApplyMigration({ projectRoot: projectDir });
    assert.equal(applyRes.result.ok, true);
    assert.ok(applyRes.result.backupManifestPath !== null);
    assert.equal(existsSync(join(projectDir, 'docs', 'DOC_INDEX.md')), true);
    assert.equal(existsSync(join(projectDir, 'docs', 'HANDOFF.md')), true);

    const appliedRec = applyRes.dashboard.contextGuard?.migrations.find(
      (m) => m.projectRoot === dryRes.dryRunPlanSummary.projectRoot,
    );
    assert.equal(appliedRec?.status, 'migrated');
    assert.ok(appliedRec?.backupManifestPath);

    // 5. Rollback removes created files and sets status to 'rolled_back'
    const rollbackRes = await h.runtime.handleRollbackMigration({ projectRoot: projectDir });
    assert.equal(rollbackRes.result.ok, true);
    assert.equal(existsSync(join(projectDir, 'docs', 'DOC_INDEX.md')), false);
    assert.equal(existsSync(join(projectDir, 'docs', 'HANDOFF.md')), false);
    const rolledRec = rollbackRes.dashboard.contextGuard?.migrations.find(
      (m) => m.projectRoot === dryRes.dryRunPlanSummary.projectRoot,
    );
    assert.equal(rolledRec?.status, 'rolled_back');
    // Original AGENTS.md preserved intact
    assert.match(readFileSync(join(projectDir, 'AGENTS.md'), 'utf8'), /Never delete user files/);
  });

  it('Rotation RPC flow: Native Chat fail-closed block -> confirmOldFence / cancelRotation & mid-rotation safety hold', async () => {
    const projectDir = createTempDir('ug-rot-');
    const h = makeTestHarness({ allowedRoots: [projectDir], dryRun: false });

    h.rotationEngine.registerCoordinatorBinding({
      projectId: 'my-proj',
      worktreeId: `wt::${projectDir}`,
      runId: 'run_chat_1',
      coordinatorSessionId: 'sess_chat_1',
      coordinatorHandle: null,
      harness: 'claude',
      provider: 'zai-glm',
      accountFingerprint: 'default',
      model: 'glm-4.7',
      effort: null,
      surface: 'chat',
      generation: 1,
      status: 'active',
      updatedAt: 1_800_000_000_000,
    });

    await h.runtime.handleSetConfig({
      projectId: 'my-proj',
      mode: 'active',
      allowAutoRotation: true,
    });

    // 1. Request rotation on Native Chat -> fail-closed block
    const reqRes = await h.runtime.handleRequestRotation({
      projectId: 'my-proj',
      runId: 'run_chat_1',
      reason: 'manual_test',
    });
    assert.equal(reqRes.ok, false);
    assert.equal(reqRes.reason, 'native_chat_hard_fence_unavailable');
    assert.equal(reqRes.rotation?.phase, 'blocked');
    assert.equal(reqRes.rotation?.blockReason, 'native_chat_hard_fence_unavailable');
    assert.ok(reqRes.rotation?.rotationId);

    // 2. Confirm old fence explicitly -> transitions to old_fenced
    const confirmRes = await h.runtime.handleConfirmOldFence({
      rotationId: reqRes.rotation!.rotationId,
    });
    assert.equal(confirmRes.ok, true);
    assert.equal(confirmRes.rotation?.phase, 'old_fenced');
    assert.equal(confirmRes.rotation?.operatorFenceConfirmed, true);
    assert.equal(
      h.rotationEngine.getCoordinatorBinding('my-proj', 'run_chat_1')?.status,
      'fenced',
    );

    // 3. Mid-rotation safety stop holds BOTH generations immediately
    const preempted = reconcileActiveRotationsWithSafetyGate(
      h.rotationEngine,
      (record) => ({
        operation: 'rotation',
        manualPaused: true,
        legacyConflictActive: false,
        quotaLatched: false,
        scheduleStopped: false,
        staleSafetyActive: false,
        dryRun: false,
        projectMode: 'active',
        projectAllowAutoRotation: true,
        capabilitySupported: record.candidate?.safeRetirementFenceCapability !== 'unsupported',
      }),
      1_800_000_010_000,
    );
    assert.equal(preempted.length, 1);
    assert.equal(preempted[0]?.blockingReason, 'manual_pause');
    assert.equal(preempted[0]?.holdBothGenerations, true);
    assert.equal(
      h.rotationEngine.getRotation(reqRes.rotation!.rotationId)?.holdBothGenerations,
      true,
    );

    // 4. Cancel rotation safely rolls back while keeping old fenced
    const cancelRes = await h.runtime.handleCancelRotation({
      rotationId: reqRes.rotation!.rotationId,
      reason: 'operator_abort',
    });
    assert.equal(cancelRes.ok, true);
    assert.equal(cancelRes.rotation?.phase, 'rolled_back');
    assert.equal(cancelRes.rotation?.holdBothGenerations, true);
  });

  it('collectObservations: reads sanitized Antigravity & Claude JSONL safely and ignores secrets', () => {
    const projectDir = createTempDir('ug-obs-ws-');
    const agyDir = createTempDir('ug-obs-agy-');
    const claudeDir = createTempDir('ug-obs-claude-');
    const codexDir = createTempDir('ug-obs-codex-');

    writeFileSync(
      join(agyDir, 'sess1.json'),
      JSON.stringify({
        receivedAt: 1_800_000_000_000,
        sessionIdRef: 'agy_hash_1',
        model: 'gemini-2.5-pro',
        contextWindow: { usedTokens: 40_000, totalTokens: 200_000 },
      }),
      'utf8',
    );
    const encodedWs = projectDir.replace(/[^a-zA-Z0-9]/g, '-');
    mkdirSync(join(claudeDir, encodedWs), { recursive: true });
    writeFileSync(
      join(claudeDir, encodedWs, 'sess_claude_1.jsonl'),
      JSON.stringify({
        type: 'assistant',
        sessionId: 'sess_claude_1',
        timestamp: 1_800_000_000_000,
        message: {
          id: 'msg_1',
          model: 'glm-4.7',
          usage: { input_tokens: 1_000, output_tokens: 200, cache_read_input_tokens: 4_000 },
        },
      }) + '\n',
      'utf8',
    );
    // Secret file must never be read
    writeFileSync(join(claudeDir, encodedWs, '.env.jsonl'), '{"type":"secret"}\n', 'utf8');

    const h = makeTestHarness({
      allowedRoots: [projectDir],
      antigravitySessionsDir: agyDir,
      claudeProjectsDir: claudeDir,
      codexSessionsDir: codexDir,
    });

    const obs = h.runtime.collectObservations({
      knownSessionIds: new Set(['sess_claude_1', '.env']),
      knownWorkspacePaths: [projectDir],
      claudeRoutedToZai: true,
      now: 1_800_000_000_000,
    });

    assert.equal(obs.length, 2);
    const agy = obs.find((o) => o.provenance.source === 'antigravity-statusline');
    const claude = obs.find((o) => o.provenance.source === 'claude-jsonl');
    assert.ok(agy);
    assert.equal(agy.occupancyRatio, 0.2);
    assert.equal(agy.cache.confidence, 'unknown');
    assert.ok(claude);
    assert.equal(claude.currentContextTokens, 5_000);
    assert.equal(claude.correlation.provider, 'zai-glm');
    assert.equal(h.runtime.buildSummary().efficacy.monitoringAiCalls, 0);
  });

  it('AC-D: evaluateEfficacyComparison handles positive ROI, negative ROI suppression, unknown cache, and missing data', () => {
    // 1. Positive ROI
    const positive = evaluateEfficacyComparison({
      baseline: {
        taskTokens: 100_000,
        launchTokens: 2_000,
        handoffTokens: 0,
        reResearchTokens: 0,
        cacheRebuildTokens: 0,
        migrationTokens: 0,
        drainWaitTokens: 0,
      },
      optimized: {
        taskTokens: 55_000,
        launchTokens: 2_000,
        handoffTokens: 4_000,
        reResearchTokens: 5_000,
        cacheRebuildTokens: 6_000,
        migrationTokens: 3_000,
        drainWaitTokens: 1_000,
      },
      cacheTelemetryConfidence: 'measured',
      monitoringAiCalls: 0,
    });
    assert.equal(positive.insufficientData, false);
    assert.equal(positive.baselineTotalTokens, 102_000);
    assert.equal(positive.optimizedTotalTokens, 76_000);
    assert.equal(positive.netSavingsTokens, 26_000);
    assert.equal(positive.negativeRoi, false);
    assert.equal(positive.suppressAutoApply, false);
    assert.equal(positive.monitoringAiCalls, 0);

    // 2. Negative ROI — optimization increased total cost -> suppressAutoApply: true
    const negative = evaluateEfficacyComparison({
      baseline: {
        taskTokens: 20_000,
        launchTokens: 1_000,
        handoffTokens: 0,
        reResearchTokens: 0,
        cacheRebuildTokens: 0,
        migrationTokens: 0,
        drainWaitTokens: 0,
      },
      optimized: {
        taskTokens: 15_000,
        launchTokens: 2_000,
        handoffTokens: 4_000,
        reResearchTokens: 5_000,
        cacheRebuildTokens: null,
        migrationTokens: 3_000,
        drainWaitTokens: 0,
      },
      cacheTelemetryConfidence: 'unknown',
      monitoringAiCalls: 0,
    });
    assert.equal(negative.insufficientData, false);
    assert.equal(negative.baselineTotalTokens, 21_000);
    assert.equal(negative.optimizedTotalTokens, 29_000);
    assert.equal(negative.netSavingsTokens, -8_000);
    assert.equal(negative.negativeRoi, true);
    assert.equal(negative.suppressAutoApply, true);
    assert.equal(negative.cacheTelemetryUnknown, true);
    assert.ok(negative.notes.includes('cache_telemetry_unknown_no_fabricated_savings'));
    assert.ok(negative.notes.includes('negative_roi_auto_apply_suppressed'));
    assert.ok(negative.missingOptimizedFields.includes('cacheRebuildTokens'));

    // 3. Missing task tokens -> insufficientData: true
    const missing = evaluateEfficacyComparison({
      baseline: {
        taskTokens: null,
        launchTokens: null,
        handoffTokens: null,
        reResearchTokens: null,
        cacheRebuildTokens: null,
        migrationTokens: null,
        drainWaitTokens: null,
      },
      optimized: {
        taskTokens: 10_000,
        launchTokens: null,
        handoffTokens: null,
        reResearchTokens: null,
        cacheRebuildTokens: null,
        migrationTokens: null,
        drainWaitTokens: null,
      },
      cacheTelemetryConfidence: 'unknown',
      monitoringAiCalls: 0,
    });
    assert.equal(missing.insufficientData, true);
    assert.equal(missing.netSavingsTokens, null);
    assert.equal(missing.suppressAutoApply, false);
  });

  it('H1 P1-4/P1-5/P1-6/P2-3: no basename override, gates rollback in dryRun/paused, re-evaluates gate post-await, allowlists reasons, fences tool hook without terminalId', async () => {
    const projectA = createTempDir('ug-h1-a-');
    const subA = join(projectA, 'app');
    const projectB = createTempDir('ug-h1-b-');
    const subB = join(projectB, 'app');
    mkdirSync(subA, { recursive: true });
    mkdirSync(subB, { recursive: true });
    writeFileSync(join(subA, 'AGENTS.md'), '# A\n', 'utf8');
    writeFileSync(
      join(subA, 'status.md'),
      '# S\n\n## [x] Done\n' + '- [x] item done with details\n'.repeat(15),
      'utf8',
    );

    const h = makeTestHarness({ allowedRoots: [subA], dryRun: false });

    // 1. Arbitrary projectRoot outside allowedRoots is rejected
    const badRoot = validateAllowedProjectRoot(subB, [subA]);
    assert.equal(badRoot.ok, false);

    // 2. Dry-run returns canonical realProjectRoot; opting in that exact canonical root
    //    does NOT grant override to subB (same basename 'app')
    const dryRes = await h.runtime.handleRunMigrationDryRun({ projectRoot: subA });
    assert.ok(dryRes.dryRunPlanSummary.actionsCount >= 2);
    await h.runtime.handleSetConfig({
      projectId: dryRes.dryRunPlanSummary.projectRoot,
      mode: 'active',
      approvedMigration: true,
      allowAutoRotation: true,
    });
    assert.equal(h.getState().config.contextGuard?.projectOverrides[subB], undefined);

    // 3. Apply migration succeeds & records manifest before swap
    const applyRes = await h.runtime.handleApplyMigration({ projectRoot: subA });
    assert.equal(applyRes.result.ok, true);

    // 4. Rollback is BLOCKED when dryRun or manualPaused is active!
    h.setSafetyFlags({ dryRun: true });
    const rbDry = await h.runtime.handleRollbackMigration({ projectRoot: subA });
    assert.equal(rbDry.result.ok, false);
    assert.match(rbDry.result.errors[0] ?? '', /dry_run/);

    h.setSafetyFlags({ dryRun: false, manualPaused: true });
    const rbPaused = await h.runtime.handleRollbackMigration({ projectRoot: subA });
    assert.equal(rbPaused.result.ok, false);
    assert.match(rbPaused.result.errors[0] ?? '', /manual_pause/);
    h.setSafetyFlags({ manualPaused: false });

    // 5. Free-form rotation reason text is mapped to allowlisted code 'other_redacted'
    assert.equal(sanitizeRotationReason('manual_request'), 'manual_request');
    assert.equal(sanitizeRotationReason('arbitrary secret text user@example.com'), 'other_redacted');
    h.rotationEngine.registerCoordinatorBinding({
      projectId: 'proj-h1',
      worktreeId: `wt::${subA}`,
      runId: 'run_h1',
      coordinatorSessionId: 'sess_h1',
      coordinatorHandle: null,
      harness: 'claude',
      provider: 'zai-glm',
      accountFingerprint: null,
      model: 'glm-4.7',
      effort: null,
      surface: 'chat',
      generation: 1,
      status: 'active',
      updatedAt: 1_800_000_000_000,
    });
    await h.runtime.handleSetConfig({
      projectId: 'proj-h1',
      mode: 'active',
      allowAutoRotation: true,
    });
    await h.runtime.handleRequestRotation({
      projectId: 'proj-h1',
      runId: 'run_h1',
      reason: 'SUPER_SECRET_FREEFORM_REASON_TEXT',
    });
    const lastAudit = h.audit.list()[h.audit.list().length - 1]!;
    assert.equal(JSON.stringify(lastAudit).includes('SUPER_SECRET_FREEFORM_REASON_TEXT'), false);
    assert.ok(lastAudit.reasonCodes.includes('other_redacted'));

    // 6. Post-await safety gate re-evaluation holds BOTH generations if manualPaused flips mid-request
    const mem = createMemoryStorage();
    const pauseEngine = new GenerationRotationEngine();
    pauseEngine.registerCoordinatorBinding({
      projectId: 'proj-race',
      worktreeId: `wt::${subA}`,
      runId: 'run_race',
      coordinatorSessionId: 'sess_race',
      coordinatorHandle: null,
      harness: 'claude',
      provider: 'zai-glm',
      accountFingerprint: null,
      model: 'glm-4.7',
      effort: null,
      surface: 'chat',
      generation: 1,
      status: 'active',
      updatedAt: 1_800_000_000_000,
    });
    let raceState: PersistedGuardState = {
      ...createDefaultPersistedState(),
      config: {
        ...createDefaultPersistedState().config,
        dryRun: false,
        contextGuard: {
          defaultMode: 'observe_only',
          softHandoffTokenBudget: 8_000,
          projectOverrides: {
            'proj-race': { mode: 'active', approvedMigration: true, allowAutoRotation: true },
          },
        },
      },
    };
    const raceFlags = {
      manualPaused: false,
      legacyConflictActive: false,
      quotaLatched: false,
      scheduleStopped: false,
      staleSafetyActive: false,
      dryRun: false,
    };
    const raceAudit = new AuditLogger({ nowFn: () => 1_800_000_000_000 });
    const raceRuntime = createContextGuardRuntime({
      getState: () => raceState,
      setState: (n) => { raceState = n; },
      persistState: async () => { await mem.backend.set('k', raceState); },
      getAudit: () => raceAudit,
      rotationEngine: pauseEngine,
      getAllowedWorkspaceRoots: () => [subA],
      getSafetyFlagsForProject: () => ({ ...raceFlags }),
      listWorkersStrict: async () => {
        // Flip manualPaused DURING the async await!
        raceFlags.manualPaused = true;
        return { ok: true, items: [] };
      },
      listSessionsStrict: async () => ({ ok: true, items: [] }),
      buildDashboard: (ts) => ({
        generatedAt: ts,
        statusKind: 'normal',
        health: {
          healthy: true,
          storageHealthy: true,
          startedAt: ts,
          lastTickAt: ts,
          lastUsageReadAt: ts,
          lastResetCheckAt: null,
          lastResetCheckStatus: null,
          lastResetCheckSummary: null,
          nextResetCheckAt: null,
          nextResetCheckProvider: null,
          scheduledResetChecks: [],
        },
        config: raceState.config,
        legacyConflict: {
          active: false,
          legacyStopActive: false,
          legacyResumeActive: false,
          launchAgentLoaded: false,
          heartbeatAgeMs: null,
          pendingLegacyHolds: [],
          reason: 'inactive',
        },
        usage: [],
        latches: [],
        workers: [],
        coordinators: [],
        overrides: [],
        manualPausedTargets: [],
        nextTransitionAt: null,
        supportMatrix: AGENT_CAPABILITY_MATRIX,
        auditEntries: [],
        lastError: null,
        contextGuard: raceRuntime.buildSummary(),
      }),
    });
    const raceRes = await raceRuntime.handleRequestRotation({
      projectId: 'proj-race',
      runId: 'run_race',
      reason: 'context_pressure',
    });
    assert.equal(raceRes.ok, false);
    assert.equal(raceRes.rotation?.phase, 'blocked');
    assert.equal(raceRes.rotation?.blockReason, 'manual_pause');
    assert.equal(raceRes.rotation?.holdBothGenerations, true);

    // 7. HookGuard.onAgentToolBefore without terminalId still denies when workspaceId/sessionId matches active fence
    const hookGuard = new HookGuard({
      dryRun: false,
      transactions: new ControlTransactionRegistry(),
      getPolicyForTerminal: () => null,
      getPolicyForLaunch: () => null,
      getRotationFence: (target) => pauseEngine.checkDispatchFence(target),
    });
    const toolDenyNoTerm = hookGuard.onAgentToolBefore({
      workspaceId: `wt::${subA}`,
      sessionId: 'sess_race',
      agent: 'claude',
    });
    assert.equal(toolDenyNoTerm.action, 'deny');

    // Launch hook forwards fenceAgent (harness) separately from billing provider key
    const launchDeny = hookGuard.onAgentLaunchBefore({
      workspaceId: `wt::${subA}`,
      agent: 'zai-glm',
      fenceAgent: 'claude',
    });
    assert.equal(launchDeny.action, 'deny');
  });
});
