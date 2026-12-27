import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { checkLegacySkillConflict } from '../src/adapters/execution/legacy-conflict.ts';
import {
  extractCoordinatorSessionIdsFromInbox,
  parseAgentSessionMetadata,
  parseOrchestrationWorkerListPage,
} from '../src/adapters/execution/orchestration-cli.ts';
import {
  createDefaultPersistedState,
  hydratePersistedState,
  PersistentGuardStore,
  type StorageBackend,
} from '../src/core/store.ts';
import {
  buildStatusBarPayload,
  MAX_ORCA_STATUSBAR_TEXT_LENGTH,
  MAX_ORCA_TOOLTIP_LENGTH,
  resolveStatusBarStateKind,
  type StatusBarStateKind,
} from '../src/ui/status-bar.ts';

describe('PersistentGuardStore & Restart Hydration', () => {
  it('persists and restores rules, latches, tracked workers, overrides, and falls back safely on corruption', async () => {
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
    const initial = await store.load();
    assert.equal(initial.config.dryRun, true);
    assert.equal(initial.config.autoResume, false);

    const updated = {
      ...initial,
      config: { ...initial.config, readIntervalSeconds: 45 },
      manualPausedTargets: ['zai-glm'],
      lastReconciledAt: 1_800_000_000_000,
    };
    await store.save(updated);

    const reloaded = await store.load();
    assert.equal(reloaded.config.readIntervalSeconds, 45);
    assert.deepEqual(reloaded.manualPausedTargets, ['zai-glm']);
    assert.equal(reloaded.lastReconciledAt, 1_800_000_000_000);

    // Corrupted / mismatched schema version falls back safely to dryRun=true, autoResume=false
    const fallback = hydratePersistedState({ schemaVersion: 999, config: { dryRun: false, autoResume: true } });
    assert.equal(fallback.config.dryRun, true);
    assert.equal(fallback.config.autoResume, false);
    assert.deepEqual(fallback.trackedOrchestration, createDefaultPersistedState().trackedOrchestration);

    // Persisted projectMigrations preserve estimatedTokenSavings & conflictsCount across reload
    const withMig = {
      ...reloaded,
      projectMigrations: {
        '/tmp/demo-proj': {
          projectRoot: '/tmp/demo-proj',
          lastDryRunAt: 1_800_000_000_000,
          lastAppliedAt: 1_800_000_001_000,
          backupManifestPath: '/tmp/demo-proj/.usage-guard/backups/m1/manifest.json',
          lastHandoffHash: 'abc123',
          managedHandoffPath: 'docs/HANDOFF.md',
          estimatedTokenSavings: 4250,
          conflictsCount: 1,
          status: 'migrated' as const,
          lastError: null,
        },
      },
    };
    await store.save(withMig);
    const reloadedMig = await store.load();
    assert.equal(reloadedMig.projectMigrations?.['/tmp/demo-proj']?.estimatedTokenSavings, 4250);
    assert.equal(reloadedMig.projectMigrations?.['/tmp/demo-proj']?.conflictsCount, 1);
  });
});

describe('Enhanced Multi-Signal LegacySkillConflictGuard', () => {
  it('fails safe when launchAgent is loaded, pending account_holds exist, or state is corrupt', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'usage-guard-legacy-multi-'));
    try {
      const statePath = join(dir, 'state.json');
      const now = new Date(2026, 11, 2, 20, 0, 0).getTime();

      // 1. Heartbeat expired, BUT launchAgent is loaded -> MUST fail safe (active=true)
      writeFileSync(statePath, JSON.stringify({ heartbeat: '2026-12-02 18:00:00' }));
      const loaded = await checkLegacySkillConflict({
        statePath,
        now,
        checkLaunchAgent: true,
        launchAgentProbe: async () => true,
      });
      assert.equal(loaded.active, true);
      assert.equal(loaded.reason, 'legacy_launchagent_loaded');

      // 2. Heartbeat expired & launchAgent unloaded, BUT pending account_holds exist -> fail safe
      writeFileSync(
        statePath,
        JSON.stringify({ heartbeat: '2026-12-02 18:00:00', account_holds: { zcode: { hold_since: '2026-12-02 17:50:00' } } }),
      );
      const holds = await checkLegacySkillConflict({
        statePath,
        now,
        checkLaunchAgent: true,
        launchAgentProbe: async () => false,
      });
      assert.equal(holds.active, true);
      assert.equal(holds.reason, 'legacy_pending_account_holds');

      // 3. Corrupt JSON state file -> uncertain fail safe
      writeFileSync(statePath, '{corrupt json');
      const corrupt = await checkLegacySkillConflict({
        statePath,
        now,
        checkLaunchAgent: true,
        launchAgentProbe: async () => false,
      });
      assert.equal(corrupt.active, true);
      assert.equal(corrupt.reason, 'legacy_state_uncertain_fail_safe');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('OrcaOrchestrationCliBridge parser & 11-State Status Bar', () => {
  it('parses worker-list page accurately including ownership and pagination', () => {
    const page = parseOrchestrationWorkerListPage({
      result: {
        workers: [
          {
            dispatchId: 'ctx_1',
            runId: 'run_1',
            taskId: 'task_1',
            projection: {
              provider: { id: 'claude', model: 'glm-5.4' },
              stage: { activity: 'working' },
              outcome: 'in_progress',
              liveness: { verdict: 'live' },
              host: { kind: 'local' },
              role: 'worker',
              workspace: { id: 'repo::/wt' },
            },
            resource: { ownershipState: 'owned', ownerDispatchId: 'ctx_1' },
          },
        ],
        page: { hasMore: true, nextCursor: 'cur_2' },
      },
    });
    assert.equal(page.workers.length, 1);
    assert.equal(page.workers[0]?.owned, true);
    assert.equal(page.workers[0]?.model, 'glm-5.4');
    assert.equal(page.hasMore, true);
    assert.equal(page.nextCursor, 'cur_2');
  });

  it('parses agent session metadata and extracts sessionId, terminalHandle, and project fallback', () => {
    const sessions = parseAgentSessionMetadata({
      result: {
        sessions: [
          {
            orcaSessionId: '33d56464-851f-4f4f-89d8-005d8682fcf6',
            repo: 'ai-video-studio',
            workspace: 'p2-m07-edit-plan',
            title: 'X1-F3 + P2-M07 edit plan',
            worktreeId: '41fb::/Volumes/Dev/worktree/ai-video-studio/p2-m07-edit-plan',
          },
        ],
      },
    });
    const s = sessions.get('33d56464-851f-4f4f-89d8-005d8682fcf6');
    assert.equal(s?.repo, 'ai-video-studio');
    assert.equal(s?.workspace, 'p2-m07-edit-plan');
    assert.equal(s?.title, 'X1-F3 + P2-M07 edit plan');

    const page = parseOrchestrationWorkerListPage({
      result: {
        workers: [
          {
            dispatchId: 'ctx_2',
            runId: 'run_2',
            taskId: 'task_2',
            agentTerminalHandle: 'structworker_abc',
            projection: {
              provider: { id: 'claude', model: 'opus' },
              stage: { activity: 'working' },
              outcome: 'in_progress',
              liveness: { verdict: 'live' },
              host: { kind: 'local' },
              role: 'worker',
              workspace: { id: '41fb::/Volumes/Dev/worktree/ai-video-studio/p2-m07-edit-plan' },
            },
            resource: {
              ownershipState: 'owned',
              ownerDispatchId: 'ctx_2',
              endpointIncarnation: 'structured:33d56464-851f-4f4f-89d8-005d8682fcf6',
            },
          },
        ],
        page: { hasMore: false },
      },
    });
    assert.equal(page.workers[0]?.sessionId, '33d56464-851f-4f4f-89d8-005d8682fcf6');
    assert.equal(page.workers[0]?.terminalHandle, 'structworker_abc');
    assert.equal(page.workers[0]?.projectName, 'ai-video-studio');
    assert.equal(page.workers[0]?.workspaceName, 'p2-m07-edit-plan');

    const coordIds = extractCoordinatorSessionIdsFromInbox({
      result: {
        messages: [
          { from: 'structworker_123' },
          { from: 'orca_session_id:41bc6ecc-e7e3-43ae-a9ca-495300da1952' },
          { from: 'orca_session_id:41bc6ecc-e7e3-43ae-a9ca-495300da1952' },
          { from: 'orca_session_id:other-session' },
        ],
      },
    });
    assert.deepEqual(coordIds, ['41bc6ecc-e7e3-43ae-a9ca-495300da1952', 'other-session']);
  });

  it('supports all 11 StatusBarStateKind values and enforces <=64 char text and <=250 char tooltip', () => {
    const kinds: StatusBarStateKind[] = [
      'normal',
      'stopped_usage',
      'stopped_schedule',
      'stopped_multiple',
      'waiting_reset',
      'resuming',
      'stale_cache',
      'legacy_conflict',
      'dry_run',
      'unsupported',
      'error',
    ];

    for (const kind of kinds) {
      for (const locale of ['en', 'ja'] as const) {
        const res = buildStatusBarPayload({
          locale,
          stateKind: kind,
          dryRun: kind === 'dry_run',
          legacySkillActive: kind === 'legacy_conflict',
          hasStaleCache: kind === 'stale_cache',
          activeStopCodes: ['quota:codex:default:session', 'schedule:weekday-peak'],
          usageSummary: 'codex 95% · zai-glm 88% · antigravity 42% · extra_very_long_provider 99%',
          nextResetLabel: '12/2 21:00',
          nextTransitionLabel: '12/2 19:00',
        });
        assert.ok(res.text.length <= MAX_ORCA_STATUSBAR_TEXT_LENGTH, `text too long for ${kind}/${locale}`);
        assert.ok(res.tooltip.length <= MAX_ORCA_TOOLTIP_LENGTH, `tooltip too long for ${kind}/${locale}`);
      }
    }

    assert.equal(
      resolveStatusBarStateKind({
        dryRun: false,
        legacySkillActive: false,
        hasStaleCache: false,
        activeStopCodes: ['quota:codex:default:session', 'schedule:peak'],
      }),
      'stopped_multiple',
    );
  });
});
