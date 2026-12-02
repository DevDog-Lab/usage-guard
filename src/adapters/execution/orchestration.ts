import { redactSensitiveText } from '../../core/audit.ts';
import type { PolicyEvaluation } from '../../core/types.ts';

export interface OrchestrationWorkerSnapshot {
  readonly dispatchId: string;
  readonly runId: string;
  readonly taskId: string | null;
  readonly parentDispatchId?: string | null;
  readonly worktreeId: string | null;
  readonly agent: string | null;
  readonly model: string | null;
  readonly activity: string | null;
  readonly outcome: string | null;
  readonly liveness: string | null;
  readonly hostKind: string | null;
  readonly role: string | null;
  readonly owned: boolean;
}

export interface OrchestrationStopReceipt {
  readonly state: string;
  readonly processAction: string;
}

export interface OrchestrationStartReceipt {
  readonly dispatchId: string;
}

export class OrchestrationMutationError extends Error {
  readonly requestId: string | null;
  readonly isTimeout: boolean;

  constructor(message: string, requestId: string | null = null, isTimeout = false) {
    super(message);
    this.name = 'OrchestrationMutationError';
    this.requestId = requestId;
    this.isTimeout = isTimeout;
  }
}

export interface TrackedOrchestrationWorker {
  readonly dispatchId: string;
  readonly runId: string;
  readonly taskId: string | null;
  readonly worktreeId: string | null;
  readonly agent: string | null;
  readonly model: string | null;
  readonly effort: string | null;
  readonly stopStartedAt: number | null;
  readonly stopConfirmedAt: number | null;
  readonly stopRequestId: string | null;
  readonly stopError: string | null;
  readonly attempts: number;
  readonly lastAttemptAt: number | null;
  readonly retryFromDispatchId: string | null;
  readonly replacementDispatchId: string | null;
  readonly resumeRequestId: string | null;
  readonly resumeError: string | null;
  readonly resumeUncertain: boolean;
  readonly resumeFailed: boolean;
}

export interface OrchestrationCliBridge {
  listWorkers(): Promise<readonly OrchestrationWorkerSnapshot[]>;
  getWorkerLaunchEffort(dispatchId: string): Promise<string | null>;
  stopWorker(dispatchId: string, retryRequestId: string | null): Promise<OrchestrationStopReceipt>;
  startWorkerRetry(params: {
    readonly runId: string;
    readonly taskId: string;
    readonly retryOfDispatchId: string;
    readonly worktreeId: string;
    readonly agent: string;
    readonly model: string | null;
    readonly effort: string | null;
    readonly retryRequestId: string | null;
  }): Promise<OrchestrationStartReceipt>;
}

export interface OrchestrationAdapterOptions {
  readonly dryRun: boolean;
  readonly autoResume: boolean;
  readonly maxAttempts?: number;
  readonly retryGapMs?: number;
  readonly nowFn?: () => number;
}

export interface OrchestrationTickEvent {
  readonly kind:
    | 'conflict_blocked'
    | 'cascade_blocked'
    | 'dry_run_skip'
    | 'stop_confirmed'
    | 'stop_failed'
    | 'resume_requested'
    | 'resume_confirmed'
    | 'resume_failed'
    | 'resume_uncertain'
    | 'superseded'
    | 'manual_stop_respected';
  readonly dispatchId: string;
  readonly detail: string;
}

/**
 * Exact custody check matching battle-tested `orca-usage-guard` semantics:
 * Only locally supervised, live, in-progress workers owned by Orca (covers BOTH
 * Native Chat `structworker_*` and Terminal workers, while excluding coordinators & remote workers).
 */
export function canStopOrchestrationWorker(worker: OrchestrationWorkerSnapshot): boolean {
  return (
    worker.owned &&
    worker.hostKind === 'local' &&
    worker.liveness === 'live' &&
    worker.outcome === 'in_progress' &&
    worker.role === 'worker'
  );
}

/**
 * Execution adapter for Orchestration-managed Native Chat Workers and Terminal Workers.
 * Uses official `orca orchestration worker-stop` and `worker-start --retry-of` semantics
 * (Task Re-Execution with worktree/model/effort preservation), strictly distinct from
 * standalone session interruption/continuation.
 */
export class OrchestrationExecutionAdapter {
  private readonly bridge: OrchestrationCliBridge;
  private readonly nowFn: () => number;
  private options: OrchestrationAdapterOptions;

  constructor(bridge: OrchestrationCliBridge, options: OrchestrationAdapterOptions) {
    this.bridge = bridge;
    this.options = options;
    this.nowFn = options.nowFn ?? (() => Date.now());
  }

  updateOptions(next: Partial<OrchestrationAdapterOptions>): void {
    this.options = { ...this.options, ...next };
  }

  /**
   * Stops eligible orchestration workers when `policy.shouldStop` is true, and reconciles
   * / re-executes confirmed stopped workers when `policy.eligibleForAutoResume` is true.
   *
   * Automatically blocks all live mutations when `legacySkillActive` is true to prevent
   * dual-control races with `com.devdoglab.usage-guard.host`.
   */
  async reconcileTick(params: {
    readonly workers: readonly OrchestrationWorkerSnapshot[];
    readonly tracked: ReadonlyMap<string, TrackedOrchestrationWorker>;
    readonly policyForWorker: (worker: OrchestrationWorkerSnapshot) => PolicyEvaluation;
    readonly policyForTracked: (record: TrackedOrchestrationWorker) => PolicyEvaluation;
    readonly legacySkillActive: boolean;
    /** Optional durability callback invoked before and after every live mutation. */
    readonly onStateChange?: (tracked: ReadonlyMap<string, TrackedOrchestrationWorker>) => Promise<void>;
    /** Optional live pre-mutation gate (re-checks dryRun/enabled/legacyConflict right before dispatch). */
    readonly recheckCanMutate?: () => Promise<boolean>;
  }): Promise<{
    readonly nextTracked: Map<string, TrackedOrchestrationWorker>;
    readonly events: readonly OrchestrationTickEvent[];
  }> {
    const now = this.nowFn();
    const maxAttempts = this.options.maxAttempts ?? 3;
    const retryGapMs = this.options.retryGapMs ?? 4 * 60_000;
    const events: OrchestrationTickEvent[] = [];
    const nextTracked = new Map<string, TrackedOrchestrationWorker>(params.tracked);
    const workerById = new Map(params.workers.map((w) => [w.dispatchId, w]));
    const startedTasksThisTick = new Set<string>();

    // Helper: checks if stopping `parentId` would recursively terminate a live helper outside stop policy.
    const hasUnauthorizedLiveHelper = (parentId: string): boolean => {
      const stack = [parentId];
      const visited = new Set<string>([parentId]);
      while (stack.length > 0) {
        const cur = stack.pop()!;
        for (const w of params.workers) {
          if (w.parentDispatchId !== cur || visited.has(w.dispatchId)) continue;
          visited.add(w.dispatchId);
          if (w.liveness === 'live' && w.outcome === 'in_progress') {
            const childPolicy = params.policyForWorker(w);
            if (!childPolicy.shouldStop) return true;
          }
          stack.push(w.dispatchId);
        }
      }
      return false;
    };

    // 1. Stop pass for active workers whose policy requires stopping
    for (const worker of params.workers) {
      if (!canStopOrchestrationWorker(worker)) continue;
      const existing = nextTracked.get(worker.dispatchId);
      if (!existing && worker.activity !== 'working' && worker.activity !== 'starting') {
        continue;
      }
      if (existing?.replacementDispatchId) continue;

      const policy = params.policyForWorker(worker);
      if (!policy.shouldStop) continue;

      if (hasUnauthorizedLiveHelper(worker.dispatchId)) {
        events.push({
          kind: 'cascade_blocked',
          dispatchId: worker.dispatchId,
          detail: 'Skipping stop: worker has a live helper outside stop policy (worker-stop is recursive)',
        });
        continue;
      }

      if (params.legacySkillActive) {
        events.push({
          kind: 'conflict_blocked',
          dispatchId: worker.dispatchId,
          detail: 'Legacy com.devdoglab.usage-guard.host is active; skipping live stop',
        });
        continue;
      }

      if (this.options.dryRun) {
        events.push({
          kind: 'dry_run_skip',
          dispatchId: worker.dispatchId,
          detail: `Would stop worker (${policy.activeStopReasons.map((r) => r.code).join(', ')})`,
        });
        continue;
      }

      let effort = existing?.effort ?? null;
      if (existing === undefined) {
        try {
          effort = await this.bridge.getWorkerLaunchEffort(worker.dispatchId);
        } catch {
          effort = null;
        }
      }

      if (params.recheckCanMutate && !(await params.recheckCanMutate())) {
        events.push({
          kind: 'conflict_blocked',
          dispatchId: worker.dispatchId,
          detail: 'Live mutation gate closed before stop dispatch',
        });
        continue;
      }

      const baseRecord: TrackedOrchestrationWorker = existing ?? {
        dispatchId: worker.dispatchId,
        runId: worker.runId,
        taskId: worker.taskId,
        worktreeId: worker.worktreeId,
        agent: worker.agent,
        model: worker.model,
        effort,
        stopStartedAt: now,
        stopConfirmedAt: null,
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
      };

      // Journal stop intent durably BEFORE sending worker-stop
      nextTracked.set(worker.dispatchId, baseRecord);
      if (params.onStateChange) {
        await params.onStateChange(nextTracked);
      }

      const stopped = await this.executeStop(baseRecord, now, events);
      nextTracked.set(worker.dispatchId, stopped);
      if (params.onStateChange) {
        await params.onStateChange(nextTracked);
      }
    }

    // 2. Reconciliation & Resume pass for every tracked worker
    for (const [dispatchId, record] of Array.from(nextTracked.entries())) {
      const current = workerById.get(dispatchId);

      // 2a. Two-phase replacement confirmation
      if (record.replacementDispatchId) {
        const repl = workerById.get(record.replacementDispatchId);
        if (repl && (repl.activity === 'working' || repl.outcome === 'succeeded')) {
          events.push({
            kind: 'resume_confirmed',
            dispatchId,
            detail: `Replacement ${record.replacementDispatchId} confirmed active/succeeded`,
          });
          nextTracked.delete(dispatchId);
        } else if (repl && repl.outcome === 'failed' && repl.liveness === 'exited') {
          nextTracked.set(dispatchId, {
            ...record,
            retryFromDispatchId: record.replacementDispatchId,
            replacementDispatchId: null,
          });
        } else if (
          repl &&
          (repl.outcome === 'stopped' || repl.outcome === 'cancelled') &&
          repl.liveness === 'exited'
        ) {
          events.push({
            kind: 'manual_stop_respected',
            dispatchId,
            detail: `Replacement ${record.replacementDispatchId} was stopped/cancelled; dropping auto-resume`,
          });
          nextTracked.delete(dispatchId);
        }
        continue;
      }

      // 2b. Original finished cleanly on its own
      if (current && current.outcome === 'succeeded') {
        nextTracked.delete(dispatchId);
        continue;
      }

      // 2c. Stop not yet confirmed
      if (record.stopConfirmedAt === null) {
        if (
          current &&
          current.outcome === 'stopped' &&
          current.liveness === 'exited' &&
          record.stopRequestId &&
          !params.legacySkillActive &&
          !this.options.dryRun
        ) {
          const replayed = await this.executeStop(record, now, events);
          nextTracked.set(dispatchId, replayed);
        } else if (current && current.outcome !== 'in_progress' && record.stopStartedAt === null) {
          nextTracked.delete(dispatchId);
        }
        continue;
      }

      // 2d. Duplicate task guard: another worker is already running OR already started this tick
      if (
        record.taskId &&
        (startedTasksThisTick.has(record.taskId) ||
          params.workers.some(
            (w) =>
              w.dispatchId !== dispatchId &&
              w.taskId === record.taskId &&
              w.outcome === 'in_progress',
          ))
      ) {
        events.push({
          kind: 'superseded',
          dispatchId,
          detail: `Task ${record.taskId} already has an in-progress worker`,
        });
        nextTracked.delete(dispatchId);
        continue;
      }

      // 2e. Check resume eligibility
      const policy = params.policyForTracked(record);
      if (!this.options.autoResume || !policy.eligibleForAutoResume) {
        continue;
      }

      if (params.legacySkillActive) {
        events.push({
          kind: 'conflict_blocked',
          dispatchId,
          detail: 'Legacy com.devdoglab.usage-guard.host is active; skipping live resume',
        });
        continue;
      }

      if (this.options.dryRun) {
        events.push({
          kind: 'dry_run_skip',
          dispatchId,
          detail: `Would retry task ${record.taskId ?? '?'} via worker-start --retry-of`,
        });
        continue;
      }

      if (record.resumeUncertain || record.resumeFailed) {
        continue;
      }

      if (!record.taskId || !record.worktreeId || !record.agent) {
        continue;
      }

      if (record.lastAttemptAt !== null && now - record.lastAttemptAt < retryGapMs) {
        continue;
      }

      if (record.attempts >= maxAttempts) {
        nextTracked.set(dispatchId, { ...record, resumeFailed: true });
        events.push({
          kind: 'resume_failed',
          dispatchId,
          detail: `Max retry attempts (${maxAttempts}) reached`,
        });
        continue;
      }

      if (params.recheckCanMutate && !(await params.recheckCanMutate())) {
        events.push({
          kind: 'conflict_blocked',
          dispatchId,
          detail: 'Live mutation gate closed before resume dispatch',
        });
        continue;
      }

      startedTasksThisTick.add(record.taskId);
      const preAttempt: TrackedOrchestrationWorker = {
        ...record,
        attempts: record.attempts + 1,
        lastAttemptAt: now,
      };
      nextTracked.set(dispatchId, preAttempt);
      if (params.onStateChange) {
        await params.onStateChange(nextTracked);
      }

      const updated = await this.executeResume(record, now, events);
      nextTracked.set(dispatchId, updated);
      if (params.onStateChange) {
        await params.onStateChange(nextTracked);
      }
    }

    return { nextTracked, events };
  }

  private async executeStop(
    record: TrackedOrchestrationWorker,
    now: number,
    events: OrchestrationTickEvent[],
  ): Promise<TrackedOrchestrationWorker> {
    try {
      const receipt = await this.bridge.stopWorker(record.dispatchId, record.stopRequestId);
      if (receipt.state !== 'stopped' || receipt.processAction !== 'closed_agent_terminal') {
        throw new OrchestrationMutationError(
          `Unconfirmed stop receipt: state=${receipt.state}, processAction=${receipt.processAction}`,
        );
      }
      events.push({
        kind: 'stop_confirmed',
        dispatchId: record.dispatchId,
        detail: 'Worker stopped and confirmed via Orca receipt',
      });
      return {
        ...record,
        stopStartedAt: record.stopStartedAt ?? now,
        stopConfirmedAt: now,
        stopRequestId: null,
        stopError: null,
      };
    } catch (err) {
      const reqId = err instanceof OrchestrationMutationError ? err.requestId : null;
      const msg = redactSensitiveText(err instanceof Error ? err.message : 'stop_failed');
      events.push({
        kind: 'stop_failed',
        dispatchId: record.dispatchId,
        detail: msg,
      });
      return {
        ...record,
        stopStartedAt: record.stopStartedAt ?? now,
        stopRequestId: reqId ?? record.stopRequestId,
        stopError: msg,
      };
    }
  }

  private async executeResume(
    record: TrackedOrchestrationWorker,
    now: number,
    events: OrchestrationTickEvent[],
  ): Promise<TrackedOrchestrationWorker> {
    const attemptRecord: TrackedOrchestrationWorker = {
      ...record,
      attempts: record.attempts + 1,
      lastAttemptAt: now,
    };

    try {
      const receipt = await this.bridge.startWorkerRetry({
        runId: record.runId,
        taskId: record.taskId!,
        retryOfDispatchId: record.retryFromDispatchId ?? record.dispatchId,
        worktreeId: record.worktreeId!,
        agent: record.agent!,
        model: record.model,
        effort: record.effort,
        retryRequestId: record.resumeRequestId,
      });

      if (
        !receipt.dispatchId ||
        !receipt.dispatchId.startsWith('ctx_') ||
        receipt.dispatchId === record.dispatchId
      ) {
        // Post-send receipt ambiguity: mark uncertain so we NEVER blindly launch a duplicate!
        throw new OrchestrationMutationError('Invalid replacement dispatchId returned', null, true);
      }

      events.push({
        kind: 'resume_requested',
        dispatchId: record.dispatchId,
        detail: `${record.dispatchId} -> ${receipt.dispatchId}`,
      });
      return {
        ...attemptRecord,
        replacementDispatchId: receipt.dispatchId,
        resumeRequestId: null,
        resumeError: null,
      };
    } catch (err) {
      const reqId = err instanceof OrchestrationMutationError ? err.requestId : null;
      const isAmbiguous = err instanceof OrchestrationMutationError ? err.isTimeout : true;
      const msg = redactSensitiveText(err instanceof Error ? err.message : 'resume_failed');

      // Fence uncertain post-send result without requestId to prevent duplicate worker launches!
      if (!reqId && isAmbiguous) {
        events.push({
          kind: 'resume_uncertain',
          dispatchId: record.dispatchId,
          detail: `Uncertain resume result (${msg}); halting auto-retry to prevent duplicates`,
        });
        return {
          ...attemptRecord,
          resumeUncertain: true,
          resumeError: msg,
        };
      }

      events.push({
        kind: 'resume_failed',
        dispatchId: record.dispatchId,
        detail: msg,
      });
      return {
        ...attemptRecord,
        resumeRequestId: reqId ?? record.resumeRequestId,
        resumeError: msg,
      };
    }
  }
}
