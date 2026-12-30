import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { HookGuard } from '../src/adapters/execution/hook-guard.ts';
import { OrchestrationMutationError } from '../src/adapters/execution/orchestration.ts';
import { AGENT_CAPABILITY_MATRIX } from '../src/adapters/usage/types.ts';
import { AuditLogger } from '../src/core/audit.ts';
import {
  COOPERATIVE_RETIREMENT_STOP_RETRY_INTERVAL_MS,
  COORDINATOR_RETIREMENT_PROMPT,
  DEFAULT_ROTATION_FAILURE_COOLDOWN_MS,
  evaluateSharedSafetyGate,
  GenerationRotationEngine,
  makeCoordinatorBindingKey,
  type CoordinatorGenerationBinding,
} from '../src/core/generation-rotation.ts';
import { DEFAULT_STATIC_BOOT_PREFIX } from '../src/core/handoff-guard.ts';
import { GENERATED_HANDOFF_MARKER, sha256Hex } from '../src/core/project-migration.ts';
import { TransientRateLimitRecoveryTracker } from '../src/core/rate-limit-recovery.ts';
import { reconcileStandaloneChats, type TrackedStandaloneChat } from '../src/core/standalone-chat.ts';
import {
  createDefaultPersistedState,
  hydratePersistedState,
  PersistentGuardStore,
  STORAGE_KEYS,
  type PersistedGuardState,
  type StorageBackend,
} from '../src/core/store.ts';
import { ControlTransactionRegistry } from '../src/core/transactions.ts';
import type { PolicyEvaluation } from '../src/core/types.ts';
import { EN_MESSAGES } from '../src/i18n/en.ts';
import { JA_MESSAGES } from '../src/i18n/ja.ts';
import type { UsageWithFreshness } from '../src/protocol.ts';
import type { CoordinatorSwitchRule } from '../src/core/coordinator-switch.ts';
import type { DashboardSnapshot } from '../src/protocol.ts';
import { MAX_ORCA_TOOLTIP_LENGTH } from '../src/ui/status-bar.ts';
import {
  buildVerificationBootstrapPrompt,
  checkLaunchAccountAndProviderSupport,
  collectFencedOrRetiredSessionIds,
  compactDashboardForPanel,
  COORDINATOR_ROLLBACK_CONTINUE_PROMPT,
  createContextGuardRuntime,
  evaluateEfficacyComparison,
  extractWorkspacePathFromWorktreeId,
  hasVerifiedBootstrapPreBlock,
  PANEL_DASHBOARD_MAX_AUDIT_ENTRIES,
  PANEL_DASHBOARD_SOFT_MAX_BYTES,
  resolveCanonicalProjectKey,
  resolveCoordinatorObservation,
  resolveEffortSupportForModel,
  resolveObservedLaunchIdentity,
  resolveProjectOverride,
  GENERATED_ARCHIVE_MARKER,
  reconcileActiveRotationsWithSafetyGate,
  sanitizeRotationReason,
  validateAllowedProjectRoot,
  type GitWorktreeState,
} from '../src/worker.ts';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeTestHandoffFile(projectDir: string, relPath = 'docs/HANDOFF.md'): {
  readonly absPath: string;
  readonly content: string;
  readonly sha256: string;
} {
  const absPath = join(projectDir, relPath);
  mkdirSync(join(absPath, '..'), { recursive: true });
  const content = [
    DEFAULT_STATIC_BOOT_PREFIX,
    '',
    GENERATED_HANDOFF_MARKER,
    '# Coordinator Handoff',
    '',
    '## Goal',
    'Continue verified test orchestration cleanly.',
    '',
    '## Current Position',
    'Ready at clean task boundary.',
    '',
    '## User Constraints & Prohibitions',
    '- Never delete user files or leak secrets.',
    '',
    '## Next Priority Tasks',
    '- Execute next independent task.',
    '',
    '## Uncommitted State',
    '(clean)',
    '',
    '## Resume Instructions',
    'Read this handoff and continue.',
    '',
  ].join('\n');
  writeFileSync(absPath, content, 'utf8');
  return { absPath, content, sha256: sha256Hex(content) };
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
    writeTestHandoffFile(projectDir);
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
      effort: 'high',
      effortSupport: 'supported',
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

function makeOptionBHarness(opts: {
  projectDir: string;
  initialClock?: number;
  oldSessionId?: string;
  oldRunId?: string;
  dryRun?: boolean;
}) {
  const mem = new Map<string, unknown>();
  const backend: StorageBackend = {
    async get(key) {
      return mem.get(key) ?? null;
    },
    async set(key, value) {
      mem.set(key, structuredClone(value));
    },
  };
  const store = new PersistentGuardStore(backend);
  const rotationEngine = new GenerationRotationEngine();
  const audit = new AuditLogger({ nowFn: () => clock });
  const txs = new ControlTransactionRegistry();
  let clock = opts.initialClock ?? 1_800_000_000_000;
  let sessionListResult: { ok: true; items: Array<{ orcaSessionId: string; state: string | null }> } | { ok: false; error: string } = {
    ok: true,
    items: [{ orcaSessionId: opts.oldSessionId ?? 'sess_old', state: 'done' }],
  };
  const safetyFlags = {
    manualPaused: false,
    legacyConflictActive: false,
    quotaLatched: false,
    scheduleStopped: false,
    staleSafetyActive: false,
    dryRun: opts.dryRun ?? false,
  };
  const events: string[] = [];
  const sentMessages: Array<{ sessionId: string; text: string; options?: { readonly now?: boolean } }> = [];
  const launchCalls: Array<{ agent: string; worktreeId: string; surface: 'chat' | 'terminal'; prompt: string; retryLaunchId: string }> = [];
  const activatedRecords: string[] = [];
  let persistSnapshotAtLaunch: unknown = null;
  let launchBehavior: (params: {
    agent: string;
    worktreeId: string;
    surface: 'chat' | 'terminal';
    model: string | null;
    effort: string | null;
    prompt: string;
    retryLaunchId: string;
  }) => Promise<{
    ok: boolean;
    sessionId: string | null;
    kind: string | null;
    uncertain?: boolean;
    error?: string;
    model?: string | null;
    effort?: string | null;
    effortSource?: 'runtime' | 'receipt_admitted' | 'none';
    worktreeId?: string | null;
    agent?: string | null;
    provider?: string | null;
    accountFingerprint?: string | null;
  }> = async (params) => ({
    ok: true,
    sessionId: 'sess_new',
    kind: 'launched',
    worktreeId: params.worktreeId,
    agent: params.agent,
    provider: 'zai-glm',
    accountFingerprint: 'default',
    model: params.model,
    effort: params.effort,
    effortSource: 'runtime',
  });
  let sendBehavior: (
    sessionId: string,
    text: string,
    options?: { readonly now?: boolean },
  ) => Promise<{ ok: boolean; error?: string }> = async () => ({ ok: true });

  const oldRunId = opts.oldRunId ?? 'run_old';
  const oldSessionId = opts.oldSessionId ?? 'sess_old';
  writeTestHandoffFile(opts.projectDir);
  rotationEngine.registerCoordinatorBinding({
    projectId: 'proj-b',
    worktreeId: `wt::${opts.projectDir}`,
    runId: oldRunId,
    coordinatorSessionId: oldSessionId,
    coordinatorHandle: null,
    harness: 'claude',
    provider: 'zai-glm',
    accountFingerprint: 'default',
    model: 'glm-5.4',
    effort: 'high',
    surface: 'chat',
    generation: 1,
    status: 'active',
    updatedAt: clock,
  });

  let state: PersistedGuardState = {
    ...createDefaultPersistedState(),
    config: {
      ...createDefaultPersistedState().config,
      dryRun: opts.dryRun ?? false,
      contextGuard: {
        defaultMode: 'observe_only',
        softHandoffTokenBudget: 8_000,
        projectOverrides: {
          'proj-b': { mode: 'active', approvedMigration: true, allowAutoRotation: true },
        },
      },
    },
  };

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
    setState: (next) => { state = next; },
    persistState: async () => {
      events.push('persistState');
      state = { ...state, auditEntries: audit.list() };
      await store.save(state);
    },
    getAudit: () => audit,
    rotationEngine,
    getAllowedWorkspaceRoots: () => [opts.projectDir],
    getSafetyFlagsForProject: () => ({ ...safetyFlags }),
    listWorkersStrict: async () => ({ ok: true, items: [] }),
    listSessionsStrict: async () => sessionListResult,
    listRunTasksStrict: async () => ({ ok: true, items: [] }),
    listRunGatesStrict: async () => ({ ok: true, items: [] }),
    isClaudeRoutedToZai: () => true,
    sendAgentMessage: async (sessionId, text, options) => {
      events.push(`sendAgentMessage:${sessionId}:now=${options?.now === true}`);
      sentMessages.push({ sessionId, text, ...(options !== undefined ? { options } : {}) });
      return sendBehavior(sessionId, text, options);
    },
    createRun: async () => ({ ok: true, runId: 'run_new' }),
    launchFreshAgent: async (params) => {
      events.push('launchFreshAgent');
      launchCalls.push({
        agent: params.agent,
        worktreeId: params.worktreeId,
        surface: params.surface,
        prompt: params.prompt,
        retryLaunchId: params.retryLaunchId,
      });
      persistSnapshotAtLaunch = mem.get(STORAGE_KEYS.state);
      return launchBehavior(params);
    },
    registerControlTransaction: (input) => {
      const id = txs.register(input);
      return () => txs.release(id);
    },
    onGenerationActivated: (record) => {
      activatedRecords.push(`${record.newRunId}:${record.newSessionId}`);
    },
    buildDashboard,
    nowFn: () => {
      clock += 100;
      return clock;
    },
  });

  return {
    runtime,
    rotationEngine,
    store,
    audit,
    events,
    sentMessages,
    launchCalls,
    activatedRecords,
    safetyFlags,
    getState: () => state,
    getClock: () => clock,
    advanceClock: (ms: number) => { clock += ms; },
    setSessionListResult: (next: typeof sessionListResult) => { sessionListResult = next; },
    setLaunchBehavior: (fn: typeof launchBehavior) => { launchBehavior = fn; },
    setSendBehavior: (fn: typeof sendBehavior) => { sendBehavior = fn; },
    getPersistSnapshotAtLaunch: () => persistSnapshotAtLaunch,
    getRawSaved: () => mem.get(STORAGE_KEYS.state),
    setRawSaved: (val: unknown) => { mem.set(STORAGE_KEYS.state, val); },
  };
}

describe('Option B Cooperative Auto-Rotation Runtime Integration', () => {
  it('Case 1: full auto-rotation when old Native Chat is done persists launchState=pending BEFORE launchFreshAgent and commits gen+1', async () => {
    const projectDir = createTempDir('ug-optb-done-');
    const h = makeOptionBHarness({ projectDir });

    const req = await h.runtime.handleRequestRotation({
      projectId: 'proj-b',
      runId: 'run_old',
      reason: 'context_pressure',
    });

    assert.equal(req.ok, true);
    assert.equal(req.rotation?.phase, 'committed');
    assert.equal(req.rotation?.toGeneration, 2);
    assert.equal(req.rotation?.newRunId, 'run_new');
    assert.equal(req.rotation?.newSessionId, 'sess_new');
    assert.equal(h.launchCalls.length, 1);
    assert.equal(h.launchCalls[0]?.prompt, '');
    assert.equal(h.sentMessages.length, 1);
    assert.equal(h.sentMessages[0]?.sessionId, 'sess_new');
    assert.equal(h.sentMessages[0]?.options?.now, false);
    assert.match(h.sentMessages[0]?.text ?? '', /run_new/);
    assert.deepEqual(h.activatedRecords, ['run_new:sess_new']);

    // Durable pre-launch persist AND activation persist MUST happen strictly BEFORE boot prompt send!
    const launchIdx = h.events.indexOf('launchFreshAgent');
    const bootSendIdx = h.events.indexOf('sendAgentMessage:sess_new:now=false');
    assert.ok(launchIdx > 0);
    assert.ok(bootSendIdx > launchIdx);
    assert.equal(h.events[launchIdx - 1], 'persistState');
    assert.equal(h.events[bootSendIdx - 1], 'persistState');
    const snapBeforeLaunch = hydratePersistedState(h.getPersistSnapshotAtLaunch());
    const rotSnap = snapBeforeLaunch.activeRotations?.[req.rotation!.rotationId];
    assert.equal(rotSnap?.launchState, 'pending');
    assert.equal(rotSnap?.launchOutcomeUncertain, true);

    // Permanent retirement fences active and persisted in v2 store.
    assert.equal(h.rotationEngine.isRunRetired('run_old'), true);
    assert.equal(h.rotationEngine.isSessionRetired('sess_old'), true);
    assert.equal(h.rotationEngine.getCoordinatorBinding('proj-b', 'run_new')?.generation, 2);
    assert.equal(h.rotationEngine.getCoordinatorBinding('proj-b', 'run_new')?.status, 'active');
    assert.equal(h.rotationEngine.getCoordinatorBinding('proj-b', 'run_old')?.status, 'retired');

    const reloaded = await h.store.loadWithStatus();
    assert.equal(reloaded.healthy, true);
    assert.ok(reloaded.state.retiredRunIds?.includes('run_old'));
    assert.ok(reloaded.state.retiredSessionIds?.includes('sess_old'));
  });

  it('Case 2: multi-tick rotation sends COORDINATOR_RETIREMENT_PROMPT with now:true while working, waits, then auto-launches on done', async () => {
    const projectDir = createTempDir('ug-optb-multi-');
    const h = makeOptionBHarness({ projectDir });
    h.setSessionListResult({ ok: true, items: [{ orcaSessionId: 'sess_old', state: 'working' }] });

    // Tick 1 (via RPC): working -> sends --now retirement prompt, zero launches.
    const req = await h.runtime.handleRequestRotation({
      projectId: 'proj-b',
      runId: 'run_old',
      reason: 'context_pressure',
    });
    assert.equal(req.ok, true);
    assert.equal(req.reason, 'retirement_stop_sent_awaiting_verification');
    assert.equal(req.rotation?.phase, 'candidate_prepared');
    assert.equal(req.rotation?.retirementStopAttempts, 1);
    assert.equal(h.sentMessages.length, 1);
    assert.equal(h.sentMessages[0]?.sessionId, 'sess_old');
    assert.equal(h.sentMessages[0]?.text, COORDINATOR_RETIREMENT_PROMPT);
    assert.equal(h.sentMessages[0]?.options?.now, true);
    assert.equal(h.launchCalls.length, 0);

    // Tick 2 (+30s, still working): waits without re-sending.
    h.advanceClock(30_000);
    await h.runtime.reconcileRotations(h.getClock());
    assert.equal(h.sentMessages.length, 1);
    assert.equal(h.launchCalls.length, 0);

    // Tick 3 (+10s, old session now done): auto-fences, journals, launches, commits!
    h.advanceClock(10_000);
    h.setSessionListResult({ ok: true, items: [{ orcaSessionId: 'sess_old', state: 'done' }] });
    await h.runtime.reconcileRotations(h.getClock());

    const doneRot = h.rotationEngine.getRotation(req.rotation!.rotationId);
    assert.equal(doneRot?.phase, 'committed');
    assert.equal(h.launchCalls.length, 1);
    assert.equal(h.rotationEngine.isRunRetired('run_old'), true);
    assert.equal(h.rotationEngine.isSessionRetired('sess_old'), true);
  });

  it('Case 3: falls back to Option A after 2 --now attempts or listSessionsStrict failure, then confirmOldFence completes launch', async () => {
    // 3a: stays working after 2 --now attempts -> Option A block -> confirmOldFence completes.
    const dirA = createTempDir('ug-optb-fb-work-');
    const hA = makeOptionBHarness({ projectDir: dirA });
    hA.setSessionListResult({ ok: true, items: [{ orcaSessionId: 'sess_old', state: 'working' }] });

    const reqA = await hA.runtime.handleRequestRotation({ projectId: 'proj-b', runId: 'run_old' });
    assert.equal(reqA.ok, true);
    assert.equal(hA.sentMessages.length, 1);
    assert.equal(hA.launchCalls.length, 0);

    // 2nd attempt after 60s gap.
    hA.advanceClock(COOPERATIVE_RETIREMENT_STOP_RETRY_INTERVAL_MS + 1_000);
    await hA.runtime.reconcileRotations(hA.getClock());
    assert.equal(hA.sentMessages.length, 2);
    assert.equal(hA.launchCalls.length, 0);

    // After another 60s gap, still working -> falls back to Option A.
    hA.advanceClock(COOPERATIVE_RETIREMENT_STOP_RETRY_INTERVAL_MS + 1_000);
    await hA.runtime.reconcileRotations(hA.getClock());
    const blockedA = hA.rotationEngine.getRotation(reqA.rotation!.rotationId);
    assert.equal(blockedA?.phase, 'blocked');
    assert.equal(blockedA?.blockReason, 'native_chat_hard_fence_unavailable');
    assert.equal(blockedA?.fallbackToManualReason, 'old_session_still_working_after_stop');
    assert.equal(hA.launchCalls.length, 0);

    // Operator confirms once session is done -> launches successor and commits!
    hA.setSessionListResult({ ok: true, items: [{ orcaSessionId: 'sess_old', state: 'done' }] });
    const confirm = await hA.runtime.handleConfirmOldFence({ rotationId: reqA.rotation!.rotationId });
    assert.equal(confirm.ok, true);
    assert.equal(confirm.rotation?.phase, 'committed');
    assert.equal(hA.launchCalls.length, 1);
    assert.equal(hA.rotationEngine.isSessionRetired('sess_old'), true);

    // 3b: listSessionsStrict fails -> falls back to Option A with zero launches.
    const dirC = createTempDir('ug-optb-fb-list2-');
    const hC = makeOptionBHarness({ projectDir: dirC });
    // First tick: session is working (passes drain, sends stop #1).
    hC.setSessionListResult({ ok: true, items: [{ orcaSessionId: 'sess_old', state: 'working' }] });
    const reqC = await hC.runtime.handleRequestRotation({ projectId: 'proj-b', runId: 'run_old' });
    assert.equal(reqC.rotation?.phase, 'candidate_prepared');
    // Next tick: strict session list fails -> immediate Option A fallback, zero launches.
    hC.setSessionListResult({ ok: false, error: 'agent_list_timeout' });
    await hC.runtime.reconcileRotations(hC.getClock());
    const blockedC = hC.rotationEngine.getRotation(reqC.rotation!.rotationId);
    assert.equal(blockedC?.phase, 'blocked');
    assert.equal(blockedC?.blockReason, 'native_chat_hard_fence_unavailable');
    assert.equal(blockedC?.fallbackToManualReason, 'old_session_state_unverified');
    assert.equal(hC.launchCalls.length, 0);
  });

  it('Case 4: uncertain launch timeout sets launchOutcomeUncertain=true + workspace-wide fence and never relaunches on later ticks', async () => {
    const projectDir = createTempDir('ug-optb-uncertain-');
    const h = makeOptionBHarness({ projectDir });
    h.setLaunchBehavior(async () => {
      throw new OrchestrationMutationError('launch timed out', 'rot_timeout', true);
    });

    const req = await h.runtime.handleRequestRotation({ projectId: 'proj-b', runId: 'run_old' });
    assert.equal(req.ok, false);
    assert.equal(req.rotation?.phase, 'blocked');
    assert.equal(req.rotation?.launchOutcomeUncertain, true);
    assert.equal(req.rotation?.launchState, 'uncertain_failed');
    assert.equal(h.launchCalls.length, 1);

    // Workspace-wide fence blocks even a different candidate Run ID.
    assert.equal(
      h.rotationEngine.checkDispatchFence({
        workspaceId: `wt::${projectDir}`,
        runId: 'run_other_candidate',
        agent: 'claude',
      })?.fenced,
      true,
    );

    // Subsequent reconcileRotations ticks MUST NEVER duplicate launch.
    h.advanceClock(120_000);
    await h.runtime.reconcileRotations(h.getClock());
    h.advanceClock(120_000);
    await h.runtime.reconcileRotations(h.getClock());
    assert.equal(h.launchCalls.length, 1);
  });

  it('Case 5: anti-dual-execution excludes retired/fenced old session across standalone chat, rate-limit recovery, wakeRunCoordinator, and HookGuard', async () => {
    const projectDir = createTempDir('ug-optb-ade-');
    const h = makeOptionBHarness({ projectDir });
    const req = await h.runtime.handleRequestRotation({ projectId: 'proj-b', runId: 'run_old' });
    assert.equal(req.rotation?.phase, 'committed');

    const fencedIds = collectFencedOrRetiredSessionIds(h.rotationEngine);
    assert.equal(fencedIds.has('sess_old'), true);
    assert.equal(fencedIds.has('sess_new'), false);

    // 1. Standalone chat reconciliation excludes retired old session and prunes tracked record.
    const sentStandalone: string[] = [];
    const tracked = new Map<string, TrackedStandaloneChat>([
      [
        'sess_old',
        {
          sessionId: 'sess_old',
          repo: 'proj-b',
          workspace: 'main',
          worktreeId: `wt::${projectDir}`,
          title: 'Old Coord',
          agent: 'claude',
          stopSentAt: h.getClock() - 10_000,
          stopConfirmedAt: h.getClock() - 5_000,
          stopAttempts: 1,
          lastStopAttemptAt: h.getClock() - 10_000,
          resumeAttempts: 0,
          lastResumeAttemptAt: null,
          holdReason: null,
          lastError: null,
        },
      ],
    ]);
    const filteredTracked = new Map(
      Array.from(tracked.entries()).filter(([, rec]) => !fencedIds.has(rec.sessionId)),
    );
    const clearPolicy: PolicyEvaluation = {
      activeStopReasons: [],
      waivedStopReasons: [],
      shouldStop: false,
      eligibleForAutoResume: true,
      resumeBlockers: [],
    };
    const standaloneRes = await reconcileStandaloneChats({
      sessions: [
        {
          orcaSessionId: 'sess_old',
          kind: 'chat',
          repo: 'proj-b',
          workspace: 'main',
          title: 'Old Coord',
          worktreeId: `wt::${projectDir}`,
          agent: 'claude',
          state: 'working',
        },
      ],
      excludedSessionIds: fencedIds,
      tracked: filteredTracked,
      policyForSession: () => clearPolicy,
      policyForTracked: () => clearPolicy,
      sendMessage: async (sid) => {
        sentStandalone.push(sid);
        return { ok: true };
      },
      dryRun: false,
      autoResume: true,
      legacySkillActive: false,
      now: h.getClock(),
    });
    assert.deepEqual(sentStandalone, []);
    assert.equal(standaloneRes.nextTracked.has('sess_old'), false);

    // 2. Rate-limit recovery (429/1302) skips fenced retired session.
    const tracker = new TransientRateLimitRecoveryTracker();
    const allRateLimitCandidates = [
      {
        orcaSessionId: 'sess_old',
        repo: 'proj-b',
        workspace: 'main',
        title: 'Old Coord',
        agent: 'claude',
        provider: 'zai-glm',
        state: 'done',
        lastAssistantMessage: 'API Error: Request rejected (429) · [1302][Rate limit reached for requests]',
        updatedAt: h.getClock() - 120_000,
      },
    ];
    const recovery = tracker.evaluate({
      sessions: allRateLimitCandidates.filter((s) => !fencedIds.has(s.orcaSessionId)),
      isProviderStopped: () => false,
      now: h.getClock(),
    });
    assert.equal(recovery.retryTarget, null);

    // 3. wakeRunCoordinator / checkDispatchFence blocks old Run AND old session, allows new.
    assert.equal(h.rotationEngine.checkDispatchFence({ runId: 'run_old' })?.fenced, true);
    assert.equal(h.rotationEngine.checkDispatchFence({ sessionId: 'sess_old' })?.fenced, true);
    assert.equal(h.rotationEngine.checkDispatchFence({ runId: 'run_new' }), null);
    assert.equal(h.rotationEngine.checkDispatchFence({ sessionId: 'sess_new' }), null);

    // 4. HookGuard denies old retired session even without closing the old chat tab.
    const guard = new HookGuard({
      dryRun: false,
      transactions: new ControlTransactionRegistry(),
      getPolicyForTerminal: () => clearPolicy,
      getPolicyForLaunch: () => clearPolicy,
      getRotationFence: (target) => h.rotationEngine.checkDispatchFence(target),
    });
    assert.equal(
      guard.onAgentToolBefore({ workspaceId: `wt::${projectDir}`, sessionId: 'sess_old', agent: 'claude' }).action,
      'deny',
    );
    assert.equal(
      guard.onAgentLaunchBefore({ workspaceId: `wt::${projectDir}`, runId: 'run_old', agent: 'claude' }).action,
      'deny',
    );
    assert.equal(
      guard.onAgentToolBefore({ workspaceId: `wt::${projectDir}`, sessionId: 'sess_new', agent: 'claude' }).action,
      'allow',
    );
  });

  it('Case 6: safety priority holds both generations and blocks --now stop and fresh launch for all stop reasons', async () => {
    const reasons = [
      { key: 'dryRun', expected: 'dry_run', holdBoth: false },
      { key: 'manualPaused', expected: 'manual_pause', holdBoth: true },
      { key: 'quotaLatched', expected: 'quota_latch', holdBoth: true },
      { key: 'scheduleStopped', expected: 'schedule_stop', holdBoth: true },
      { key: 'legacyConflictActive', expected: 'legacy_conflict', holdBoth: true },
    ] as const;

    for (const item of reasons) {
      const projectDir = createTempDir(`ug-optb-safe-${item.key}-`);
      const h = makeOptionBHarness({ projectDir, dryRun: item.key === 'dryRun' });
      h.setSessionListResult({ ok: true, items: [{ orcaSessionId: 'sess_old', state: 'working' }] });
      h.safetyFlags[item.key] = true;

      const req = await h.runtime.handleRequestRotation({ projectId: 'proj-b', runId: 'run_old' });
      assert.equal(req.ok, false, `Expected ${item.key} to block rotation`);
      assert.equal(h.sentMessages.length, 0, `Expected ${item.key} to block --now stop`);
      assert.equal(h.launchCalls.length, 0, `Expected ${item.key} to block launch`);
      assert.match(req.reason, new RegExp(item.expected));

      // Also verify mid-rotation safety hold when flipped AFTER starting (fresh harness).
      if (item.holdBoth) {
        const midDir = createTempDir(`ug-optb-mid-${item.key}-`);
        const hMid = makeOptionBHarness({ projectDir: midDir });
        hMid.setSessionListResult({ ok: true, items: [{ orcaSessionId: 'sess_old', state: 'working' }] });
        const midReq = await hMid.runtime.handleRequestRotation({ projectId: 'proj-b', runId: 'run_old' });
        assert.equal(midReq.rotation?.phase, 'candidate_prepared');
        assert.equal(hMid.sentMessages.length, 1);
        hMid.safetyFlags[item.key] = true;
        hMid.advanceClock(COOPERATIVE_RETIREMENT_STOP_RETRY_INTERVAL_MS + 1_000);
        hMid.setSessionListResult({ ok: true, items: [{ orcaSessionId: 'sess_old', state: 'done' }] });
        await hMid.runtime.reconcileRotations(hMid.getClock());
        const held = hMid.rotationEngine.getRotation(midReq.rotation!.rotationId);
        assert.equal(held?.phase, 'blocked');
        assert.equal(held?.holdBothGenerations, true);
        assert.equal(hMid.launchCalls.length, 0, `Expected ${item.key} mid-rotation hold to block launch`);
      }
    }
  });

  it('Case 7: store v2 round-trips retiredSessionIds and fails closed on corrupt payload', async () => {
    const projectDir = createTempDir('ug-optb-store-');
    const h = makeOptionBHarness({ projectDir });
    const req = await h.runtime.handleRequestRotation({ projectId: 'proj-b', runId: 'run_old' });
    assert.equal(req.rotation?.phase, 'committed');

    const loaded = await h.store.loadWithStatus();
    assert.equal(loaded.healthy, true);
    assert.deepEqual(loaded.state.retiredSessionIds, ['sess_old']);

    // Corrupt retiredSessionIds -> fails closed healthy: false.
    h.setRawSaved({
      ...loaded.state,
      retiredSessionIds: { not: 'an-array' },
    });
    const corrupt = await h.store.loadWithStatus();
    assert.equal(corrupt.healthy, false);
    assert.equal(corrupt.error, 'storage_schema_mismatch_or_corrupt');
    assert.equal(corrupt.state.config.dryRun, true);
    assert.equal(corrupt.state.config.autoResume, false);
  });
});

describe('F2 Runtime Wiring Integration (Findings 1-2, 1-3, 1-4, 1-5)', () => {
  it('Finding 1-2: store v2 validates/hydrates semanticClassifier & managedHandoffPath and fails closed on invalid shapes', () => {
    const base = createDefaultPersistedState();
    const valid = {
      ...base,
      config: {
        ...base.config,
        contextGuard: {
          defaultMode: 'observe_only',
          softHandoffTokenBudget: 8_000,
          semanticClassifier: {
            enabled: true,
            policy: { harness: 'claude', provider: 'zai-glm', model: 'glm-5.3-flash', effort: 'low' },
            maxCallsPerRun: 3,
            minConfidence: 0.75,
          },
          projectOverrides: {
            '/tmp/proj': {
              mode: 'active',
              approvedMigration: true,
              allowAutoRotation: false,
              semanticClassifier: {
                enabled: false,
                policy: { harness: 'codex', provider: 'openai', model: 'gpt-6-luna', effort: 'low' },
              },
            },
          },
        },
      },
      projectMigrations: {
        '/tmp/proj': {
          projectRoot: '/tmp/proj',
          lastDryRunAt: 100,
          lastAppliedAt: 200,
          backupManifestPath: null,
          lastHandoffHash: 'abc',
          managedHandoffPath: 'docs/USAGE_GUARD_HANDOFF.md',
          status: 'migrated',
          lastError: null,
        },
      },
    };
    const hydrated = hydratePersistedState(valid);
    assert.equal(hydrated.config.contextGuard?.semanticClassifier?.enabled, true);
    assert.equal(
      hydrated.config.contextGuard?.projectOverrides['/tmp/proj']?.semanticClassifier?.enabled,
      false,
    );
    assert.equal(
      hydrated.projectMigrations?.['/tmp/proj']?.managedHandoffPath,
      'docs/USAGE_GUARD_HANDOFF.md',
    );

    // Invalid model name (shell injection attempt) must fail validation and fall back safely
    const badModel = {
      ...valid,
      config: {
        ...valid.config,
        contextGuard: {
          ...valid.config.contextGuard,
          semanticClassifier: {
            enabled: true,
            policy: { harness: 'claude', provider: 'zai-glm', model: 'bad;rm -rf /', effort: 'low' },
          },
        },
      },
    };
    const badHydrated = hydratePersistedState(badModel);
    assert.equal(badHydrated.config.dryRun, true);
    assert.equal(badHydrated.config.contextGuard?.semanticClassifier, undefined);
  });

  it('Finding 1-2: handleRunMigrationDryRun keeps 0 AI calls when disabled/clean/quota-blocked and invokes classifier only when opted in & allowed', async () => {
    const projectDir = createTempDir('ug-f12-');
    const softDup =
      'Please do not forget to inspect the generated local index before editing historical notes because duplicated guidance prose drifts out of sync across team documents.';
    mkdirSync(join(projectDir, 'docs'), { recursive: true });
    writeFileSync(
      join(projectDir, 'AGENTS.md'),
      '# Rules\n- Keep user safety rules intact.\n',
      'utf8',
    );
    writeFileSync(
      join(projectDir, 'docs', 'ALPHA.md'),
      `# Alpha Guide\n\n## Workflow\n\n${softDup}\n`,
      'utf8',
    );
    writeFileSync(
      join(projectDir, 'docs', 'BETA.md'),
      `# Beta Guide\n\n## Workflow\n\n${softDup}\n`,
      'utf8',
    );

    let runnerCalls = 0;
    let quotaBlocked = false;
    let state: PersistedGuardState = {
      ...createDefaultPersistedState(),
      config: {
        ...createDefaultPersistedState().config,
        dryRun: false,
      },
    };
    const mem = createMemoryStorage();
    const store = new PersistentGuardStore(mem.backend);
    const audit = new AuditLogger({ nowFn: () => 1_800_000_000_000 });
    const rotationEngine = new GenerationRotationEngine();
    const runtime = createContextGuardRuntime({
      getState: () => state,
      setState: (next) => { state = next; },
      persistState: async () => {
        state = { ...state, auditEntries: audit.list() };
        await store.save(state);
      },
      getAudit: () => audit,
      rotationEngine,
      getAllowedWorkspaceRoots: () => [projectDir],
      getSafetyFlagsForProject: () => ({
        manualPaused: false,
        legacyConflictActive: false,
        quotaLatched: quotaBlocked,
        scheduleStopped: false,
        staleSafetyActive: false,
        dryRun: false,
      }),
      getProviderQuotaStatus: () => ({
        blocked: quotaBlocked,
        reason: quotaBlocked ? 'quota:zai-glm-5h' : null,
      }),
      semanticClassifierExecRunner: async () => {
        runnerCalls += 1;
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            decision: 'deduplicate_keep_a',
            confidence: 0.92,
            rationale: 'Guide A is the primary reference.',
          }),
          stderr: '',
        };
      },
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
        config: state.config,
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
        auditEntries: audit.list(),
        lastError: null,
        contextGuard: runtime.buildSummary(),
      }),
      nowFn: () => 1_800_000_000_000,
    });

    // 1. Disabled by default -> 0 AI calls
    const resDisabled = await runtime.handleRunMigrationDryRun({ projectRoot: projectDir });
    assert.equal(resDisabled.dryRunPlanSummary.aiCallsMade, 0);
    assert.equal(runnerCalls, 0);

    // 2. Enabled + quota blocked -> 0 AI calls
    const realRoot = resDisabled.dryRunPlanSummary.projectRoot;
    state = {
      ...state,
      config: {
        ...state.config,
        contextGuard: {
          defaultMode: 'observe_only',
          softHandoffTokenBudget: 8_000,
          projectOverrides: {
            [realRoot]: {
              mode: 'active',
              approvedMigration: true,
              allowAutoRotation: false,
              semanticClassifier: {
                enabled: true,
                policy: { harness: 'claude', provider: 'zai-glm', model: 'glm-5.3-flash', effort: 'low' },
                maxCallsPerRun: 5,
              },
            },
          },
        },
      },
    };
    quotaBlocked = true;
    const resBlocked = await runtime.handleRunMigrationDryRun({ projectRoot: projectDir });
    assert.equal(resBlocked.dryRunPlanSummary.aiCallsMade, 0);
    assert.equal(runnerCalls, 0);

    // 3. Enabled + quota & safety gate allow -> calls classifier only if ambiguous conflicts exist
    quotaBlocked = false;
    const resAllowed = await runtime.handleRunMigrationDryRun({ projectRoot: projectDir });
    assert.equal(resAllowed.dryRunPlanSummary.aiCallsMade, runnerCalls);
    assert.ok(resAllowed.dryRunPlanSummary.aiCallsMade >= 1, 'Expected ambiguous duplicate conflict to invoke opted-in classifier');
    const lastAudit = audit.list()[audit.list().length - 1]!;
    assert.match(lastAudit.outcome, new RegExp(`aiCalls=${resAllowed.dryRunPlanSummary.aiCallsMade}`));
  });

  it('Finding 1-3: reconcileProjectHandoffs auto-migrates, ingests settled workers deduplicated by dispatchId, skips unchanged writes, archives overflow, and preserves static prefix & unowned docs', async () => {
    const projectDir = createTempDir('ug-f13-');
    writeFileSync(join(projectDir, 'AGENTS.md'), '# Project Rules\n- Keep safety rules.\n', 'utf8');
    // Unowned existing docs/HANDOFF.md MUST NOT be clobbered!
    const unownedContent = '# My Custom Hand-Written Handoff\nDo not overwrite me.\n';
    mkdirSync(join(projectDir, 'docs'), { recursive: true });
    writeFileSync(join(projectDir, 'docs', 'HANDOFF.md'), unownedContent, 'utf8');

    // Initialize real git repo with an untracked file to verify real git status capture
    execFileSync('git', ['init', '-q'], { cwd: projectDir });
    writeFileSync(join(projectDir, 'dirty.txt'), 'uncommitted change\n', 'utf8');

    let workers = [
      {
        dispatchId: 'disp_1',
        runId: 'run_h1',
        taskId: 'task_1',
        worktreeId: `wt::${projectDir}`,
        agent: 'codex',
        model: 'gpt-6-luna',
        activity: 'done',
        outcome: 'succeeded',
        liveness: 'exited',
        hostKind: 'local',
        role: 'worker',
        owned: true,
      },
    ];
    let state: PersistedGuardState = {
      ...createDefaultPersistedState(),
      config: {
        ...createDefaultPersistedState().config,
        dryRun: false,
        contextGuard: {
          defaultMode: 'observe_only',
          softHandoffTokenBudget: 8_000,
          projectOverrides: {
            [projectDir]: { mode: 'active', approvedMigration: true, allowAutoRotation: false },
          },
        },
      },
    };
    const mem = createMemoryStorage();
    const store = new PersistentGuardStore(mem.backend);
    const audit = new AuditLogger({ nowFn: () => 1_800_000_000_000 });
    const rotationEngine = new GenerationRotationEngine();
    rotationEngine.registerCoordinatorBinding({
      projectId: 'proj-h',
      worktreeId: `wt::${projectDir}`,
      runId: 'run_h1',
      coordinatorSessionId: 'sess_h1',
      coordinatorHandle: null,
      harness: 'claude',
      provider: 'zai-glm',
      accountFingerprint: 'default',
      model: 'glm-5.4',
      effort: 'high',
      surface: 'chat',
      generation: 1,
      status: 'active',
      updatedAt: 1_800_000_000_000,
    });

    const runtime = createContextGuardRuntime({
      getState: () => state,
      setState: (next) => { state = next; },
      persistState: async () => {
        state = { ...state, auditEntries: audit.list() };
        await store.save(state);
      },
      getAudit: () => audit,
      rotationEngine,
      getAllowedWorkspaceRoots: () => [projectDir],
      getSafetyFlagsForProject: () => ({
        manualPaused: false,
        legacyConflictActive: false,
        quotaLatched: false,
        scheduleStopped: false,
        staleSafetyActive: false,
        dryRun: false,
      }),
      listWorkersStrict: async () => ({ ok: true, items: workers }),
      listSessionsStrict: async () => ({
        ok: true,
        items: [{ orcaSessionId: 'sess_h1', state: 'done', worktreeId: `wt::${projectDir}` }],
      }),
      listRunTasksStrict: async () => ({ ok: true, items: [] }),
      listRunGatesStrict: async () => ({ ok: true, items: [] }),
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
        config: state.config,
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
        auditEntries: audit.list(),
        lastError: null,
        contextGuard: runtime.buildSummary(),
      }),
      nowFn: () => 1_800_000_000_000,
    });

    // Tick 1: unattended migration + initial handoff sync
    await runtime.reconcileProjectHandoffs(1_800_000_000_000);
    // Unowned docs/HANDOFF.md must remain untouched
    assert.equal(readFileSync(join(projectDir, 'docs', 'HANDOFF.md'), 'utf8'), unownedContent);
    const managedPath = join(projectDir, 'docs', 'USAGE_GUARD_HANDOFF.md');
    assert.equal(existsSync(managedPath), true);
    const content1 = readFileSync(managedPath, 'utf8');
    assert.equal(content1.startsWith(DEFAULT_STATIC_BOOT_PREFIX), true);
    assert.match(content1, /dirty\.txt/);
    assert.match(content1, /task_1/);
    assert.equal((content1.match(/\*\*task_1\*\*/g) ?? []).length, 1);

    const migRecord = Object.values(state.projectMigrations ?? {})[0];
    assert.equal(migRecord?.status, 'migrated');
    assert.equal(migRecord?.managedHandoffPath, 'docs/USAGE_GUARD_HANDOFF.md');
    assert.equal(migRecord?.lastHandoffHash, sha256Hex(content1));

    // Tick 2: identical state -> 0 writes, zeroChangeSkips increments, task_1 not duplicated
    const skipsBefore = runtime.buildSummary().efficacy.zeroChangeSkips;
    await runtime.reconcileProjectHandoffs(1_800_000_005_000);
    const skipsAfter = runtime.buildSummary().efficacy.zeroChangeSkips;
    assert.equal(skipsAfter, skipsBefore + 1);
    assert.equal(runtime.buildSummary().efficacy.monitoringAiCalls, 0);
    assert.equal(readFileSync(managedPath, 'utf8'), content1);

    // Tick 3: add 6 more settled workers -> overflow archived & static prefix remains byte-identical
    workers = [
      ...workers,
      ...Array.from({ length: 6 }, (_, i) => ({
        dispatchId: `disp_${i + 2}`,
        runId: 'run_h1',
        taskId: `task_${i + 2}`,
        worktreeId: `wt::${projectDir}`,
        agent: 'codex',
        model: 'gpt-6-luna',
        activity: 'done',
        outcome: 'succeeded',
        liveness: 'exited',
        hostKind: 'local',
        role: 'worker',
        owned: true,
      })),
    ];
    await runtime.reconcileProjectHandoffs(1_800_000_010_000);
    const content3 = readFileSync(managedPath, 'utf8');
    assert.equal(content3.startsWith(DEFAULT_STATIC_BOOT_PREFIX), true);
    assert.equal(existsSync(join(projectDir, 'docs', 'archive', 'completed-tasks.md')), true);
    assert.match(content3, /Archived Completed Items/);
  });

  it('Finding 1-4: reconcileRotations triggers autonomously ONLY on rotate_at_boundary with positive net benefit, never on occupancy % alone or mid-task', async () => {
    const projectDir = createTempDir('ug-f14-');
    const agyDir = createTempDir('ug-f14-agy-');
    const h = makeOptionBHarness({ projectDir });

    let taskItems = [
      { id: 't_done', status: 'completed', title: 'Phase 1', dependsOn: [] as readonly string[] },
      { id: 't_inprog', status: 'in_progress', title: 'Phase 2 active', dependsOn: [] as readonly string[] },
      { id: 't_next1', status: 'pending', title: 'Phase 3', dependsOn: [] as readonly string[] },
      { id: 't_next2', status: 'pending', title: 'Phase 4', dependsOn: [] as readonly string[] },
      { id: 't_next3', status: 'pending', title: 'Phase 5', dependsOn: [] as readonly string[] },
    ];
    let sessionState = 'working';
    let workersList: Array<{
      dispatchId: string; runId: string; taskId: string | null; worktreeId: string | null;
      agent: string | null; model: string | null; activity: string | null; outcome: string | null;
      liveness: string | null; hostKind: string | null; role: string | null; owned: boolean;
    }> = [];
    let gatesList: Array<{ id: string; taskId: string | null; status: string; title: string | null }> = [];
    const launchCalls: string[] = [];
    let state: PersistedGuardState = {
      ...createDefaultPersistedState(),
      config: {
        ...createDefaultPersistedState().config,
        dryRun: false,
        contextGuard: {
          defaultMode: 'observe_only',
          softHandoffTokenBudget: 8_000,
          projectOverrides: {
            'proj-auto': { mode: 'active', approvedMigration: true, allowAutoRotation: true },
          },
        },
      },
    };
    const mem = createMemoryStorage();
    const store = new PersistentGuardStore(mem.backend);
    const audit = new AuditLogger({ nowFn: () => 1_800_000_000_000 });
    const rotationEngine = new GenerationRotationEngine();
    rotationEngine.registerCoordinatorBinding({
      projectId: 'proj-auto',
      worktreeId: `wt::${projectDir}`,
      runId: 'run_auto_1',
      coordinatorSessionId: 'sess_auto_1',
      coordinatorHandle: null,
      harness: 'claude',
      provider: 'zai-glm',
      accountFingerprint: 'default',
      model: 'glm-5.4',
      effort: 'high',
      surface: 'chat',
      generation: 1,
      status: 'active',
      updatedAt: 1_800_000_000_000,
    });
    const claudeDir = createTempDir('ug-f14-claude-');
    const encodedWs = projectDir.replace(/[^a-zA-Z0-9]/g, '-');
    mkdirSync(join(claudeDir, encodedWs), { recursive: true });
    // High context occupancy (150k / 200k) with high cache read tokens
    writeFileSync(
      join(claudeDir, encodedWs, 'sess_auto_1.jsonl'),
      JSON.stringify({
        type: 'assistant',
        sessionId: 'sess_auto_1',
        cwd: projectDir,
        message: {
          model: 'glm-5.4',
          usage: {
            input_tokens: 15_000,
            cache_read_input_tokens: 135_000,
            cache_creation_input_tokens: 0,
            output_tokens: 500,
          },
        },
      }) + '\n',
      'utf8',
    );
    const runtime = createContextGuardRuntime({
      getState: () => state,
      setState: (next) => { state = next; },
      persistState: async () => {
        state = { ...state, auditEntries: audit.list() };
        await store.save(state);
      },
      getAudit: () => audit,
      rotationEngine,
      getAllowedWorkspaceRoots: () => [projectDir],
      getSafetyFlagsForProject: () => ({
        manualPaused: false,
        legacyConflictActive: false,
        quotaLatched: false,
        scheduleStopped: false,
        staleSafetyActive: false,
        dryRun: false,
      }),
      listWorkersStrict: async () => ({ ok: true, items: workersList }),
      listSessionsStrict: async () => ({ ok: true, items: [{ orcaSessionId: 'sess_auto_1', state: sessionState }] }),
      listRunTasksStrict: async () => ({ ok: true, items: taskItems }),
      listRunGatesStrict: async () => ({ ok: true, items: gatesList }),
      isClaudeRoutedToZai: () => true,
      sendAgentMessage: async () => ({ ok: true }),
      createRun: async () => ({ ok: true, runId: 'run_auto_2' }),
      launchFreshAgent: async (params) => {
        launchCalls.push(params.retryLaunchId);
        return {
          ok: true,
          sessionId: 'sess_auto_2',
          kind: 'launched',
          worktreeId: params.worktreeId,
          agent: params.agent,
          provider: 'zai-glm',
          accountFingerprint: 'default',
          model: params.model,
          effort: params.effort,
          effortSource: 'runtime',
        };
      },
      antigravitySessionsDir: agyDir,
      claudeProjectsDir: claudeDir,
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
        config: state.config,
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
        auditEntries: audit.list(),
        lastError: null,
        contextGuard: runtime.buildSummary(),
      }),
      nowFn: () => 1_800_000_000_000,
    });

    // Observe real context (150k tokens)
    const obs = runtime.collectObservations({
      knownSessionIds: new Set(['sess_auto_1']),
      knownWorkspacePaths: [projectDir],
      claudeRoutedToZai: true,
      now: 1_800_000_000_000,
    });
    assert.ok(obs.length >= 1);

    // 1. Mid-task with high occupancy % -> MUST NOT rotate
    await runtime.reconcileRotations(1_800_000_000_000);
    assert.equal(launchCalls.length, 0);
    assert.equal(rotationEngine.listRotations().length, 0);

    // 2. Open gate even when session is done -> MUST NOT rotate
    sessionState = 'done';
    taskItems = taskItems.filter((t) => t.id !== 't_inprog');
    gatesList = [{ id: 'g1', taskId: 't_done', status: 'open', title: 'Approval pending' }];
    await runtime.reconcileRotations(1_800_000_001_000);
    assert.equal(launchCalls.length, 0);
    assert.equal(rotationEngine.listRotations().length, 0);

    // 3. Clean task boundary + independent remaining tasks + positive net benefit -> autonomous Option B rotation commits!
    gatesList = [];
    workersList = [];
    await runtime.reconcileRotations(1_800_000_002_000);
    assert.equal(launchCalls.length, 1);
    const rots = rotationEngine.listRotations();
    assert.equal(rots.length, 1);
    assert.equal(rots[0]?.phase, 'committed');
    assert.equal(rots[0]?.newRunId, 'run_auto_2');
    assert.equal(
      audit.list().some((e) => e.reasonCodes.includes('autonomous_rotation_triggered')),
      true,
    );
    // Keep unused helper reference clean
    assert.ok(h.rotationEngine.listCoordinatorBindings().length >= 1);
  });

  it('Finding 1-5: real disk checkpoint verification fails closed on missing/empty/symlink/hash-mismatch/git-fail/conflicts and succeeds only with verified disk SHA-256', async () => {
    // 1. Missing handoff file -> blocked with handoff_file_missing (NO fake pending: hash!)
    const missingDir = createTempDir('ug-f15-missing-');
    const hMissing = makeOptionBHarness({ projectDir: missingDir });
    rmSync(join(missingDir, 'docs', 'HANDOFF.md'));
    const rMissing = await hMissing.runtime.handleRequestRotation({ projectId: 'proj-b', runId: 'run_old' });
    assert.equal(rMissing.ok, false);
    assert.equal(rMissing.reason, 'handoff_file_missing');
    assert.equal(rMissing.rotation?.phase, 'blocked');
    assert.equal(rMissing.rotation?.candidate, null);
    assert.equal(hMissing.launchCalls.length, 0);

    // 2. Empty handoff file -> blocked with handoff_file_empty
    const emptyDir = createTempDir('ug-f15-empty-');
    const hEmpty = makeOptionBHarness({ projectDir: emptyDir });
    writeFileSync(join(emptyDir, 'docs', 'HANDOFF.md'), '   \n', 'utf8');
    const rEmpty = await hEmpty.runtime.handleRequestRotation({ projectId: 'proj-b', runId: 'run_old' });
    assert.equal(rEmpty.ok, false);
    assert.equal(rEmpty.reason, 'handoff_file_empty');
    assert.equal(rEmpty.rotation?.phase, 'blocked');
    assert.equal(hEmpty.launchCalls.length, 0);

    // 3. Symlink escape -> blocked with handoff_symlink_or_escape
    const symDir = createTempDir('ug-f15-sym-');
    const outsideDir = createTempDir('ug-f15-out-');
    const outsideFile = join(outsideDir, 'evil.md');
    writeFileSync(outsideFile, `${GENERATED_HANDOFF_MARKER}\n# Outside\n`, 'utf8');
    const hSym = makeOptionBHarness({ projectDir: symDir });
    rmSync(join(symDir, 'docs', 'HANDOFF.md'));
    symlinkSync(outsideFile, join(symDir, 'docs', 'HANDOFF.md'));
    const rSym = await hSym.runtime.handleRequestRotation({ projectId: 'proj-b', runId: 'run_old' });
    assert.equal(rSym.ok, false);
    assert.equal(rSym.reason, 'handoff_symlink_or_escape');
    assert.equal(hSym.launchCalls.length, 0);

    // 4. Hash mismatch -> blocked with handoff_hash_mismatch
    const mismatchDir = createTempDir('ug-f15-mismatch-');
    const hMismatch = makeOptionBHarness({ projectDir: mismatchDir });
    const rMismatch = await hMismatch.runtime.handleRequestRotation({
      projectId: 'proj-b',
      runId: 'run_old',
      handoffPath: 'docs/HANDOFF.md',
      handoffHash: 'deadbeef0000',
    });
    assert.equal(rMismatch.ok, false);
    assert.equal(rMismatch.reason, 'handoff_hash_mismatch');
    assert.equal(hMismatch.launchCalls.length, 0);

    // 5. Real git status failure & merge conflict -> blocked fail-closed
    const gitFailDir = createTempDir('ug-f15-gitfail-');
    const handoffInfo = writeTestHandoffFile(gitFailDir);
    const engine = new GenerationRotationEngine();
    engine.registerCoordinatorBinding({
      projectId: 'proj-g',
      worktreeId: `wt::${gitFailDir}`,
      runId: 'run_g1',
      coordinatorSessionId: 'sess_g1',
      coordinatorHandle: null,
      harness: 'claude',
      provider: 'zai-glm',
      accountFingerprint: 'default',
      model: 'glm-5.4',
      effort: 'high',
      surface: 'chat',
      generation: 1,
      status: 'active',
      updatedAt: 1_800_000_000_000,
    });
    let state: PersistedGuardState = {
      ...createDefaultPersistedState(),
      config: {
        ...createDefaultPersistedState().config,
        dryRun: false,
        contextGuard: {
          defaultMode: 'observe_only',
          softHandoffTokenBudget: 8_000,
          projectOverrides: {
            'proj-g': { mode: 'active', approvedMigration: false, allowAutoRotation: true },
          },
        },
      },
    };
    let gitResult: GitWorktreeState = {
      ok: false,
      isGitRepo: true,
      headCommit: null,
      statusPorcelain: '',
      hasConflicts: false,
      conflictPaths: [],
      summary: 'git_status_failed',
      error: 'timeout',
    };
    const audit = new AuditLogger({ nowFn: () => 1_800_000_000_000 });
    const rtGit = createContextGuardRuntime({
      getState: () => state,
      setState: (n) => { state = n; },
      persistState: async () => {},
      getAudit: () => audit,
      rotationEngine: engine,
      getAllowedWorkspaceRoots: () => [gitFailDir],
      getSafetyFlagsForProject: () => ({
        manualPaused: false,
        legacyConflictActive: false,
        quotaLatched: false,
        scheduleStopped: false,
        staleSafetyActive: false,
        dryRun: false,
      }),
      inspectGitWorktreeState: async () => gitResult,
      listWorkersStrict: async () => ({ ok: true, items: [] }),
      listSessionsStrict: async () => ({ ok: true, items: [{ orcaSessionId: 'sess_g1', state: 'done' }] }),
      listRunTasksStrict: async () => ({ ok: true, items: [] }),
      listRunGatesStrict: async () => ({ ok: true, items: [] }),
      isClaudeRoutedToZai: () => true,
      sendAgentMessage: async () => ({ ok: true }),
      launchFreshAgent: async () => ({ ok: true, sessionId: 'sess_g2', kind: 'launched' }),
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
        config: state.config,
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
        auditEntries: audit.list(),
        lastError: null,
        contextGuard: rtGit.buildSummary(),
      }),
      nowFn: () => 1_800_000_000_000,
    });

    const rGitFail = await rtGit.handleRequestRotation({ projectId: 'proj-g', runId: 'run_g1' });
    assert.equal(rGitFail.ok, false);
    assert.equal(rGitFail.reason, 'uncommitted_state_unverified');

    // Merge conflicts (UU) -> blocked with uncommitted_conflicts_present
    gitResult = {
      ok: true,
      isGitRepo: true,
      headCommit: 'abc1234',
      statusPorcelain: 'UU conflicted.ts\n',
      hasConflicts: true,
      conflictPaths: ['conflicted.ts'],
      summary: 'HEAD: abc1234; 1 changed path(s) (1 conflict(s))',
      error: '',
    };
    engine.registerCoordinatorBinding({
      projectId: 'proj-g',
      worktreeId: `wt::${gitFailDir}`,
      runId: 'run_g2',
      coordinatorSessionId: 'sess_g2',
      coordinatorHandle: null,
      harness: 'claude',
      provider: 'zai-glm',
      accountFingerprint: 'default',
      model: 'glm-5.4',
      effort: 'high',
      surface: 'chat',
      generation: 1,
      status: 'active',
      updatedAt: 1_800_000_000_000,
    });
    const rConflict = await rtGit.handleRequestRotation({ projectId: 'proj-g', runId: 'run_g2' });
    assert.equal(rConflict.ok, false);
    assert.equal(rConflict.reason, 'uncommitted_conflicts_present');

    // 6. Clean real git + exact real SHA-256 -> commits with real verified digest!
    gitResult = {
      ok: true,
      isGitRepo: true,
      headCommit: 'abc1234',
      statusPorcelain: '',
      hasConflicts: false,
      conflictPaths: [],
      summary: 'HEAD: abc1234; clean',
      error: '',
    };
    engine.registerCoordinatorBinding({
      projectId: 'proj-g',
      worktreeId: `wt::${gitFailDir}`,
      runId: 'run_g3',
      coordinatorSessionId: 'sess_g3',
      coordinatorHandle: null,
      harness: 'claude',
      provider: 'zai-glm',
      accountFingerprint: 'default',
      model: 'glm-5.4',
      effort: 'high',
      surface: 'chat',
      generation: 1,
      status: 'active',
      updatedAt: 1_800_000_000_000,
    });
    // Replace session list check for sess_g3 by checking real handoff sha256 on hOk
    const okDir = createTempDir('ug-f15-ok-');
    const hOk = makeOptionBHarness({ projectDir: okDir });
    const okHandoff = writeTestHandoffFile(okDir);
    execFileSync('git', ['init', '-q'], { cwd: okDir });
    const rOk = await hOk.runtime.handleRequestRotation({
      projectId: 'proj-b',
      runId: 'run_old',
      handoffPath: 'docs/HANDOFF.md',
      handoffHash: okHandoff.sha256,
    });
    assert.equal(rOk.ok, true);
    assert.equal(rOk.rotation?.phase, 'committed');
    assert.equal(rOk.rotation?.candidate?.handoffHash, okHandoff.sha256);
    assert.equal(rOk.rotation?.candidate?.uncommittedStateVerified, true);
    assert.equal(rOk.rotation?.candidate?.hasUncommittedConflicts, false);
    assert.equal(rOk.rotation?.candidate?.handoffHash?.startsWith('pending:'), false);
    assert.ok(handoffInfo.sha256.length === 64);
  });
});

describe('G2 Operational Audit Integration (Items 1-4)', () => {
  it('Item 1: unified canonical project key & resolveProjectOverride prevent same-name worktree bleed across migration, handoff, and rotation', async () => {
    const parentA = createTempDir('ug-g2-i1-a-');
    const parentB = createTempDir('ug-g2-i1-b-');
    const subA = join(parentA, 'app');
    const subB = join(parentB, 'app');
    mkdirSync(subA, { recursive: true });
    mkdirSync(subB, { recursive: true });
    writeFileSync(join(subA, 'AGENTS.md'), '# Repo A\n- Never delete user files.\n', 'utf8');
    writeFileSync(join(subB, 'AGENTS.md'), '# Repo B\n- Separate repo.\n', 'utf8');

    const keyA = resolveCanonicalProjectKey({ worktreeId: `wt::${subA}`, projectId: 'app' }, [subA, subB]);
    const keyB = resolveCanonicalProjectKey({ worktreeId: `wt::${subB}`, projectId: 'app' }, [subA, subB]);
    assert.notEqual(keyA, keyB);
    assert.equal(keyA.endsWith('/app'), true);
    assert.equal(keyB.endsWith('/app'), true);

    let state: PersistedGuardState = {
      ...createDefaultPersistedState(),
      config: {
        ...createDefaultPersistedState().config,
        dryRun: false,
      },
    };
    const mem = createMemoryStorage();
    const store = new PersistentGuardStore(mem.backend);
    const audit = new AuditLogger({ nowFn: () => 1_800_000_000_000 });
    const rotationEngine = new GenerationRotationEngine();
    rotationEngine.registerCoordinatorBinding({
      projectId: keyA,
      projectName: 'app',
      workspaceName: 'main',
      worktreeId: `wt::${subA}`,
      runId: 'run_a',
      coordinatorSessionId: 'sess_a',
      coordinatorHandle: null,
      harness: 'claude',
      provider: 'zai-glm',
      accountFingerprint: 'default',
      model: 'glm-5.4',
      effort: 'high',
      effortSupport: 'supported',
      surface: 'chat',
      generation: 1,
      status: 'active',
      updatedAt: 1_800_000_000_000,
    });
    rotationEngine.registerCoordinatorBinding({
      projectId: keyB,
      projectName: 'app',
      workspaceName: 'feature',
      worktreeId: `wt::${subB}`,
      runId: 'run_b',
      coordinatorSessionId: 'sess_b',
      coordinatorHandle: null,
      harness: 'claude',
      provider: 'zai-glm',
      accountFingerprint: 'default',
      model: 'glm-5.4',
      effort: 'high',
      effortSupport: 'supported',
      surface: 'chat',
      generation: 1,
      status: 'active',
      updatedAt: 1_800_000_000_000,
    });

    const runtime = createContextGuardRuntime({
      getState: () => state,
      setState: (n) => { state = n; },
      persistState: async () => { await store.save(state); },
      getAudit: () => audit,
      rotationEngine,
      getAllowedWorkspaceRoots: () => [subA, subB],
      getSafetyFlagsForProject: () => ({
        manualPaused: false,
        legacyConflictActive: false,
        quotaLatched: false,
        scheduleStopped: false,
        staleSafetyActive: false,
        dryRun: false,
      }),
      listWorkersStrict: async () => ({ ok: true, items: [] }),
      listSessionsStrict: async () => ({
        ok: true,
        items: [
          { orcaSessionId: 'sess_a', state: 'done', worktreeId: `wt::${subA}` },
          { orcaSessionId: 'sess_b', state: 'done', worktreeId: `wt::${subB}` },
        ],
      }),
      listRunTasksStrict: async () => ({ ok: true, items: [] }),
      listRunGatesStrict: async () => ({ ok: true, items: [] }),
      isClaudeRoutedToZai: () => true,
      sendAgentMessage: async () => ({ ok: true }),
      launchFreshAgent: async (params) => ({
        ok: true,
        sessionId: 'sess_a_2',
        kind: 'launched',
        worktreeId: params.worktreeId,
        agent: params.agent,
        provider: 'zai-glm',
        accountFingerprint: 'default',
        model: params.model,
        effort: params.effort,
        effortSource: 'runtime',
      }),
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
        config: state.config,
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
        auditEntries: audit.list(),
        lastError: null,
        contextGuard: runtime.buildSummary(),
      }),
      nowFn: () => 1_800_000_000_000,
    });

    // Opt in ONLY Repo A via canonical path
    await runtime.handleSetConfig({
      projectId: subA,
      mode: 'active',
      approvedMigration: true,
      allowAutoRotation: true,
    });

    const cgCfg = state.config.contextGuard!;
    assert.ok(resolveProjectOverride(cgCfg, { projectRoot: subA }) !== null);
    assert.ok(resolveProjectOverride(cgCfg, { worktreeId: `wt::${subA}` }) !== null);
    assert.equal(resolveProjectOverride(cgCfg, { projectRoot: subB }), null);
    assert.equal(resolveProjectOverride(cgCfg, { worktreeId: `wt::${subB}`, projectId: 'app' }), null);

    // Handoff sync migrates ONLY Repo A, never Repo B
    await runtime.reconcileProjectHandoffs(1_800_000_000_000);
    assert.ok(state.projectMigrations?.[keyA]?.status === 'migrated');
    assert.equal(state.projectMigrations?.[keyB], undefined);

    // Rotation blocked for Repo B (not opted in), succeeds for Repo A
    const rotB = await runtime.handleRequestRotation({ projectId: keyB, runId: 'run_b' });
    assert.equal(rotB.ok, false);
    assert.match(rotB.reason, /project_opt_in_not_active/);

    const rotA = await runtime.handleRequestRotation({ projectId: keyA, runId: 'run_a' });
    assert.equal(rotA.ok, true);
    assert.equal(rotA.rotation?.phase, 'committed');
  });

  it('Item 2: blocks before retirement on missing model/effort, allows unsupported_fixed, and fails closed on post_launch_settings_mismatch', async () => {
    const dirBase = createTempDir('ug-g2-i2-');
    writeTestHandoffFile(dirBase);

    const makeI2Harness = (opts: {
      model: string | null;
      effort: string | null;
      effortSupport?: 'supported' | 'unsupported_fixed' | 'unknown';
      modelsCatalog?: ReadonlyArray<{
        id: string;
        resolvedModel: string | null;
        label: string;
        isDefault: boolean;
        efforts: readonly string[];
        effortsKnown: boolean;
      }>;
      showSession?: { model: string | null; effort: string | null; worktreeId: string | null; agent: string | null };
      launchReceipt?: { model?: string | null; effort?: string | null; worktreeId?: string | null; agent?: string | null };
    }) => {
      let state: PersistedGuardState = {
        ...createDefaultPersistedState(),
        config: {
          ...createDefaultPersistedState().config,
          dryRun: false,
          contextGuard: {
            defaultMode: 'observe_only',
            softHandoffTokenBudget: 8_000,
            projectOverrides: {
              [dirBase]: { mode: 'active', approvedMigration: true, allowAutoRotation: true },
            },
          },
        },
      };
      const engine = new GenerationRotationEngine();
      engine.registerCoordinatorBinding({
        projectId: dirBase,
        worktreeId: `wt::${dirBase}`,
        runId: 'run_i2',
        coordinatorSessionId: 'sess_old_i2',
        coordinatorHandle: null,
        harness: 'claude',
        provider: 'zai-glm',
        accountFingerprint: 'acct_1',
        model: opts.model,
        effort: opts.effort,
        ...(opts.effortSupport !== undefined ? { effortSupport: opts.effortSupport } : {}),
        surface: 'chat',
        generation: 1,
        status: 'active',
        updatedAt: 1_800_000_000_000,
      });
      const sent: string[] = [];
      const launches: Array<{ model: string | null; effort: string | null }> = [];
      const activated: string[] = [];
      const audit = new AuditLogger({ nowFn: () => 1_800_000_000_000 });
      const runtime = createContextGuardRuntime({
        getState: () => state,
        setState: (n) => { state = n; },
        persistState: async () => {},
        getAudit: () => audit,
        rotationEngine: engine,
        getAllowedWorkspaceRoots: () => [dirBase],
        getSafetyFlagsForProject: () => ({
          manualPaused: false,
          legacyConflictActive: false,
          quotaLatched: false,
          scheduleStopped: false,
          staleSafetyActive: false,
          dryRun: false,
        }),
        listWorkersStrict: async () => ({ ok: true, items: [] }),
        listSessionsStrict: async () => ({
          ok: true,
          items: [{ orcaSessionId: 'sess_old_i2', state: 'working', worktreeId: `wt::${dirBase}` }],
        }),
        listRunTasksStrict: async () => ({ ok: true, items: [] }),
        listRunGatesStrict: async () => ({ ok: true, items: [] }),
        isClaudeRoutedToZai: () => true,
        listManagedAccounts: async () => ({
          ok: true,
          byAgent: {
            claude: {
              agent: 'claude',
              activeAccountId: 'acct_1',
              accounts: [{ id: 'acct_1', label: 'Acct 1', active: true, plan: null, authMode: null }],
            },
          },
        }),
        ...(opts.modelsCatalog
          ? { listAgentModels: async () => ({ ok: true, items: opts.modelsCatalog! }) }
          : {}),
        ...(opts.showSession
          ? {
              showAgentSession: async (sid) =>
                sid === 'sess_new_i2'
                  ? {
                      ok: true,
                      session: {
                        orcaSessionId: sid,
                        agent: opts.showSession!.agent,
                        state: 'working',
                        worktreeId: opts.showSession!.worktreeId,
                        repo: 'app',
                        workspace: 'main',
                        title: null,
                        model: opts.showSession!.model,
                        effort: opts.showSession!.effort,
                      },
                    }
                  : { ok: false, error: 'not_found' },
            }
          : {}),
        sendAgentMessage: async (sid) => {
          sent.push(sid);
          return { ok: true };
        },
        launchFreshAgent: async (params) => {
          launches.push({ model: params.model, effort: params.effort });
          return {
            ok: true,
            sessionId: 'sess_new_i2',
            kind: 'launched',
            ...(opts.launchReceipt ?? {}),
          };
        },
        onGenerationActivated: (rec) => {
          activated.push(rec.newSessionId ?? '');
        },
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
          config: state.config,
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
          auditEntries: audit.list(),
          lastError: null,
          contextGuard: runtime.buildSummary(),
        }),
        nowFn: () => 1_800_000_000_000,
      });
      return { runtime, engine, sent, launches, activated, audit };
    };

    // resolveEffortSupportForModel strictness
    assert.equal(
      resolveEffortSupportForModel(
        [{ id: 'm-fixed', resolvedModel: null, label: 'Fixed', isDefault: false, efforts: [], effortsKnown: true }],
        'm-fixed',
      ),
      'unsupported_fixed',
    );
    assert.equal(
      resolveEffortSupportForModel(
        [{ id: 'm-unk', resolvedModel: null, label: 'Unknown', isDefault: false, efforts: [], effortsKnown: false }],
        'm-unk',
      ),
      'unknown',
    );

    // 2a: Missing model blocks BEFORE sending --now or fencing old coordinator
    const hNoModel = makeI2Harness({ model: null, effort: 'high' });
    const rNoModel = await hNoModel.runtime.handleRequestRotation({ projectId: dirBase, runId: 'run_i2' });
    assert.equal(rNoModel.ok, false);
    assert.equal(rNoModel.reason, 'candidate_integrity_check_failed:missing_model');
    assert.equal(hNoModel.sent.length, 0);
    assert.equal(hNoModel.launches.length, 0);
    assert.equal(hNoModel.engine.isRunRetired('run_i2'), false);

    // 2b: Missing effort with effortSupport='unknown' blocks BEFORE sending --now or fencing old coordinator
    const hNoEffort = makeI2Harness({ model: 'glm-5.4', effort: null, effortSupport: 'unknown' });
    const rNoEffort = await hNoEffort.runtime.handleRequestRotation({ projectId: dirBase, runId: 'run_i2' });
    assert.equal(rNoEffort.ok, false);
    assert.equal(rNoEffort.reason, 'candidate_integrity_check_failed:missing_effort_or_unverified');
    assert.equal(hNoEffort.sent.length, 0);
    assert.equal(hNoEffort.launches.length, 0);
    assert.equal(hNoEffort.engine.isRunRetired('run_i2'), false);

    // 2c: Missing effort with dynamic effortsKnown=true & efforts=[] (unsupported_fixed) succeeds with effort=null!
    const hFixed = makeI2Harness({
      model: 'fixed-model',
      effort: null,
      modelsCatalog: [
        { id: 'fixed-model', resolvedModel: null, label: 'Fixed Model', isDefault: false, efforts: [], effortsKnown: true },
      ],
    });
    const rFixed = await hFixed.runtime.handleRequestRotation({ projectId: dirBase, runId: 'run_i2' });
    assert.equal(rFixed.ok, true);
    assert.equal(rFixed.rotation?.phase, 'candidate_prepared');
    assert.equal(rFixed.rotation?.candidate?.effortSupport, 'unsupported_fixed');
    assert.equal(rFixed.rotation?.candidate?.effort, null);

    // 2d: Post-launch verification mismatch fails closed and does NOT commit mismatched session
    const dirMismatch = createTempDir('ug-g2-i2-mm-');
    writeTestHandoffFile(dirMismatch);
    const engineM = new GenerationRotationEngine();
    engineM.registerCoordinatorBinding({
      projectId: dirMismatch,
      worktreeId: `wt::${dirMismatch}`,
      runId: 'run_mm',
      coordinatorSessionId: 'sess_old_mm',
      coordinatorHandle: null,
      harness: 'claude',
      provider: 'zai-glm',
      accountFingerprint: 'acct_1',
      model: 'glm-5.4',
      effort: 'high',
      effortSupport: 'supported',
      surface: 'chat',
      generation: 1,
      status: 'active',
      updatedAt: 1_800_000_000_000,
    });
    let stateM: PersistedGuardState = {
      ...createDefaultPersistedState(),
      config: {
        ...createDefaultPersistedState().config,
        dryRun: false,
        contextGuard: {
          defaultMode: 'observe_only',
          softHandoffTokenBudget: 8_000,
          projectOverrides: {
            [dirMismatch]: { mode: 'active', approvedMigration: true, allowAutoRotation: true },
          },
        },
      },
    };
    const activatedM: string[] = [];
    const auditM = new AuditLogger({ nowFn: () => 1_800_000_000_000 });
    const sentM: Array<{ sessionId: string; text: string; now?: boolean }> = [];
    const launchPromptsM: string[] = [];
    const rtMismatch = createContextGuardRuntime({
      getState: () => stateM,
      setState: (n) => { stateM = n; },
      persistState: async () => {},
      getAudit: () => auditM,
      rotationEngine: engineM,
      getAllowedWorkspaceRoots: () => [dirMismatch],
      getSafetyFlagsForProject: () => ({
        manualPaused: false,
        legacyConflictActive: false,
        quotaLatched: false,
        scheduleStopped: false,
        staleSafetyActive: false,
        dryRun: false,
      }),
      listWorkersStrict: async () => ({ ok: true, items: [] }),
      listSessionsStrict: async () => ({
        ok: true,
        items: [{ orcaSessionId: 'sess_old_mm', state: 'done', worktreeId: `wt::${dirMismatch}` }],
      }),
      listRunTasksStrict: async () => ({ ok: true, items: [] }),
      listRunGatesStrict: async () => ({ ok: true, items: [] }),
      isClaudeRoutedToZai: () => true,
      listManagedAccounts: async () => ({
        ok: true,
        byAgent: {
          claude: {
            agent: 'claude',
            activeAccountId: 'acct_1',
            accounts: [{ id: 'acct_1', label: 'Acct 1', active: true, plan: null, authMode: null }],
          },
        },
      }),
      showAgentSession: async () => ({
        ok: true,
        session: {
          orcaSessionId: 'sess_new_mm',
          agent: 'claude',
          state: 'working',
          worktreeId: `wt::${dirMismatch}`,
          repo: 'app',
          workspace: 'main',
          title: null,
          model: 'wrong-default-model',
          effort: 'low',
          effortSource: 'runtime',
          provider: 'anthropic',
          accountFingerprint: 'acct_1',
        },
      }),
      sendAgentMessage: async (sid, text, options) => {
        sentM.push({ sessionId: sid, text, ...(options?.now !== undefined ? { now: options.now } : {}) });
        return { ok: true };
      },
      launchFreshAgent: async (params) => {
        launchPromptsM.push(params.prompt);
        return {
          ok: true,
          sessionId: 'sess_new_mm',
          kind: 'launched',
        };
      },
      onGenerationActivated: (r) => activatedM.push(r.newSessionId ?? ''),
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
        config: stateM.config,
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
        auditEntries: auditM.list(),
        lastError: null,
        contextGuard: rtMismatch.buildSummary(),
      }),
      nowFn: () => 1_800_000_000_000,
    });
    const rMismatch = await rtMismatch.handleRequestRotation({ projectId: dirMismatch, runId: 'run_mm' });
    assert.equal(rMismatch.ok, false);
    assert.equal(rMismatch.reason, 'post_launch_settings_mismatch');
    assert.equal(rMismatch.rotation?.phase, 'blocked');
    assert.equal(rMismatch.rotation?.postLaunchVerification?.ok, false);
    assert.equal(activatedM.length, 0);
    assert.deepEqual(launchPromptsM, ['']);
    assert.deepEqual(engineM.checkDispatchFence({ sessionId: 'sess_new_mm' }), {
      fenced: true,
      reason: 'post_launch_settings_blocked',
    });
    assert.equal(sentM.length, 1);
    assert.equal(sentM[0]?.sessionId, 'sess_new_mm');
    assert.equal(sentM[0]?.now, true);
    assert.match(sentM[0]?.text ?? '', /待機/);
    assert.equal(auditM.list().some((e) => e.reasonCodes.includes('post_launch_settings_mismatch')), true);
  });

  it('Item 3: persists enriched handoff state across restart, preserves tasks/blockers/git on failure, protects unowned archive, and defers auto-migration while busy', async () => {
    const projectDir = createTempDir('ug-g2-i3-');
    mkdirSync(join(projectDir, 'docs', 'archive'), { recursive: true });
    writeFileSync(join(projectDir, 'README.md'), '# Sample App\n\nBuild deterministic handoffs without AI.\n', 'utf8');
    writeFileSync(
      join(projectDir, 'AGENTS.md'),
      '# Rules\n\n## Prohibitions\n- Never commit secrets to git.\n',
      'utf8',
    );
    writeFileSync(
      join(projectDir, 'docs', 'DEV_STATUS.md'),
      [
        '# Status',
        '',
        '## Decisions',
        '- Keep archive owned-only — Rationale: never clobber user files.',
        '',
        '## Verification',
        '- [x] Unit tests passed for parser',
        '- [ ] E2E check remaining',
        '',
        '## Changed Files',
        '- Updated `src/worker.ts`',
        '',
      ].join('\n'),
      'utf8',
    );
    // Unowned archive file MUST NOT be overwritten
    const unownedArchive = '# User Hand-Crafted Archive\nKeep me intact.\n';
    writeFileSync(join(projectDir, 'docs', 'archive', 'completed-tasks.md'), unownedArchive, 'utf8');
    execFileSync('git', ['init', '-q'], { cwd: projectDir });

    const mem = createMemoryStorage();
    const store = new PersistentGuardStore(mem.backend);
    let state: PersistedGuardState = {
      ...createDefaultPersistedState(),
      config: {
        ...createDefaultPersistedState().config,
        dryRun: false,
        contextGuard: {
          defaultMode: 'observe_only',
          softHandoffTokenBudget: 8_000,
          projectOverrides: {
            [projectDir]: { mode: 'active', approvedMigration: true, allowAutoRotation: false },
          },
        },
      },
    };
    const engine = new GenerationRotationEngine();
    engine.registerCoordinatorBinding({
      projectId: projectDir,
      worktreeId: `wt::${projectDir}`,
      runId: 'run_p3',
      coordinatorSessionId: 'sess_p3',
      coordinatorHandle: null,
      harness: 'claude',
      provider: 'zai-glm',
      accountFingerprint: 'default',
      model: 'glm-5.4',
      effort: 'high',
      effortSupport: 'supported',
      surface: 'chat',
      generation: 1,
      status: 'active',
      updatedAt: 1_800_000_000_000,
    });

    let sessionState = 'working';
    let tasksOk = true;
    let gatesOk = true;
    let gitOk = true;
    let workersList = Array.from({ length: 7 }, (_, i) => ({
      dispatchId: `disp_p3_${i + 1}`,
      runId: 'run_p3',
      taskId: `task_p3_${i + 1}`,
      worktreeId: `wt::${projectDir}`,
      agent: 'codex',
      model: 'gpt-6-luna',
      activity: 'done',
      outcome: 'succeeded',
      liveness: 'exited',
      hostKind: 'local',
      role: 'worker',
      owned: true,
    }));
    const audit = new AuditLogger({ nowFn: () => 1_800_000_000_000 });
    const makeRt = (): ReturnType<typeof createContextGuardRuntime> => {
      const rt = createContextGuardRuntime({
        getState: () => state,
        setState: (n) => { state = n; },
        persistState: async () => {
          state = { ...state, auditEntries: audit.list() };
          await store.save(state);
        },
        getAudit: () => audit,
        rotationEngine: engine,
        getAllowedWorkspaceRoots: () => [projectDir],
        getSafetyFlagsForProject: () => ({
          manualPaused: false,
          legacyConflictActive: false,
          quotaLatched: false,
          scheduleStopped: false,
          staleSafetyActive: false,
          dryRun: false,
        }),
        getRunObjective: async () => 'Ship verified continuous handoffs',
        listWorkersStrict: async () => ({ ok: true, items: workersList }),
        listSessionsStrict: async () => ({
          ok: true,
          items: [{ orcaSessionId: 'sess_p3', state: sessionState, worktreeId: `wt::${projectDir}` }],
        }),
        listRunTasksStrict: async () =>
          tasksOk
            ? {
                ok: true,
                items: [
                  { id: 't_live', status: 'in_progress', title: 'Live task', dependsOn: [] },
                  { id: 't_next', status: 'pending', title: 'Next task', dependsOn: [] },
                ],
              }
            : { ok: false, error: 'task_list_timeout' },
        listRunGatesStrict: async () =>
          gatesOk
            ? {
                ok: true,
                items: [{ id: 'g_open', taskId: 't_live', status: 'open', title: 'Need review' }],
              }
            : { ok: false, error: 'gate_list_timeout' },
        inspectGitWorktreeState: async () =>
          gitOk
            ? {
                ok: true,
                isGitRepo: true,
                headCommit: '1234abc',
                statusPorcelain: '',
                hasConflicts: false,
                conflictPaths: [],
                summary: 'HEAD: 1234abc; clean',
              }
            : {
                ok: false,
                isGitRepo: true,
                headCommit: null,
                statusPorcelain: '',
                hasConflicts: false,
                conflictPaths: [],
                summary: 'git_status_failed',
                error: 'timeout',
              },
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
          config: state.config,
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
          auditEntries: audit.list(),
          lastError: null,
          contextGuard: rt.buildSummary(),
        }),
        nowFn: () => 1_800_000_000_000,
      });
      return rt;
    };

    const rt1 = makeRt();

    // 1. Busy session defers unattended first-time auto-migration
    await rt1.reconcileProjectHandoffs(1_800_000_000_000);
    assert.equal(state.projectMigrations?.[projectDir], undefined);

    // 2. Once idle, auto-migration & enriched handoff sync run deterministically
    const realProjectDir = realpathSync(projectDir);
    sessionState = 'done';
    await rt1.reconcileProjectHandoffs(1_800_000_001_000);
    const savedHandoff = state.projectHandoffStates?.[realProjectDir];
    assert.ok(savedHandoff);
    assert.equal(savedHandoff.goal, 'Ship verified continuous handoffs');
    assert.ok(savedHandoff.decisionsWithRationale.some((d) => d.decision.includes('Keep archive owned-only')));
    assert.ok(savedHandoff.userConstraintsAndProhibitions.some((c) => c.includes('Never commit secrets')));
    assert.ok(savedHandoff.verificationStatus.passedTests.some((t) => t.includes('Unit tests passed')));
    assert.ok(savedHandoff.verificationStatus.remainingChecks.some((t) => t.includes('E2E check remaining')));
    assert.equal(savedHandoff.inProgressItems.length, 1);
    assert.equal(savedHandoff.todoItems.length, 1);
    assert.ok(savedHandoff.dependenciesAndBlockers.some((b) => b.includes('g_open')));
    assert.equal(savedHandoff.uncommittedState, 'HEAD: 1234abc; clean');

    // Unowned archive file untouched; owned fallback archive created with marker
    assert.equal(readFileSync(join(projectDir, 'docs', 'archive', 'completed-tasks.md'), 'utf8'), unownedArchive);
    const ownedFallback = join(projectDir, 'docs', 'archive', 'usage-guard-completed-tasks.md');
    assert.equal(existsSync(ownedFallback), true);
    assert.equal(readFileSync(ownedFallback, 'utf8').startsWith(GENERATED_ARCHIVE_MARKER), true);

    // 3. Simulate restart + worker release + failing list/git calls -> all prior state preserved!
    const reloaded = await store.loadWithStatus();
    assert.equal(reloaded.healthy, true);
    state = reloaded.state;
    workersList = [];
    tasksOk = false;
    gatesOk = false;
    gitOk = false;
    const rt2 = makeRt();
    await rt2.reconcileProjectHandoffs(1_800_000_002_000);
    const afterFail = state.projectHandoffStates?.[realProjectDir];
    assert.ok(afterFail);
    assert.equal(afterFail.inProgressItems.length, 1);
    assert.equal(afterFail.todoItems.length, 1);
    assert.ok(afterFail.dependenciesAndBlockers.some((b) => b.includes('g_open')));
    assert.equal(afterFail.uncommittedState, 'HEAD: 1234abc; clean');
    assert.ok(afterFail.completedItems.some((c) => c.dispatchId === 'disp_p3_1'));
  });

  it('Item 4: handleSetConfig validates/persists/clears global & per-project semanticClassifier and buildSummary exposes availableModels & discoveredProjects', async () => {
    const projectDir = createTempDir('ug-g2-i4-');
    let state: PersistedGuardState = createDefaultPersistedState();
    const mem = createMemoryStorage();
    const store = new PersistentGuardStore(mem.backend);
    const audit = new AuditLogger({ nowFn: () => 1_800_000_000_000 });
    const engine = new GenerationRotationEngine();
    const mockModels = {
      claude: [
        { id: 'glm-5.3-flash', resolvedModel: null, label: 'GLM 5.3 Flash', isDefault: true, efforts: ['low', 'high'], effortsKnown: true },
        { id: 'fixed-mini', resolvedModel: null, label: 'Fixed Mini', isDefault: false, efforts: [], effortsKnown: true },
      ],
    };
    const mockProjects = [
      { projectKey: projectDir, displayName: 'demo-repo', workspaceName: 'main', worktreeId: `wt::${projectDir}` },
    ];
    const rt = createContextGuardRuntime({
      getState: () => state,
      setState: (n) => { state = n; },
      persistState: async () => { await store.save(state); },
      getAudit: () => audit,
      rotationEngine: engine,
      getAllowedWorkspaceRoots: () => [projectDir],
      getSafetyFlagsForProject: () => ({
        manualPaused: false,
        legacyConflictActive: false,
        quotaLatched: false,
        scheduleStopped: false,
        staleSafetyActive: false,
        dryRun: false,
      }),
      getAvailableModels: () => mockModels,
      getDiscoveredProjects: () => mockProjects,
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
        config: state.config,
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
        auditEntries: audit.list(),
        lastError: null,
        contextGuard: rt.buildSummary(),
      }),
      nowFn: () => 1_800_000_000_000,
    });

    // Global config with effort: null (unsupported model) & maxCallsPerRun: 12
    const d1 = await rt.handleSetConfig({
      semanticClassifier: {
        enabled: true,
        policy: { harness: 'claude', provider: 'zai-glm', model: 'fixed-mini', effort: null },
        maxCallsPerRun: 12,
      },
    });
    assert.equal(d1.contextGuard?.config.semanticClassifier?.enabled, true);
    assert.equal(d1.contextGuard?.config.semanticClassifier?.policy.effort, null);
    assert.equal(d1.contextGuard?.config.semanticClassifier?.maxCallsPerRun, 12);
    assert.deepEqual(d1.contextGuard?.availableModels, mockModels);
    assert.deepEqual(d1.contextGuard?.discoveredProjects, mockProjects);

    // Invalid maxCallsPerRun rejected
    await assert.rejects(() =>
      rt.handleSetConfig({
        semanticClassifier: {
          enabled: true,
          policy: { harness: 'claude', provider: 'zai-glm', model: 'glm-5.3-flash', effort: 'low' },
          maxCallsPerRun: 99,
        },
      }),
    );

    // Per-project override set & cleared via null (canonicalized realpath key)
    const realProjectDir = realpathSync(projectDir);
    const d2 = await rt.handleSetConfig({
      projectId: projectDir,
      semanticClassifier: {
        enabled: false,
        policy: { harness: 'claude', provider: 'zai-glm', model: 'glm-5.3-flash', effort: 'low' },
        maxCallsPerRun: 3,
      },
    });
    assert.equal(d2.contextGuard?.config.projectOverrides[realProjectDir]?.semanticClassifier?.enabled, false);

    const d3 = await rt.handleSetConfig({
      projectId: projectDir,
      semanticClassifier: null,
    });
    assert.equal(d3.contextGuard?.config.projectOverrides[realProjectDir]?.semanticClassifier, undefined);
    // Global default preserved intact
    assert.equal(d3.contextGuard?.config.semanticClassifier?.enabled, true);
  });

  it('Task V1: two-phase launch delivers boot prompt strictly after verification, handles admitted_only, fences missing_model, and audits delivery failure', async () => {
    // 1. admitted_only receipt passes matching effort without falsely claiming 'verified'
    const dirAdm = createTempDir('ug-v1-adm-');
    const hAdm = makeOptionBHarness({ projectDir: dirAdm });
    hAdm.setLaunchBehavior(async (params) => ({
      ok: true,
      sessionId: 'sess_adm',
      kind: 'launched',
      worktreeId: params.worktreeId,
      agent: params.agent,
      provider: 'zai-glm',
      accountFingerprint: 'default',
      model: params.model,
      effort: params.effort,
      effortSource: 'receipt_admitted',
    }));
    const rAdm = await hAdm.runtime.handleRequestRotation({ projectId: 'proj-b', runId: 'run_old' });
    assert.equal(rAdm.ok, true);
    assert.equal(rAdm.rotation?.phase, 'committed');
    assert.equal(rAdm.rotation?.postLaunchVerification?.verificationLevel, 'admitted_only');
    assert.equal(hAdm.launchCalls[0]?.prompt, '');
    assert.equal(hAdm.sentMessages.length, 1);
    assert.equal(hAdm.sentMessages[0]?.sessionId, 'sess_adm');
    assert.equal(hAdm.sentMessages[0]?.options?.now, false);
    assert.equal(
      hAdm.audit.list().some((e) => e.reasonCodes.includes('verificationLevel=admitted_only')),
      true,
    );

    // 2. Missing model in launch receipt fails closed as post_launch_settings_unverified, NEVER sends boot prompt, and fences session
    const dirMiss = createTempDir('ug-v1-miss-');
    const hMiss = makeOptionBHarness({ projectDir: dirMiss });
    hMiss.setLaunchBehavior(async (params) => ({
      ok: true,
      sessionId: 'sess_miss',
      kind: 'launched',
      worktreeId: params.worktreeId,
      agent: params.agent,
      provider: 'zai-glm',
      accountFingerprint: 'default',
      model: null,
      effort: params.effort,
      effortSource: 'runtime',
    }));
    const rMiss = await hMiss.runtime.handleRequestRotation({ projectId: 'proj-b', runId: 'run_old' });
    assert.equal(rMiss.ok, false);
    assert.equal(rMiss.reason, 'post_launch_settings_unverified');
    assert.equal(rMiss.rotation?.phase, 'blocked');
    assert.notEqual(rMiss.rotation?.launchState, 'verified');
    assert.ok(rMiss.rotation?.postLaunchVerification?.missingRequiredFields.includes('missing_model'));
    assert.equal(hMiss.launchCalls[0]?.prompt, '');
    assert.equal(hMiss.sentMessages.length, 0);
    assert.deepEqual(hMiss.rotationEngine.checkDispatchFence({ sessionId: 'sess_miss' }), {
      fenced: true,
      reason: 'post_launch_settings_blocked',
    });
    assert.equal(collectFencedOrRetiredSessionIds(hMiss.rotationEngine).has('sess_miss'), true);
    const guard = new HookGuard({
      dryRun: false,
      transactions: new ControlTransactionRegistry(),
      getPolicyForTerminal: () => null,
      getPolicyForLaunch: () => null,
      getRotationFence: (target) => hMiss.rotationEngine.checkDispatchFence(target),
    });
    assert.equal(
      guard.onAgentToolBefore({ workspaceId: `wt::${dirMiss}`, sessionId: 'sess_miss', agent: 'claude' }).action,
      'deny',
    );

    // 3. Boot prompt delivery failure is explicitly audited as boot_prompt_delivery_failed
    const dirFail = createTempDir('ug-v1-bootfail-');
    const hFail = makeOptionBHarness({ projectDir: dirFail });
    hFail.setSendBehavior(async () => ({ ok: false, error: 'send_rejected' }));
    const rFail = await hFail.runtime.handleRequestRotation({ projectId: 'proj-b', runId: 'run_old' });
    assert.equal(rFail.ok, true);
    assert.equal(rFail.rotation?.phase, 'committed');
    assert.equal(
      hFail.audit.list().some((e) => e.reasonCodes.includes('boot_prompt_delivery_failed')),
      true,
    );
  });
});

describe('Task R1: Telemetry-verified rotation & safe rollback continuity', () => {
  const createR1Harness = (opts: {
    projectDir: string;
    claudeProjectsDir?: string;
    showState: 'idle' | 'working' | '' | 'done';
    showModel?: string | null;
    showEffort?: string | null;
    showEffortSource?: 'runtime' | 'receipt_admitted' | 'none';
    showProvider?: string | null;
    showAccount?: string | null;
    launchOutcome?: (params: {
      agent: string;
      worktreeId: string;
      model: string | null;
      effort: string | null;
      prompt: string;
    }) => Promise<{
      ok: boolean;
      sessionId: string | null;
      kind: string | null;
      uncertain?: boolean;
      error?: string;
      model?: string | null;
      effort?: string | null;
      effortSource?: 'runtime' | 'receipt_admitted' | 'none';
      worktreeId?: string | null;
      agent?: string | null;
      provider?: string | null;
      accountFingerprint?: string | null;
    }>;
  }) => {
    const handoff = writeTestHandoffFile(opts.projectDir, 'docs/HANDOFF.md');
    const mem = new Map<string, unknown>();
    const store = new PersistentGuardStore({
      get: async (k) => mem.get(k),
      set: async (k, v) => { mem.set(k, v); },
    });
    const audit = new AuditLogger();
    const rotationEngine = new GenerationRotationEngine();
    const wt = `wt::${opts.projectDir}`;
    rotationEngine.registerCoordinatorBinding({
      projectId: 'proj-r1',
      worktreeId: wt,
      runId: 'run_old',
      coordinatorSessionId: 'sess_old',
      coordinatorHandle: null,
      harness: 'claude',
      provider: 'zai-glm',
      accountFingerprint: 'default',
      model: 'glm-5.3-flash',
      effort: 'high',
      effortSupport: 'supported',
      surface: 'chat',
      generation: 1,
      status: 'active',
      updatedAt: 1_800_000_000_000,
    });
    let state: PersistedGuardState = {
      ...createDefaultPersistedState(),
      config: {
        ...createDefaultPersistedState().config,
        dryRun: false,
        autoResume: true,
        contextGuard: {
          defaultMode: 'observe_only',
          softHandoffTokenBudget: 8_000,
          projectOverrides: {
            [opts.projectDir]: {
              mode: 'active',
              allowAutoRotation: true,
              approvedMigration: false,
            },
          },
        },
      },
      coordinatorGenerations: rotationEngine.exportState().coordinatorGenerations,
      activeRotations: {},
      retiredRunIds: [],
      retiredSessionIds: [],
    };
    let clock = 1_800_000_000_000;
    let sessionList: { ok: true; items: Array<{ orcaSessionId: string; state: string | null }> } = {
      ok: true,
      items: [{ orcaSessionId: 'sess_old', state: 'working' }],
    };
    const sentMessages: Array<{ sessionId: string; text: string; now?: boolean }> = [];
    const launchPrompts: string[] = [];
    const activated: string[] = [];

    const runtime = createContextGuardRuntime({
      getState: () => state,
      setState: (next) => { state = next; },
      persistState: async () => { await store.save(state); },
      getAudit: () => audit,
      rotationEngine,
      getAllowedWorkspaceRoots: () => [opts.projectDir],
      getSafetyFlagsForProject: () => ({
        manualPaused: false,
        legacyConflictActive: false,
        quotaLatched: false,
        scheduleStopped: false,
        staleSafetyActive: false,
        dryRun: false,
      }),
      isClaudeRoutedToZai: () => true,
      verifyRotationCheckpoint: async () => ({
        ok: true,
        handoffPath: handoff.absPath,
        handoffHash: handoff.sha256,
        uncommittedStateVerified: true,
        hasUncommittedConflicts: false,
        reason: 'verified',
      }),
      ...(opts.claudeProjectsDir ? { claudeProjectsDir: opts.claudeProjectsDir } : {}),
      listWorkersStrict: async () => ({ ok: true, items: [] }),
      listSessionsStrict: async () => sessionList,
      listRunTasksStrict: async () => ({ ok: true, items: [] }),
      listRunGatesStrict: async () => ({ ok: true, items: [] }),
      showAgentSession: async (sessionId) => ({
        ok: true,
        session: {
          orcaSessionId: sessionId,
          agent: 'claude',
          state: opts.showState,
          worktreeId: wt,
          repo: 'repo',
          workspace: 'main',
          title: null,
          model: opts.showModel ?? null,
          effort: opts.showEffort ?? null,
          ...(opts.showEffortSource ? { effortSource: opts.showEffortSource } : {}),
          provider: opts.showProvider ?? null,
          accountFingerprint: opts.showAccount ?? null,
        },
      }),
      createRun: async () => ({ ok: true, runId: 'run_new' }),
      launchFreshAgent: async (params) => {
        launchPrompts.push(params.prompt);
        if (opts.launchOutcome) return opts.launchOutcome(params);
        return {
          ok: true,
          sessionId: 'sess_new',
          kind: 'launched',
          worktreeId: params.worktreeId,
          agent: params.agent,
        };
      },
      sendAgentMessage: async (sessionId, text, options) => {
        sentMessages.push({
          sessionId,
          text,
          ...(options?.now !== undefined ? { now: options.now } : {}),
        });
        return { ok: true };
      },
      onGenerationActivated: (rec) => activated.push(`${rec.newRunId}:${rec.newSessionId}`),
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
        config: state.config,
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
        auditEntries: audit.list(),
        lastError: null,
        contextGuard: runtime.buildSummary(),
      }),
      nowFn: () => {
        clock += 100;
        return clock;
      },
    });

    return {
      runtime,
      rotationEngine,
      audit,
      sentMessages,
      launchPrompts,
      activated,
      setOldSessionState: (st: string) => {
        sessionList = { ok: true, items: [{ orcaSessionId: 'sess_old', state: st }] };
      },
    };
  };

  it('safely rolls back on unverified post-launch settings when new session is dormant, keeps new fenced, and continues old coordinator', async () => {
    const dir = createTempDir('ug-r1-rb-idle-');
    const h = createR1Harness({ projectDir: dir, showState: '' });

    // Tick 1: old coordinator is working -> sends --now retirement stop.
    const r1 = await h.runtime.handleRequestRotation({ projectId: 'proj-r1', runId: 'run_old' });
    assert.equal(r1.reason, 'retirement_stop_sent_awaiting_verification');
    assert.equal(h.sentMessages.length, 1);
    assert.equal(h.sentMessages[0]?.sessionId, 'sess_old');
    assert.equal(h.sentMessages[0]?.now, true);

    // Tick 2: old coordinator stopped -> launches dormant new session without model/effort ->
    // post-launch fails closed, new session stays fenced, rotation rolls back, old receives continue prompt!
    h.setOldSessionState('done');
    await h.runtime.reconcileRotations(1_800_000_060_000);
    const rotations = h.rotationEngine.listRotations();
    assert.equal(rotations.length, 1);
    const rec = rotations[0]!;
    assert.equal(rec.phase, 'rolled_back');
    assert.equal(rec.holdBothGenerations, false);
    assert.equal(rec.oldGenerationFenced, false);
    assert.equal(h.rotationEngine.getCoordinatorBinding('proj-r1', 'run_old')?.status, 'active');
    assert.equal(h.rotationEngine.checkDispatchFence({ runId: 'run_old' }), null);
    assert.equal(h.rotationEngine.checkDispatchFence({ sessionId: 'sess_old' }), null);
    assert.deepEqual(h.rotationEngine.checkDispatchFence({ sessionId: 'sess_new' }), {
      fenced: true,
      reason: 'post_launch_settings_blocked',
    });
    assert.equal(collectFencedOrRetiredSessionIds(h.rotationEngine).has('sess_new'), true);
    assert.equal(collectFencedOrRetiredSessionIds(h.rotationEngine).has('sess_old'), false);
    assert.deepEqual(h.launchPrompts, ['']);
    assert.equal(h.activated.length, 0);
    assert.equal(h.sentMessages.length, 2);
    assert.equal(h.sentMessages[1]?.sessionId, 'sess_old');
    assert.equal(h.sentMessages[1]?.now, false);
    assert.equal(h.sentMessages[1]?.text, COORDINATOR_ROLLBACK_CONTINUE_PROMPT);
    assert.equal(
      h.audit.list().some((e) => e.reasonCodes.includes('rotation_rolled_back_to_old_coordinator')),
      true,
    );
  });

  it('refuses rollback and holds both generations fail-closed when new session is working or launch is uncertain', async () => {
    const dirW = createTempDir('ug-r1-rb-work-');
    const hW = createR1Harness({ projectDir: dirW, showState: 'working' });
    hW.setOldSessionState('done');
    const rW = await hW.runtime.handleRequestRotation({ projectId: 'proj-r1', runId: 'run_old' });
    assert.equal(rW.ok, false);
    assert.equal(rW.rotation?.phase, 'blocked');
    assert.equal(rW.rotation?.holdBothGenerations, true);
    assert.equal(hW.rotationEngine.getCoordinatorBinding('proj-r1', 'run_old')?.status, 'fenced');
    assert.equal(hW.sentMessages.length, 1);
    assert.equal(hW.sentMessages[0]?.sessionId, 'sess_new');
    assert.equal(hW.sentMessages[0]?.now, true);

    const dirU = createTempDir('ug-r1-rb-unc-');
    const hU = createR1Harness({
      projectDir: dirU,
      showState: 'idle',
      launchOutcome: async () => ({
        ok: false,
        sessionId: null,
        kind: null,
        uncertain: true,
        error: 'timeout',
      }),
    });
    hU.setOldSessionState('done');
    const rU = await hU.runtime.handleRequestRotation({ projectId: 'proj-r1', runId: 'run_old' });
    assert.equal(rU.ok, false);
    assert.equal(rU.rotation?.phase, 'blocked');
    assert.equal(rU.rotation?.holdBothGenerations, true);
    assert.equal(rU.rotation?.launchOutcomeUncertain, true);
    assert.equal(hU.sentMessages.length, 0);
  });

  it('rolls back cleanly on definitive launch failure after retirement stop and sends continue prompt', async () => {
    const dirF = createTempDir('ug-r1-rb-fail-');
    const hF = createR1Harness({
      projectDir: dirF,
      showState: 'idle',
      launchOutcome: async () => ({
        ok: false,
        sessionId: null,
        kind: null,
        uncertain: false,
        error: 'spawn_failed',
      }),
    });
    const r1 = await hF.runtime.handleRequestRotation({ projectId: 'proj-r1', runId: 'run_old' });
    assert.equal(r1.reason, 'retirement_stop_sent_awaiting_verification');
    hF.setOldSessionState('done');
    await hF.runtime.reconcileRotations(1_800_000_060_000);
    const rec = hF.rotationEngine.listRotations()[0]!;
    assert.equal(rec.phase, 'rolled_back');
    assert.equal(rec.holdBothGenerations, false);
    assert.equal(hF.rotationEngine.getCoordinatorBinding('proj-r1', 'run_old')?.status, 'active');
    assert.equal(hF.sentMessages.length, 2);
    assert.equal(hF.sentMessages[1]?.sessionId, 'sess_old');
    assert.equal(hF.sentMessages[1]?.text, COORDINATOR_ROLLBACK_CONTINUE_PROMPT);
  });

  it('completes full auto-rotation with verificationLevel=verified when targeted Claude telemetry confirms model & effort', async () => {
    const dir = createTempDir('ug-r1-e2e-');
    const claudeProjectsDir = join(dir, '.claude-projects');
    const encoded = dir.replace(/[^a-zA-Z0-9]/g, '-');
    const sessionDir = join(claudeProjectsDir, encoded);
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(
      join(sessionDir, 'sess_new.jsonl'),
      [
        JSON.stringify({
          type: 'api-request-route',
          sessionId: 'sess_new',
          cwd: dir,
          provider: 'customEndpoint',
        }),
        JSON.stringify({
          type: 'assistant',
          sessionId: 'sess_new',
          cwd: dir,
          effort: 'high',
          message: { id: 'msg_1', model: 'glm-5.3-flash', usage: { input_tokens: 200 } },
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    const h = createR1Harness({
      projectDir: dir,
      claudeProjectsDir,
      showState: 'idle',
      showModel: null,
      showEffort: null,
      showProvider: 'zai-glm',
      showAccount: 'default',
    });
    h.setOldSessionState('done');
    const res = await h.runtime.handleRequestRotation({ projectId: 'proj-r1', runId: 'run_old' });
    assert.equal(res.ok, true);
    assert.equal(res.rotation?.phase, 'committed');
    assert.equal(res.rotation?.postLaunchVerification?.ok, true);
    assert.equal(res.rotation?.postLaunchVerification?.verificationLevel, 'admitted_only');
    assert.equal(h.rotationEngine.isRunRetired('run_old'), true);
    assert.equal(h.rotationEngine.isSessionRetired('sess_old'), true);
    assert.deepEqual(h.launchPrompts, ['']);
    assert.equal(h.sentMessages.length, 1);
    assert.equal(h.sentMessages[0]?.sessionId, 'sess_new');
    assert.equal(h.sentMessages[0]?.now, false);
    assert.match(h.sentMessages[0]?.text ?? '', /run_new/);
  });

  it('Task B1: runs 1-shot bootstrap verification for dormant Claude+Z.ai launch, fences during turn, verifies real telemetry, then delivers formal boot prompt', async () => {
    const dir = createTempDir('ug-b1-e2e-');
    const claudeProjectsDir = join(dir, '.claude-projects');
    const encoded = dir.replace(/[^a-zA-Z0-9]/g, '-');
    const sessionDir = join(claudeProjectsDir, encoded);
    mkdirSync(sessionDir, { recursive: true });
    const handoff = writeTestHandoffFile(dir, 'docs/HANDOFF.md');
    const mem = new Map<string, unknown>();
    const store = new PersistentGuardStore({
      get: async (k) => mem.get(k),
      set: async (k, v) => { mem.set(k, v); },
    });
    const audit = new AuditLogger();
    const rotationEngine = new GenerationRotationEngine();
    const wt = `wt::${dir}`;
    rotationEngine.registerCoordinatorBinding({
      projectId: 'proj-b1',
      worktreeId: wt,
      runId: 'run_old',
      coordinatorSessionId: 'sess_old',
      coordinatorHandle: null,
      harness: 'claude',
      provider: 'zai-glm',
      accountFingerprint: 'default',
      model: 'glm-5.3-flash',
      effort: 'high',
      effortSupport: 'supported',
      surface: 'chat',
      generation: 1,
      status: 'active',
      updatedAt: 1_800_000_000_000,
    });
    let state: PersistedGuardState = {
      ...createDefaultPersistedState(),
      config: {
        ...createDefaultPersistedState().config,
        dryRun: false,
        autoResume: true,
        contextGuard: {
          defaultMode: 'observe_only',
          softHandoffTokenBudget: 8_000,
          projectOverrides: {
            [dir]: { mode: 'active', allowAutoRotation: true, approvedMigration: false },
          },
        },
      },
      coordinatorGenerations: rotationEngine.exportState().coordinatorGenerations,
      activeRotations: {},
      retiredRunIds: [],
      retiredSessionIds: [],
    };
    const events: string[] = [];
    const sentMessages: Array<{ sessionId: string; text: string; now?: boolean }> = [];
    let fenceDuringWait: { readonly fenced: boolean; readonly reason: string } | null = null;
    let clock = 1_800_000_000_000;
    const txRegistry = new ControlTransactionRegistry();
    const hookGuard = new HookGuard({
      dryRun: false,
      transactions: txRegistry,
      getPolicyForTerminal: () => null,
      getPolicyForLaunch: () => null,
      getRotationFence: (target) => rotationEngine.checkDispatchFence(target),
    });
    let hookDecisionDuringBootstrap: string | null = null;
    let promptExemptionAllowed: string | null = null;
    let showCalls = 0;
    const runtime = createContextGuardRuntime({
      getState: () => state,
      setState: (next) => { state = next; },
      persistState: async () => { await store.save(state); },
      getAudit: () => audit,
      rotationEngine,
      getAllowedWorkspaceRoots: () => [dir],
      getSafetyFlagsForProject: () => ({
        manualPaused: false,
        legacyConflictActive: false,
        quotaLatched: false,
        scheduleStopped: false,
        staleSafetyActive: false,
        dryRun: false,
      }),
      isClaudeRoutedToZai: () => true,
      verifyRotationCheckpoint: async () => ({
        ok: true,
        handoffPath: handoff.absPath,
        handoffHash: handoff.sha256,
        uncommittedStateVerified: true,
        hasUncommittedConflicts: false,
        reason: 'verified',
      }),
      claudeProjectsDir,
      allowUnblockedBootstrapVerification: true,
      listWorkersStrict: async () => ({ ok: true, items: [] }),
      listSessionsStrict: async () => ({
        ok: true,
        items: [{ orcaSessionId: 'sess_old', state: 'done' }],
      }),
      listRunTasksStrict: async () => ({ ok: true, items: [] }),
      listRunGatesStrict: async () => ({ ok: true, items: [] }),
      showAgentSession: async (sessionId) => {
        showCalls += 1;
        // Simulate real Orca 1.4.321: dormant pre-bootstrap chat has places: [] (agent=null, state=null, worktreeId=null),
        // then post-bootstrap show populates agent, state, and worktreeId.
        if (showCalls === 1) {
          return {
            ok: true,
            session: {
              orcaSessionId: sessionId,
              agent: null,
              state: null,
              worktreeId: null,
              repo: null,
              workspace: null,
              title: null,
              model: null,
              effort: null,
              provider: null,
              accountFingerprint: null,
            },
          };
        }
        return {
          ok: true,
          session: {
            orcaSessionId: sessionId,
            agent: 'claude',
            state: 'done',
            worktreeId: wt,
            repo: 'repo',
            workspace: 'main',
            title: null,
            model: null,
            effort: null,
            provider: 'zai-glm',
            providerSource: 'runtime',
            accountFingerprint: 'default',
            accountSource: 'runtime',
          },
        };
      },
      getLatestUsageSnapshots: () => [
        {
          provider: 'zai-glm',
          accountFingerprint: 'default',
          status: 'ok',
          readAt: 1_800_000_000_000,
          sourceUpdatedAt: 1_800_000_000_000,
          serverTimestampAvailable: true,
          source: 'test',
          windows: [],
        },
      ],
      createRun: async () => ({ ok: true, runId: 'run_new' }),
      registerControlTransaction: (input) => {
        const txId = txRegistry.register(input);
        return () => txRegistry.release(txId);
      },
      launchFreshAgent: async (params) => {
        events.push(`launch:${params.prompt === '' ? 'dormant' : 'with_prompt'}`);
        return {
          ok: true,
          sessionId: 'sess_new',
          kind: 'launched',
          worktreeId: params.worktreeId,
        };
      },
      sendAgentMessage: async (sessionId, text, options) => {
        sentMessages.push({ sessionId, text, ...(options?.now !== undefined ? { now: options.now } : {}) });
        if (text.includes('UG-VERIFY-')) {
          events.push('bootstrap_send');
          // Exact payload exemption allows bootstrap prompt; unrelated tool call is denied!
          const promptCheck = hookGuard.onAgentPromptBefore({ terminalId: sessionId, prompt: text });
          promptExemptionAllowed = promptCheck.action;
          const toolCheck = hookGuard.onAgentToolBefore({
            terminalId: sessionId,
            sessionId,
            workspaceId: wt,
            agent: 'claude',
          });
          hookDecisionDuringBootstrap = toolCheck.action;
          // Simulate provider writing brand new JSONL containing the exact nonce + real model/effort.
          const nonceMatch = text.match(/UG-VERIFY-[A-Za-z0-9_-]+/);
          const nonce = nonceMatch?.[0] ?? 'UG-VERIFY-missing';
          writeFileSync(
            join(sessionDir, 'provider-boot.jsonl'),
            [
              JSON.stringify({ type: 'user', sessionId: 'prov_new', cwd: dir, message: { content: nonce } }),
              JSON.stringify({ type: 'api-request-route', sessionId: 'prov_new', cwd: dir, provider: 'customEndpoint' }),
              JSON.stringify({
                type: 'assistant',
                sessionId: 'prov_new',
                cwd: dir,
                effort: 'high',
                message: { id: 'm_boot', model: 'glm-5.3-flash', content: [{ type: 'text', text: 'OK' }], usage: { input_tokens: 40 } },
              }),
            ].join('\n') + '\n',
            'utf8',
          );
          return { ok: true, requestId: 'req_boot_1' };
        }
        events.push('formal_boot_send');
        return { ok: true, requestId: 'req_formal_1' };
      },
      waitAgentTurn: async (requestId, timeoutSeconds) => {
        events.push(`wait:${requestId}:${timeoutSeconds}`);
        fenceDuringWait = rotationEngine.checkDispatchFence({ sessionId: 'sess_new' });
        return { ok: true, status: 'done', outcome: 'success' };
      },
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
        config: state.config,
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
        auditEntries: audit.list(),
        lastError: null,
        contextGuard: runtime.buildSummary(),
      }),
      nowFn: () => {
        clock += 100;
        return clock;
      },
    });

    const res = await runtime.handleRequestRotation({ projectId: 'proj-b1', runId: 'run_old' });
    assert.equal(res.ok, true);
    assert.equal(res.rotation?.phase, 'committed');
    assert.equal(res.rotation?.postLaunchVerification?.ok, true);
    assert.equal(res.rotation?.postLaunchVerification?.verificationLevel, 'verified');
    assert.deepEqual(events, [
      'launch:dormant',
      'bootstrap_send',
      'wait:req_boot_1:30',
      'formal_boot_send',
    ]);
    assert.equal(promptExemptionAllowed, 'allow');
    assert.equal(hookDecisionDuringBootstrap, 'deny');
    assert.deepEqual(fenceDuringWait, { fenced: true, reason: 'bootstrap_verification_fenced' });
    assert.equal(sentMessages.length, 2);
    assert.equal(sentMessages[0]?.text, buildVerificationBootstrapPrompt(`UG-VERIFY-${res.rotation!.rotationId.slice(-8)}`));
    assert.match(sentMessages[1]?.text ?? '', /run_new/);
    assert.equal(rotationEngine.isRunRetired('run_old'), true);
    assert.equal(rotationEngine.isSessionRetired('sess_old'), true);
  });

  it('Task B2: verifies Antigravity transcript.jsonl bootstrap rotation and enforces fail-closed pre-block safety gate by default', async () => {
    assert.equal(hasVerifiedBootstrapPreBlock('chat', 'claude'), false);
    assert.equal(hasVerifiedBootstrapPreBlock('chat', 'codex'), false);
    assert.equal(hasVerifiedBootstrapPreBlock('chat', 'antigravity'), false);
    assert.equal(hasVerifiedBootstrapPreBlock('terminal', 'codex'), false);
    assert.equal(hasVerifiedBootstrapPreBlock('terminal', 'antigravity'), false);
    assert.equal(hasVerifiedBootstrapPreBlock('terminal', 'claude'), true);
    assert.equal(hasVerifiedBootstrapPreBlock('terminal', 'Claude'), true);

    const runAntigravityCase = async (allowUnblocked: boolean) => {
      const dir = createTempDir(`ug-b2-agy-${allowUnblocked ? 'allow' : 'gate'}-`);
      const orcaSessionsDir = join(dir, 'agy-sessions');
      mkdirSync(orcaSessionsDir, { recursive: true });
      const handoff = writeTestHandoffFile(dir, 'docs/HANDOFF.md');
      const mem = new Map<string, unknown>();
      const store = new PersistentGuardStore({
        get: async (k) => mem.get(k),
        set: async (k, v) => { mem.set(k, v); },
      });
      const audit = new AuditLogger();
      const rotationEngine = new GenerationRotationEngine();
      const wt = `wt::${dir}`;
      rotationEngine.registerCoordinatorBinding({
        projectId: 'proj-b2',
        worktreeId: wt,
        runId: 'run_old',
        coordinatorSessionId: 'sess_old',
        coordinatorHandle: null,
        harness: 'antigravity',
        provider: 'antigravity',
        accountFingerprint: 'default',
        model: 'gemini-helium',
        effort: 'medium',
        effortSupport: 'supported',
        surface: 'chat',
        generation: 1,
        status: 'active',
        updatedAt: 1_800_000_000_000,
      });
      let state: PersistedGuardState = {
        ...createDefaultPersistedState(),
        config: {
          ...createDefaultPersistedState().config,
          dryRun: false,
          autoResume: true,
          contextGuard: {
            defaultMode: 'observe_only',
            softHandoffTokenBudget: 8_000,
            projectOverrides: {
              [dir]: { mode: 'active', allowAutoRotation: true, approvedMigration: false },
            },
          },
        },
        coordinatorGenerations: rotationEngine.exportState().coordinatorGenerations,
        activeRotations: {},
        retiredRunIds: [],
        retiredSessionIds: [],
      };
      const sentMessages: Array<{ sessionId: string; text: string }> = [];
      let clock = 1_800_000_000_000;
      let showCalls = 0;

      const runtime = createContextGuardRuntime({
        getState: () => state,
        setState: (next) => { state = next; },
        persistState: async () => { await store.save(state); },
        getAudit: () => audit,
        rotationEngine,
        getAllowedWorkspaceRoots: () => [dir],
        getSafetyFlagsForProject: () => ({
          manualPaused: false,
          legacyConflictActive: false,
          quotaLatched: false,
          scheduleStopped: false,
          staleSafetyActive: false,
          dryRun: false,
        }),
        verifyRotationCheckpoint: async () => ({
          ok: true,
          handoffPath: handoff.absPath,
          handoffHash: handoff.sha256,
          uncommittedStateVerified: true,
          hasUncommittedConflicts: false,
          reason: 'verified',
        }),
        antigravityOrcaSessionsDir: orcaSessionsDir,
        ...(allowUnblocked ? { allowUnblockedBootstrapVerification: true } : {}),
        listWorkersStrict: async () => ({ ok: true, items: [] }),
        listSessionsStrict: async () => ({
          ok: true,
          items: [{ orcaSessionId: 'sess_old', state: 'done' }],
        }),
        listRunTasksStrict: async () => ({ ok: true, items: [] }),
        listRunGatesStrict: async () => ({ ok: true, items: [] }),
        showAgentSession: async (sessionId) => {
          showCalls += 1;
          if (showCalls === 1) {
            return {
              ok: true,
              session: {
                orcaSessionId: sessionId,
                agent: 'antigravity',
                state: 'idle',
                worktreeId: wt,
                repo: 'repo',
                workspace: 'main',
                title: null,
                model: null,
                effort: null,
                provider: 'antigravity',
                providerSource: 'runtime',
                accountFingerprint: 'default',
                accountSource: 'runtime',
              },
            };
          }
          return {
            ok: true,
            session: {
              orcaSessionId: sessionId,
              agent: 'antigravity',
              state: 'done',
              worktreeId: wt,
              repo: 'repo',
              workspace: 'main',
              title: null,
              model: null,
              effort: null,
              provider: 'antigravity',
              providerSource: 'runtime',
              accountFingerprint: 'default',
              accountSource: 'runtime',
            },
          };
        },
        getLatestUsageSnapshots: () => [
          {
            provider: 'antigravity',
            accountFingerprint: 'default',
            status: 'ok',
            readAt: 1_800_000_000_000,
            sourceUpdatedAt: 1_800_000_000_000,
            serverTimestampAvailable: true,
            source: 'test',
            windows: [],
          },
        ],
        createRun: async () => ({ ok: true, runId: 'run_new' }),
        launchFreshAgent: async (params) => ({
          ok: true,
          sessionId: 'sess_agy_new',
          kind: 'launched',
          worktreeId: params.worktreeId,
          agent: 'antigravity',
        }),
        sendAgentMessage: async (sessionId, text) => {
          sentMessages.push({ sessionId, text });
          if (text.includes('UG-VERIFY-')) {
            const nonce = text.match(/UG-VERIFY-[A-Za-z0-9_-]+/)?.[0] ?? 'UG-VERIFY-missing';
            const transcriptPath = join(
              orcaSessionsDir,
              'sess-new-dir',
              'brain',
              'conv-agy-new',
              '.system_generated',
              'logs',
              'transcript.jsonl',
            );
            mkdirSync(join(transcriptPath, '..'), { recursive: true });
            writeFileSync(
              transcriptPath,
              [
                JSON.stringify({ type: 'USER_INPUT', content: `<USER_REQUEST>\n${nonce}\n</USER_REQUEST>` }),
                JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-helium-medium', input_tokens: 1200, output_tokens: 12, content: 'OK' }),
              ].join('\n') + '\n',
              'utf8',
            );
            return { ok: true, requestId: 'req_agy_boot' };
          }
          return { ok: true, requestId: 'req_agy_formal' };
        },
        waitAgentTurn: async () => ({ ok: true, status: 'done', outcome: 'success' }),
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
          config: state.config,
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
          auditEntries: audit.list(),
          lastError: null,
          contextGuard: runtime.buildSummary(),
        }),
        nowFn: () => {
          clock += 100;
          return clock;
        },
      });

      const res = await runtime.handleRequestRotation({ projectId: 'proj-b2', runId: 'run_old' });
      return { res, sentMessages, auditEntries: audit.list(), rotationEngine };
    };

    // 1. Test-mode with allowUnblockedBootstrapVerification: true reaches committed + verified
    const allowed = await runAntigravityCase(true);
    assert.equal(allowed.res.ok, true);
    assert.equal(allowed.res.rotation?.phase, 'committed');
    assert.equal(allowed.res.rotation?.postLaunchVerification?.ok, true);
    assert.equal(allowed.res.rotation?.postLaunchVerification?.verificationLevel, 'verified');
    assert.equal(allowed.sentMessages.length, 2);

    // 2. Default production mode (omitted allowUnblockedBootstrapVerification) fails closed with 0 sent messages
    const gated = await runAntigravityCase(false);
    assert.equal(gated.res.ok, false);
    assert.equal(gated.res.rotation?.phase, 'rolled_back');
    assert.equal(gated.res.rotation?.postLaunchVerification?.ok, false);
    assert.deepEqual(gated.res.rotation?.postLaunchVerification?.missingRequiredFields, [
      'bootstrap_preblock_unavailable',
    ]);
    assert.equal(gated.res.rotation?.postLaunchVerification?.verificationLevel, 'unverified');
    assert.deepEqual(gated.res.rotation?.postLaunchVerification?.checkedFields, ['bootstrap_safety']);
    assert.equal(gated.sentMessages.length, 0);
    assert.equal(gated.rotationEngine.getCoordinatorBinding('proj-b2', 'run_old')?.status, 'active');
    assert.equal(
      gated.auditEntries.some((e) => e.reasonCodes.includes('bootstrap_preblock_unavailable')),
      true,
    );
  });

  it('Task B1: fails closed with bootstrap_unexpected_activity on tool_use or git status change, fences newSessionId, and rolls back safely', async () => {
    const runGuardCase = async (mode: 'tool_use' | 'git_changed') => {
      const dir = createTempDir(`ug-b1-guard-${mode}-`);
      const claudeProjectsDir = join(dir, '.claude-projects');
      const encoded = dir.replace(/[^a-zA-Z0-9]/g, '-');
      const sessionDir = join(claudeProjectsDir, encoded);
      mkdirSync(sessionDir, { recursive: true });
      const handoff = writeTestHandoffFile(dir, 'docs/HANDOFF.md');
      const mem = new Map<string, unknown>();
      const store = new PersistentGuardStore({
        get: async (k) => mem.get(k),
        set: async (k, v) => { mem.set(k, v); },
      });
      const audit = new AuditLogger();
      const rotationEngine = new GenerationRotationEngine();
      const wt = `wt::${dir}`;
      rotationEngine.registerCoordinatorBinding({
        projectId: 'proj-b1',
        worktreeId: wt,
        runId: 'run_old',
        coordinatorSessionId: 'sess_old',
        coordinatorHandle: null,
        harness: 'claude',
        provider: 'zai-glm',
        accountFingerprint: 'default',
        model: 'glm-5.3-flash',
        effort: 'high',
        effortSupport: 'supported',
        surface: 'chat',
        generation: 1,
        status: 'active',
        updatedAt: 1_800_000_000_000,
      });
      let state: PersistedGuardState = {
        ...createDefaultPersistedState(),
        config: {
          ...createDefaultPersistedState().config,
          dryRun: false,
          autoResume: true,
          contextGuard: {
            defaultMode: 'observe_only',
            softHandoffTokenBudget: 8_000,
            projectOverrides: {
              [dir]: { mode: 'active', allowAutoRotation: true, approvedMigration: false },
            },
          },
        },
        coordinatorGenerations: rotationEngine.exportState().coordinatorGenerations,
        activeRotations: {},
        retiredRunIds: [],
        retiredSessionIds: [],
      };
      let gitCheckCount = 0;
      const sentMessages: Array<{ sessionId: string; text: string }> = [];
      let clock = 1_800_000_000_000;

      const runtime = createContextGuardRuntime({
        getState: () => state,
        setState: (next) => { state = next; },
        persistState: async () => { await store.save(state); },
        getAudit: () => audit,
        rotationEngine,
        getAllowedWorkspaceRoots: () => [dir],
        getSafetyFlagsForProject: () => ({
          manualPaused: false,
          legacyConflictActive: false,
          quotaLatched: false,
          scheduleStopped: false,
          staleSafetyActive: false,
          dryRun: false,
        }),
        isClaudeRoutedToZai: () => true,
        inspectGitWorktreeState: async () => {
          gitCheckCount += 1;
          return {
            ok: true,
            isGitRepo: true,
            headCommit: 'abc123',
            statusPorcelain: mode === 'git_changed' && gitCheckCount >= 2 ? 'M dirty.ts\n' : '',
            hasConflicts: false,
            conflictPaths: [],
            summary: 'ok',
          };
        },
        verifyRotationCheckpoint: async () => ({
          ok: true,
          handoffPath: handoff.absPath,
          handoffHash: handoff.sha256,
          uncommittedStateVerified: true,
          hasUncommittedConflicts: false,
          reason: 'verified',
        }),
        claudeProjectsDir,
        allowUnblockedBootstrapVerification: true,
        listWorkersStrict: async () => ({ ok: true, items: [] }),
        listSessionsStrict: async () => ({
          ok: true,
          items: [{ orcaSessionId: 'sess_old', state: 'done' }],
        }),
        listRunTasksStrict: async () => ({ ok: true, items: [] }),
        listRunGatesStrict: async () => ({ ok: true, items: [] }),
        showAgentSession: async (sessionId) => ({
          ok: true,
          session: {
            orcaSessionId: sessionId,
            agent: 'claude',
            state: 'idle',
            worktreeId: wt,
            repo: 'repo',
            workspace: 'main',
            title: null,
            model: null,
            effort: null,
            provider: null,
            accountFingerprint: 'default',
          },
        }),
        createRun: async () => ({ ok: true, runId: 'run_new' }),
        launchFreshAgent: async (params) => ({
          ok: true,
          sessionId: 'sess_bad',
          kind: 'launched',
          worktreeId: params.worktreeId,
          agent: params.agent,
        }),
        sendAgentMessage: async (sessionId, text) => {
          sentMessages.push({ sessionId, text });
          const nonce = text.match(/UG-VERIFY-[A-Za-z0-9_-]+/)?.[0] ?? 'UG-VERIFY-x';
          writeFileSync(
            join(sessionDir, 'provider-bad.jsonl'),
            [
              JSON.stringify({ type: 'user', sessionId: 'prov_bad', cwd: dir, message: { content: nonce } }),
              JSON.stringify({
                type: 'assistant',
                sessionId: 'prov_bad',
                cwd: dir,
                effort: 'high',
                message: {
                  id: 'm_bad',
                  model: 'glm-5.3-flash',
                  content:
                    mode === 'tool_use'
                      ? [{ type: 'tool_use', id: 'tu_1', name: 'Write', input: {} }]
                      : [{ type: 'text', text: 'OK' }],
                },
              }),
            ].join('\n') + '\n',
            'utf8',
          );
          return { ok: true, requestId: 'req_bad' };
        },
        waitAgentTurn: async () => ({ ok: true, status: 'done', outcome: 'success' }),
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
          config: state.config,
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
          auditEntries: audit.list(),
          lastError: null,
          contextGuard: runtime.buildSummary(),
        }),
        nowFn: () => {
          clock += 100;
          return clock;
        },
      });

      const res = await runtime.handleRequestRotation({ projectId: 'proj-b1', runId: 'run_old' });
      assert.equal(res.ok, false);
      assert.equal(res.reason, 'bootstrap_unexpected_activity');
      assert.equal(res.rotation?.phase, 'rolled_back');
      assert.equal(res.rotation?.blockReason, 'bootstrap_unexpected_activity');
      assert.equal(res.rotation?.rollbackReason, 'bootstrap_unexpected_activity');
      assert.deepEqual(rotationEngine.checkDispatchFence({ sessionId: 'sess_bad' }), {
        fenced: true,
        reason: 'post_launch_settings_blocked',
      });
      assert.equal(rotationEngine.getCoordinatorBinding('proj-b1', 'run_old')?.status, 'active');
      assert.equal(sentMessages.some((m) => m.text.includes('run_new')), false);
      assert.equal(sentMessages.length, 1);
    };

    await runGuardCase('tool_use');
    await runGuardCase('git_changed');
  });

  it('Task B1: suppresses autonomous rotation during cooldown after 1 failure and trips circuit breaker after 2 same-reason failures', () => {
    const engine = new GenerationRotationEngine();
    const safetyGate = {
      operation: 'rotation' as const,
      manualPaused: false,
      legacyConflictActive: false,
      quotaLatched: false,
      scheduleStopped: false,
      staleSafetyActive: false,
      dryRun: false,
      projectMode: 'active' as const,
      projectAllowAutoRotation: true,
      capabilitySupported: true,
    };
    const t0 = 1_800_000_000_000;
    engine.registerCoordinatorBinding({
      projectId: 'proj-cb',
      worktreeId: 'wt::/repo',
      runId: 'run_1',
      coordinatorSessionId: 'sess_1',
      coordinatorHandle: null,
      harness: 'antigravity',
      provider: 'antigravity',
      accountFingerprint: 'default',
      model: 'gemini-pro',
      effort: 'high',
      effortSupport: 'supported',
      surface: 'chat',
      generation: 1,
      status: 'active',
      updatedAt: t0,
    });

    assert.equal(engine.canAttemptAutonomousRotation('proj-cb', 'run_1', t0).allowed, true);

    // 1st failure (rolled back)
    engine.requestRotation({
      rotationId: 'rot_cb_1',
      projectId: 'proj-cb',
      worktreeId: 'wt::/repo',
      role: 'coordinator',
      oldRunId: 'run_1',
      oldSessionId: 'sess_1',
      oldHandle: null,
      fromGeneration: 1,
      launchOperationId: 'op_1',
      fenceRequestId: 'f_1',
      safetyGate,
      now: t0,
    });
    engine.rollbackRotation({
      rotationId: 'rot_cb_1',
      generation: 1,
      reason: 'post_launch_settings_unverified',
      now: t0 + 1_000,
    });

    // Inside 15-minute cooldown -> suppressed
    const duringCooldown = engine.canAttemptAutonomousRotation('proj-cb', 'run_1', t0 + 60_000);
    assert.equal(duringCooldown.allowed, false);
    assert.equal(duringCooldown.reason, 'rotation_failure_cooldown_active');
    assert.equal(duringCooldown.failureCount, 1);
    assert.ok(duringCooldown.cooldownRemainingMs > 0);

    // After cooldown expires -> allowed again once
    const afterCooldown = engine.canAttemptAutonomousRotation(
      'proj-cb',
      'run_1',
      t0 + 1_000 + DEFAULT_ROTATION_FAILURE_COOLDOWN_MS,
    );
    assert.equal(afterCooldown.allowed, true);

    // 2nd consecutive failure with the exact same reason -> circuit breaker trips permanently!
    const t2 = t0 + 1_000 + DEFAULT_ROTATION_FAILURE_COOLDOWN_MS + 100;
    engine.requestRotation({
      rotationId: 'rot_cb_2',
      projectId: 'proj-cb',
      worktreeId: 'wt::/repo',
      role: 'coordinator',
      oldRunId: 'run_1',
      oldSessionId: 'sess_1',
      oldHandle: null,
      fromGeneration: 1,
      launchOperationId: 'op_2',
      fenceRequestId: 'f_2',
      safetyGate,
      now: t2,
    });
    engine.rollbackRotation({
      rotationId: 'rot_cb_2',
      generation: 1,
      reason: 'post_launch_settings_unverified',
      now: t2 + 1_000,
    });

    const tripped = engine.canAttemptAutonomousRotation(
      'proj-cb',
      'run_1',
      t2 + DEFAULT_ROTATION_FAILURE_COOLDOWN_MS * 10,
    );
    assert.equal(tripped.allowed, false);
    assert.equal(tripped.reason, 'rotation_circuit_breaker_same_reason');
    assert.equal(tripped.failureCount, 2);
    assert.equal(tripped.lastFailureReason, 'post_launch_settings_unverified');
  });

  it('compactDashboardForPanel keeps oversized dashboard payloads safely under Orca 256 KiB panels.post limit while preserving overrides', () => {
    const baseConfig = createDefaultPersistedState().config;
    const hugeAudit = Array.from({ length: 500 }, (_, i) => ({
      timestamp: 1_800_000_000_000 + i * 1000,
      eventKind: 'reconcile' as const,
      targetRef: `worker_${i}`,
      dryRun: false,
      reasonCodes: ['sample_reason_code'],
      outcome: `Long audit detail message #${i} `.repeat(8),
    }));
    const hugeProjects = Array.from({ length: 700 }, (_, i) => ({
      projectKey: `/Volumes/Development/DevDog-Lab/worktree/project-a/wt-${i}`,
      displayName: 'project-a',
      workspaceName: `wt-${i}`,
      worktreeId: `repo-uuid::/Volumes/Development/DevDog-Lab/worktree/project-a/wt-${i}`,
    }));
    const pinnedOverrideKey = hugeProjects[650]!.projectKey;
    const oversized: DashboardSnapshot = {
      generatedAt: 1_800_000_000_000,
      statusKind: 'normal',
      health: {
        healthy: true,
        storageHealthy: true,
        startedAt: 1_800_000_000_000,
        lastTickAt: 1_800_000_000_000,
        lastUsageReadAt: 1_800_000_000_000,
        lastResetCheckAt: null,
        lastResetCheckStatus: null,
        lastResetCheckSummary: null,
        nextResetCheckAt: null,
        nextResetCheckProvider: null,
        scheduledResetChecks: [],
      },
      config: {
        ...baseConfig,
        contextGuard: {
          defaultMode: 'observe_only',
          softHandoffTokenBudget: 8_000,
          projectOverrides: {
            [pinnedOverrideKey]: { mode: 'active', approvedMigration: true, allowAutoRotation: false },
          },
        },
      },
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
      auditEntries: hugeAudit,
      lastError: null,
      contextGuard: {
        config: {
          defaultMode: 'observe_only',
          softHandoffTokenBudget: 8_000,
          projectOverrides: {
            [pinnedOverrideKey]: { mode: 'active', approvedMigration: true, allowAutoRotation: false },
          },
        },
        coordinatorBindings: [],
        observations: [],
        rotations: [],
        migrations: [],
        efficacy: {
          zeroChangeSkips: 0,
          archivedTasksCount: 0,
          estimatedMigrationSavingsTokens: 0,
          monitoringAiCalls: 0,
        },
        availableModels: {},
        discoveredProjects: hugeProjects,
      },
    };
    const rawBytes = Buffer.byteLength(JSON.stringify(oversized), 'utf8');
    assert.ok(rawBytes > 256 * 1024, `expected raw payload > 256 KiB, got ${rawBytes}`);

    const compacted = compactDashboardForPanel(oversized);
    const compactedBytes = Buffer.byteLength(JSON.stringify(compacted), 'utf8');
    assert.ok(
      compactedBytes <= PANEL_DASHBOARD_SOFT_MAX_BYTES,
      `expected compacted payload <= ${PANEL_DASHBOARD_SOFT_MAX_BYTES}, got ${compactedBytes}`,
    );
    assert.ok(compacted.auditEntries.length <= PANEL_DASHBOARD_MAX_AUDIT_ENTRIES);
    assert.equal(
      compacted.contextGuard?.discoveredProjects?.some((p) => p.projectKey === pinnedOverrideKey),
      true,
      'must preserve configured projectOverride entry during compaction',
    );
  });
});

describe('unified coordinator auto-switching runtime integration', () => {
  const mkFreshUsage = (
    provider: string,
    accountFingerprint: string,
    quotaKey: string,
    usedPercent: number,
    now: number,
  ): UsageWithFreshness => ({
    snapshot: {
      provider,
      accountFingerprint,
      status: 'ok',
      readAt: now,
      sourceUpdatedAt: now,
      serverTimestampAvailable: true,
      source: 'test',
      windows: [
        {
          quotaKey,
          windowKind: 'session',
          windowMinutes: 300,
          usedPercent,
          estimatedOnly: false,
          resetsAt: now + 3_600_000,
        },
      ],
    },
    freshness: {
      state: 'fresh',
      dataAgeMs: 0,
      allowAutoResume: true,
      triggerStaleSafetyStop: false,
      reason: 'ok',
    },
  });

  const makeRule = (overrides: Partial<CoordinatorSwitchRule> = {}): CoordinatorSwitchRule => ({
    id: 'rule_agy_to_codex',
    name: 'AGY 80% -> Codex',
    enabled: true,
    scope: 'global',
    projectKey: null,
    source: {
      provider: 'antigravity',
      harness: 'antigravity',
      model: 'gemini-4-neon',
      accountFingerprint: null,
    },
    triggerKind: 'usage_threshold',
    quotaKey: 'antigravity:default:gemini-5h',
    thresholdPercent: 80,
    candidates: [
      {
        harness: 'codex',
        provider: 'codex',
        accountFingerprint: 'default',
        model: 'gpt-6.2-sol',
        effort: 'medium',
        minAvailableHeadroomPercent: 20,
        allowPayAsYouGo: false,
      },
    ],
    autoReturnToOriginal: true,
    returnMaxUsedPercent: 40,
    cooldownMs: 15 * 60_000,
    maxConsecutiveFailures: 2,
    maxSwitchesPerWindow: 4,
    ...overrides,
  });

  const MODELS_CATALOG = {
    antigravity: [
      {
        id: 'gemini-4-neon',
        label: 'Gemini 4 Neon',
        resolvedModel: 'gemini-4-neon',
        efforts: ['low', 'medium', 'high'],
        effortsKnown: true,
        isDefault: true,
      },
    ],
    codex: [
      {
        id: 'gpt-6.2-sol',
        label: 'GPT 6.2 Sol',
        resolvedModel: 'gpt-6.2-sol',
        efforts: ['low', 'medium', 'high'],
        effortsKnown: true,
        isDefault: true,
      },
      {
        id: 'gpt-6.2-luna',
        label: 'GPT 6.2 Luna',
        resolvedModel: 'gpt-6.2-luna',
        efforts: ['low', 'medium'],
        effortsKnown: true,
        isDefault: false,
      },
    ],
    claude: [
      {
        id: 'glm-5.3-flash',
        label: 'GLM 5.3 Flash',
        resolvedModel: 'glm-5.3-flash',
        efforts: [],
        effortsKnown: true,
        isDefault: true,
      },
    ],
  };

  function makeTestDashboard(summary: ReturnType<ReturnType<typeof createContextGuardRuntime>['buildSummary']>): DashboardSnapshot {
    return {
      generatedAt: 1_800_000_000_000,
      statusKind: 'normal',
      health: {
        healthy: true,
        storageHealthy: true,
        startedAt: 1_800_000_000_000,
        lastTickAt: 1_800_000_000_000,
        lastUsageReadAt: 1_800_000_000_000,
        lastResetCheckAt: null,
        lastResetCheckStatus: null,
        lastResetCheckSummary: null,
        nextResetCheckAt: null,
        nextResetCheckProvider: null,
        scheduledResetChecks: [],
      },
      config: createDefaultPersistedState().config,
      legacyConflict: {
        active: false,
        legacyStopActive: false,
        legacyResumeActive: false,
        launchAgentLoaded: false,
        heartbeatAgeMs: null,
        pendingLegacyHolds: [],
        reason: 'ok',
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
      contextGuard: summary,
    };
  }

  it('autonomous usage-threshold switch: Antigravity -> Codex verifies rollout JSONL 6 fields, commits Gen 2, records switchOrigin and switchHistory', async () => {
    const dir = realpathSync(createTempDir('ug-sw-agy-codex-'));
    const codexSessionsDir = join(dir, '.codex-sessions');
    mkdirSync(codexSessionsDir, { recursive: true });
    const handoff = writeTestHandoffFile(dir);
    const wt = `repo::${dir}`;
    const now = Date.now();

    const { backend } = createMemoryStorage();
    const store = new PersistentGuardStore(backend);
    const audit = new AuditLogger();
    const rotationEngine = new GenerationRotationEngine();
    rotationEngine.registerCoordinatorBinding({
      projectId: dir,
      worktreeId: wt,
      runId: 'run_agy_1',
      coordinatorSessionId: 'sess_agy_1',
      coordinatorHandle: null,
      harness: 'antigravity',
      provider: 'antigravity',
      accountFingerprint: 'default',
      model: 'gemini-4-neon',
      effort: 'high',
      effortSupport: 'supported',
      surface: 'chat',
      generation: 1,
      status: 'active',
      updatedAt: now,
    });

    let state: PersistedGuardState = {
      ...createDefaultPersistedState(),
      config: {
        ...createDefaultPersistedState().config,
        dryRun: false,
        contextGuard: {
          defaultMode: 'observe_only',
          softHandoffTokenBudget: 8_000,
          projectOverrides: {
            [dir]: {
              mode: 'active',
              approvedMigration: false,
              allowAutoRotation: true,
            },
          },
          switchRules: [makeRule()],
        },
      },
      coordinatorGenerations: rotationEngine.exportState().coordinatorGenerations,
    };

    const usage: UsageWithFreshness[] = [
      mkFreshUsage('antigravity', 'default', 'antigravity:default:gemini-5h', 82, now),
      mkFreshUsage('codex', 'default', 'codex:default:session', 15, now),
    ];

    const sentMessages: Array<{ sessionId: string; text: string }> = [];
    let launchParams: { agent: string; model: string | null; effort: string | null } | null = null;
    let showCalls = 0;

    const runtime = createContextGuardRuntime({
      getState: () => state,
      setState: (next) => { state = next; },
      persistState: async () => { await store.save(state); },
      getAudit: () => audit,
      rotationEngine,
      getAllowedWorkspaceRoots: () => [dir],
      getSafetyFlagsForProject: () => ({
        manualPaused: false,
        legacyConflictActive: false,
        quotaLatched: false,
        scheduleStopped: false,
        staleSafetyActive: false,
        dryRun: false,
      }),
      getProviderPolicy: () => ({
        shouldStop: false,
        activeStopReasons: [],
        quotaLatched: false,
        scheduleStopped: false,
      }),
      getUsageWithFreshness: () => usage,
      getLatestUsageSnapshots: () => usage.map((u) => u.snapshot),
      getAvailableModels: () => MODELS_CATALOG,
      verifyRotationCheckpoint: async () => ({
        ok: true,
        handoffPath: handoff.absPath,
        handoffHash: handoff.sha256,
        uncommittedStateVerified: true,
        hasUncommittedConflicts: false,
        reason: 'verified',
      }),
      codexSessionsDir,
      allowUnblockedBootstrapVerification: true,
      listWorkersStrict: async () => ({ ok: true, items: [] }),
      listSessionsStrict: async () => ({
        ok: true,
        items: [{ orcaSessionId: 'sess_agy_1', state: 'done' }],
      }),
      listRunTasksStrict: async () => ({ ok: true, items: [] }),
      listRunGatesStrict: async () => ({ ok: true, items: [] }),
      createRun: async () => ({ ok: true, runId: 'run_codex_2' }),
      launchFreshAgent: async (params) => {
        launchParams = { agent: params.agent, model: params.model, effort: params.effort };
        return {
          ok: true,
          sessionId: 'sess_codex_2',
          kind: 'launched',
          worktreeId: params.worktreeId,
          agent: 'codex',
        };
      },
      showAgentSession: async (sessionId) => {
        showCalls += 1;
        return {
          ok: true,
          session: {
            orcaSessionId: sessionId,
            agent: 'codex',
            state: showCalls === 1 ? 'idle' : 'done',
            worktreeId: wt,
            repo: 'repo',
            workspace: 'main',
            title: null,
            model: null,
            effort: null,
            provider: 'codex',
            providerSource: 'runtime',
            accountFingerprint: 'default',
            accountSource: 'runtime',
          },
        };
      },
      sendAgentMessage: async (sessionId, text) => {
        sentMessages.push({ sessionId, text });
        if (text.includes('UG-VERIFY-')) {
          const nonce = text.match(/UG-VERIFY-[A-Za-z0-9_-]+/)?.[0] ?? 'UG-VERIFY-missing';
          const rolloutPath = join(codexSessionsDir, 'rollout-codex-2.jsonl');
          const lines = [
            JSON.stringify({
              type: 'session_meta',
              payload: {
                id: 'sess_codex_2',
                cwd: dir,
                model_provider: 'openai',
              },
            }),
            JSON.stringify({
              type: 'turn_context',
              payload: {
                cwd: dir,
                model: 'gpt-6.2-sol',
                effort: 'medium',
              },
            }),
            JSON.stringify({
              type: 'response_item',
              payload: {
                type: 'message',
                role: 'user',
                content: [{ type: 'input_text', text: nonce }],
              },
            }),
            JSON.stringify({
              type: 'response_item',
              payload: {
                type: 'message',
                role: 'assistant',
                content: [{ type: 'output_text', text: 'OK' }],
              },
            }),
          ].join('\n');
          writeFileSync(rolloutPath, lines + '\n', 'utf8');
        }
        return { ok: true, requestId: 'req_boot_1' };
      },
      waitAgentTurn: async () => ({
        ok: true,
        status: 'completed',
        outcome: 'done',
      }),
      buildDashboard: () => makeTestDashboard(runtime.buildSummary()),
      nowFn: () => now,
    });

    await runtime.reconcileRotations(now);

    assert.deepEqual(launchParams, {
      agent: 'codex',
      model: 'gpt-6.2-sol',
      effort: 'medium',
    });

    const newBinding = rotationEngine.getCoordinatorBinding(dir, 'run_codex_2');
    assert.ok(newBinding, 'Gen 2 Codex binding must be created');
    assert.equal(newBinding.generation, 2);
    assert.equal(newBinding.harness, 'codex');
    assert.equal(newBinding.provider, 'codex');
    assert.equal(newBinding.model, 'gpt-6.2-sol');
    assert.equal(newBinding.effort, 'medium');
    assert.equal(newBinding.status, 'active');

    const origins = rotationEngine.listSwitchOrigins();
    assert.equal(origins.length, 1);
    assert.equal(origins[0]!.original.provider, 'antigravity');
    assert.equal(origins[0]!.original.model, 'gemini-4-neon');
    assert.equal(origins[0]!.switchedByRuleId, 'rule_agy_to_codex');

    const history = rotationEngine.listSwitchHistory();
    assert.equal(history.length, 1);
    assert.equal(history[0]!.outcome, 'committed');
    assert.equal(history[0]!.triggerKind, 'usage_threshold');
    assert.equal(history[0]!.verificationLevel, 'verified');
    assert.equal(history[0]!.toTarget.provider, 'codex');
    assert.equal(history[0]!.toTarget.model, 'gpt-6.2-sol');

    const reloaded = await store.load();
    assert.equal(reloaded.switchOrigins && Object.keys(reloaded.switchOrigins).length, 1);
    assert.equal(reloaded.switchHistory?.length, 1);

    const summary = runtime.buildSummary();
    assert.equal(summary.switchOrigins?.length, 1);
    assert.equal(summary.switchHistory?.length, 1);
    assert.equal(summary.upstreamCapabilities?.length, 3);
    assert.ok(
      summary.upstreamCapabilities?.every(
        (c) =>
          c.isolatedTelemetryVerified === true &&
          c.nativeChatPreBlockAvailable === false &&
          c.productionAutoSwitchStatus === 'blocked_upstream',
      ),
    );
  });

  it('production default blocks with bootstrap_preblock_unavailable and quota-latched rollback holds old coordinator without sending continue prompt', async () => {
    const dir = realpathSync(createTempDir('ug-sw-prod-rollback-'));
    const handoff = writeTestHandoffFile(dir);
    const wt = `repo::${dir}`;
    const now = Date.now();

    const { backend } = createMemoryStorage();
    const store = new PersistentGuardStore(backend);
    const audit = new AuditLogger();
    const rotationEngine = new GenerationRotationEngine();
    rotationEngine.registerCoordinatorBinding({
      projectId: dir,
      worktreeId: wt,
      runId: 'run_agy_1',
      coordinatorSessionId: 'sess_agy_1',
      coordinatorHandle: null,
      harness: 'antigravity',
      provider: 'antigravity',
      accountFingerprint: 'default',
      model: 'gemini-4-neon',
      effort: 'high',
      effortSupport: 'supported',
      surface: 'chat',
      generation: 1,
      status: 'active',
      updatedAt: now,
    });

    let state: PersistedGuardState = {
      ...createDefaultPersistedState(),
      config: {
        ...createDefaultPersistedState().config,
        dryRun: false,
        contextGuard: {
          defaultMode: 'observe_only',
          softHandoffTokenBudget: 8_000,
          projectOverrides: {
            [dir]: {
              mode: 'active',
              approvedMigration: false,
              allowAutoRotation: true,
            },
          },
          switchRules: [
            makeRule({
              id: 'rule_quota_escape',
              triggerKind: 'quota_exhausted',
              thresholdPercent: null,
              quotaKey: null,
            }),
          ],
        },
      },
      coordinatorGenerations: rotationEngine.exportState().coordinatorGenerations,
    };

    const usage: UsageWithFreshness[] = [
      mkFreshUsage('antigravity', 'default', 'antigravity:default:gemini-5h', 100, now),
      mkFreshUsage('codex', 'default', 'codex:default:session', 10, now),
    ];

    const sentMessages: Array<{ sessionId: string; text: string }> = [];
    const notifications: Array<{ title: string; body: string }> = [];
    let agyWorking = true;

    const runtime = createContextGuardRuntime({
      getState: () => state,
      setState: (next) => { state = next; },
      persistState: async () => { await store.save(state); },
      getAudit: () => audit,
      rotationEngine,
      getAllowedWorkspaceRoots: () => [dir],
      getSafetyFlagsForProject: () => ({
        manualPaused: false,
        legacyConflictActive: false,
        quotaLatched: true, // source Antigravity is quota-latched!
        scheduleStopped: false,
        staleSafetyActive: false,
        dryRun: false,
      }),
      getProviderPolicy: (provider) =>
        provider === 'antigravity'
          ? {
              shouldStop: true,
              activeStopReasons: [{ kind: 'quota', code: 'quota_exhausted' }],
              quotaLatched: true,
              scheduleStopped: false,
            }
          : {
              shouldStop: false,
              activeStopReasons: [],
              quotaLatched: false,
              scheduleStopped: false,
            },
      getUsageWithFreshness: () => usage,
      getLatestUsageSnapshots: () => usage.map((u) => u.snapshot),
      getAvailableModels: () => MODELS_CATALOG,
      notifyOperator: async (title, body) => {
        notifications.push({ title, body });
      },
      verifyRotationCheckpoint: async () => ({
        ok: true,
        handoffPath: handoff.absPath,
        handoffHash: handoff.sha256,
        uncommittedStateVerified: true,
        hasUncommittedConflicts: false,
        reason: 'verified',
      }),
      // allowUnblockedBootstrapVerification intentionally OMITTED (production default!)
      listWorkersStrict: async () => ({ ok: true, items: [] }),
      listSessionsStrict: async () => ({
        ok: true,
        items: [{ orcaSessionId: 'sess_agy_1', state: agyWorking ? 'working' : 'done' }],
      }),
      listRunTasksStrict: async () => ({ ok: true, items: [] }),
      listRunGatesStrict: async () => ({ ok: true, items: [] }),
      createRun: async () => ({ ok: true, runId: 'run_codex_2' }),
      launchFreshAgent: async (params) => ({
        ok: true,
        sessionId: 'sess_codex_2',
        kind: 'launched',
        worktreeId: params.worktreeId,
        agent: 'codex',
      }),
      showAgentSession: async (sessionId) => ({
        ok: true,
        session: {
          orcaSessionId: sessionId,
          agent: 'codex',
          state: 'idle',
          worktreeId: wt,
          repo: 'repo',
          workspace: 'main',
          title: null,
          model: null,
          effort: null,
          provider: 'codex',
          accountFingerprint: 'default',
        },
      }),
      sendAgentMessage: async (sessionId, text) => {
        sentMessages.push({ sessionId, text });
        if (sessionId === 'sess_agy_1' && text === COORDINATOR_RETIREMENT_PROMPT) {
          agyWorking = false;
        }
        return { ok: true, requestId: 'req_1' };
      },
      waitAgentTurn: async () => ({ ok: true, status: 'completed', outcome: 'done' }),
      buildDashboard: () => makeTestDashboard(runtime.buildSummary()),
      nowFn: () => now,
    });

    // Tick 1: source quota-latched -> cross-provider switch starts -> sends cooperative stop to old AGY
    await runtime.reconcileRotations(now);
    assert.equal(
      sentMessages.some((m) => m.sessionId === 'sess_agy_1' && m.text === COORDINATOR_RETIREMENT_PROMPT),
      true,
    );

    // Tick 2: old AGY is now done -> launches Codex -> production default blocks bootstrap verification ->
    // rollback does NOT send COORDINATOR_ROLLBACK_CONTINUE_PROMPT because old AGY is quota-latched!
    await runtime.reconcileRotations(now + 1000);

    assert.equal(
      sentMessages.some((m) => m.text.includes('UG-VERIFY-')),
      false,
      'must NOT send any bootstrap prompt in production default mode',
    );
    assert.equal(
      sentMessages.some((m) => m.text === COORDINATOR_ROLLBACK_CONTINUE_PROMPT),
      false,
      'must NOT send rollback continue prompt to quota-latched old coordinator',
    );
    assert.ok(
      audit.list().some((e) => e.reasonCodes.includes('bootstrap_preblock_unavailable')),
      'must audit bootstrap_preblock_unavailable',
    );
    assert.ok(
      audit.list().some((e) => e.reasonCodes.includes('rollback_continue_held_unsafe')),
      'must audit rollback_continue_held_unsafe',
    );
    assert.ok(
      notifications.length >= 1 && notifications[0]!.title.includes('安全保留'),
      'must notify operator when rollback continue is held unsafe',
    );
    const history = rotationEngine.listSwitchHistory();
    assert.ok(history.some((h) => h.outcome === 'held' && h.reason.includes('rollback_continue_held_unsafe')));
  });

  it('skips ineligible switch candidates (insufficient headroom, stale usage, schedule stop, unapproved PAYG) and selects next eligible candidate or holds', async () => {
    const dir = realpathSync(createTempDir('ug-sw-skip-'));
    const wt = `repo::${dir}`;
    const now = Date.now();
    const { backend } = createMemoryStorage();
    const store = new PersistentGuardStore(backend);
    const audit = new AuditLogger();
    const rotationEngine = new GenerationRotationEngine();
    rotationEngine.registerCoordinatorBinding({
      projectId: dir,
      worktreeId: wt,
      runId: 'run_agy_1',
      coordinatorSessionId: 'sess_agy_1',
      coordinatorHandle: null,
      harness: 'antigravity',
      provider: 'antigravity',
      accountFingerprint: 'default',
      model: 'gemini-4-neon',
      effort: 'high',
      effortSupport: 'supported',
      surface: 'chat',
      generation: 1,
      status: 'active',
      updatedAt: now,
    });

    const multiRule = makeRule({
      candidates: [
        // 1. PAYG unapproved -> skipped
        {
          harness: 'claude',
          provider: 'anthropic',
          accountFingerprint: 'default',
          model: 'glm-5.3-flash',
          effort: null,
          minAvailableHeadroomPercent: 10,
          allowPayAsYouGo: false,
        },
        // 2. Schedule-stopped -> skipped
        {
          harness: 'claude',
          provider: 'zai-glm',
          accountFingerprint: 'default',
          model: 'glm-5.3-flash',
          effort: null,
          minAvailableHeadroomPercent: 10,
          allowPayAsYouGo: false,
        },
        // 3. Insufficient headroom (90% used, needs 20% headroom) -> skipped
        {
          harness: 'codex',
          provider: 'codex',
          accountFingerprint: 'low-acct',
          model: 'gpt-6.2-sol',
          effort: 'medium',
          minAvailableHeadroomPercent: 20,
          allowPayAsYouGo: false,
        },
        // 4. Stale usage -> skipped
        {
          harness: 'codex',
          provider: 'codex',
          accountFingerprint: 'stale-acct',
          model: 'gpt-6.2-sol',
          effort: 'medium',
          minAvailableHeadroomPercent: 10,
          allowPayAsYouGo: false,
        },
        // 5. Eligible!
        {
          harness: 'codex',
          provider: 'codex',
          accountFingerprint: 'healthy-acct',
          model: 'gpt-6.2-luna',
          effort: 'low',
          minAvailableHeadroomPercent: 20,
          allowPayAsYouGo: false,
        },
      ],
    });

    let state: PersistedGuardState = {
      ...createDefaultPersistedState(),
      config: {
        ...createDefaultPersistedState().config,
        dryRun: false,
        contextGuard: {
          defaultMode: 'observe_only',
          softHandoffTokenBudget: 8_000,
          projectOverrides: {
            [dir]: { mode: 'active', approvedMigration: false, allowAutoRotation: true },
          },
          switchRules: [multiRule],
        },
      },
      coordinatorGenerations: rotationEngine.exportState().coordinatorGenerations,
    };

    const usage: UsageWithFreshness[] = [
      mkFreshUsage('antigravity', 'default', 'antigravity:default:gemini-5h', 85, now),
      mkFreshUsage('zai-glm', 'default', 'zai-glm:default:session', 10, now),
      mkFreshUsage('codex', 'low-acct', 'codex:low:session', 90, now),
      {
        ...mkFreshUsage('codex', 'stale-acct', 'codex:stale:session', 10, now - 600_000),
        freshness: {
          state: 'stale',
          dataAgeMs: 600_000,
          allowAutoResume: false,
          triggerStaleSafetyStop: true,
          reason: 'stale',
        },
      },
      mkFreshUsage('codex', 'healthy-acct', 'codex:healthy:session', 25, now),
    ];

    const runtime = createContextGuardRuntime({
      getState: () => state,
      setState: (next) => { state = next; },
      persistState: async () => { await store.save(state); },
      getAudit: () => audit,
      rotationEngine,
      getAllowedWorkspaceRoots: () => [dir],
      getSafetyFlagsForProject: () => ({
        manualPaused: false,
        legacyConflictActive: false,
        quotaLatched: false,
        scheduleStopped: false,
        staleSafetyActive: false,
        dryRun: false,
      }),
      getProviderPolicy: (provider) =>
        provider === 'zai-glm'
          ? {
              shouldStop: true,
              activeStopReasons: [{ kind: 'schedule', code: 'peak_hours' }],
              quotaLatched: false,
              scheduleStopped: true,
            }
          : {
              shouldStop: false,
              activeStopReasons: [],
              quotaLatched: false,
              scheduleStopped: false,
            },
      getUsageWithFreshness: () => usage,
      getAvailableModels: () => MODELS_CATALOG,
      listWorkersStrict: async () => ({ ok: true, items: [] }),
      listSessionsStrict: async () => ({
        ok: true,
        items: [{ orcaSessionId: 'sess_agy_1', state: 'done' }],
      }),
      listRunTasksStrict: async () => ({ ok: true, items: [] }),
      listRunGatesStrict: async () => ({ ok: true, items: [] }),
      buildDashboard: () => makeTestDashboard(runtime.buildSummary()),
      nowFn: () => now,
    });

    await runtime.reconcileRotations(now);
    const createdRot = rotationEngine.listRotations()[0];
    assert.ok(createdRot, 'must create rotation for the 5th eligible candidate');
    assert.equal(createdRot.requestedTarget?.harness, 'codex');
    assert.equal(createdRot.requestedTarget?.accountFingerprint, 'healthy-acct');
    assert.equal(createdRot.requestedTarget?.model, 'gpt-6.2-luna');
    assert.equal(createdRot.requestedTarget?.effort, 'low');

    // Now test hold when NO candidate is eligible
    const dir2 = realpathSync(createTempDir('ug-sw-hold-'));
    const engine2 = new GenerationRotationEngine();
    engine2.registerCoordinatorBinding({
      projectId: dir2,
      worktreeId: `repo::${dir2}`,
      runId: 'run_hold_1',
      coordinatorSessionId: 'sess_hold_1',
      coordinatorHandle: null,
      harness: 'antigravity',
      provider: 'antigravity',
      accountFingerprint: 'default',
      model: 'gemini-4-neon',
      effort: 'high',
      effortSupport: 'supported',
      surface: 'chat',
      generation: 1,
      status: 'active',
      updatedAt: now,
    });
    const audit2 = new AuditLogger();
    let state2: PersistedGuardState = {
      ...createDefaultPersistedState(),
      config: {
        ...createDefaultPersistedState().config,
        dryRun: false,
        contextGuard: {
          defaultMode: 'observe_only',
          softHandoffTokenBudget: 8_000,
          projectOverrides: {
            [dir2]: { mode: 'active', approvedMigration: false, allowAutoRotation: true },
          },
          switchRules: [
            makeRule({
              id: 'rule_none_eligible',
              candidates: [multiRule.candidates[0]!], // only unapproved PAYG
            }),
          ],
        },
      },
    };
    const runtime2 = createContextGuardRuntime({
      getState: () => state2,
      setState: (next) => { state2 = next; },
      persistState: async () => {},
      getAudit: () => audit2,
      rotationEngine: engine2,
      getAllowedWorkspaceRoots: () => [dir2],
      getSafetyFlagsForProject: () => ({
        manualPaused: false,
        legacyConflictActive: false,
        quotaLatched: false,
        scheduleStopped: false,
        staleSafetyActive: false,
        dryRun: false,
      }),
      getUsageWithFreshness: () => usage,
      getAvailableModels: () => MODELS_CATALOG,
      listWorkersStrict: async () => ({ ok: true, items: [] }),
      listSessionsStrict: async () => ({
        ok: true,
        items: [{ orcaSessionId: 'sess_hold_1', state: 'done' }],
      }),
      listRunTasksStrict: async () => ({ ok: true, items: [] }),
      listRunGatesStrict: async () => ({ ok: true, items: [] }),
      buildDashboard: () => makeTestDashboard(runtime2.buildSummary()),
      nowFn: () => now,
    });
    await runtime2.reconcileRotations(now);
    assert.equal(engine2.listRotations().length, 0, 'must NOT launch when no candidate is eligible');
    assert.ok(audit2.list().some((e) => e.reasonCodes.includes('no_eligible_switch_candidate')));
  });

  it('handleSaveSwitchRule, handleDeleteSwitchRule, handleRequestSwitch validate inputs, persist across v2 reload, and reject invalid/PAYG targets', async () => {
    const dir = realpathSync(createTempDir('ug-sw-rpc-'));
    const now = Date.now();
    const { backend } = createMemoryStorage();
    const store = new PersistentGuardStore(backend);
    const audit = new AuditLogger();
    const rotationEngine = new GenerationRotationEngine();
    rotationEngine.registerCoordinatorBinding({
      projectId: dir,
      worktreeId: `repo::${dir}`,
      runId: 'run_rpc_1',
      coordinatorSessionId: 'sess_rpc_1',
      coordinatorHandle: null,
      harness: 'antigravity',
      provider: 'antigravity',
      accountFingerprint: 'default',
      model: 'gemini-4-neon',
      effort: 'high',
      effortSupport: 'supported',
      surface: 'chat',
      generation: 1,
      status: 'active',
      updatedAt: now,
    });
    let state: PersistedGuardState = {
      ...createDefaultPersistedState(),
      config: {
        ...createDefaultPersistedState().config,
        dryRun: false,
        contextGuard: {
          defaultMode: 'observe_only',
          softHandoffTokenBudget: 8_000,
          projectOverrides: {
            [dir]: { mode: 'active', approvedMigration: false, allowAutoRotation: true },
          },
        },
      },
      coordinatorGenerations: rotationEngine.exportState().coordinatorGenerations,
    };
    const usage: UsageWithFreshness[] = [
      mkFreshUsage('antigravity', 'default', 'antigravity:default:gemini-5h', 50, now),
      mkFreshUsage('codex', 'default', 'codex:default:session', 10, now),
    ];

    const runtime = createContextGuardRuntime({
      getState: () => state,
      setState: (next) => { state = next; },
      persistState: async () => { await store.save(state); },
      getAudit: () => audit,
      rotationEngine,
      getAllowedWorkspaceRoots: () => [dir],
      getSafetyFlagsForProject: () => ({
        manualPaused: false,
        legacyConflictActive: false,
        quotaLatched: false,
        scheduleStopped: false,
        staleSafetyActive: false,
        dryRun: false,
      }),
      getProviderPolicy: () => ({
        shouldStop: false,
        activeStopReasons: [],
        quotaLatched: false,
        scheduleStopped: false,
      }),
      getUsageWithFreshness: () => usage,
      getAvailableModels: () => MODELS_CATALOG,
      buildDashboard: () => makeTestDashboard(runtime.buildSummary()),
      nowFn: () => now,
    });

    // Reject unapproved PAYG rule
    const badPayg = await runtime.handleSaveSwitchRule(
      makeRule({
        id: 'rule_bad_payg',
        candidates: [
          {
            harness: 'claude',
            provider: 'anthropic',
            accountFingerprint: 'default',
            model: 'glm-5.3-flash',
            effort: null,
            minAvailableHeadroomPercent: 10,
            allowPayAsYouGo: false,
          },
        ],
      }),
    );
    assert.equal(badPayg.ok, false);
    assert.equal(badPayg.reason, 'pay_as_you_go_blocked');

    // Save valid global rule & project rule
    const savedGlobal = await runtime.handleSaveSwitchRule(makeRule({ id: 'rule_g1' }));
    assert.equal(savedGlobal.ok, true);
    const savedProj = await runtime.handleSaveSwitchRule(
      makeRule({ id: 'rule_p1', scope: 'project', projectKey: dir }),
    );
    assert.equal(savedProj.ok, true);

    // handleSetConfig must preserve saved switchRules
    await runtime.handleSetConfig({ projectId: dir, mode: 'active', allowAutoRotation: true });

    // Reload from store v2 and verify persistence
    const reloaded = await store.load();
    assert.equal(reloaded.schemaVersion, 2);
    assert.equal(reloaded.config.contextGuard?.switchRules?.some((r) => r.id === 'rule_g1'), true);
    assert.equal(
      reloaded.config.contextGuard?.projectOverrides[dir]?.switchRules?.some((r) => r.id === 'rule_p1'),
      true,
    );

    // Delete project rule
    const delProj = await runtime.handleDeleteSwitchRule({
      ruleId: 'rule_p1',
      scope: 'project',
      projectKey: dir,
    });
    assert.equal(delProj.ok, true);
    const reloaded2 = await store.load();
    assert.equal(
      reloaded2.config.contextGuard?.projectOverrides[dir]?.switchRules?.length ?? 0,
      0,
    );

    // Reject manual PAYG switch
    const badManual = await runtime.handleRequestSwitch({
      projectId: dir,
      runId: 'run_rpc_1',
      target: {
        harness: 'claude',
        provider: 'anthropic',
        accountFingerprint: 'default',
        model: 'glm-5.3-flash',
        effort: null,
        minAvailableHeadroomPercent: 0,
        allowPayAsYouGo: false,
      },
    });
    assert.equal(badManual.ok, false);
    assert.equal(badManual.reason, 'pay_as_you_go_blocked');

    // Valid manual switch creates rotation with triggerKind=manual
    const goodManual = await runtime.handleRequestSwitch({
      projectId: dir,
      runId: 'run_rpc_1',
      target: {
        harness: 'codex',
        provider: 'codex',
        accountFingerprint: 'default',
        model: 'gpt-6.2-sol',
        effort: 'medium',
        minAvailableHeadroomPercent: 10,
        allowPayAsYouGo: false,
      },
    });
    assert.equal(goodManual.ok, true);
    assert.equal(goodManual.rotation?.switchTriggerKind, 'manual');
    assert.equal(goodManual.rotation?.requestedTarget?.model, 'gpt-6.2-sol');
  });

  it('compactDashboardForPanel trims switchHistory when payload exceeds 200 KiB', () => {
    const bigReason = 'r'.repeat(4_000);
    const switchHistory = Array.from({ length: 60 }, (_, i) => ({
      at: 1_800_000_000_000 + i * 1_000,
      projectId: '/repo/proj',
      fromRunId: `run_old_${i}`,
      toRunId: `run_new_${i}`,
      triggerKind: 'usage_threshold' as const,
      ruleId: 'rule_1',
      fromTarget: {
        harness: 'antigravity',
        provider: 'antigravity',
        model: 'gemini-4-neon',
        effort: 'high',
        accountFingerprint: 'default',
      },
      toTarget: {
        harness: 'codex',
        provider: 'codex',
        model: 'gpt-6.2-sol',
        effort: 'medium',
        accountFingerprint: 'default',
      },
      outcome: 'held' as const,
      reason: bigReason,
    }));

    const oversized: DashboardSnapshot = {
      ...makeTestDashboard({
        config: {
          defaultMode: 'observe_only',
          softHandoffTokenBudget: 8_000,
          projectOverrides: {},
          switchRules: [makeRule()],
        },
        coordinatorBindings: [],
        observations: [],
        rotations: [],
        migrations: [],
        efficacy: {
          zeroChangeSkips: 0,
          archivedTasksCount: 0,
          estimatedMigrationSavingsTokens: 0,
          monitoringAiCalls: 0,
        },
        switchRules: [makeRule()],
        switchOrigins: [],
        switchHistory,
        upstreamCapabilities: [],
      }),
    };

    const rawBytes = Buffer.byteLength(JSON.stringify(oversized), 'utf8');
    assert.ok(rawBytes > 200 * 1024, `expected raw > 200 KiB, got ${rawBytes}`);
    const compacted = compactDashboardForPanel(oversized);
    const compactedBytes = Buffer.byteLength(JSON.stringify(compacted), 'utf8');
    assert.ok(
      compactedBytes <= PANEL_DASHBOARD_SOFT_MAX_BYTES,
      `expected compacted <= ${PANEL_DASHBOARD_SOFT_MAX_BYTES}, got ${compactedBytes}`,
    );
    assert.ok(
      (compacted.contextGuard?.switchHistory?.length ?? 0) <= 10,
      'must trim switchHistory in Stage 3 compaction',
    );
  });

  it('[P1-2] resolveObservedLaunchIdentity refuses ambiguous multi-account usage fallback and mismatched explicit accounts', () => {
    const baseSnap = (accountFingerprint: string, provider = 'codex') => ({
      provider,
      accountFingerprint,
      status: 'ok' as const,
      readAt: 1_800_000_000_000,
      sourceUpdatedAt: 1_800_000_000_000,
      serverTimestampAvailable: true,
      source: 'cli' as const,
      windows: [
        {
          quotaKey: `${provider}:${accountFingerprint}:session`,
          windowKind: 'session' as const,
          windowMinutes: 300,
          usedPercent: 10,
          resetsAt: 1_800_003_600_000,
          estimatedOnly: false,
        },
      ],
    });

    // 2+ distinct accounts for same provider -> MUST return null (never guess account A).
    const multi = resolveObservedLaunchIdentity({
      observedHarness: 'codex',
      observedModel: 'gpt-6.2-sol',
      observedProvider: 'codex',
      observedAccountFingerprint: null,
      newSessionId: 'sess_new',
      newHandle: null,
      observedIdentities: {},
      latestUsage: [baseSnap('acct_a'), baseSnap('acct_b')],
      expectedAccountFingerprint: 'acct_a',
      claudeRoutedToZai: false,
    });
    assert.equal(multi.accountFingerprint, null);

    // Explicit non-default expected account mismatched with sole snapshot -> MUST return null.
    const mismatch = resolveObservedLaunchIdentity({
      observedHarness: 'codex',
      observedModel: 'gpt-6.2-sol',
      observedProvider: 'codex',
      observedAccountFingerprint: null,
      newSessionId: 'sess_new',
      newHandle: null,
      observedIdentities: {},
      latestUsage: [baseSnap('acct_b')],
      expectedAccountFingerprint: 'acct_a',
      claudeRoutedToZai: false,
    });
    assert.equal(mismatch.accountFingerprint, null);

    // Stale sole snapshot for explicit non-default account -> MUST return null.
    const staleRes = resolveObservedLaunchIdentity({
      observedHarness: 'codex',
      observedModel: 'gpt-6.2-sol',
      observedProvider: 'codex',
      observedAccountFingerprint: null,
      newSessionId: 'sess_new',
      newHandle: null,
      observedIdentities: {},
      latestUsage: [baseSnap('acct_a')],
      latestUsageWithFreshness: [
        {
          snapshot: baseSnap('acct_a'),
          freshness: {
            state: 'stale',
            dataAgeMs: 900_000,
            allowAutoResume: false,
            triggerStaleSafetyStop: true,
            reason: 'stale',
          },
        },
      ],
      expectedAccountFingerprint: 'acct_a',
      claudeRoutedToZai: false,
    });
    assert.equal(staleRes.accountFingerprint, null);

    // Direct observation wins even with multiple usage snapshots.
    const direct = resolveObservedLaunchIdentity({
      observedHarness: 'codex',
      observedModel: 'gpt-6.2-sol',
      observedProvider: 'codex',
      observedAccountFingerprint: 'acct_b',
      newSessionId: 'sess_new',
      newHandle: null,
      observedIdentities: {},
      latestUsage: [baseSnap('acct_a'), baseSnap('acct_b')],
      expectedAccountFingerprint: 'acct_b',
      claudeRoutedToZai: false,
    });
    assert.equal(direct.accountFingerprint, 'acct_b');
  });

  it('[P1-4] handleRequestRotation strips internal switch fields and handleRequestSwitch ignores client-supplied effortSupport', async () => {
    const dir = realpathSync(createTempDir('ug-p14-'));
    const wt = `repo::${dir}`;
    const now = 1_800_000_000_000;
    const { backend } = createMemoryStorage();
    const store = new PersistentGuardStore(backend);
    const audit = new AuditLogger();
    const rotationEngine = new GenerationRotationEngine();
    rotationEngine.registerCoordinatorBinding({
      projectId: dir,
      worktreeId: wt,
      runId: 'run_1',
      coordinatorSessionId: 'sess_1',
      coordinatorHandle: null,
      harness: 'antigravity',
      provider: 'antigravity',
      accountFingerprint: 'default',
      model: 'gemini-4-neon',
      effort: 'high',
      effortSupport: 'supported',
      surface: 'chat',
      generation: 1,
      status: 'active',
      updatedAt: now,
    });
    let state: PersistedGuardState = {
      ...createDefaultPersistedState(),
      config: {
        ...createDefaultPersistedState().config,
        dryRun: false,
        contextGuard: {
          defaultMode: 'observe_only',
          softHandoffTokenBudget: 8_000,
          projectOverrides: {
            [dir]: { mode: 'active', approvedMigration: false, allowAutoRotation: true },
          },
        },
      },
      coordinatorGenerations: rotationEngine.exportState().coordinatorGenerations,
    };
    const runtime = createContextGuardRuntime({
      getState: () => state,
      setState: (next) => { state = next; },
      persistState: async () => { await store.save(state); },
      getAudit: () => audit,
      rotationEngine,
      getAllowedWorkspaceRoots: () => [dir],
      getSafetyFlagsForProject: () => ({
        manualPaused: false,
        legacyConflictActive: false,
        quotaLatched: false,
        scheduleStopped: false,
        staleSafetyActive: false,
        dryRun: false,
      }),
      getUsageWithFreshness: () => [
        mkFreshUsage('antigravity', 'default', 'antigravity:default:gemini-5h', 50, now),
        mkFreshUsage('codex', 'default', 'codex:default:session', 10, now),
      ],
      getAvailableModels: () => MODELS_CATALOG,
      listWorkersStrict: async () => ({ ok: true, items: [] }),
      listSessionsStrict: async () => ({ ok: true, items: [{ orcaSessionId: 'sess_1', state: 'working' }] }),
      listRunTasksStrict: async () => ({ ok: true, items: [] }),
      listRunGatesStrict: async () => ({ ok: true, items: [] }),
      buildDashboard: () => makeTestDashboard(runtime.buildSummary()),
      nowFn: () => now,
    });

    // Legacy RPC MUST drop requestedTarget, switchTriggerKind, switchRuleId.
    const legacy = await runtime.handleRequestRotation({
      projectId: dir,
      runId: 'run_1',
      requestedTarget: {
        harness: 'codex',
        provider: 'codex',
        accountFingerprint: 'default',
        model: 'gpt-6.2-sol',
        effort: 'medium',
        effortSupport: 'supported',
      },
      switchTriggerKind: 'manual',
      switchRuleId: 'forged_rule',
    } as unknown);
    assert.equal(legacy.rotation?.requestedTarget ?? null, null);
    assert.equal(legacy.rotation?.switchTriggerKind, undefined);
    assert.equal(legacy.rotation?.switchRuleId ?? null, null);

    // Client-supplied effortSupport: 'unsupported_fixed' on effort-capable model MUST be ignored & rejected.
    const forgedSwitch = await runtime.handleRequestSwitch({
      projectId: dir,
      runId: 'run_1',
      target: {
        harness: 'codex',
        provider: 'codex',
        accountFingerprint: 'default',
        model: 'gpt-6.2-sol',
        effort: null,
        effortSupport: 'unsupported_fixed',
        minAvailableHeadroomPercent: 10,
        allowPayAsYouGo: false,
      },
    });
    assert.equal(forgedSwitch.ok, false);
    assert.equal(forgedSwitch.reason, 'missing_effort_or_unverified');
  });

  it('[P1-5] rollback holds old binding fenced when old provider is stopped and refuses handle-only inactivity', async () => {
    const dir = realpathSync(createTempDir('ug-p15-'));
    const wt = `repo::${dir}`;
    const now = 1_800_000_000_000;
    const { backend } = createMemoryStorage();
    const store = new PersistentGuardStore(backend);
    const audit = new AuditLogger();
    const rotationEngine = new GenerationRotationEngine();
    const notifications: Array<{ title: string; body: string }> = [];
    let agyWorking = true;

    rotationEngine.registerCoordinatorBinding({
      projectId: dir,
      worktreeId: wt,
      runId: 'run_old_1',
      coordinatorSessionId: 'sess_old_1',
      coordinatorHandle: null,
      harness: 'antigravity',
      provider: 'antigravity',
      accountFingerprint: 'default',
      model: 'gemini-4-neon',
      effort: 'high',
      effortSupport: 'supported',
      surface: 'chat',
      generation: 1,
      status: 'active',
      updatedAt: now,
    });
    let state: PersistedGuardState = {
      ...createDefaultPersistedState(),
      config: {
        ...createDefaultPersistedState().config,
        dryRun: false,
        contextGuard: {
          defaultMode: 'observe_only',
          softHandoffTokenBudget: 8_000,
          projectOverrides: {
            [dir]: { mode: 'active', approvedMigration: false, allowAutoRotation: true },
          },
          switchRules: [
            makeRule({
              triggerKind: 'quota_exhausted',
              thresholdPercent: null,
              candidates: [
                {
                  harness: 'codex',
                  provider: 'codex',
                  accountFingerprint: 'default',
                  model: 'gpt-6.2-sol',
                  effort: 'medium',
                  minAvailableHeadroomPercent: 10,
                  allowPayAsYouGo: false,
                },
              ],
            }),
          ],
        },
      },
      coordinatorGenerations: rotationEngine.exportState().coordinatorGenerations,
    };

    const handoffPath = join(dir, 'handoff.md');
    writeFileSync(handoffPath, '# Handoff\nstate ok\n', 'utf8');

    const runtime = createContextGuardRuntime({
      getState: () => state,
      setState: (next) => { state = next; },
      persistState: async () => { await store.save(state); },
      getAudit: () => audit,
      rotationEngine,
      getAllowedWorkspaceRoots: () => [dir],
      getSafetyFlagsForProject: () => ({
        manualPaused: false,
        legacyConflictActive: false,
        quotaLatched: true,
        scheduleStopped: false,
        staleSafetyActive: false,
        dryRun: false,
      }),
      getProviderPolicy: (provider) =>
        provider === 'antigravity'
          ? { shouldStop: true, activeStopReasons: [{ kind: 'quota', code: '5h' }], quotaLatched: true, scheduleStopped: false }
          : { shouldStop: false, activeStopReasons: [], quotaLatched: false, scheduleStopped: false },
      getUsageWithFreshness: () => [
        mkFreshUsage('antigravity', 'default', 'antigravity:default:gemini-5h', 95, now),
        mkFreshUsage('codex', 'default', 'codex:default:session', 10, now),
      ],
      getAvailableModels: () => MODELS_CATALOG,
      notifyOperator: async (title, body) => { notifications.push({ title, body }); },
      verifyRotationCheckpoint: async () => ({
        ok: true,
        handoffPath,
        handoffHash: sha256Hex('# Handoff\nstate ok\n'),
        uncommittedStateVerified: true,
        hasUncommittedConflicts: false,
        reason: 'verified',
      }),
      listWorkersStrict: async () => ({ ok: true, items: [] }),
      listSessionsStrict: async () => ({
        ok: true,
        items: [{ orcaSessionId: 'sess_old_1', state: agyWorking ? 'working' : 'done' }],
      }),
      listRunTasksStrict: async () => ({ ok: true, items: [] }),
      listRunGatesStrict: async () => ({ ok: true, items: [] }),
      createRun: async () => ({ ok: true, runId: 'run_codex_2' }),
      launchFreshAgent: async () => ({
        ok: true,
        sessionId: 'sess_codex_2',
        kind: 'launched',
        worktreeId: wt,
        agent: 'codex',
      }),
      showAgentSession: async (sessionId) => ({
        ok: true,
        session: {
          orcaSessionId: sessionId,
          agent: 'codex',
          state: 'idle',
          worktreeId: wt,
          repo: 'repo',
          workspace: 'main',
          title: null,
          model: null,
          effort: null,
          provider: 'codex',
          accountFingerprint: 'default',
        },
      }),
      sendAgentMessage: async (sessionId, text) => {
        if (sessionId === 'sess_old_1' && text === COORDINATOR_RETIREMENT_PROMPT) {
          agyWorking = false;
        }
        return { ok: true, requestId: 'req_1' };
      },
      waitAgentTurn: async () => ({ ok: true, status: 'completed', outcome: 'done' }),
      buildDashboard: () => makeTestDashboard(runtime.buildSummary()),
      nowFn: () => now,
    });

    await runtime.reconcileRotations(now);
    await runtime.reconcileRotations(now + 1000);

    const rot = rotationEngine.listRotations()[0]!;
    assert.equal(rot.phase, 'blocked');
    assert.equal(rot.holdBothGenerations, true);
    assert.equal(rot.oldGenerationFenced, true);
    assert.equal(
      rotationEngine.getCoordinatorBinding(dir, 'run_old_1')?.status,
      'fenced',
      'old binding MUST stay fenced when old provider is stopped',
    );
    assert.ok(notifications.length >= 1);
    assert.ok(rotationEngine.listSwitchHistory().some((h) => h.outcome === 'held'));

    // Also verify handle-only launch (sessionId: null) is NOT treated as confirmed inactive.
    const dir2 = realpathSync(createTempDir('ug-p15-handle-'));
    const wt2 = `repo::${dir2}`;
    const eng2 = new GenerationRotationEngine();
    eng2.registerCoordinatorBinding({
      projectId: dir2,
      worktreeId: wt2,
      runId: 'run_h_old',
      coordinatorSessionId: 'sess_h_old',
      coordinatorHandle: null,
      harness: 'antigravity',
      provider: 'antigravity',
      accountFingerprint: 'default',
      model: 'gemini-4-neon',
      effort: 'high',
      effortSupport: 'supported',
      surface: 'chat',
      generation: 1,
      status: 'active',
      updatedAt: now,
    });
    let state2: PersistedGuardState = {
      ...createDefaultPersistedState(),
      config: {
        ...createDefaultPersistedState().config,
        dryRun: false,
        contextGuard: {
          defaultMode: 'observe_only',
          softHandoffTokenBudget: 8_000,
          projectOverrides: {
            [dir2]: { mode: 'active', approvedMigration: false, allowAutoRotation: true },
          },
        },
      },
      coordinatorGenerations: eng2.exportState().coordinatorGenerations,
    };
    const audit2 = new AuditLogger();
    const notes2: string[] = [];
    let launchCalls2 = 0;
    const handoffPath2 = join(dir2, 'handoff.md');
    writeFileSync(handoffPath2, '# Handoff\nstate ok\n', 'utf8');
    const rt2 = createContextGuardRuntime({
      getState: () => state2,
      setState: (next) => { state2 = next; },
      persistState: async () => {},
      getAudit: () => audit2,
      rotationEngine: eng2,
      getAllowedWorkspaceRoots: () => [dir2],
      getSafetyFlagsForProject: () => ({
        manualPaused: false,
        legacyConflictActive: false,
        quotaLatched: false,
        scheduleStopped: false,
        staleSafetyActive: false,
        dryRun: false,
      }),
      getUsageWithFreshness: () => [
        mkFreshUsage('antigravity', 'default', 'antigravity:default:gemini-5h', 50, now),
        mkFreshUsage('codex', 'default', 'codex:default:session', 10, now),
      ],
      getAvailableModels: () => MODELS_CATALOG,
      notifyOperator: async (title) => { notes2.push(title); },
      verifyRotationCheckpoint: async () => ({
        ok: true,
        handoffPath: handoffPath2,
        handoffHash: sha256Hex('# Handoff\nstate ok\n'),
        uncommittedStateVerified: true,
        hasUncommittedConflicts: false,
        reason: 'verified',
      }),
      listWorkersStrict: async () => ({ ok: true, items: [] }),
      listSessionsStrict: async () => ({ ok: true, items: [{ orcaSessionId: 'sess_h_old', state: 'done' }] }),
      listRunTasksStrict: async () => ({ ok: true, items: [] }),
      listRunGatesStrict: async () => ({ ok: true, items: [] }),
      createRun: async () => ({ ok: true, runId: 'run_h_new' }),
      launchFreshAgent: async () => {
        launchCalls2 += 1;
        return {
          ok: true,
          sessionId: null,
          handle: 'term_handle_only',
          kind: 'launched',
          worktreeId: wt2,
          agent: 'codex',
        };
      },
      sendAgentMessage: async () => ({ ok: true, requestId: 'req_h' }),
      waitAgentTurn: async () => ({ ok: true, status: 'completed', outcome: 'done' }),
      buildDashboard: () => makeTestDashboard(rt2.buildSummary()),
      nowFn: () => now,
    });
    const sw2 = await rt2.handleRequestSwitch({
      projectId: dir2,
      runId: 'run_h_old',
      target: {
        harness: 'codex',
        provider: 'codex',
        accountFingerprint: 'default',
        model: 'gpt-6.2-sol',
        effort: 'medium',
        minAvailableHeadroomPercent: 10,
        allowPayAsYouGo: false,
      },
    });
    assert.equal(launchCalls2, 1, 'must reach launch step to test handle-only rollback guard');
    assert.equal(sw2.ok, false);
    assert.equal(eng2.listRotations()[0]?.phase, 'blocked');
    assert.equal(eng2.listRotations()[0]?.holdBothGenerations, true);
    assert.ok(eng2.listSwitchHistory().some((h) => h.outcome === 'held'));
  });

  it('[P2-2] post-drain pre-launch recheck enforces pinned minAvailableHeadroomPercent', async () => {
    const dir = realpathSync(createTempDir('ug-p22-'));
    const wt = `repo::${dir}`;
    const now = 1_800_000_000_000;
    const audit = new AuditLogger();
    const rotationEngine = new GenerationRotationEngine();
    let codexUsedPercent = 20; // 80% headroom initially
    let launchCalls = 0;

    rotationEngine.registerCoordinatorBinding({
      projectId: dir,
      worktreeId: wt,
      runId: 'run_1',
      coordinatorSessionId: 'sess_1',
      coordinatorHandle: null,
      harness: 'antigravity',
      provider: 'antigravity',
      accountFingerprint: 'default',
      model: 'gemini-4-neon',
      effort: 'high',
      effortSupport: 'supported',
      surface: 'chat',
      generation: 1,
      status: 'active',
      updatedAt: now,
    });
    let state: PersistedGuardState = {
      ...createDefaultPersistedState(),
      config: {
        ...createDefaultPersistedState().config,
        dryRun: false,
        contextGuard: {
          defaultMode: 'observe_only',
          softHandoffTokenBudget: 8_000,
          projectOverrides: {
            [dir]: { mode: 'active', approvedMigration: false, allowAutoRotation: true },
          },
        },
      },
      coordinatorGenerations: rotationEngine.exportState().coordinatorGenerations,
    };
    const runtime = createContextGuardRuntime({
      getState: () => state,
      setState: (next) => { state = next; },
      persistState: async () => {},
      getAudit: () => audit,
      rotationEngine,
      getAllowedWorkspaceRoots: () => [dir],
      getSafetyFlagsForProject: () => ({
        manualPaused: false,
        legacyConflictActive: false,
        quotaLatched: false,
        scheduleStopped: false,
        staleSafetyActive: false,
        dryRun: false,
      }),
      getUsageWithFreshness: () => [
        mkFreshUsage('antigravity', 'default', 'antigravity:default:gemini-5h', 85, now),
        mkFreshUsage('codex', 'default', 'codex:default:session', codexUsedPercent, now),
      ],
      getAvailableModels: () => MODELS_CATALOG,
      listWorkersStrict: async () => ({
        ok: true,
        items:
          codexUsedPercent < 90
            ? [
                {
                  dispatchId: 'd1',
                  runId: 'run_1',
                  taskId: 't1',
                  worktreeId: wt,
                  agent: 'codex',
                  model: 'gpt-6.2-sol',
                  hostKind: 'chat',
                  outcome: null,
                  activity: 'working',
                  liveness: 'live',
                  completedAt: null,
                  title: 'Working task',
                  role: 'worker',
                  owned: true,
                },
              ]
            : [],
      }),
      listSessionsStrict: async () => ({ ok: true, items: [{ orcaSessionId: 'sess_1', state: 'done' }] }),
      listRunTasksStrict: async () => ({ ok: true, items: [] }),
      listRunGatesStrict: async () => ({ ok: true, items: [] }),
      launchFreshAgent: async () => {
        launchCalls += 1;
        return { ok: true, sessionId: 'sess_2', kind: 'launched', worktreeId: wt, agent: 'codex' };
      },
      buildDashboard: () => makeTestDashboard(runtime.buildSummary()),
      nowFn: () => now,
    });

    const started = await runtime.handleRequestSwitch({
      projectId: dir,
      runId: 'run_1',
      target: {
        harness: 'codex',
        provider: 'codex',
        accountFingerprint: 'default',
        model: 'gpt-6.2-sol',
        effort: 'medium',
        minAvailableHeadroomPercent: 30,
        allowPayAsYouGo: false,
      },
    });
    assert.equal(started.rotation?.requestedTarget?.minAvailableHeadroomPercent, 30);
    assert.equal(started.rotation?.requestedTarget?.allowPayAsYouGo, false);

    // During drain, codex headroom drops from 80% -> 5% (used=95%).
    codexUsedPercent = 95;
    await runtime.reconcileRotations(now + 1000);
    assert.equal(launchCalls, 0, 'must NOT launch when headroom dropped below pinned 30% during drain');
    assert.equal(rotationEngine.listRotations()[0]?.phase, 'blocked');
    assert.equal(rotationEngine.listRotations()[0]?.blockReason, 'target_provider_unavailable');
  });

  it('[P2-3] handleSaveSwitchRule enforces max 20 global/project rules and compactDashboardForPanel guarantees hard byte cap', async () => {
    const dir = realpathSync(createTempDir('ug-p23-'));
    const now = 1_800_000_000_000;
    const audit = new AuditLogger();
    const rotationEngine = new GenerationRotationEngine();
    let state: PersistedGuardState = {
      ...createDefaultPersistedState(),
      config: {
        ...createDefaultPersistedState().config,
        dryRun: false,
        contextGuard: {
          defaultMode: 'observe_only',
          softHandoffTokenBudget: 8_000,
          projectOverrides: {},
        },
      },
    };
    const runtime = createContextGuardRuntime({
      getState: () => state,
      setState: (next) => { state = next; },
      persistState: async () => {},
      getAudit: () => audit,
      rotationEngine,
      getAllowedWorkspaceRoots: () => [dir],
      getSafetyFlagsForProject: () => ({
        manualPaused: false,
        legacyConflictActive: false,
        quotaLatched: false,
        scheduleStopped: false,
        staleSafetyActive: false,
        dryRun: false,
      }),
      getAvailableModels: () => MODELS_CATALOG,
      buildDashboard: () => makeTestDashboard(runtime.buildSummary()),
      nowFn: () => now,
    });

    for (let i = 0; i < 20; i += 1) {
      const r = await runtime.handleSaveSwitchRule(makeRule({ id: `g_${i}`, scope: 'global', projectKey: null }));
      assert.equal(r.ok, true);
    }
    const g21 = await runtime.handleSaveSwitchRule(makeRule({ id: 'g_20', scope: 'global', projectKey: null }));
    assert.equal(g21.ok, false);
    assert.equal(g21.reason, 'max_switch_rules_exceeded');
    // Updating existing rule at cap stays allowed.
    const gUpdate = await runtime.handleSaveSwitchRule(makeRule({ id: 'g_0', name: 'Updated', scope: 'global', projectKey: null }));
    assert.equal(gUpdate.ok, true);

    for (let i = 0; i < 20; i += 1) {
      const r = await runtime.handleSaveSwitchRule(makeRule({ id: `p_${i}`, scope: 'project', projectKey: dir }));
      assert.equal(r.ok, true);
    }
    const p21 = await runtime.handleSaveSwitchRule(makeRule({ id: 'p_20', scope: 'project', projectKey: dir }));
    assert.equal(p21.ok, false);
    assert.equal(p21.reason, 'max_switch_rules_exceeded');

    // Huge duplicated switchRules across config & contextGuard MUST compact under PANEL_DASHBOARD_SOFT_MAX_BYTES.
    const hugeRules = Array.from({ length: 100 }, (_, i) =>
      makeRule({ id: `huge_${i}`, name: 'N'.repeat(90), scope: 'global', projectKey: null }),
    );
    const hugeOverrides: Record<string, { mode: 'active'; approvedMigration: boolean; allowAutoRotation: boolean; switchRules: CoordinatorSwitchRule[] }> = {};
    for (let i = 0; i < 50; i += 1) {
      hugeOverrides[`/repo/p${i}`] = {
        mode: 'active',
        approvedMigration: false,
        allowAutoRotation: true,
        switchRules: hugeRules,
      };
    }
    const hugeCg = {
      defaultMode: 'observe_only' as const,
      softHandoffTokenBudget: 8_000,
      projectOverrides: hugeOverrides,
      switchRules: hugeRules,
    };
    const hugeDashboard: DashboardSnapshot = {
      ...makeTestDashboard({
        config: hugeCg,
        coordinatorBindings: [],
        observations: [],
        rotations: [],
        migrations: [],
        efficacy: {
          zeroChangeSkips: 0,
          archivedTasksCount: 0,
          estimatedMigrationSavingsTokens: 0,
          monitoringAiCalls: 0,
        },
        switchRules: hugeRules,
        switchOrigins: [],
        switchHistory: [],
        upstreamCapabilities: [],
      }),
      config: { ...createDefaultPersistedState().config, contextGuard: hugeCg },
    };
    const rawSize = Buffer.byteLength(JSON.stringify(hugeDashboard), 'utf8');
    assert.ok(rawSize > 256 * 1024, `expected raw > 256 KiB, got ${rawSize}`);
    const compacted = compactDashboardForPanel(hugeDashboard);
    const compactedSize = Buffer.byteLength(JSON.stringify(compacted), 'utf8');
    assert.ok(
      compactedSize <= PANEL_DASHBOARD_SOFT_MAX_BYTES,
      `expected compacted <= ${PANEL_DASHBOARD_SOFT_MAX_BYTES}, got ${compactedSize}`,
    );
  });

  it('Task A1: checkLaunchAccountAndProviderSupport blocks route mismatches, multi-account ambiguity, unavailable and non-active accounts', () => {
    // Claude / Z.ai vs Anthropic billing route mismatches
    assert.deepEqual(
      checkLaunchAccountAndProviderSupport({
        harness: 'claude',
        provider: 'zai-glm',
        accountFingerprint: 'default',
        claudeRoutedToZai: false,
        managedAccounts: null,
      }),
      { ok: false, reason: 'provider_route_mismatch:claude_not_routed_to_zai' },
    );
    assert.deepEqual(
      checkLaunchAccountAndProviderSupport({
        harness: 'claude',
        provider: 'anthropic',
        accountFingerprint: 'default',
        claudeRoutedToZai: true,
        managedAccounts: null,
      }),
      { ok: false, reason: 'provider_route_mismatch:claude_routed_to_zai' },
    );

    // Ambiguous multi-account host with default/empty account
    assert.deepEqual(
      checkLaunchAccountAndProviderSupport({
        harness: 'codex',
        provider: 'codex',
        accountFingerprint: '',
        claudeRoutedToZai: false,
        managedAccounts: {
          ok: true,
          byAgent: {
            codex: {
              agent: 'codex',
              activeAccountId: null,
              accounts: [
                { id: 'acct_a', label: 'A', active: false, plan: null, authMode: null },
                { id: 'acct_b', label: 'B', active: false, plan: null, authMode: null },
              ],
            },
          },
        },
      }),
      { ok: false, reason: 'ambiguous_multi_account_host' },
    );

    // Unavailable requested account
    assert.deepEqual(
      checkLaunchAccountAndProviderSupport({
        harness: 'codex',
        provider: 'codex',
        accountFingerprint: 'acct_missing',
        claudeRoutedToZai: false,
        managedAccounts: {
          ok: true,
          byAgent: {
            codex: {
              agent: 'codex',
              activeAccountId: 'acct_a',
              accounts: [{ id: 'acct_a', label: 'A', active: true, plan: null, authMode: null }],
            },
          },
        },
      }),
      { ok: false, reason: 'requested_account_unavailable' },
    );

    // Non-active managed account -> fail-closed (never silently fall back!)
    assert.deepEqual(
      checkLaunchAccountAndProviderSupport({
        harness: 'codex',
        provider: 'codex',
        accountFingerprint: 'acct_b',
        claudeRoutedToZai: false,
        managedAccounts: {
          ok: true,
          byAgent: {
            codex: {
              agent: 'codex',
              activeAccountId: 'acct_a',
              accounts: [
                { id: 'acct_a', label: 'A', active: true, plan: null, authMode: null },
                { id: 'acct_b', label: 'B', active: false, plan: null, authMode: null },
              ],
            },
          },
        },
      }),
      { ok: false, reason: 'per_launch_account_selection_unsupported' },
    );
  });

  it('Task A1: single-account Usage inference fails closed (inferred_only) and pre-launch gate blocks non-active account with 0 launches', async () => {
    const inferred = resolveObservedLaunchIdentity({
      observedHarness: 'codex',
      observedModel: 'gpt-6.2-sol',
      observedProvider: 'codex',
      observedProviderProvenance: 'observed_runtime',
      observedAccountFingerprint: null,
      newSessionId: 'sess_inf',
      newHandle: null,
      observedIdentities: {},
      latestUsage: [
        {
          provider: 'codex',
          accountFingerprint: 'acct_only',
          status: 'ok',
          readAt: 1_800_000_000_000,
          sourceUpdatedAt: 1_800_000_000_000,
          serverTimestampAvailable: true,
          source: 'orca-cli',
          windows: [],
        },
      ],
      expectedAccountFingerprint: 'acct_only',
      claudeRoutedToZai: false,
    });
    assert.equal(inferred.accountFingerprint, 'acct_only');
    assert.equal(inferred.accountProvenance, 'inferred_usage');

    // End-to-end pre-launch gate: non-active explicit account blocks BEFORE launch (0 launches).
    const dirPre = realpathSync(createTempDir('ug-a1-prelaunch-'));
    const wtPre = `wt::${dirPre}`;
    writeTestHandoffFile(dirPre);
    const enginePre = new GenerationRotationEngine();
    enginePre.registerCoordinatorBinding({
      projectId: 'proj-a1-pre',
      worktreeId: wtPre,
      runId: 'run_old',
      coordinatorSessionId: 'sess_old',
      coordinatorHandle: null,
      harness: 'codex',
      provider: 'codex',
      accountFingerprint: 'acct_b',
      model: 'gpt-6.2-sol',
      effort: 'high',
      effortSupport: 'supported',
      surface: 'chat',
      generation: 1,
      status: 'active',
      updatedAt: 1_800_000_000_000,
    });
    const memPre = createMemoryStorage();
    const storePre = new PersistentGuardStore(memPre.backend);
    const auditPre = new AuditLogger({ nowFn: () => 1_800_000_000_000 });
    let statePre: PersistedGuardState = {
      ...createDefaultPersistedState(),
      config: {
        ...createDefaultPersistedState().config,
        dryRun: false,
        contextGuard: {
          defaultMode: 'observe_only',
          softHandoffTokenBudget: 8_000,
          projectOverrides: {
            'proj-a1-pre': { mode: 'active', approvedMigration: true, allowAutoRotation: true },
          },
        },
      },
    };
    let launchCallsPre = 0;
    const rtPre = createContextGuardRuntime({
      getState: () => statePre,
      setState: (n) => { statePre = n; },
      persistState: async () => { await storePre.save(statePre); },
      getAudit: () => auditPre,
      rotationEngine: enginePre,
      getAllowedWorkspaceRoots: () => [dirPre],
      getSafetyFlagsForProject: () => ({
        manualPaused: false,
        legacyConflictActive: false,
        quotaLatched: false,
        scheduleStopped: false,
        staleSafetyActive: false,
        dryRun: false,
      }),
      listWorkersStrict: async () => ({ ok: true, items: [] }),
      listSessionsStrict: async () => ({ ok: true, items: [{ orcaSessionId: 'sess_old', state: 'done', worktreeId: wtPre }] }),
      listRunTasksStrict: async () => ({ ok: true, items: [] }),
      listRunGatesStrict: async () => ({ ok: true, items: [] }),
      sendAgentMessage: async () => ({ ok: true }),
      listManagedAccounts: async () => ({
        ok: true,
        byAgent: {
          codex: {
            agent: 'codex',
            activeAccountId: 'acct_a',
            accounts: [
              { id: 'acct_a', label: 'A', active: true, plan: null, authMode: null },
              { id: 'acct_b', label: 'B', active: false, plan: null, authMode: null },
            ],
          },
        },
      }),
      launchFreshAgent: async () => {
        launchCallsPre += 1;
        return { ok: true, sessionId: 'sess_should_not_launch', kind: 'launched' };
      },
      buildDashboard: () => makeTestDashboard(rtPre.buildSummary()),
      nowFn: () => 1_800_000_000_000,
    });
    const resPre = await rtPre.handleRequestRotation({ projectId: 'proj-a1-pre', runId: 'run_old' });
    assert.equal(resPre.ok, false);
    assert.equal(resPre.reason, 'per_launch_account_selection_unsupported');
    assert.equal(launchCallsPre, 0);
    assert.equal(
      auditPre.list().some((e) => e.reasonCodes.includes('per_launch_account_selection_unsupported')),
      true,
    );

    // End-to-end post-launch verification: single-account Usage fallback fails closed as inferred_only.
    const dirInf = realpathSync(createTempDir('ug-a1-inf-'));
    const wtInf = `wt::${dirInf}`;
    writeTestHandoffFile(dirInf);
    const engineInf = new GenerationRotationEngine();
    engineInf.registerCoordinatorBinding({
      projectId: 'proj-a1-inf',
      worktreeId: wtInf,
      runId: 'run_old',
      coordinatorSessionId: 'sess_old',
      coordinatorHandle: null,
      harness: 'codex',
      provider: 'codex',
      accountFingerprint: 'acct_only',
      model: 'gpt-6.2-sol',
      effort: 'high',
      effortSupport: 'supported',
      surface: 'chat',
      generation: 1,
      status: 'active',
      updatedAt: 1_800_000_000_000,
    });
    const memInf = createMemoryStorage();
    const storeInf = new PersistentGuardStore(memInf.backend);
    const auditInf = new AuditLogger({ nowFn: () => 1_800_000_000_000 });
    let stateInf: PersistedGuardState = {
      ...createDefaultPersistedState(),
      config: {
        ...createDefaultPersistedState().config,
        dryRun: false,
        contextGuard: {
          defaultMode: 'observe_only',
          softHandoffTokenBudget: 8_000,
          projectOverrides: {
            'proj-a1-inf': { mode: 'active', approvedMigration: true, allowAutoRotation: true },
          },
        },
      },
    };
    const sentInf: string[] = [];
    const rtInf = createContextGuardRuntime({
      getState: () => stateInf,
      setState: (n) => { stateInf = n; },
      persistState: async () => { await storeInf.save(stateInf); },
      getAudit: () => auditInf,
      rotationEngine: engineInf,
      getAllowedWorkspaceRoots: () => [dirInf],
      getSafetyFlagsForProject: () => ({
        manualPaused: false,
        legacyConflictActive: false,
        quotaLatched: false,
        scheduleStopped: false,
        staleSafetyActive: false,
        dryRun: false,
      }),
      listWorkersStrict: async () => ({ ok: true, items: [] }),
      listSessionsStrict: async () => ({ ok: true, items: [{ orcaSessionId: 'sess_old', state: 'done', worktreeId: wtInf }] }),
      listRunTasksStrict: async () => ({ ok: true, items: [] }),
      listRunGatesStrict: async () => ({ ok: true, items: [] }),
      listManagedAccounts: async () => ({
        ok: true,
        byAgent: {
          codex: {
            agent: 'codex',
            activeAccountId: 'acct_only',
            accounts: [{ id: 'acct_only', label: 'Only', active: true, plan: null, authMode: null }],
          },
        },
      }),
      getLatestUsageSnapshots: () => [
        {
          provider: 'codex',
          accountFingerprint: 'acct_only',
          status: 'ok',
          readAt: 1_800_000_000_000,
          sourceUpdatedAt: 1_800_000_000_000,
          serverTimestampAvailable: true,
          source: 'orca-cli',
          windows: [],
        },
      ],
      showAgentSession: async (sid) => ({
        ok: true,
        session: {
          orcaSessionId: sid,
          agent: 'codex',
          state: 'idle',
          worktreeId: wtInf,
          repo: 'repo',
          workspace: 'main',
          title: null,
          model: 'gpt-6.2-sol',
          modelSource: 'runtime',
          effort: 'high',
          effortSource: 'runtime',
          provider: 'codex',
          providerSource: 'runtime',
          accountFingerprint: null,
          accountSource: 'none',
        },
      }),
      launchFreshAgent: async (params) => ({
        ok: true,
        sessionId: 'sess_inf_new',
        kind: 'launched',
        worktreeId: params.worktreeId,
        agent: params.agent,
        model: params.model,
        modelSource: 'runtime',
        effort: params.effort,
        effortSource: 'runtime',
        provider: 'codex',
        providerSource: 'runtime',
        accountFingerprint: null,
        accountSource: 'none',
      }),
      sendAgentMessage: async (sid) => {
        sentInf.push(sid);
        return { ok: true };
      },
      buildDashboard: () => makeTestDashboard(rtInf.buildSummary()),
      nowFn: () => 1_800_000_000_000,
    });
    const resInf = await rtInf.handleRequestRotation({ projectId: 'proj-a1-inf', runId: 'run_old' });
    assert.equal(resInf.ok, false);
    assert.equal(resInf.reason, 'post_launch_settings_unverified');
    assert.equal(resInf.rotation?.postLaunchVerification?.ok, false);
    assert.equal(resInf.rotation?.postLaunchVerification?.verificationLevel, 'inferred_only');
    assert.deepEqual(resInf.rotation?.postLaunchVerification?.inferredOnlyFields, [
      'inferred_account_fingerprint',
    ]);
    assert.equal(sentInf.length, 0);
  });

  it('Task A4: [P1-1]/[P1-2] checkLaunchAccountAndProviderSupport blocks failed listing on default, duplicate labels, and unapproved PAYG accounts', () => {
    // [P1-1] Account listing failure blocks even "" and "default".
    for (const acct of ['', 'default']) {
      assert.deepEqual(
        checkLaunchAccountAndProviderSupport({
          harness: 'codex',
          provider: 'codex',
          accountFingerprint: acct,
          claudeRoutedToZai: false,
          managedAccounts: { ok: false, error: 'malformed_managed_accounts_payload' },
        }),
        { ok: false, reason: 'account_listing_unavailable' },
      );
    }

    // [P1-1] Duplicate label fails closed with ambiguous_account_label; exact id match still wins.
    const dupLabelAccounts = {
      ok: true as const,
      byAgent: {
        codex: {
          agent: 'codex',
          activeAccountId: 'acct_1',
          accounts: [
            { id: 'acct_1', label: 'Shared', active: true, plan: 'pro', authMode: 'oauth' },
            { id: 'acct_2', label: 'Shared', active: false, plan: 'pro', authMode: 'oauth' },
          ],
        },
      },
    };
    assert.deepEqual(
      checkLaunchAccountAndProviderSupport({
        harness: 'codex',
        provider: 'codex',
        accountFingerprint: 'Shared',
        claudeRoutedToZai: false,
        managedAccounts: dupLabelAccounts,
      }),
      { ok: false, reason: 'ambiguous_account_label' },
    );
    assert.deepEqual(
      checkLaunchAccountAndProviderSupport({
        harness: 'codex',
        provider: 'codex',
        accountFingerprint: 'acct_1',
        claudeRoutedToZai: false,
        managedAccounts: dupLabelAccounts,
      }),
      { ok: true, reason: null },
    );

    // [P1-2] Active PAYG/API-key account blocked unless allowPayAsYouGo === true.
    for (const paygAcct of [
      { id: 'a1', label: 'Key', active: true, plan: 'api_key', authMode: null },
      { id: 'a1', label: 'Key', active: true, plan: 'payg', authMode: null },
      { id: 'a1', label: 'Key', active: true, plan: 'pay-as-you-go', authMode: null },
      { id: 'a1', label: 'Key', active: true, plan: 'usage_based', authMode: null },
      { id: 'a1', label: 'Key', active: true, plan: 'byok', authMode: null },
      { id: 'a1', label: 'Key', active: true, plan: 'standard', authMode: 'api-key' },
    ]) {
      const accounts = {
        ok: true as const,
        byAgent: {
          codex: {
            agent: 'codex',
            activeAccountId: 'a1',
            accounts: [paygAcct],
          },
        },
      };
      assert.deepEqual(
        checkLaunchAccountAndProviderSupport({
          harness: 'codex',
          provider: 'codex',
          accountFingerprint: 'default',
          claudeRoutedToZai: false,
          managedAccounts: accounts,
          allowPayAsYouGo: false,
        }),
        { ok: false, reason: 'active_account_payg_unapproved' },
      );
      assert.deepEqual(
        checkLaunchAccountAndProviderSupport({
          harness: 'codex',
          provider: 'codex',
          accountFingerprint: 'default',
          claudeRoutedToZai: false,
          managedAccounts: accounts,
          allowPayAsYouGo: true,
        }),
        { ok: true, reason: null },
      );
    }
  });

  it('Task A4: [P1-2]/[P2-2] catches post-createRun host account switch and safely sends rollback continue prompt (or holds when old provider stopped)', async () => {
    const dir = realpathSync(createTempDir('ug-a4-race-'));
    const wt = `wt::${dir}`;
    writeTestHandoffFile(dir);
    const runScenario = async (opts: { readonly oldProviderStopped: boolean }) => {
      const engine = new GenerationRotationEngine();
      engine.registerCoordinatorBinding({
        projectId: 'proj-a4-race',
        worktreeId: wt,
        runId: 'run_old',
        coordinatorSessionId: 'sess_old',
        coordinatorHandle: null,
        harness: 'codex',
        provider: 'codex',
        accountFingerprint: 'acct_a',
        model: 'gpt-6.2-sol',
        effort: 'medium',
        effortSupport: 'supported',
        surface: 'chat',
        generation: 1,
        status: 'active',
        updatedAt: 1_800_000_000_000,
      });
      const mem = createMemoryStorage();
      const store = new PersistentGuardStore(mem.backend);
      const audit = new AuditLogger({ nowFn: () => 1_800_000_000_000 });
      let state: PersistedGuardState = {
        ...createDefaultPersistedState(),
        config: {
          ...createDefaultPersistedState().config,
          dryRun: false,
          contextGuard: {
            defaultMode: 'observe_only',
            softHandoffTokenBudget: 8_000,
            projectOverrides: {
              'proj-a4-race': { mode: 'active', approvedMigration: true, allowAutoRotation: true },
            },
          },
        },
      };
      let oldState: string = 'working';
      let oldProviderStoppedNow = false;
      let accountCalls = 0;
      let launchCalls = 0;
      const sent: Array<{ sid: string; text: string }> = [];
      const notifications: string[] = [];
      const txRegistry = new ControlTransactionRegistry();
      let txRegisteredForContinue = false;

      const rt = createContextGuardRuntime({
        getState: () => state,
        setState: (n) => { state = n; },
        persistState: async () => { await store.save(state); },
        getAudit: () => audit,
        rotationEngine: engine,
        getAllowedWorkspaceRoots: () => [dir],
        getSafetyFlagsForProject: () => ({
          manualPaused: false,
          legacyConflictActive: false,
          quotaLatched: false,
          scheduleStopped: false,
          staleSafetyActive: false,
          dryRun: false,
        }),
        getProviderPolicy: () =>
          oldProviderStoppedNow
            ? {
                shouldStop: true,
                activeStopReasons: [{ kind: 'quota', code: 'quota_hit' }],
                quotaLatched: true,
                scheduleStopped: false,
              }
            : null,
        listWorkersStrict: async () => ({ ok: true, items: [] }),
        listSessionsStrict: async () => ({
          ok: true,
          items: [{ orcaSessionId: 'sess_old', state: oldState, worktreeId: wt }],
        }),
        listRunTasksStrict: async () => ({ ok: true, items: [] }),
        listRunGatesStrict: async () => ({ ok: true, items: [] }),
        listManagedAccounts: async () => {
          accountCalls += 1;
          // 1st call (pre-launch): acct_a active. 2nd call (post-createRun): host flipped to PAYG acct_b!
          const isSecond = accountCalls >= 2;
          return {
            ok: true,
            byAgent: {
              codex: {
                agent: 'codex',
                activeAccountId: isSecond ? 'acct_b' : 'acct_a',
                accounts: [
                  { id: 'acct_a', label: 'Sub', active: !isSecond, plan: 'pro', authMode: 'oauth' },
                  { id: 'acct_b', label: 'Payg', active: isSecond, plan: 'api_key', authMode: 'api-key' },
                ],
              },
            },
          };
        },
        listAgentModels: async () => ({
          ok: true,
          items: [
            {
              id: 'gpt-6.2-sol',
              resolvedModel: 'gpt-6.2-sol',
              label: 'GPT 6.2 Sol',
              isDefault: false,
              efforts: ['low', 'medium', 'high'],
              effortsKnown: true,
            },
          ],
        }),
        getUsageWithFreshness: () => [
          {
            snapshot: {
              provider: 'codex',
              accountFingerprint: 'acct_a',
              status: 'ok',
              readAt: 1_800_000_000_000,
              sourceUpdatedAt: 1_800_000_000_000,
              serverTimestampAvailable: true,
              source: 'orca-cli',
              windows: [
                {
                  quotaKey: 'session_5h',
                  windowKind: 'session',
                  label: '5h',
                  usedPercent: 10,
                  windowMinutes: 300,
                  resetsAt: 1_800_018_000_000,
                  resetText: null,
                  estimatedOnly: false,
                },
              ],
            },
            freshness: {
              state: 'fresh',
              ageMs: 0,
              dataAgeMs: 0,
              allowAutoResume: true,
              triggerStaleSafetyStop: false,
              reason: 'within_ttl',
            },
          },
        ],
        createRun: async () => {
          if (opts.oldProviderStopped) {
            oldProviderStoppedNow = true;
          }
          return { ok: true, runId: 'run_new' };
        },
        registerControlTransaction: (input) => {
          if (input.kind === 'continue' && input.expectedPayload === COORDINATOR_ROLLBACK_CONTINUE_PROMPT) {
            txRegisteredForContinue = true;
          }
          const id = txRegistry.register(input);
          return () => txRegistry.release(id);
        },
        sendAgentMessage: async (sid, text) => {
          sent.push({ sid, text });
          if (text.includes('RETIRED')) oldState = 'done';
          return { ok: true };
        },
        launchFreshAgent: async () => {
          launchCalls += 1;
          return { ok: true, sessionId: 'sess_bad', kind: 'launched' };
        },
        notifyOperator: async (title) => {
          notifications.push(title);
        },
        buildDashboard: () => makeTestDashboard(rt.buildSummary()),
        nowFn: () => 1_800_000_000_000,
      });

      // Tick 1: starts switch while old session is working -> sends cooperative retirement stop.
      const first = await rt.handleRequestSwitch({
        projectId: 'proj-a4-race',
        runId: 'run_old',
        target: {
          harness: 'codex',
          provider: 'codex',
          accountFingerprint: 'acct_a',
          model: 'gpt-6.2-sol',
          effort: 'high',
          minAvailableHeadroomPercent: 10,
          allowPayAsYouGo: false,
        },
      });
      assert.equal(first.rotation !== null, true, `Switch should start rotation (got reason=${first.reason})`);
      let res: {
        readonly ok: boolean;
        readonly reason: string;
        readonly rotation: ReturnType<GenerationRotationEngine['listRotations']>[number] | null;
      } = first;
      if (accountCalls === 0) {
        // Tick 2: old session is now 'done' -> fences old -> pre-launch gate passes -> createRun -> post-createRun catches account flip!
        await rt.reconcileRotations(1_800_000_000_000);
        const rot = engine.listRotations()[0] ?? null;
        res = {
          ok: rot?.phase === 'committed',
          reason: rot?.blockReason ?? rot?.rollbackReason ?? rot?.holdReason ?? 'unknown',
          rotation: rot,
        };
      }
      return { res, engine, accountCalls, launchCalls, sent, notifications, txRegisteredForContinue };
    };

    const safe = await runScenario({ oldProviderStopped: false });
    assert.equal(safe.accountCalls, 2);
    assert.equal(safe.launchCalls, 0);
    assert.equal(safe.res.ok, false);
    assert.equal(safe.res.rotation?.phase, 'rolled_back');
    assert.match(
      safe.engine.listSwitchHistory()[0]?.reason ?? '',
      /per_launch_account_selection_unsupported/,
    );
    assert.equal(safe.engine.getCoordinatorBinding('proj-a4-race', 'run_old')?.status, 'active');
    assert.equal(safe.txRegisteredForContinue, true);
    assert.equal(safe.sent.some((m) => m.text === COORDINATOR_ROLLBACK_CONTINUE_PROMPT), true);

    const stopped = await runScenario({ oldProviderStopped: true });
    assert.equal(stopped.accountCalls, 2);
    assert.equal(stopped.launchCalls, 0);
    assert.equal(stopped.res.ok, false);
    assert.equal(stopped.engine.getCoordinatorBinding('proj-a4-race', 'run_old')?.status, 'fenced');
    assert.equal(stopped.sent.some((m) => m.text === COORDINATOR_ROLLBACK_CONTINUE_PROMPT), false);
    assert.equal(stopped.notifications.length > 0, true);
    assert.equal(stopped.engine.listSwitchHistory()[0]?.outcome, 'held');
  });

  it('Task A4: [P1-3]/[P1-4] receipt-only identity stays admitted_launch and configured_only provider blocks boot prompt', async () => {
    // [P1-3] Receipt-only launch (showAgentSession fails, no runtime telemetry) -> admitted_launch (never verified)
    const dirRec = realpathSync(createTempDir('ug-a4-rec-'));
    writeTestHandoffFile(dirRec);
    const wtRec = `wt::${dirRec}`;
    const engRec = new GenerationRotationEngine();
    engRec.registerCoordinatorBinding({
      projectId: 'proj-a4-rec',
      worktreeId: wtRec,
      runId: 'run_old',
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
      updatedAt: 1_800_000_000_000,
    });
    const memRec = createMemoryStorage();
    const storeRec = new PersistentGuardStore(memRec.backend);
    const auditRec = new AuditLogger({ nowFn: () => 1_800_000_000_000 });
    let stateRec: PersistedGuardState = {
      ...createDefaultPersistedState(),
      config: {
        ...createDefaultPersistedState().config,
        dryRun: false,
        contextGuard: {
          defaultMode: 'observe_only',
          softHandoffTokenBudget: 8_000,
          projectOverrides: {
            'proj-a4-rec': { mode: 'active', approvedMigration: true, allowAutoRotation: true },
          },
        },
      },
    };
    const rtRec: ReturnType<typeof createContextGuardRuntime> = createContextGuardRuntime({
      getState: () => stateRec,
      setState: (n) => { stateRec = n; },
      persistState: async () => { await storeRec.save(stateRec); },
      getAudit: () => auditRec,
      rotationEngine: engRec,
      getAllowedWorkspaceRoots: () => [dirRec],
      getSafetyFlagsForProject: () => ({
        manualPaused: false,
        legacyConflictActive: false,
        quotaLatched: false,
        scheduleStopped: false,
        staleSafetyActive: false,
        dryRun: false,
      }),
      listWorkersStrict: async () => ({ ok: true, items: [] }),
      listSessionsStrict: async () => ({
        ok: true,
        items: [{ orcaSessionId: 'sess_old', state: 'done', worktreeId: wtRec }],
      }),
      listRunTasksStrict: async () => ({ ok: true, items: [] }),
      listRunGatesStrict: async () => ({ ok: true, items: [] }),
      listManagedAccounts: async () => ({
        ok: true,
        byAgent: {
          codex: {
            agent: 'codex',
            activeAccountId: 'acct_a',
            accounts: [{ id: 'acct_a', label: 'A', active: true, plan: 'pro', authMode: 'oauth' }],
          },
        },
      }),
      showAgentSession: async () => ({ ok: false, error: 'unavailable' }),
      launchFreshAgent: async (params) => ({
        ok: true,
        sessionId: 'sess_rec_only',
        kind: 'launched',
        worktreeId: params.worktreeId,
        agent: params.agent,
        provider: 'codex',
        providerSource: 'runtime',
        accountFingerprint: 'acct_a',
        accountSource: 'runtime',
        model: params.model,
        modelSource: 'runtime',
        effort: params.effort,
        effortSource: 'runtime',
      }),
      sendAgentMessage: async () => ({ ok: true }),
      buildDashboard: () => makeTestDashboard(rtRec.buildSummary()),
      nowFn: () => 1_800_000_000_000,
    });
    const rRec = await rtRec.handleRequestRotation({ projectId: 'proj-a4-rec', runId: 'run_old' });
    assert.equal(rRec.ok, true);
    assert.equal(rRec.rotation?.postLaunchVerification?.verificationLevel, 'admitted_only');
    for (const f of ['sessionId', 'worktreeId', 'harness'] as const) {
      const detail: { readonly field: string; readonly provenance: string } | undefined =
        rRec.rotation?.postLaunchVerification?.fieldVerifications.find(
          (d: { readonly field: string; readonly provenance: string }) => d.field === f,
        );
      assert.equal(detail?.provenance, 'admitted_launch', `Expected ${f} to be admitted_launch`);
    }

    // [P1-4] customEndpoint-only provider (configured_intent) fails closed and blocks boot prompt.
    const dirCfg = realpathSync(createTempDir('ug-a4-cfg-'));
    const handoffCfg = writeTestHandoffFile(dirCfg);
    const claudeProjectsDir = join(dirCfg, '.claude-projects');
    const encoded = dirCfg.replace(/[^a-zA-Z0-9]/g, '-');
    const sessionDir = join(claudeProjectsDir, encoded);
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(
      join(sessionDir, 'sess_cfg_new.jsonl'),
      [
        JSON.stringify({
          type: 'api-request-route',
          sessionId: 'sess_cfg_new',
          cwd: dirCfg,
          provider: 'customEndpoint',
        }),
        JSON.stringify({
          type: 'assistant',
          sessionId: 'sess_cfg_new',
          cwd: dirCfg,
          effort: 'high',
          message: { id: 'msg_1', model: 'glm-5.3-flash', usage: { input_tokens: 200 } },
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    const wtCfg = `wt::${dirCfg}`;
    const engCfg = new GenerationRotationEngine();
    engCfg.registerCoordinatorBinding({
      projectId: 'proj-a4-cfg',
      worktreeId: wtCfg,
      runId: 'run_old',
      coordinatorSessionId: 'sess_old',
      coordinatorHandle: null,
      harness: 'claude',
      provider: 'zai-glm',
      accountFingerprint: 'default',
      model: 'glm-5.3-flash',
      effort: 'high',
      effortSupport: 'supported',
      surface: 'chat',
      generation: 1,
      status: 'active',
      updatedAt: 1_800_000_000_000,
    });
    const memCfg = createMemoryStorage();
    const storeCfg = new PersistentGuardStore(memCfg.backend);
    const auditCfg = new AuditLogger({ nowFn: () => 1_800_000_000_000 });
    let stateCfg: PersistedGuardState = {
      ...createDefaultPersistedState(),
      config: {
        ...createDefaultPersistedState().config,
        dryRun: false,
        contextGuard: {
          defaultMode: 'observe_only',
          softHandoffTokenBudget: 8_000,
          projectOverrides: {
            'proj-a4-cfg': { mode: 'active', approvedMigration: true, allowAutoRotation: true },
          },
        },
      },
    };
    const sentCfg: string[] = [];
    const rtCfg: ReturnType<typeof createContextGuardRuntime> = createContextGuardRuntime({
      getState: () => stateCfg,
      setState: (n) => { stateCfg = n; },
      persistState: async () => { await storeCfg.save(stateCfg); },
      getAudit: () => auditCfg,
      rotationEngine: engCfg,
      getAllowedWorkspaceRoots: () => [dirCfg],
      isClaudeRoutedToZai: () => true,
      claudeProjectsDir,
      verifyRotationCheckpoint: async () => ({
        ok: true,
        handoffPath: handoffCfg.absPath,
        handoffHash: handoffCfg.sha256,
        uncommittedStateVerified: true,
        hasUncommittedConflicts: false,
        reason: 'verified',
      }),
      getSafetyFlagsForProject: () => ({
        manualPaused: false,
        legacyConflictActive: false,
        quotaLatched: false,
        scheduleStopped: false,
        staleSafetyActive: false,
        dryRun: false,
      }),
      listWorkersStrict: async () => ({ ok: true, items: [] }),
      listSessionsStrict: async () => ({
        ok: true,
        items: [{ orcaSessionId: 'sess_old', state: 'done', worktreeId: wtCfg }],
      }),
      listRunTasksStrict: async () => ({ ok: true, items: [] }),
      listRunGatesStrict: async () => ({ ok: true, items: [] }),
      showAgentSession: async (sid) => ({
        ok: true,
        session: {
          orcaSessionId: sid,
          agent: 'claude',
          state: 'idle',
          worktreeId: wtCfg,
          repo: 'repo',
          workspace: 'main',
          title: null,
          model: null,
          effort: null,
          provider: null,
          accountFingerprint: 'default',
        },
      }),
      launchFreshAgent: async (params) => ({
        ok: true,
        sessionId: 'sess_cfg_new',
        kind: 'launched',
        worktreeId: params.worktreeId,
        agent: params.agent,
      }),
      sendAgentMessage: async (sid) => {
        sentCfg.push(sid);
        return { ok: true };
      },
      buildDashboard: () => makeTestDashboard(rtCfg.buildSummary()),
      nowFn: () => 1_800_000_000_000,
    });
    const rCfg = await rtCfg.handleRequestRotation({ projectId: 'proj-a4-cfg', runId: 'run_old' });
    assert.equal(rCfg.ok, false);
    assert.equal(rCfg.reason, 'post_launch_settings_unverified');
    assert.equal(rCfg.rotation?.postLaunchVerification?.ok, false);
    assert.equal(rCfg.rotation?.postLaunchVerification?.verificationLevel, 'configured_only');
    assert.deepEqual(rCfg.rotation?.postLaunchVerification?.configuredOnlyFields, [
      'configured_only_provider',
    ]);
    assert.equal(sentCfg.length, 0);
    assert.equal(
      auditCfg.list().some((e) => e.reasonCodes.includes('configured_only_provider')),
      true,
    );
  });

  it('P1 Bug 2: collectObservations discovers live Claude JSONL with mismatched provider UUID via workspace path and correlates to coordinator binding', async () => {
    const projectDir = realpathSync(createTempDir('ug-p1-bug2-ws-'));
    const claudeDir = createTempDir('ug-p1-bug2-claude-');
    const codexDir = createTempDir('ug-p1-bug2-codex-');
    const agyDir = createTempDir('ug-p1-bug2-agy-');
    const nowMs = Date.now();

    const encodedWs = projectDir.replace(/[^a-zA-Z0-9]/g, '-');
    const projClaudeDir = join(claudeDir, encodedWs);
    mkdirSync(projClaudeDir, { recursive: true });

    // Provider UUID differs completely from Orca session UUID (`orca_coord_uuid`),
    // and transient shell cwd drifted into an Orca chat-scratch directory.
    const providerUuid = 'provider-uuid-9999-live';
    writeFileSync(
      join(projClaudeDir, `${providerUuid}.jsonl`),
      [
        JSON.stringify({
          type: 'assistant',
          sessionId: providerUuid,
          cwd: '/tmp/orca-chat-scratch/9e2e2c8d/orch48',
          timestamp: nowMs - 1_000,
          message: {
            id: 'msg_live_1',
            model: 'glm-5.3',
            usage: { input_tokens: 12_000, output_tokens: 500, cache_read_input_tokens: 68_000 },
          },
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    // Also add a recent Codex rollout JSONL matching the same workspace path
    const nowDate = new Date(nowMs);
    const yyyy = String(nowDate.getUTCFullYear());
    const mm = String(nowDate.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(nowDate.getUTCDate()).padStart(2, '0');
    const dayDir = join(codexDir, yyyy, mm, dd);
    mkdirSync(dayDir, { recursive: true });
    writeFileSync(
      join(dayDir, 'rollout-2026-12-26-thread-abc123.jsonl'),
      [
        JSON.stringify({
          type: 'session_meta',
          timestamp: nowMs - 2_000,
          payload: { id: 'thread-abc123', cwd: projectDir },
        }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: nowMs - 1_500,
          payload: {
            type: 'token_count',
            info: {
              last_token_usage: {
                input_tokens: 20_000,
                cached_input_tokens: 10_000,
                output_tokens: 400,
                total_tokens: 20_400,
              },
              model_context_window: 200_000,
            },
          },
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    const h = makeTestHarness({
      allowedRoots: [projectDir],
      antigravitySessionsDir: agyDir,
      claudeProjectsDir: claudeDir,
      codexSessionsDir: codexDir,
    });

    const obs = h.runtime.collectObservations({
      knownSessionIds: new Set(['orca_coord_uuid']),
      knownWorkspacePaths: [projectDir],
      claudeRoutedToZai: true,
      now: nowMs,
    });

    const claudeObs = obs.find((o) => o.correlation.sessionId === providerUuid);
    assert.ok(claudeObs, 'Expected live Claude JSONL with mismatched provider UUID to be discovered');
    assert.equal(claudeObs.currentContextTokens, 80_000);
    assert.equal(claudeObs.correlation.worktreeId, projectDir);

    const codexObs = obs.find((o) => o.provenance.source === 'codex-jsonl');
    assert.ok(codexObs, 'Expected workspace-matched live Codex JSONL to be discovered');
    assert.equal(codexObs.correlation.worktreeId, projectDir);

    // Correlate the mismatched provider UUID observation to the Orca coordinator binding via reconcileRotations advisory mode
    h.rotationEngine.registerCoordinatorBinding({
      projectId: projectDir,
      worktreeId: `wt::${projectDir}`,
      runId: 'run_live_coord',
      coordinatorSessionId: 'orca_coord_uuid',
      coordinatorHandle: null,
      harness: 'claude',
      provider: 'zai-glm',
      accountFingerprint: 'default',
      model: 'glm-5.3',
      effort: null,
      surface: 'chat',
      generation: 1,
      status: 'active',
      updatedAt: nowMs,
    });
    await h.runtime.handleSetConfig({
      projectId: projectDir,
      mode: 'active',
      allowAutoRotation: false,
    });
    await h.runtime.reconcileRotations(nowMs);

    const advisories = h.runtime.buildSummary().advisoryRecommendations ?? [];
    assert.equal(advisories.length, 1);
    assert.equal(advisories[0]!.sessionId, providerUuid);
    assert.equal(advisories[0]!.contextTokens, 80_000);
    assert.equal(advisories[0]!.autoRotationDisabled, true);
  });

  it('P1 Bug 3: reconcileRotations records advisoryRecommendations & deduped audit entry when allowAutoRotation === false with zero launches', async () => {
    const projectDir = realpathSync(createTempDir('ug-p1-bug3-'));
    const claudeDir = createTempDir('ug-p1-bug3-claude-');
    const codexDir = createTempDir('ug-p1-bug3-codex-');
    const agyDir = createTempDir('ug-p1-bug3-agy-');
    const nowMs = 1_800_000_000_000;

    const encodedWs = projectDir.replace(/[^a-zA-Z0-9]/g, '-');
    const projClaudeDir = join(claudeDir, encodedWs);
    mkdirSync(projClaudeDir, { recursive: true });
    writeFileSync(
      join(projClaudeDir, 'sess_adv_1.jsonl'),
      JSON.stringify({
        type: 'assistant',
        sessionId: 'sess_adv_1',
        cwd: projectDir,
        timestamp: nowMs,
        message: {
          id: 'msg_adv_1',
          model: 'glm-5.3',
          usage: { input_tokens: 40_000, output_tokens: 1_000, cache_read_input_tokens: 110_000 },
        },
      }) + '\n',
      'utf8',
    );

    const mem = createMemoryStorage();
    const store = new PersistentGuardStore(mem.backend);
    const rotationEngine = new GenerationRotationEngine();
    const audit = new AuditLogger({ nowFn: () => nowMs });
    let launchCalls = 0;
    let state: PersistedGuardState = {
      ...createDefaultPersistedState(),
      config: {
        ...createDefaultPersistedState().config,
        dryRun: false,
      },
    };
    const runtime: ReturnType<typeof createContextGuardRuntime> = createContextGuardRuntime({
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
      getAllowedWorkspaceRoots: () => [projectDir],
      getSafetyFlagsForProject: () => ({
        manualPaused: false,
        legacyConflictActive: false,
        quotaLatched: false,
        scheduleStopped: false,
        staleSafetyActive: false,
        dryRun: false,
      }),
      listWorkersStrict: async () => ({ ok: true, items: [] }),
      listSessionsStrict: async () => ({
        ok: true,
        items: [{ orcaSessionId: 'sess_adv_1', state: 'done', worktreeId: `wt::${projectDir}` }],
      }),
      listRunTasksStrict: async () => ({
        ok: true,
        items: [
          { id: 't1', status: 'completed', title: 'Task 1', dependsOn: [] },
          { id: 't2', status: 'pending', title: 'Task 2', dependsOn: [] },
          { id: 't3', status: 'pending', title: 'Task 3', dependsOn: [] },
          { id: 't4', status: 'pending', title: 'Task 4', dependsOn: [] },
        ],
      }),
      listRunGatesStrict: async () => ({ ok: true, items: [] }),
      launchFreshAgent: async () => {
        launchCalls += 1;
        return { ok: true, sessionId: 'should_not_launch', kind: 'launched' };
      },
      antigravitySessionsDir: agyDir,
      claudeProjectsDir: claudeDir,
      codexSessionsDir: codexDir,
      buildDashboard: () => makeTestDashboard(runtime.buildSummary()),
      nowFn: () => nowMs,
    });

    rotationEngine.registerCoordinatorBinding({
      projectId: 'proj-adv',
      worktreeId: `wt::${projectDir}`,
      runId: 'run_adv_1',
      coordinatorSessionId: 'sess_adv_1',
      coordinatorHandle: null,
      harness: 'claude',
      provider: 'zai-glm',
      accountFingerprint: 'default',
      model: 'glm-5.3',
      effort: null,
      surface: 'chat',
      generation: 1,
      status: 'active',
      updatedAt: nowMs,
    });

    await runtime.handleSetConfig({
      projectId: 'proj-adv',
      mode: 'active',
      allowAutoRotation: false,
    });

    runtime.collectObservations({
      knownSessionIds: new Set(['sess_adv_1']),
      knownWorkspacePaths: [projectDir],
      claudeRoutedToZai: true,
      now: nowMs,
    });

    // Tick 1: records advisory recommendation + audit entry, zero rotations/launches
    await runtime.reconcileRotations(nowMs);
    // Tick 2: same recommended action -> audit entry MUST be deduplicated
    await runtime.reconcileRotations(nowMs + 5_000);

    assert.equal(launchCalls, 0);
    assert.equal(rotationEngine.listRotations().length, 0);

    const summary = runtime.buildSummary();
    assert.ok(summary.advisoryRecommendations && summary.advisoryRecommendations.length === 1);
    const adv = summary.advisoryRecommendations[0]!;
    assert.equal(adv.projectId, 'proj-adv');
    assert.equal(adv.runId, 'run_adv_1');
    assert.equal(adv.sessionId, 'sess_adv_1');
    assert.equal(adv.harness, 'claude');
    assert.equal(adv.action, 'rotate_at_boundary');
    assert.equal(adv.contextTokens, 150_000);
    assert.equal(adv.autoRotationDisabled, true);

    const advAudits = audit
      .list()
      .filter((e) => e.reasonCodes.includes('rotation_advisory_evaluated'));
    assert.equal(advAudits.length, 1);
    assert.equal(advAudits[0]!.reasonCodes.includes('rotate_at_boundary'), true);

    // compactDashboardForPanel caps advisoryRecommendations to 20 entries when compacting
    const manyAdvisories = Array.from({ length: 30 }, (_, i) => ({
      ...adv,
      runId: `run_${i}`,
    }));
    const bigSnapshot: DashboardSnapshot = {
      ...makeTestDashboard({
        ...summary,
        advisoryRecommendations: manyAdvisories,
      }),
      auditEntries: Array.from({ length: 200 }, (_, i) => ({
        timestamp: nowMs + i,
        eventKind: 'reconcile' as const,
        targetRef: `t_${i}`,
        reasonCodes: ['r'.repeat(800)],
        outcome: 'o'.repeat(1_200),
        dryRun: false,
      })),
    };
    const compacted = compactDashboardForPanel(bigSnapshot);
    assert.ok((compacted.contextGuard?.advisoryRecommendations?.length ?? 0) <= 20);
  });

  it('M1: resolveCoordinatorObservation disambiguates via scratch_key, excludes workers/synthetic/other coordinators, and fails closed on ambiguity', () => {
    const projectDir = '/Volumes/Dev/ai-video-studio';
    const worktreeId = `wt::${projectDir}`;
    const binding: CoordinatorGenerationBinding = {
      projectId: 'ai-video-studio',
      worktreeId,
      runId: 'run_m1',
      coordinatorSessionId: 'orca_coord_1',
      coordinatorHandle: null,
      harness: 'claude',
      provider: 'zai-glm',
      accountFingerprint: 'default',
      model: 'glm-5.3',
      effort: null,
      surface: 'chat',
      generation: 1,
      status: 'active',
      updatedAt: 1_800_000_000_000,
    };

    const makeObs = (overrides: {
      sessionId: string;
      role?: 'coordinator' | 'worker' | 'standalone' | 'unknown';
      model?: string | null;
      tokens?: number;
      observedAt?: number;
      scratchKey?: string | null;
    }) => ({
      currentContextTokens: overrides.tokens ?? 50_000,
      modelContextWindow: 200_000,
      occupancyRatio: (overrides.tokens ?? 50_000) / 200_000,
      autoCompactThresholdRatio: null,
      cumulativeSessionTokens: {
        input: 1_000,
        output: 200,
        reasoning: null,
        cacheRead: 4_000,
        cacheWrite: 0,
        total: 5_200,
      },
      compactionCount: 0,
      lastCompaction: null,
      cache: {
        cacheReadTokens: 4_000,
        cacheWriteTokens: 0,
        uncachedInputTokens: 1_000,
        cacheHitRatio: 0.8,
        invalidationReasons: [],
        confidence: 'measured' as const,
      },
      provenance: {
        source: 'claude-jsonl',
        observedAt: overrides.observedAt ?? 1_800_000_000_000,
        unit: 'tokens',
        scope: 'session' as const,
        confidence: 'measured' as const,
      },
      correlation: {
        projectId: projectDir,
        hostId: null,
        worktreeId,
        sessionId: overrides.sessionId,
        provider: 'zai-glm',
        accountFingerprint: 'default',
        model: overrides.model === undefined ? 'glm-5.3' : overrides.model,
        effort: null,
        role: overrides.role ?? 'unknown',
        runId: null,
        taskId: null,
        dispatchId: null,
        generation: null,
      },
      observedScratchKey: overrides.scratchKey ?? null,
    });

    // 1. Exact sessionId wins immediately
    const exact = resolveCoordinatorObservation(binding, [
      makeObs({ sessionId: 'orca_coord_1', tokens: 10_000 }),
      makeObs({ sessionId: 'sibling_1', tokens: 90_000 }),
    ]);
    assert.equal(exact.attribution, 'exact_session');
    assert.equal(exact.observation?.correlation.sessionId, 'orca_coord_1');

    // 2. Multiple indistinguishable workspace sessions -> FAIL CLOSED (ambiguous_multi_session)
    const ambiguous = resolveCoordinatorObservation(binding, [
      makeObs({ sessionId: 'prov_a', observedAt: 100 }),
      makeObs({ sessionId: 'prov_b', observedAt: 200 }),
    ]);
    assert.equal(ambiguous.attribution, 'ambiguous_multi_session');
    assert.equal(ambiguous.observation, null);
    assert.equal(ambiguous.candidateCount, 2);

    // 3. Scratch key disambiguates multiple eligible workspace sessions
    const scratchHex = '0123456789abcdef0123456789abcdef';
    const byScratch = resolveCoordinatorObservation(
      binding,
      [
        makeObs({ sessionId: 'prov_a', scratchKey: scratchHex }),
        makeObs({ sessionId: 'prov_b', scratchKey: 'ffffffffffffffffffffffffffffffff' }),
      ],
      { expectedScratchKey: scratchHex },
    );
    assert.equal(byScratch.attribution, 'scratch_key');
    assert.equal(byScratch.observation?.correlation.sessionId, 'prov_a');

    // 4. Excludes worker role, <synthetic>, knownWorkerSessionIds, otherCoordinatorSessionIds, and mismatched model
    const filtered = resolveCoordinatorObservation(
      binding,
      [
        makeObs({ sessionId: 'worker_role', role: 'worker' }),
        makeObs({ sessionId: 'synth', model: '<synthetic>' }),
        makeObs({ sessionId: 'known_worker' }),
        makeObs({ sessionId: 'other_coord' }),
        makeObs({ sessionId: 'wrong_model', model: 'claude-sonnet-4-5' }),
        makeObs({ sessionId: 'true_coord', model: 'glm-5.3' }),
      ],
      {
        knownWorkerSessionIds: new Set(['known_worker']),
        otherCoordinatorSessionIds: new Set(['other_coord']),
      },
    );
    assert.equal(filtered.attribution, 'unique_workspace');
    assert.equal(filtered.observation?.correlation.sessionId, 'true_coord');

    // 5. All filtered out -> unobserved
    const none = resolveCoordinatorObservation(
      binding,
      [makeObs({ sessionId: 'known_worker' })],
      { knownWorkerSessionIds: new Set(['known_worker']) },
    );
    assert.equal(none.attribution, 'unobserved');
    assert.equal(none.observation, null);
  });

  it('N1: reconcileRotations records production telemetry for active & observe_only (skipping disabled), records conditions, batches strict lists once per tick, and fails closed on ambiguity', async () => {
    const projectActive = createTempDir('ug-m1-active-');
    const projectObs = createTempDir('ug-m1-obs-');
    const projectDisabled = createTempDir('ug-m1-disabled-');
    const agyDir = createTempDir('ug-m1-agy-');
    const claudeDir = createTempDir('ug-m1-claude-');
    const codexDir = createTempDir('ug-m1-codex-');
    const pilotDir = createTempDir('ug-m1-pilot-');
    const coordScratchHex = 'aabbccddeeff00112233445566778899';
    const siblingScratchHex = '11223344556677889900aabbccddeeff';
    const coordPaneKey =
      'structured-agent-session-orca_c1:AABBCCDD-EEFF-0011-2233-445566778899';

    const encActive = projectActive.replace(/[^a-zA-Z0-9]/g, '-');
    mkdirSync(join(claudeDir, encActive), { recursive: true });
    writeFileSync(
      join(claudeDir, encActive, 'prov_coord.jsonl'),
      `${JSON.stringify({
        type: 'assistant',
        sessionId: 'prov_coord',
        cwd: `/tmp/chat-scratch/${coordScratchHex}`,
        timestamp: 1_800_000_000_000,
        message: {
          id: 'c_m1',
          model: 'glm-5.3',
          usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 8000, cache_creation_input_tokens: 0 },
          content: [{ type: 'tool_use', id: 'tu1', name: 'Read', input: { file_path: 'docs/HANDOFF.md' } }],
        },
      })}\n${JSON.stringify({
        type: 'user',
        sessionId: 'prov_coord',
        timestamp: 1_800_000_000_100,
        message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'x'.repeat(200) }] },
      })}\n`,
      'utf8',
    );
    writeFileSync(
      join(claudeDir, encActive, 'prov_sibling.jsonl'),
      `${JSON.stringify({
        type: 'assistant',
        sessionId: 'prov_sibling',
        cwd: `/tmp/chat-scratch/${siblingScratchHex}`,
        timestamp: 1_800_000_000_200,
        message: {
          id: 's_m1',
          model: 'glm-5.3',
          usage: { input_tokens: 5000, output_tokens: 500, cache_read_input_tokens: 140_000, cache_creation_input_tokens: 0 },
        },
      })}\n`,
      'utf8',
    );

    const encObs = projectObs.replace(/[^a-zA-Z0-9]/g, '-');
    mkdirSync(join(claudeDir, encObs), { recursive: true });
    writeFileSync(
      join(claudeDir, encObs, 'prov_obs.jsonl'),
      `${JSON.stringify({
        type: 'assistant',
        sessionId: 'prov_obs',
        timestamp: 1_800_000_000_000,
        message: {
          id: 'o_m1',
          model: 'glm-5.3',
          usage: { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 1000 },
        },
      })}\n`,
      'utf8',
    );

    const encDisabled = projectDisabled.replace(/[^a-zA-Z0-9]/g, '-');
    mkdirSync(join(claudeDir, encDisabled), { recursive: true });
    writeFileSync(
      join(claudeDir, encDisabled, 'prov_disabled.jsonl'),
      `${JSON.stringify({
        type: 'assistant',
        sessionId: 'prov_disabled',
        timestamp: 1_800_000_000_000,
        message: {
          id: 'd_m1',
          model: 'glm-5.3',
          usage: { input_tokens: 500, output_tokens: 50, cache_read_input_tokens: 500 },
        },
      })}\n`,
      'utf8',
    );

    const rotationEngine = new GenerationRotationEngine();
    const audit = new AuditLogger({ nowFn: () => 1_800_000_000_000 });
    let state: PersistedGuardState = {
      ...createDefaultPersistedState(),
      config: { ...createDefaultPersistedState().config, dryRun: false },
    };
    let paneKeyToReturn: string | null = null;
    let workersListCalls = 0;
    let sessionsListCalls = 0;
    const nowMs = Date.now();

    const runtime = createContextGuardRuntime({
      getState: () => state,
      setState: (next) => {
        state = next;
      },
      persistState: async () => {},
      getAudit: () => audit,
      rotationEngine,
      getAllowedWorkspaceRoots: () => [projectActive, projectObs, projectDisabled],
      getSafetyFlagsForProject: () => ({
        manualPaused: false,
        legacyConflictActive: false,
        quotaLatched: false,
        scheduleStopped: false,
        staleSafetyActive: false,
        dryRun: false,
      }),
      getProviderPolicy: () => ({
        shouldStop: true,
        activeStopReasons: [{ kind: 'quota', code: 'zai-glm:5h' }],
        quotaLatched: true,
        scheduleStopped: false,
      }),
      isProviderRateLimited: () => false,
      listWorkersStrict: async () => {
        workersListCalls += 1;
        return { ok: true, items: [] };
      },
      listSessionsStrict: async () => {
        sessionsListCalls += 1;
        return {
          ok: true,
          items: [
            {
              orcaSessionId: 'orca_c1',
              state: 'done',
              worktreeId: `wt::${projectActive}`,
              paneKey: paneKeyToReturn,
            },
            {
              orcaSessionId: 'orca_obs',
              state: 'done',
              worktreeId: `wt::${projectObs}`,
            },
            {
              orcaSessionId: 'orca_disabled',
              state: 'done',
              worktreeId: `wt::${projectDisabled}`,
            },
          ],
        };
      },
      listRunTasksStrict: async (runId) => ({
        ok: true,
        items:
          runId === 'run_active'
            ? [
                {
                  id: 't1',
                  status: 'in_progress',
                  title: 'Ship N1 api_key=sk-secret1234567890 user@example.com',
                  dependsOn: [],
                },
                { id: 't2', status: 'completed', title: 'Done', dependsOn: [] },
              ]
            : [{ id: 't3', status: 'pending', title: 'Observe task', dependsOn: [] }],
      }),
      listRunGatesStrict: async () => ({ ok: true, items: [] }),
      antigravitySessionsDir: agyDir,
      claudeProjectsDir: claudeDir,
      codexSessionsDir: codexDir,
      pilotMetricsDir: pilotDir,
      pilotMetricsMinIntervalMs: 0,
      buildDashboard: () => ({
        generatedAt: nowMs,
        statusKind: 'normal',
        health: {
          healthy: true,
          storageHealthy: true,
          startedAt: nowMs,
          lastTickAt: nowMs,
          lastUsageReadAt: nowMs,
          lastResetCheckAt: null,
          lastResetCheckStatus: null,
          lastResetCheckSummary: null,
          nextResetCheckAt: null,
          nextResetCheckProvider: null,
          scheduledResetChecks: [],
        },
        config: state.config,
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
        auditEntries: audit.list(),
        lastError: null,
        contextGuard: runtime.buildSummary(),
      }),
      nowFn: () => nowMs,
    });

    rotationEngine.registerCoordinatorBinding({
      projectId: 'active-proj',
      worktreeId: `wt::${projectActive}`,
      runId: 'run_active',
      coordinatorSessionId: 'orca_c1',
      coordinatorHandle: null,
      harness: 'claude',
      provider: 'zai-glm',
      accountFingerprint: 'default',
      model: 'glm-5.3',
      effort: 'high',
      surface: 'chat',
      generation: 1,
      status: 'active',
      updatedAt: nowMs,
    });
    rotationEngine.registerCoordinatorBinding({
      projectId: 'obs-proj',
      worktreeId: `wt::${projectObs}`,
      runId: 'run_obs',
      coordinatorSessionId: 'orca_obs',
      coordinatorHandle: null,
      harness: 'claude',
      provider: 'zai-glm',
      accountFingerprint: 'default',
      model: 'glm-5.3',
      effort: null,
      surface: 'chat',
      generation: 1,
      status: 'active',
      updatedAt: nowMs,
    });
    rotationEngine.registerCoordinatorBinding({
      projectId: 'disabled-proj',
      worktreeId: `wt::${projectDisabled}`,
      runId: 'run_disabled',
      coordinatorSessionId: 'orca_disabled',
      coordinatorHandle: null,
      harness: 'claude',
      provider: 'zai-glm',
      accountFingerprint: 'default',
      model: 'glm-5.3',
      effort: null,
      surface: 'chat',
      generation: 1,
      status: 'active',
      updatedAt: nowMs,
    });

    await runtime.handleSetConfig({
      projectId: 'active-proj',
      mode: 'active',
      allowAutoRotation: false,
    });
    await runtime.handleSetConfig({
      projectId: 'obs-proj',
      mode: 'observe_only',
      allowAutoRotation: false,
    });
    await runtime.handleSetConfig({
      projectId: 'disabled-proj',
      mode: 'paused',
      allowAutoRotation: false,
    });

    runtime.collectObservations({
      knownSessionIds: new Set(['orca_c1', 'orca_obs', 'orca_disabled']),
      knownWorkspacePaths: [projectActive, projectObs, projectDisabled],
      claudeRoutedToZai: true,
      now: nowMs,
    });

    // Tick 1: NO paneKey -> ambiguous_multi_session -> fails closed (no bogus advisory from 145k sibling!)
    await runtime.reconcileRotations(nowMs, { tickDurationMs: 11.2 });
    assert.equal(runtime.buildSummary().advisoryRecommendations, undefined);
    // Strict worker/session lists fetched ONCE per tick even with multiple bindings
    assert.equal(workersListCalls, 1);
    assert.equal(sessionsListCalls, 1);

    // Tick 2: WITH paneKey matching coordScratchHex -> resolves via scratch_key to prov_coord (9k tokens, 1 mdRead)
    paneKeyToReturn = coordPaneKey;
    await runtime.reconcileRotations(nowMs + 1_000, { tickDurationMs: 9.8 });
    assert.equal(workersListCalls, 2);
    assert.equal(sessionsListCalls, 2);

    // Advisory recorded ONLY for active project with autoRotationDisabled: true
    const advisories = runtime.buildSummary().advisoryRecommendations ?? [];
    assert.equal(advisories.length, 1);
    assert.equal(advisories[0]!.projectId, 'active-proj');
    assert.equal(advisories[0]!.autoRotationDisabled, true);

    const index = JSON.parse(readFileSync(join(pilotDir, 'index.json'), 'utf8')) as Record<string, string>;
    const recordedKeys = Object.keys(index).sort();
    const expectedActiveKey = realpathSync(projectActive);
    const expectedObsKey = realpathSync(projectObs);
    const expectedDisabledKey = realpathSync(projectDisabled);
    // active & observe_only recorded; disabled MUST NOT have a ledger
    assert.deepEqual(recordedKeys, [expectedActiveKey, expectedObsKey].sort());
    assert.equal(recordedKeys.includes(expectedDisabledKey), false);

    type RecordedSample = {
      phase: string;
      attribution: string;
      sessionId: string | null;
      occupancy: { currentContextTokens: number | null };
      cumulative: { mdReadCalls: number | null; mdReadChars: number | null };
      advisory: { autoRotationDisabled: boolean } | null;
      overhead: { tickDurationMs: number | null; monitoringAiCalls: number };
      otherWorkspaceSessions: { count: number };
      conditions: {
        dayOfWeek: string;
        timeBucket: string;
        projectMode: string;
        model: string | null;
        effort: string | null;
        usageLimits: {
          providerStopped: boolean;
          quotaLatched: boolean;
          scheduleStopped: boolean;
          rateLimited: boolean;
          activeStopReasons: string[];
        };
        workContext: {
          workspaceName: string | null;
          runId: string | null;
          activeTaskTitles: string[];
          activeWorkersCount: number | null;
        };
      };
    };

    const activeSamples = readFileSync(join(pilotDir, index[expectedActiveKey]!), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as RecordedSample);
    assert.equal(activeSamples.length, 2);

    assert.equal(activeSamples[0]!.phase, 'production');
    assert.equal(activeSamples[0]!.attribution, 'ambiguous_multi_session');
    assert.equal(activeSamples[0]!.sessionId, null);
    assert.equal(activeSamples[0]!.occupancy.currentContextTokens, null);
    assert.equal(activeSamples[0]!.otherWorkspaceSessions.count, 2);
    assert.equal(activeSamples[0]!.overhead.tickDurationMs, 11.2);
    assert.equal(activeSamples[0]!.overhead.monitoringAiCalls, 0);
    assert.equal(activeSamples[0]!.conditions.projectMode, 'active');
    assert.ok(activeSamples[0]!.conditions.dayOfWeek);
    assert.ok(activeSamples[0]!.conditions.timeBucket);
    assert.equal(activeSamples[0]!.conditions.effort, 'high');
    assert.equal(activeSamples[0]!.conditions.usageLimits.quotaLatched, true);
    assert.equal(activeSamples[0]!.conditions.usageLimits.providerStopped, true);
    assert.deepEqual(activeSamples[0]!.conditions.usageLimits.activeStopReasons, ['quota:zai-glm:5h']);
    assert.equal(activeSamples[0]!.conditions.workContext.activeTaskTitles.length, 1);
    assert.equal(activeSamples[0]!.conditions.workContext.activeTaskTitles[0]!.includes('sk-secret'), false);
    assert.equal(activeSamples[0]!.conditions.workContext.activeTaskTitles[0]!.includes('user@example.com'), false);
    assert.equal(activeSamples[0]!.conditions.workContext.activeTaskTitles[0]!.includes('[REDACTED]'), true);

    assert.equal(activeSamples[1]!.phase, 'production');
    assert.equal(activeSamples[1]!.attribution, 'scratch_key');
    assert.equal(activeSamples[1]!.sessionId, 'prov_coord');
    assert.equal(activeSamples[1]!.occupancy.currentContextTokens, 9_000);
    assert.equal(activeSamples[1]!.cumulative.mdReadCalls, 1);
    assert.equal(activeSamples[1]!.cumulative.mdReadChars, 200);
    assert.equal(activeSamples[1]!.advisory?.autoRotationDisabled, true);
    assert.equal(activeSamples[1]!.otherWorkspaceSessions.count, 1);
    assert.equal(activeSamples[1]!.overhead.tickDurationMs, 9.8);
    assert.equal(activeSamples[1]!.overhead.monitoringAiCalls, 0);

    const obsSamples = readFileSync(join(pilotDir, index[expectedObsKey]!), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as RecordedSample);
    assert.equal(obsSamples.length, 2);
    assert.equal(obsSamples[0]!.phase, 'production');
    assert.equal(obsSamples[0]!.conditions.projectMode, 'observe_only');
    assert.equal(obsSamples[0]!.advisory, null);
    assert.equal(obsSamples[0]!.overhead.monitoringAiCalls, 0);
    assert.deepEqual(obsSamples[0]!.conditions.workContext.activeTaskTitles, ['Observe task']);
    // observe_only MUST NOT write any docs into the project directory
    assert.equal(existsSync(join(projectObs, 'docs')), false);
  });

  it('prunes shadow ghost run_* fallback bindings on hydrate/register and never writes bare run_* telemetry ledgers', async () => {
    const nowMs = 1_800_000_000_000;
    const realProjectDir = realpathSync(createTempDir('ug-real-proj-'));
    const pilotDir = createTempDir('ug-ghost-pilot-');

    // Simulate a persisted ghost fallback binding alongside the real workspace binding for the same runId
    const engine = new GenerationRotationEngine({
      coordinatorGenerations: {
        'run_91e2a188f49e::run_91e2a188f49e': {
          projectId: 'run_91e2a188f49e',
          projectName: null,
          workspaceName: null,
          worktreeId: '',
          runId: 'run_91e2a188f49e',
          coordinatorSessionId: null,
          coordinatorHandle: null,
          harness: 'unknown',
          provider: 'unknown',
          accountFingerprint: null,
          model: null,
          effort: null,
          surface: 'chat',
          generation: 1,
          status: 'active',
          updatedAt: nowMs - 10_000,
        },
        [`${realProjectDir}::run_91e2a188f49e`]: {
          projectId: realProjectDir,
          projectName: 'devdog-news-pipeline',
          workspaceName: 'main',
          worktreeId: `wt::${realProjectDir}`,
          runId: 'run_91e2a188f49e',
          coordinatorSessionId: 'sess_real',
          coordinatorHandle: null,
          harness: 'claude',
          provider: 'zai-glm',
          accountFingerprint: 'default',
          model: 'glm-5.4',
          effort: 'high',
          surface: 'chat',
          generation: 1,
          status: 'active',
          updatedAt: nowMs,
        },
      },
      activeRotations: {},
      retiredRunIds: [],
      retiredSessionIds: [],
      fencedMismatchedSessionIds: [],
      switchOrigins: {},
      switchHistory: [],
    });

    const bindings = engine.listCoordinatorBindings();
    assert.equal(bindings.length, 1);
    assert.equal(bindings[0]!.projectId, realProjectDir);

    // Even if an orphaned bare run_* binding exists alone, pilot telemetry MUST ignore it
    engine.registerCoordinatorBinding({
      projectId: 'run_deadbeef1234',
      worktreeId: '',
      runId: 'run_deadbeef1234',
      coordinatorSessionId: null,
      coordinatorHandle: null,
      harness: 'unknown',
      provider: 'unknown',
      accountFingerprint: null,
      model: null,
      effort: null,
      surface: 'chat',
      generation: 1,
      status: 'active',
      updatedAt: nowMs,
    });
    const mem = createMemoryStorage();
    const store = new PersistentGuardStore(mem.backend);
    const audit = new AuditLogger({ nowFn: () => nowMs });
    let state: PersistedGuardState = createDefaultPersistedState();
    const runtime = createContextGuardRuntime({
      getState: () => state,
      setState: (next) => { state = next; },
      persistState: async () => { await store.save(state); },
      getAudit: () => audit,
      rotationEngine: engine,
      getAllowedWorkspaceRoots: () => [realProjectDir],
      getSafetyFlagsForProject: () => ({
        manualPaused: false,
        legacyConflictActive: false,
        quotaLatched: false,
        scheduleStopped: false,
        staleSafetyActive: false,
        dryRun: false,
      }),
      buildDashboard: () => makeTestDashboard(runtime.buildSummary()),
      pilotMetricsDir: pilotDir,
      pilotMetricsMinIntervalMs: 0,
      nowFn: () => nowMs,
    });
    await runtime.reconcileRotations(nowMs);
    const idx = JSON.parse(readFileSync(join(pilotDir, 'index.json'), 'utf8')) as Record<string, string>;
    assert.equal(Object.keys(idx).some((k) => k.startsWith('run_')), false);
    assert.deepEqual(Object.keys(idx), [realProjectDir]);
  });

  it('auto-prunes closed Orca workspace bindings and supports manual hideProject / addProject with store v2 persistence', async () => {
    const nowMs = 1_800_000_000_000;
    const openProj = realpathSync(createTempDir('ug-open-ws-'));
    const closedProj = realpathSync(createTempDir('ug-closed-ws-'));
    const manualProj = realpathSync(createTempDir('ug-manual-ws-'));
    const pilotDir = createTempDir('ug-hide-add-pilot-');

    const engine = new GenerationRotationEngine();
    engine.registerCoordinatorBinding({
      projectId: openProj,
      projectName: 'open-proj',
      workspaceName: 'main',
      worktreeId: `wt::${openProj}`,
      runId: 'run_open_1',
      coordinatorSessionId: 'sess_open',
      coordinatorHandle: null,
      harness: 'claude',
      provider: 'zai-glm',
      accountFingerprint: 'default',
      model: 'glm-5.4',
      effort: 'high',
      surface: 'chat',
      generation: 1,
      status: 'active',
      updatedAt: nowMs,
    });
    engine.registerCoordinatorBinding({
      projectId: closedProj,
      projectName: 'closed-proj',
      workspaceName: 'main',
      worktreeId: `wt::${closedProj}`,
      runId: 'run_closed_1',
      coordinatorSessionId: 'sess_closed_gone',
      coordinatorHandle: null,
      harness: 'claude',
      provider: 'zai-glm',
      accountFingerprint: 'default',
      model: 'glm-5.4',
      effort: 'high',
      surface: 'chat',
      generation: 1,
      status: 'active',
      updatedAt: nowMs,
    });

    // 1. Auto-prune removes closed workspace binding whose session is gone, keeps open workspace
    const pruned = engine.pruneClosedWorkspaceBindings(
      new Set([openProj]),
      new Set(['sess_open']),
      new Set(),
    );
    assert.equal(pruned, 1);
    assert.deepEqual(
      engine.listCoordinatorBindings().map((b) => b.projectId),
      [openProj],
    );

    // 2. Manual hideProject hides openProj, prunes its binding, stops telemetry, persists in store v2
    const mem = createMemoryStorage();
    const store = new PersistentGuardStore(mem.backend);
    const audit = new AuditLogger({ nowFn: () => nowMs });
    let state: PersistedGuardState = createDefaultPersistedState();
    const runtime = createContextGuardRuntime({
      getState: () => state,
      setState: (next) => { state = next; },
      persistState: async () => {
        state = { ...state, auditEntries: audit.list() };
        await store.save(state);
      },
      getAudit: () => audit,
      rotationEngine: engine,
      getAllowedWorkspaceRoots: () => [openProj, manualProj],
      getSafetyFlagsForProject: () => ({
        manualPaused: false,
        legacyConflictActive: false,
        quotaLatched: false,
        scheduleStopped: false,
        staleSafetyActive: false,
        dryRun: false,
      }),
      buildDashboard: () => makeTestDashboard(runtime.buildSummary()),
      pilotMetricsDir: pilotDir,
      pilotMetricsMinIntervalMs: 0,
      nowFn: () => nowMs,
    });

    await runtime.handleHideProject({ projectId: openProj });
    assert.equal(state.config.contextGuard?.hiddenProjects?.includes(openProj), true);
    assert.equal(engine.listCoordinatorBindings().length, 0);

    // Store v2 reload preserves hiddenProjects & manualProjects cleanly
    await runtime.handleAddProject({ projectRoot: manualProj });
    const reloaded = await store.loadWithStatus();
    assert.equal(reloaded.healthy, true);
    assert.equal(reloaded.state.config.contextGuard?.hiddenProjects?.includes(openProj), true);
    assert.equal(reloaded.state.config.contextGuard?.manualProjects?.includes(manualProj), true);

    // Re-adding a previously hidden project removes it from hiddenProjects and pins it to manualProjects
    await runtime.handleAddProject({ projectRoot: openProj });
    assert.equal(state.config.contextGuard?.hiddenProjects?.includes(openProj), false);
    assert.equal(state.config.contextGuard?.manualProjects?.includes(openProj), true);
  });

  it('never dirties Git-tracked HANDOFF/DOC_INDEX/archive files during background handoff sync and defers while session is working', async () => {
    const repo = realpathSync(createTempDir('ug-git-tracked-handoff-'));
    mkdirSync(join(repo, 'docs', 'archive'), { recursive: true });
    writeFileSync(join(repo, '.gitignore'), '.usage-guard/\n', 'utf8');
    const origHandoff = `${DEFAULT_STATIC_BOOT_PREFIX}\n\n<!-- usage-guard:generated-handoff -->\nInitial tracked handoff\n`;
    const origIndex = `<!-- usage-guard:generated-index -->\n# Doc Index\n`;
    const origArchive = `<!-- usage-guard:generated-archive -->\n# Completed Tasks\n`;
    writeFileSync(join(repo, 'docs', 'HANDOFF.md'), origHandoff, 'utf8');
    writeFileSync(join(repo, 'docs', 'DOC_INDEX.md'), origIndex, 'utf8');
    writeFileSync(join(repo, 'docs', 'archive', 'completed-tasks.md'), origArchive, 'utf8');

    execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init tracked docs'], { cwd: repo, stdio: 'ignore' });

    const nowMs = 1_798_600_000_000;
    const engine = new GenerationRotationEngine();
    engine.registerCoordinatorBinding({
      projectId: repo,
      worktreeId: `wt::${repo}`,
      runId: 'run_tracked_1',
      coordinatorSessionId: 'sess_tracked_1',
      coordinatorHandle: null,
      harness: 'claude',
      provider: 'zai-glm',
      accountFingerprint: 'default',
      model: 'glm-5.4',
      effort: 'high',
      surface: 'chat',
      generation: 1,
      status: 'active',
      updatedAt: nowMs,
    });

    const audit = new AuditLogger({ nowFn: () => nowMs });
    let sessionState: 'working' | 'done' = 'working';
    let state: PersistedGuardState = {
      ...createDefaultPersistedState(),
      config: {
        ...createDefaultPersistedState().config,
        dryRun: false,
        contextGuard: {
          defaultMode: 'observe_only',
          softHandoffTokenBudget: 8_000,
          projectOverrides: {
            [repo]: {
              mode: 'active',
              approvedMigration: true,
              allowAutoRotation: false,
            },
          },
        },
      },
      projectMigrations: {
        [repo]: {
          projectRoot: repo,
          lastDryRunAt: nowMs - 10_000,
          lastAppliedAt: nowMs - 5_000,
          backupManifestPath: null,
          lastHandoffHash: null,
          managedHandoffPath: 'docs/HANDOFF.md',
          status: 'migrated',
          lastError: null,
        },
      },
    };

    const runtime = createContextGuardRuntime({
      getState: () => state,
      setState: (next) => { state = next; },
      persistState: async () => {},
      getAudit: () => audit,
      rotationEngine: engine,
      getAllowedWorkspaceRoots: () => [repo],
      getSafetyFlagsForProject: () => ({
        manualPaused: false,
        legacyConflictActive: false,
        quotaLatched: false,
        scheduleStopped: false,
        staleSafetyActive: false,
        dryRun: false,
      }),
      listWorkersStrict: async () => ({
        ok: true,
        items: [
          {
            dispatchId: 'ctx_done_1',
            runId: 'run_tracked_1',
            taskId: 'task_done_1',
            worktreeId: `wt::${repo}`,
            agent: 'claude',
            model: 'glm-5.4',
            activity: 'done',
            outcome: 'succeeded',
            liveness: 'exited',
            hostKind: 'local',
            role: 'worker',
            owned: true,
          },
        ],
      }),
      listSessionsStrict: async () => ({
        ok: true,
        items: [{ orcaSessionId: 'sess_tracked_1', state: sessionState, worktreeId: `wt::${repo}` }],
      }),
      buildDashboard: () => makeTestDashboard(runtime.buildSummary()),
      nowFn: () => nowMs,
    });

    // 1. While coordinator is working -> MUST defer without writing any file
    await runtime.reconcileProjectHandoffs(nowMs);
    assert.equal(existsSync(join(repo, '.usage-guard', 'handoff', 'HANDOFF.md')), false);
    assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' }).trim(), '');

    // 2. Once coordinator is idle -> redirects background sync to gitignored .usage-guard/handoff/HANDOFF.md
    //    and leaves ALL Git-tracked files & `git status --porcelain` 100% clean!
    sessionState = 'done';
    await runtime.reconcileProjectHandoffs(nowMs + 10_000);
    assert.equal(readFileSync(join(repo, 'docs', 'HANDOFF.md'), 'utf8'), origHandoff);
    assert.equal(readFileSync(join(repo, 'docs', 'DOC_INDEX.md'), 'utf8'), origIndex);
    assert.equal(readFileSync(join(repo, 'docs', 'archive', 'completed-tasks.md'), 'utf8'), origArchive);
    assert.equal(existsSync(join(repo, '.usage-guard', 'handoff', 'HANDOFF.md')), true);
    assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' }).trim(), '');
    assert.ok(
      audit.list().some((e) => e.reasonCodes.includes('handoff_sync_redirected_git_tracked')),
      'Expected redirect audit entry',
    );
    assert.ok(
      audit.list().some((e) => e.reasonCodes.includes('context_handoff_synced')),
      'Expected handoff synced audit entry',
    );
  });

  it('auto-demotes active project to observe_only when post-sync Git dirty check catches newly modified tracked file, and collects passive Antigravity + manual Codex telemetry', async () => {
    const root = createTempDir('ug-selfmon-e2e-');
    const rawRepo = join(root, 'repo');
    mkdirSync(join(rawRepo, 'docs'), { recursive: true });
    const repo = realpathSync(rawRepo);
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore' });
    writeFileSync(join(repo, '.gitignore'), '.usage-guard/\n', 'utf8');
    writeFileSync(join(repo, 'README.md'), '# Demo\n', 'utf8');
    execFileSync('git', ['add', '.gitignore', 'README.md'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });

    const manualBotDir = join(root, 'claw-bot');
    mkdirSync(manualBotDir, { recursive: true });
    const realManualBot = realpathSync(manualBotDir);

    const agySessionsDir = join(root, 'agy-sessions');
    const codexSessionsDir = join(root, 'codex-sessions');
    const metricsDir = join(root, 'pilot-metrics');
    const agySessionId = 'b8226746-b5b4-47e0-846f-cc2fac502093';
    const agyHash = createHash('sha256').update(agySessionId).digest('hex').slice(0, 32);
    const agyTranscript = join(
      agySessionsDir,
      agyHash,
      'brain',
      'conv-agy-1',
      '.system_generated',
      'logs',
      'transcript.jsonl',
    );
    mkdirSync(join(agyTranscript, '..'), { recursive: true });
    writeFileSync(
      agyTranscript,
      `${JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-30T06:30:00Z',
        model: 'gemini-4-neon-xhigh',
        input_tokens: 12_000,
        cache_read_tokens: 48_000,
        output_tokens: 600,
      })}\n`,
      'utf8',
    );

    const nowMs = Date.parse('2026-12-30T06:31:00Z');
    const d = new Date(nowMs);
    const codexDayDir = join(
      codexSessionsDir,
      String(d.getUTCFullYear()),
      String(d.getUTCMonth() + 1).padStart(2, '0'),
      String(d.getUTCDate()).padStart(2, '0'),
    );
    mkdirSync(codexDayDir, { recursive: true });
    writeFileSync(
      join(codexDayDir, 'rollout-codex-manual.jsonl'),
      [
        JSON.stringify({
          timestamp: '2026-12-30T06:29:00Z',
          type: 'session_meta',
          payload: { id: 'codex_manual_1', cwd: realManualBot, model_provider: 'openai' },
        }),
        JSON.stringify({
          timestamp: '2026-12-30T06:30:00Z',
          type: 'turn_context',
          payload: { cwd: realManualBot, model: 'gpt-6.2-sol', effort: 'medium' },
        }),
        JSON.stringify({
          timestamp: '2026-12-30T06:30:10Z',
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: 30_000, cached_input_tokens: 28_000, output_tokens: 400, total_tokens: 30_400 },
              last_token_usage: { input_tokens: 30_000, cached_input_tokens: 28_000, output_tokens: 400, total_tokens: 30_400 },
              model_context_window: 272_000,
            },
          },
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    const engine = new GenerationRotationEngine();
    engine.registerCoordinatorBinding({
      projectId: repo,
      worktreeId: `wt::${repo}`,
      runId: 'run_selfmon_1',
      coordinatorSessionId: agySessionId,
      coordinatorHandle: null,
      harness: 'antigravity',
      provider: 'antigravity',
      accountFingerprint: 'default',
      model: 'gemini-4-neon',
      effort: 'xhigh',
      surface: 'chat',
      generation: 1,
      status: 'active',
      updatedAt: nowMs - 60_000,
    });

    const audit = new AuditLogger({ nowFn: () => nowMs });
    const notifications: Array<{ title: string; body: string }> = [];
    let gitCheckCalls = 0;

    let state: PersistedGuardState = {
      ...createDefaultPersistedState(),
      config: {
        ...createDefaultPersistedState().config,
        dryRun: false,
        contextGuard: {
          defaultMode: 'observe_only',
          softHandoffTokenBudget: 12_000,
          manualProjects: [realManualBot],
          projectOverrides: {
            [repo]: {
              mode: 'active',
              approvedMigration: true,
              allowAutoRotation: false,
            },
          },
        },
      },
      projectMigrations: {
        [repo]: {
          projectRoot: repo,
          lastDryRunAt: nowMs - 10_000,
          lastAppliedAt: nowMs - 5_000,
          backupManifestPath: null,
          lastHandoffHash: null,
          managedHandoffPath: 'docs/USAGE_GUARD_HANDOFF.md',
          status: 'migrated',
          lastError: null,
        },
      },
    };

    const runtime = createContextGuardRuntime({
      pilotMetricsDir: metricsDir,
      pilotMetricsMinIntervalMs: 0,
      antigravityOrcaSessionsDir: agySessionsDir,
      codexSessionsDir,
      getState: () => state,
      setState: (next) => { state = next; },
      persistState: async () => {},
      getAudit: () => audit,
      rotationEngine: engine,
      getAllowedWorkspaceRoots: () => [repo, realManualBot],
      getSafetyFlagsForProject: () => ({
        manualPaused: false,
        legacyConflictActive: false,
        quotaLatched: false,
        scheduleStopped: false,
        staleSafetyActive: false,
        dryRun: false,
      }),
      listWorkersStrict: async () => ({ ok: true, items: [] }),
      listSessionsStrict: async () => ({
        ok: true,
        items: [{ orcaSessionId: agySessionId, state: 'done', worktreeId: `wt::${repo}` }],
      }),
      listRunTasksStrict: async () => ({ ok: true, items: [] }),
      listRunGatesStrict: async () => ({ ok: true, items: [] }),
      // Simulate an unexpected tracked-file modification appearing immediately after write
      listGitTrackedDirtyPaths: async () => {
        gitCheckCalls += 1;
        return gitCheckCalls === 1
          ? { ok: true, paths: [] }
          : { ok: true, paths: ['docs/USAGE_GUARD_HANDOFF.md'] };
      },
      notifyOperator: async (title, body) => {
        notifications.push({ title, body });
      },
      buildDashboard: () => makeTestDashboard(runtime.buildSummary()),
      nowFn: () => nowMs,
    });

    // 1. Trigger background sync -> post-sync git dirty check MUST auto-demote to observe_only
    await runtime.reconcileProjectHandoffs(nowMs);
    assert.equal(state.config.contextGuard?.projectOverrides[repo]?.mode, 'observe_only');
    assert.equal(notifications.length, 1);
    let summary = runtime.buildSummary();
    assert.equal(summary.selfMonitor?.healthy, false);
    assert.equal(summary.selfMonitor?.activeAlerts.length, 1);
    const dirtyAlert = summary.selfMonitor!.activeAlerts[0]!;
    assert.equal(dirtyAlert.code, 'git_tracked_dirty_after_sync');
    assert.equal(dirtyAlert.autoDemoted, true);

    // Dismissing the alert clears it
    await runtime.handleDismissHealthAlert({ alertId: dirtyAlert.id });
    assert.equal(runtime.buildSummary().selfMonitor?.healthy, true);

    // 2. Collect passive observations (Antigravity transcript + Codex manual project) & record ledgers
    const obs = runtime.collectObservations({
      knownSessionIds: new Set([agySessionId]),
      knownWorkspacePaths: [repo, realManualBot],
      sessionWorkspacePaths: new Map([[agySessionId, repo]]),
      claudeRoutedToZai: true,
      now: nowMs,
    });
    const agyObs = obs.find((o) => o.provenance.source === 'antigravity-orca-transcript');
    assert.ok(agyObs, 'Expected Antigravity transcript observation');
    assert.equal(agyObs.currentContextTokens, 60_000);
    assert.equal(agyObs.correlation.sessionId, agySessionId);

    const codexObs = obs.find((o) => o.correlation.provider === 'codex');
    assert.ok(codexObs, 'Expected Codex manual project observation');
    assert.equal(codexObs.currentContextTokens, 30_000);

    await runtime.reconcileRotations(nowMs);
    const ledgerFiles = readdirSync(metricsDir).filter((f) => f.endsWith('.ndjson'));
    assert.equal(ledgerFiles.length, 2, `Expected 2 ledgers (agy + manual codex), got ${ledgerFiles.join(', ')}`);
    const allLines = ledgerFiles.flatMap((f) =>
      readFileSync(join(metricsDir, f), 'utf8').trim().split('\n').map((l) => JSON.parse(l)),
    );
    const agyLine = allLines.find((l) => l.projectId === repo);
    const codexLine = allLines.find((l) => l.projectId === realManualBot);
    assert.equal(agyLine?.attribution, 'exact_session');
    assert.equal(agyLine?.occupancy?.currentContextTokens, 60_000);
    assert.equal(codexLine?.attribution, 'unique_workspace');
    assert.equal(codexLine?.harness, 'codex');
    assert.equal(codexLine?.occupancy?.currentContextTokens, 30_000);
  });
});
