import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildStopCoordinatorHandoff,
  classifyAntigravityModelPool,
  selectQuotaRulesForIdentity,
  shouldNotifyCoordinatorOnStop,
} from '../src/core/stop-handoff.ts';
import type { QuotaRule, UsageSnapshot } from '../src/core/types.ts';

const RULES: readonly QuotaRule[] = [
  { id: 'ag-gemini-5h', enabled: true, quotaKey: 'antigravity:default:gemini-5h', stopThresholdPercent: 85 },
  { id: 'ag-gemini-wk', enabled: true, quotaKey: 'antigravity:default:gemini-weekly', stopThresholdPercent: 90 },
  { id: 'ag-3p-5h', enabled: true, quotaKey: 'antigravity:default:3p-5h', stopThresholdPercent: 85 },
  { id: 'zai-5h', enabled: true, quotaKey: 'zai-glm:default:session', stopThresholdPercent: 85 },
];

test('classifyAntigravityModelPool separates Gemini/Neon/Hydrogen from 3P Sonnet/Opus', () => {
  assert.equal(classifyAntigravityModelPool('gemini-4-neon'), 'gemini');
  assert.equal(classifyAntigravityModelPool('Gemini 4 Neon (Medium)'), 'gemini');
  assert.equal(classifyAntigravityModelPool('gemini-4-hydrogen'), 'gemini');
  assert.equal(classifyAntigravityModelPool('claude-sonnet-4-6'), '3p');
  assert.equal(classifyAntigravityModelPool('Antigravity Sonnet'), '3p');
  assert.equal(classifyAntigravityModelPool('claude-opus-4'), '3p');
  assert.equal(classifyAntigravityModelPool(null), 'unknown');
});

test('selectQuotaRulesForIdentity isolates Antigravity Gemini rules from 3P Sonnet rules', () => {
  const neonRules = selectQuotaRulesForIdentity(RULES, {
    provider: 'antigravity',
    model: 'gemini-4-neon',
  });
  assert.deepEqual(
    neonRules.map((r) => r.quotaKey),
    ['antigravity:default:gemini-5h', 'antigravity:default:gemini-weekly'],
  );

  const sonnetRules = selectQuotaRulesForIdentity(RULES, {
    provider: 'antigravity',
    model: 'claude-sonnet-4-6',
  });
  assert.deepEqual(
    sonnetRules.map((r) => r.quotaKey),
    ['antigravity:default:3p-5h'],
  );

  const unknownRules = selectQuotaRulesForIdentity(RULES, {
    provider: 'antigravity',
    model: null,
  });
  assert.equal(unknownRules.length, 3);
});

test('buildStopCoordinatorHandoff includes quotaKey, pinpointed worker, and other available windows', () => {
  const now = 1_796_686_000_000;
  const snapshots: readonly UsageSnapshot[] = [
    {
      provider: 'antigravity',
      source: 'agy-usage-cli',
      status: 'ok',
      readAt: now,
      sourceUpdatedAt: now - 5_000,
      serverTimestampAvailable: true,
      accountFingerprint: 'default',
      windows: [
        {
          quotaKey: 'antigravity:default:gemini-5h',
          windowKind: 'session',
          windowMinutes: 300,
          usedPercent: 86,
          resetsAt: now + 3_600_000,
          estimatedOnly: false,
        },
        {
          quotaKey: 'antigravity:default:3p-5h',
          windowKind: 'session',
          windowMinutes: 300,
          usedPercent: 0,
          resetsAt: null,
          estimatedOnly: false,
        },
      ],
    },
    {
      provider: 'zai-glm',
      source: 'orca-cli',
      status: 'ok',
      readAt: now,
      sourceUpdatedAt: now - 5_000,
      serverTimestampAvailable: true,
      accountFingerprint: 'default',
      windows: [
        {
          quotaKey: 'zai-glm:default:session',
          windowKind: 'session',
          windowMinutes: 300,
          usedPercent: 40,
          resetsAt: now + 7_200_000,
          estimatedOnly: false,
        },
      ],
    },
  ];

  const handoff = buildStopCoordinatorHandoff({
    runId: 'run_calc',
    stoppedWorkers: [
      {
        dispatchId: 'ctx_neon_1',
        taskId: 'task_verify_1',
        workspaceName: 'the-last-calc',
        agent: 'antigravity',
        model: 'gemini-4-neon',
        stopReasons: ['quota:antigravity:default:gemini-5h'],
      },
    ],
    snapshots,
    quotaRules: RULES,
  });

  assert.equal(handoff.subject, 'Usage Guard: quota_stopped (antigravity:default:gemini-5h)');
  assert.match(handoff.body, /event: quota_stopped/);
  assert.match(handoff.body, /quotaKey: antigravity:default:gemini-5h \(86% \/ 閾値 85%\)/);
  assert.match(handoff.body, /ctx_neon_1 \(task=task_verify_1, worktree=the-last-calc, agent=antigravity, model=gemini-4-neon\)/);
  assert.match(handoff.body, /otherWindows: .*antigravity:default:3p-5h=0%/);
  assert.match(handoff.body, /zai-glm:default:session=40%/);
  assert.match(handoff.body, /独自の時間帯制限/);
});

test('shouldNotifyCoordinatorOnStop notifies only on quota stops and skips schedule-only stops', () => {
  assert.equal(
    shouldNotifyCoordinatorOnStop([
      {
        dispatchId: 'ctx_1',
        taskId: 't1',
        workspaceName: 'main',
        agent: 'claude',
        model: 'opus',
        stopReasons: ['schedule:sched_weekday_peak'],
      },
    ]),
    false,
  );
  assert.equal(
    shouldNotifyCoordinatorOnStop([
      {
        dispatchId: 'ctx_2',
        taskId: 't2',
        workspaceName: 'main',
        agent: 'antigravity',
        model: 'gemini-4-neon',
        stopReasons: ['quota:antigravity:default:gemini-5h'],
      },
    ]),
    true,
  );
});
