import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  OrchestrationExecutionAdapter,
  type OrchestrationCliBridge,
  type OrchestrationWorkerSnapshot,
} from '../src/adapters/execution/orchestration.ts';
import { buildWorkerStartRetryArgs } from '../src/adapters/execution/orchestration-cli.ts';
import { parseAgyUsageJsonPayload } from '../src/adapters/usage/antigravity.ts';
import { resolveLaunchIdentity } from '../src/core/identity.ts';
import { validateScheduleRule } from '../src/core/schedule.ts';
import type { PolicyEvaluation } from '../src/core/types.ts';
import { resolveStatusBarStateKind } from '../src/ui/status-bar.ts';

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
});
