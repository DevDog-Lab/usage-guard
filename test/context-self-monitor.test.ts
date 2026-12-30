import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ContextSelfMonitor } from '../src/core/context-self-monitor.ts';

describe('ContextSelfMonitor', () => {
  it('records critical post-sync Git dirty alerts, persists across ticks, and clears on dismiss', () => {
    const mon = new ContextSelfMonitor();
    const t0 = 1_800_000_000_000;

    const alert = mon.recordPostSyncGitDirty({
      projectId: '/repo/demo',
      projectName: 'demo',
      newlyDirtiedPaths: ['docs/HANDOFF.md', 'docs/DOC_INDEX.md'],
      autoDemoted: true,
      now: t0,
    });
    assert.equal(alert.severity, 'critical');
    assert.equal(alert.code, 'git_tracked_dirty_after_sync');
    assert.equal(alert.autoDemoted, true);
    assert.match(alert.detail, /docs\/HANDOFF\.md/);

    // Prune must NOT drop critical git dirty alerts
    mon.pruneRemovedProjects(new Set());
    let summary = mon.getSummary();
    assert.equal(summary.healthy, false);
    assert.equal(summary.activeAlerts.length, 1);

    assert.equal(mon.dismissAlert(alert.id), true);
    assert.equal(mon.dismissAlert(alert.id), false);
    summary = mon.getSummary();
    assert.equal(summary.healthy, true);
    assert.equal(summary.activeAlerts.length, 0);
  });

  it('detects prolonged stalls only when unfinished work sits idle without Usage Guard pause', () => {
    const mon = new ContextSelfMonitor({ stallThresholdMs: 2 * 60 * 60 * 1000 });
    const t0 = 1_800_000_000_000;

    // 1. Paused by Usage Guard -> never raises stall alert
    mon.evaluateProjectSample({
      projectId: '/repo/a',
      projectName: 'a',
      projectMode: 'active',
      now: t0,
      coordinatorState: 'done',
      activeWorkersCount: 0,
      completedCount: 10,
      inProgressCount: 1,
      pendingCount: 2,
      attribution: 'unique_workspace',
      isPausedByGuard: true,
    });
    mon.evaluateProjectSample({
      projectId: '/repo/a',
      projectName: 'a',
      projectMode: 'active',
      now: t0 + 3 * 60 * 60 * 1000,
      coordinatorState: 'done',
      activeWorkersCount: 0,
      completedCount: 10,
      inProgressCount: 1,
      pendingCount: 2,
      attribution: 'unique_workspace',
      isPausedByGuard: true,
    });
    assert.equal(mon.getSummary().healthy, true);

    // 2. Unpaused, 0 workers, pending work -> raises alert after 2h
    const t1 = t0 + 4 * 60 * 60 * 1000;
    mon.evaluateProjectSample({
      projectId: '/repo/a',
      projectName: 'a',
      projectMode: 'active',
      now: t1,
      coordinatorState: 'done',
      activeWorkersCount: 0,
      completedCount: 10,
      inProgressCount: 0,
      pendingCount: 2,
      attribution: 'unique_workspace',
      isPausedByGuard: false,
    });
    assert.equal(mon.getSummary().healthy, true);

    mon.evaluateProjectSample({
      projectId: '/repo/a',
      projectName: 'a',
      projectMode: 'active',
      now: t1 + 2 * 60 * 60 * 1000,
      coordinatorState: 'done',
      activeWorkersCount: 0,
      completedCount: 10,
      inProgressCount: 0,
      pendingCount: 2,
      attribution: 'unique_workspace',
      isPausedByGuard: false,
    });
    let summary = mon.getSummary();
    assert.equal(summary.healthy, false);
    assert.equal(summary.activeAlerts.length, 1);
    assert.equal(summary.activeAlerts[0]?.code, 'project_stalled');

    // 3. Recovery when worker starts -> auto-clears
    mon.evaluateProjectSample({
      projectId: '/repo/a',
      projectName: 'a',
      projectMode: 'active',
      now: t1 + 2 * 60 * 60 * 1000 + 60_000,
      coordinatorState: 'done',
      activeWorkersCount: 1,
      completedCount: 10,
      inProgressCount: 1,
      pendingCount: 1,
      attribution: 'unique_workspace',
      isPausedByGuard: false,
    });
    assert.equal(mon.getSummary().healthy, true);
  });

  it('flags active unobserved and ambiguous coordinators after threshold and suppresses idle false alarms', () => {
    const mon = new ContextSelfMonitor({ telemetryBlindThresholdMs: 10 * 60 * 1000 });
    const t0 = 1_800_000_000_000;

    // Idle coordinator with unobserved attribution must NOT raise an alert
    mon.evaluateProjectSample({
      projectId: '/repo/idle',
      projectName: 'idle',
      projectMode: 'observe_only',
      now: t0,
      coordinatorState: 'done',
      activeWorkersCount: 0,
      completedCount: 5,
      inProgressCount: 0,
      pendingCount: 0,
      attribution: 'unobserved',
      isPausedByGuard: false,
    });
    mon.evaluateProjectSample({
      projectId: '/repo/idle',
      projectName: 'idle',
      projectMode: 'observe_only',
      now: t0 + 30 * 60 * 1000,
      coordinatorState: 'done',
      activeWorkersCount: 0,
      completedCount: 5,
      inProgressCount: 0,
      pendingCount: 0,
      attribution: 'unobserved',
      isPausedByGuard: false,
    });
    assert.equal(mon.getSummary().healthy, true);

    // Working coordinator unobserved for 10m -> raises alert
    mon.evaluateProjectSample({
      projectId: '/repo/active',
      projectName: 'active',
      projectMode: 'observe_only',
      now: t0,
      coordinatorState: 'working',
      activeWorkersCount: 0,
      completedCount: 5,
      inProgressCount: 0,
      pendingCount: 0,
      attribution: 'unobserved',
      isPausedByGuard: false,
    });
    mon.evaluateProjectSample({
      projectId: '/repo/active',
      projectName: 'active',
      projectMode: 'observe_only',
      now: t0 + 10 * 60 * 1000,
      coordinatorState: 'working',
      activeWorkersCount: 0,
      completedCount: 5,
      inProgressCount: 0,
      pendingCount: 0,
      attribution: 'unobserved',
      isPausedByGuard: false,
    });
    assert.equal(mon.getSummary().activeAlerts[0]?.code, 'telemetry_unobserved_active');

    // Switching to exact_session auto-clears immediately
    mon.evaluateProjectSample({
      projectId: '/repo/active',
      projectName: 'active',
      projectMode: 'observe_only',
      now: t0 + 11 * 60 * 1000,
      coordinatorState: 'working',
      activeWorkersCount: 0,
      completedCount: 5,
      inProgressCount: 0,
      pendingCount: 0,
      attribution: 'exact_session',
      isPausedByGuard: false,
    });
    assert.equal(mon.getSummary().healthy, true);
  });

  it('tracks ledger disk usage and auto-clears bloat alert after compaction', () => {
    const mon = new ContextSelfMonitor({ maxTotalLedgerBytes: 4 * 1024 * 1024 });
    const t0 = 1_800_000_000_000;

    mon.evaluateLedgerDiskUsage(10 * 1024 * 1024, t0);
    let summary = mon.getSummary();
    assert.equal(summary.healthy, false);
    assert.equal(summary.activeAlerts[0]?.code, 'pilot_ledger_bloated');
    assert.equal(summary.totalLedgerBytes, 10 * 1024 * 1024);

    mon.evaluateLedgerDiskUsage(2 * 1024 * 1024, t0 + 60_000);
    summary = mon.getSummary();
    assert.equal(summary.healthy, true);
    assert.equal(summary.activeAlerts.length, 0);
  });
});
