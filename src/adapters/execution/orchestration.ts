import { redactSensitiveText } from '../../core/audit.ts';
import type { ControlTransactionRegistry } from '../../core/transactions.ts';
import type { PolicyEvaluation } from '../../core/types.ts';

export interface OrchestrationWorkerSnapshot {
  readonly dispatchId: string;
  readonly runId: string;
  readonly taskId: string | null;
  readonly parentDispatchId?: string | null;
  readonly worktreeId: string | null;
  readonly terminalHandle?: string | null;
  readonly sessionId?: string | null;
  readonly projectName?: string | null;
  readonly workspaceName?: string | null;
  readonly threadTitle?: string | null;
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
  /** Structured reason why auto-resume is currently held (shown in UI & audit log). */
  readonly holdReason?: string | null;
  /** Epoch ms when Usage Guard sent a wake message to the Run's coordinator (Native Chat preservation). */
  readonly coordinatorWokenAt?: number | null;
  /** Number of wake notifications sent to the Run's coordinator for this stop cycle. */
  readonly coordinatorWakeAttempts?: number;
}

export interface RunAuthorityInfo {
  readonly status: string | null;
  readonly coordinatorHandle: string | null;
  readonly worktreeExists?: boolean;
}

export interface OrchestrationCliBridge {
  listWorkers(): Promise<readonly OrchestrationWorkerSnapshot[]>;
  getWorkerLaunchEffort(dispatchId: string): Promise<string | null>;
  /** Reads latest Task status (`completed`, `cancelled`, `in_progress`, etc.) before resuming. */
  getTaskStatus?(runId: string, taskId: string): Promise<string | null>;
  /** Reads Run status & coordinator_handle before resuming to enforce Orca authority rules. */
  getRunAuthority?(runId: string, worktreeId: string | null): Promise<RunAuthorityInfo>;
  /** Wakes a Run coordinator after quota reset via official `orca orchestration send` without calling `run-use`. */
  wakeRunCoordinator?(
    runId: string,
    subject: string,
    body: string,
    worktreeId?: string | null,
  ): Promise<boolean>;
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
    readonly callerHandle?: string | null;
  }): Promise<OrchestrationStartReceipt>;
}

export const COORDINATOR_WAKE_GRACE_MS = 180_000;
export const COORDINATOR_REWAKE_INTERVAL_MS = 300_000;
export const MAX_COORDINATOR_WAKE_ATTEMPTS = 2;

export interface OrchestrationAdapterOptions {
  readonly dryRun: boolean;
  readonly autoResume: boolean;
  readonly maxAttempts?: number;
  readonly retryGapMs?: number;
  /**
   * Optional user-approved caller handle owned by Usage Guard for a specific Run.
   */
  readonly authorizedCallerForRun?: (runId: string) => string | null;
  /**
   * Optional auto-provisioner for vacant Runs (`coordinator_handle === null`) when
   * `autoBindVacantRuns` is enabled. Never called when an existing coordinator is present.
   */
  readonly provisionVacantRunCaller?: (
    runId: string,
    worktreeId: string,
  ) => Promise<string | null>;
  /**
   * Optional predicate returning true while the Run's Native Chat coordinator is actively
   * working (`state === 'working'`), preventing fallback `run-use` takeover mid-turn.
   */
  readonly isRunCoordinatorWorking?: (runId: string) => boolean;
  /**
   * Optional predicate returning true when the Run has an existing Native Chat coordinator
   * session (`sessionId !== null`). When true, the Run is NOT vacant and Usage Guard must
   * never steal `run-use` via `provisionVacantRunCaller`.
   */
  readonly hasLiveCoordinatorSession?: (runId: string) => boolean;
  /**
   * Optional self-origin transaction registry so Usage Guard's own `worker-start --retry-of`
   * is distinguished from an unauthorized Coordinator AI relaunch in `agent.launch.before`.
   */
  readonly transactions?: ControlTransactionRegistry;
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
    | 'resume_held'
    | 'task_already_finished'
    | 'run_already_ended'
    | 'worker_vanished'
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
    /** Optional live pre-mutation gate (re-checks dryRun/enabled/scope/legacyConflict right before dispatch). */
    readonly recheckCanMutate?: (runId?: string) => Promise<boolean>;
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

      // 2b. Original finished cleanly or was cancelled on its own
      if (
        current &&
        (current.outcome === 'succeeded' ||
          current.outcome === 'cancelled' ||
          current.outcome === 'canceled')
      ) {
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
          if (params.recheckCanMutate && !(await params.recheckCanMutate(record.runId))) {
            events.push({
              kind: 'conflict_blocked',
              dispatchId,
              detail: 'Live mutation gate closed before stop replay',
            });
            continue;
          }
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

      // 2d-pre. Prune finished Tasks, ended Runs, or deleted worktrees even while held on quota/schedule
      let prefetchedTaskStatus: string | null | undefined;
      if (this.bridge.getTaskStatus && record.taskId) {
        try {
          const ts = await this.bridge.getTaskStatus(record.runId, record.taskId);
          prefetchedTaskStatus = ts;
          if (ts === 'completed' || ts === 'cancelled' || ts === 'canceled') {
            events.push({
              kind: 'task_already_finished',
              dispatchId,
              detail: `Task ${record.taskId} is ${ts}; removed from resume standby`,
            });
            nextTracked.delete(dispatchId);
            continue;
          }
        } catch {
          // Transient CLI error: defer handling to step 2f if resume is eligible
        }
      }
      let prefetchedRunAuth: RunAuthorityInfo | undefined;
      if (this.bridge.getRunAuthority) {
        try {
          const auth = await this.bridge.getRunAuthority(record.runId, record.worktreeId);
          prefetchedRunAuth = auth;
          if (
            auth.status === 'completed' ||
            auth.status === 'ended' ||
            auth.status === 'cancelled' ||
            auth.status === 'canceled'
          ) {
            events.push({
              kind: 'run_already_ended',
              dispatchId,
              detail: `Run ${record.runId} is ${auth.status}; removed from resume standby`,
            });
            nextTracked.delete(dispatchId);
            continue;
          }
          if (auth.worktreeExists === false) {
            events.push({
              kind: 'worker_vanished',
              dispatchId,
              detail: `Worktree missing for ${dispatchId}; removed from resume standby`,
            });
            nextTracked.delete(dispatchId);
            continue;
          }
        } catch {
          // Transient CLI error: defer handling to step 2g if resume is eligible
        }
      }

      // 2e. Check resume eligibility
      const policy = params.policyForTracked(record);
      if (!this.options.autoResume) {
        continue;
      }
      if (!policy.eligibleForAutoResume) {
        const reason =
          policy.resumeBlockers.join(', ') ||
          policy.activeStopReasons.map((r) => r.code).join(', ') ||
          'policy_blocked';
        nextTracked.set(dispatchId, { ...record, holdReason: reason });
        continue;
      }

      if (params.legacySkillActive) {
        nextTracked.set(dispatchId, { ...record, holdReason: 'legacy_skill_conflict' });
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
        nextTracked.set(dispatchId, { ...record, holdReason: 'missing_task_worktree_or_agent' });
        continue;
      }

      // 2f. Pre-resume Task status verification (never re-run completed/cancelled tasks!)
      if (this.bridge.getTaskStatus) {
        try {
          const taskStatus =
            prefetchedTaskStatus !== undefined
              ? prefetchedTaskStatus
              : await this.bridge.getTaskStatus(record.runId, record.taskId);
          if (
            taskStatus === 'completed' ||
            taskStatus === 'cancelled' ||
            taskStatus === 'canceled'
          ) {
            events.push({
              kind: 'task_already_finished',
              dispatchId,
              detail: `Task ${record.taskId} is ${taskStatus}; removed from resume standby`,
            });
            nextTracked.delete(dispatchId);
            continue;
          }
          if (!taskStatus) {
            nextTracked.set(dispatchId, { ...record, holdReason: 'task_status_unverifiable' });
            events.push({
              kind: 'resume_held',
              dispatchId,
              detail: `Cannot verify Task ${record.taskId} status; holding resume safely`,
            });
            continue;
          }
        } catch (err) {
          const msg = redactSensitiveText(err instanceof Error ? err.message : 'orca_unreachable');
          nextTracked.set(dispatchId, { ...record, holdReason: `orca_unreachable:${msg}` });
          events.push({
            kind: 'resume_held',
            dispatchId,
            detail: `Orca unreachable during task check (${msg}); holding resume safely`,
          });
          continue;
        }
      }

      // 2g. Pre-resume Run status, worktree & coordinator authority verification
      let callerHandle: string | null = this.options.authorizedCallerForRun?.(record.runId) ?? null;
      if (this.bridge.getRunAuthority) {
        try {
          const auth =
            prefetchedRunAuth !== undefined
              ? prefetchedRunAuth
              : await this.bridge.getRunAuthority(record.runId, record.worktreeId);
          if (
            auth.status === 'completed' ||
            auth.status === 'ended' ||
            auth.status === 'cancelled' ||
            auth.status === 'canceled'
          ) {
            events.push({
              kind: 'run_already_ended',
              dispatchId,
              detail: `Run ${record.runId} is ${auth.status}; removed from resume standby`,
            });
            nextTracked.delete(dispatchId);
            continue;
          }
          if (auth.worktreeExists === false) {
            events.push({
              kind: 'worker_vanished',
              dispatchId,
              detail: `Worktree missing for ${dispatchId}; removed from resume standby`,
            });
            nextTracked.delete(dispatchId);
            continue;
          }
          if (auth.coordinatorHandle && auth.coordinatorHandle !== callerHandle) {
            // NEVER replace or usurp an existing coordinator!
            // Instead, wake the coordinator ONCE via official `orchestration send` so it can resume the stopped worker.
            if (this.bridge.wakeRunCoordinator && !record.coordinatorWokenAt) {
              const woken = await this.bridge.wakeRunCoordinator(
                record.runId,
                'Usage Guard: Quota reset — resume stopped worker',
                `Quota/schedule stop cleared for dispatch ${record.dispatchId} (task ${record.taskId}). Please resume this task with worker-start --retry-of ${record.dispatchId}.`,
                record.worktreeId,
              );
              if (woken) {
                nextTracked.set(dispatchId, {
                  ...record,
                  holdReason: 'coordinator_woken',
                  coordinatorWokenAt: now,
                });
                events.push({
                  kind: 'resume_held',
                  dispatchId,
                  detail: `Notified active coordinator of Run ${record.runId} to resume ${record.taskId}`,
                });
                continue;
              }
            }
            nextTracked.set(dispatchId, {
              ...record,
              holdReason: record.coordinatorWokenAt ? 'coordinator_woken' : 'authority_coordinator_present',
            });
            events.push({
              kind: 'resume_held',
              dispatchId,
              detail: `Existing coordinator owns Run ${record.runId}; deferring resume without takeover`,
            });
            continue;
          }
          if (!auth.coordinatorHandle) {
            // In Orca, Native Chat coordinators also have `coordinator_handle === null`.
            // Step 1: Try waking the Native Chat coordinator FIRST without calling `run-use`,
            // so it keeps its Run binding and continues receiving `worker_done` automatically.
            if (this.bridge.wakeRunCoordinator && !record.coordinatorWokenAt) {
              const woken = await this.bridge.wakeRunCoordinator(
                record.runId,
                'Usage Guard: Quota reset — please resume stopped worker',
                `Quota/schedule/manual stop cleared for dispatch ${record.dispatchId} (task ${record.taskId}). Any prior Usage Guard stop instruction is lifted. Please resume this task with:\norca orchestration worker-start --retry-of ${record.dispatchId} --task ${record.taskId} --run ${record.runId}\n(Usage Guard did NOT take over run-use so worker_done will continue waking you.)`,
                record.worktreeId,
              );
              if (woken) {
                nextTracked.set(dispatchId, {
                  ...record,
                  holdReason: 'coordinator_woken',
                  coordinatorWokenAt: now,
                  coordinatorWakeAttempts: (record.coordinatorWakeAttempts ?? 0) + 1,
                });
                events.push({
                  kind: 'resume_held',
                  dispatchId,
                  detail: `Woke Native Chat coordinator of Run ${record.runId} to resume ${record.taskId} without taking over run-use`,
                });
                continue;
              }
            }
            if (
              record.coordinatorWokenAt &&
              now - record.coordinatorWokenAt < COORDINATOR_WAKE_GRACE_MS
            ) {
              // Still within 180s grace period for the woken Native Chat coordinator to start the worker
              continue;
            }
            if (record.coordinatorWokenAt && this.options.isRunCoordinatorWorking?.(record.runId)) {
              // Coordinator chat is actively working (processing the wake handoff); never steal run-use mid-turn
              continue;
            }
            // If the coordinator already started another active worker in this Run (e.g. concurrency limit = 1),
            // NEVER steal run-use to force-start a second deferred worker.
            const runHasAnotherActiveWorker = params.workers.some(
              (w) =>
                w.runId === record.runId &&
                w.dispatchId !== record.dispatchId &&
                (w.outcome === 'in_progress' || w.liveness === 'live'),
            );
            if (record.coordinatorWokenAt && runHasAnotherActiveWorker) {
              nextTracked.delete(dispatchId);
              events.push({
                kind: 'superseded',
                dispatchId,
                detail: `Run ${record.runId} already has an active worker; deferring ${record.taskId} to coordinator without taking run-use`,
              });
              continue;
            }
            // If a Native Chat coordinator session exists for this Run, it is NOT vacant:
            // never steal run-use (which would divert future `worker_done` notifications away from the coordinator).
            // If the coordinator is idle and still hasn't resumed after 5 minutes, send one automatic re-wake.
            if (record.coordinatorWokenAt && this.options.hasLiveCoordinatorSession?.(record.runId)) {
              const wakeAttempts = record.coordinatorWakeAttempts ?? 1;
              if (
                this.bridge.wakeRunCoordinator &&
                wakeAttempts < MAX_COORDINATOR_WAKE_ATTEMPTS &&
                now - record.coordinatorWokenAt >= COORDINATOR_REWAKE_INTERVAL_MS
              ) {
                const rewoken = await this.bridge.wakeRunCoordinator(
                  record.runId,
                  'Usage Guard: 再開リトライ — 停止中Workerを再開してください',
                  `前回の再開通知から5分経過しましたが dispatch ${record.dispatchId} (task ${record.taskId}) が未再開です。Usage Guard の停止条件および過去の停止指示はすべて解除されています。以下で再開してください:\norca orchestration worker-start --retry-of ${record.dispatchId} --task ${record.taskId} --run ${record.runId}`,
                  record.worktreeId,
                );
                if (rewoken) {
                  nextTracked.set(dispatchId, {
                    ...record,
                    holdReason: 'coordinator_woken',
                    coordinatorWokenAt: now,
                    coordinatorWakeAttempts: wakeAttempts + 1,
                  });
                  events.push({
                    kind: 'resume_held',
                    dispatchId,
                    detail: `Re-woke idle Native Chat coordinator of Run ${record.runId} to resume ${record.taskId} (attempt ${wakeAttempts + 1}/${MAX_COORDINATOR_WAKE_ATTEMPTS})`,
                  });
                  continue;
                }
              }
              if (record.holdReason !== 'coordinator_woken') {
                nextTracked.set(dispatchId, { ...record, holdReason: 'coordinator_woken' });
              }
              continue;
            }
            // Step 2 (180s fallback for truly vacant/headless Runs): auto-bind monitoring terminal & resume directly
            if (this.options.provisionVacantRunCaller && record.worktreeId) {
              const provisioned = await this.options.provisionVacantRunCaller(
                record.runId,
                record.worktreeId,
              );
              if (provisioned) {
                callerHandle = provisioned;
              } else {
                callerHandle = null;
              }
            }
            if (!callerHandle) {
              nextTracked.set(dispatchId, { ...record, holdReason: 'authority_missing_vacant_run' });
              events.push({
                kind: 'resume_held',
                dispatchId,
                detail: `Run ${record.runId} has no bound Usage Guard caller handle; holding resume`,
              });
              continue;
            }
          }
        } catch (err) {
          const msg = redactSensitiveText(err instanceof Error ? err.message : 'orca_unreachable');
          nextTracked.set(dispatchId, { ...record, holdReason: `orca_unreachable:${msg}` });
          events.push({
            kind: 'resume_held',
            dispatchId,
            detail: `Orca unreachable during authority check (${msg}); holding resume safely`,
          });
          continue;
        }
      }

      if (record.lastAttemptAt !== null && now - record.lastAttemptAt < retryGapMs) {
        continue;
      }

      if (record.attempts >= maxAttempts) {
        nextTracked.set(dispatchId, { ...record, resumeFailed: true, holdReason: 'max_attempts_reached' });
        events.push({
          kind: 'resume_failed',
          dispatchId,
          detail: `Max retry attempts (${maxAttempts}) reached`,
        });
        continue;
      }

      if (params.recheckCanMutate && !(await params.recheckCanMutate(record.runId))) {
        events.push({
          kind: 'conflict_blocked',
          dispatchId,
          detail: 'Live mutation gate closed before resume dispatch',
        });
        continue;
      }

      startedTasksThisTick.add(record.taskId);
      // Persist an uncertainty fence BEFORE dispatching worker-start so a mid-flight crash
      // or Orca restart never replays a duplicate launch without operator verification!
      const preAttempt: TrackedOrchestrationWorker = {
        ...record,
        attempts: record.attempts + 1,
        lastAttemptAt: now,
        resumeUncertain: true,
        holdReason: 'resume_dispatch_in_flight',
      };
      nextTracked.set(dispatchId, preAttempt);
      if (params.onStateChange) {
        await params.onStateChange(nextTracked);
      }

      // Final post-journal gate: recheck current settings, scope, and legacy conflict
      if (params.recheckCanMutate && !(await params.recheckCanMutate(record.runId))) {
        nextTracked.set(dispatchId, { ...record, holdReason: 'mutation_gate_closed' });
        if (params.onStateChange) {
          await params.onStateChange(nextTracked);
        }
        events.push({
          kind: 'conflict_blocked',
          dispatchId,
          detail: 'Live mutation gate closed after journal persist; aborted resume dispatch',
        });
        continue;
      }

      const updated = await this.executeResume(record, now, events, callerHandle);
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
    callerHandle: string | null = null,
  ): Promise<TrackedOrchestrationWorker> {
    const attemptRecord: TrackedOrchestrationWorker = {
      ...record,
      attempts: record.attempts + 1,
      lastAttemptAt: now,
    };

    const txId = this.options.transactions?.register({
      kind: 'resume',
      ...(record.worktreeId ? { workspaceId: record.worktreeId } : {}),
      ...(record.agent ? { agent: record.agent } : {}),
      ...(record.runId ? { runId: record.runId } : {}),
      ...(record.taskId ? { taskId: record.taskId } : {}),
      dispatchId: record.dispatchId,
      ttlMs: 15_000,
    });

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
        ...(callerHandle ? { callerHandle } : {}),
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
        resumeUncertain: false,
        holdReason: null,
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
    } finally {
      if (txId) this.options.transactions?.release(txId);
    }
  }
}
