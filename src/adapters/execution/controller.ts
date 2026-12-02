import { identitiesMatchForResume } from '../../core/identity.ts';
import type { ControlTransactionRegistry } from '../../core/transactions.ts';
import type {
  PolicyEvaluation,
  SessionLedgerEntry,
  StopReason,
} from '../../core/types.ts';
import type { ExecutionHostBridge, LiveAgentRecord } from './types.ts';

export interface ExecutionControllerOptions {
  readonly dryRun: boolean;
  readonly autoResume: boolean;
  readonly allowContinuationPrompt: boolean;
  /** Fixed non-AI continuation prompt template (used ONLY when allowContinuationPrompt is true). */
  readonly continuationPromptTemplate: string;
  readonly interruptConfirmAttempts?: number;
  readonly interruptPollDelayMs?: number;
  readonly nowFn?: () => number;
  readonly sleepFn?: (ms: number) => Promise<void>;
}

export interface ControlActionOutcome {
  readonly status: 'completed' | 'dry_run' | 'skipped' | 'unsupported' | 'failed';
  readonly reason: string;
  readonly entry: SessionLedgerEntry;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Orchestrates safe session interruption, closed-session restoration, opt-in continuation,
 * and restart/sleep reconciliation with idempotent concurrency locks and self-hook exemption.
 */
export class ExecutionController {
  private readonly bridge: ExecutionHostBridge;
  private readonly transactions: ControlTransactionRegistry;
  private readonly inFlight = new Set<string>();
  private readonly nowFn: () => number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private options: ExecutionControllerOptions;

  constructor(
    bridge: ExecutionHostBridge,
    transactions: ControlTransactionRegistry,
    options: ExecutionControllerOptions,
  ) {
    this.bridge = bridge;
    this.transactions = transactions;
    this.options = options;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.sleepFn = options.sleepFn ?? defaultSleep;
  }

  updateOptions(next: Partial<ExecutionControllerOptions>): void {
    this.options = { ...this.options, ...next };
  }

  /**
   * Safely interrupts a running terminal session.
   * NEVER marks state as 'paused' unless the command succeeded AND the agent transitioned out of 'working'.
   */
  async interruptSession(
    entry: SessionLedgerEntry,
    stopReasons: readonly StopReason[],
  ): Promise<ControlActionOutcome> {
    if (this.inFlight.has(entry.key)) {
      return { status: 'skipped', reason: 'operation_in_flight', entry };
    }

    if (entry.identity.surface === 'chat' || entry.terminalId === null) {
      return {
        status: 'unsupported',
        reason: 'native_chat_or_no_terminal_unsupported',
        entry,
      };
    }

    if (this.options.dryRun) {
      return { status: 'dry_run', reason: 'dry_run_enabled', entry };
    }

    this.inFlight.add(entry.key);
    const txId = this.transactions.register({
      kind: 'interrupt',
      terminalId: entry.terminalId,
      ttlMs: 5_000,
    });

    try {
      const sendRes = await this.bridge.sendInterrupt(entry.terminalId);
      if (!sendRes.accepted) {
        const failed: SessionLedgerEntry = {
          ...entry,
          state: 'error',
          pausedByUsageGuard: false,
          lastError: sendRes.error ?? 'interrupt_command_rejected',
          updatedAt: this.nowFn(),
        };
        return { status: 'failed', reason: failed.lastError!, entry: failed };
      }

      // Confirm agent actually left 'working' state before marking 'paused'.
      const attempts = this.options.interruptConfirmAttempts ?? 5;
      const delayMs = this.options.interruptPollDelayMs ?? 100;
      let confirmedStopped = false;

      for (let i = 0; i < attempts; i++) {
        const agents = await this.bridge.listAgents(entry.workspaceId);
        const live = agents.find((a) => a.terminalId === entry.terminalId);
        if (!live || live.state !== 'working') {
          confirmedStopped = true;
          break;
        }
        if (i + 1 < attempts && delayMs > 0) {
          await this.sleepFn(delayMs);
        }
      }

      if (!confirmedStopped) {
        const failed: SessionLedgerEntry = {
          ...entry,
          state: 'error',
          pausedByUsageGuard: false,
          lastError: 'interrupt_unconfirmed_still_working',
          updatedAt: this.nowFn(),
        };
        return { status: 'failed', reason: 'interrupt_unconfirmed_still_working', entry: failed };
      }

      const now = this.nowFn();
      const paused: SessionLedgerEntry = {
        ...entry,
        state: 'paused',
        pausedByUsageGuard: true,
        pausedAt: now,
        stopReasons,
        lastError: null,
        updatedAt: now,
      };
      return { status: 'completed', reason: 'interrupt_confirmed', entry: paused };
    } catch (err) {
      const failed: SessionLedgerEntry = {
        ...entry,
        state: 'error',
        pausedByUsageGuard: false,
        lastError: err instanceof Error ? err.message : 'interrupt_exception',
        updatedAt: this.nowFn(),
      };
      return { status: 'failed', reason: failed.lastError!, entry: failed };
    } finally {
      this.transactions.release(txId);
      this.inFlight.delete(entry.key);
    }
  }

  /**
   * Safely resumes a session paused by Usage Guard once all policy conditions clear.
   * Strictly separates Session Restoration (`agent.resume`) from opt-in Task Continuation.
   */
  async resumeSession(
    entry: SessionLedgerEntry,
    policy: PolicyEvaluation,
  ): Promise<ControlActionOutcome> {
    if (this.inFlight.has(entry.key)) {
      return { status: 'skipped', reason: 'operation_in_flight', entry };
    }

    if (!this.options.autoResume) {
      return { status: 'skipped', reason: 'auto_resume_disabled', entry };
    }

    if (!entry.pausedByUsageGuard || entry.state !== 'paused') {
      return { status: 'skipped', reason: 'not_paused_by_usage_guard', entry };
    }

    if (!policy.eligibleForAutoResume) {
      return {
        status: 'skipped',
        reason: `policy_not_eligible:${policy.resumeBlockers.join(',') || 'stop_active'}`,
        entry,
      };
    }

    if (entry.identity.surface === 'chat') {
      return { status: 'unsupported', reason: 'native_chat_resume_unsupported', entry };
    }

    if (this.options.dryRun) {
      return { status: 'dry_run', reason: 'dry_run_enabled', entry };
    }

    this.inFlight.add(entry.key);
    try {
      // 1. Verify workspace still exists
      const workspaces = await this.bridge.listWorkspaces();
      if (!workspaces.some((w) => w.id === entry.workspaceId)) {
        const closed: SessionLedgerEntry = {
          ...entry,
          state: 'idle',
          pausedByUsageGuard: false,
          lastError: 'workspace_deleted',
          updatedAt: this.nowFn(),
        };
        return { status: 'skipped', reason: 'workspace_deleted', entry: closed };
      }

      // 2. Verify active account / provider identity matches recorded provenance
      const currentIdentity = await this.bridge.getCurrentActiveIdentity(
        entry.identity.harness,
        entry.workspaceId,
      );
      if (!currentIdentity || !identitiesMatchForResume(entry.identity, currentIdentity)) {
        const blocked: SessionLedgerEntry = {
          ...entry,
          lastError: 'account_identity_mismatch_or_unknown',
          updatedAt: this.nowFn(),
        };
        return { status: 'failed', reason: 'account_identity_mismatch_or_unknown', entry: blocked };
      }

      // 3. Check if terminal is still open or closed
      const liveAgents = await this.bridge.listAgents(entry.workspaceId);
      const live = liveAgents.find(
        (a) =>
          (entry.terminalId !== null && a.terminalId === entry.terminalId) ||
          (entry.sessionId !== null && a.sessionId === entry.sessionId),
      );

      if (live && live.state === 'working') {
        // User manually resumed it already -> relinquish plugin ownership without sending anything.
        const manual: SessionLedgerEntry = {
          ...entry,
          state: 'running',
          pausedByUsageGuard: false,
          stopReasons: [],
          lastError: null,
          updatedAt: this.nowFn(),
        };
        return { status: 'skipped', reason: 'already_running_user_resumed', entry: manual };
      }

      let activeTerminalId = live?.terminalId ?? entry.terminalId;

      // 4. Phase A: Session Restoration (closed session -> `agent.resume`, zero token cost)
      if (!live) {
        if (!entry.sessionId) {
          return { status: 'failed', reason: 'missing_session_id_for_restore', entry };
        }
        const launchTx = this.transactions.register({
          kind: 'resume',
          workspaceId: entry.workspaceId,
          agent: entry.identity.harness,
          ttlMs: 15_000,
        });
        try {
          const restored = await this.bridge.resumeAgentSession({
            workspaceId: entry.workspaceId,
            agent: entry.identity.harness,
            sessionId: entry.sessionId,
          });
          activeTerminalId = restored.terminalId;
        } finally {
          this.transactions.release(launchTx);
        }

        // If continuation prompt is NOT opted in, stop at clean Session Restoration!
        if (!this.options.allowContinuationPrompt) {
          const restoredEntry: SessionLedgerEntry = {
            ...entry,
            terminalId: activeTerminalId,
            state: 'idle',
            pausedByUsageGuard: false,
            stopReasons: [],
            lastError: null,
            updatedAt: this.nowFn(),
          };
          return {
            status: 'completed',
            reason: 'session_restored_without_prompt',
            entry: restoredEntry,
          };
        }
      }

      // 5. Phase B: Opt-In Task Continuation (consumes LLM inference quota; explicit user consent required)
      if (!this.options.allowContinuationPrompt) {
        return {
          status: 'skipped',
          reason: 'continuation_prompt_not_enabled',
          entry,
        };
      }

      if (!activeTerminalId) {
        return { status: 'failed', reason: 'no_terminal_for_continuation', entry };
      }

      const prompt = this.options.continuationPromptTemplate.trim();
      if (!prompt) {
        return { status: 'failed', reason: 'empty_continuation_prompt', entry };
      }

      const continueTx = this.transactions.register({
        kind: 'continue',
        terminalId: activeTerminalId,
        expectedPayload: prompt,
        ttlMs: 5_000,
      });
      try {
        const contRes = await this.bridge.sendContinuationPrompt({
          terminalId: activeTerminalId,
          prompt,
          waitSubmitSeconds: 5,
        });
        if (!contRes.accepted) {
          const failed: SessionLedgerEntry = {
            ...entry,
            state: 'error',
            lastError: contRes.error ?? 'continuation_prompt_rejected',
            updatedAt: this.nowFn(),
          };
          return { status: 'failed', reason: failed.lastError!, entry: failed };
        }
      } finally {
        this.transactions.release(continueTx);
      }

      const resumed: SessionLedgerEntry = {
        ...entry,
        terminalId: activeTerminalId,
        state: 'running',
        pausedByUsageGuard: false,
        stopReasons: [],
        lastError: null,
        updatedAt: this.nowFn(),
      };
      return { status: 'completed', reason: 'continuation_submitted', entry: resumed };
    } finally {
      this.inFlight.delete(entry.key);
    }
  }

  /**
   * Reconciles persisted ledger entries against live Orca workspaces/agents after
   * Orca restart or OS sleep/wake to prevent duplicate launches or stale auto-resumes.
   */
  async reconcileLedger(
    entries: readonly SessionLedgerEntry[],
  ): Promise<readonly SessionLedgerEntry[]> {
    const workspaces = await this.bridge.listWorkspaces();
    const workspaceIds = new Set(workspaces.map((w) => w.id));
    const agentsByWorkspace = new Map<string, readonly LiveAgentRecord[]>();

    for (const ws of workspaces) {
      agentsByWorkspace.set(ws.id, await this.bridge.listAgents(ws.id));
    }

    const now = this.nowFn();
    return entries.map((entry) => {
      if (!workspaceIds.has(entry.workspaceId)) {
        return {
          ...entry,
          state: 'idle',
          pausedByUsageGuard: false,
          lastError: entry.pausedByUsageGuard ? 'workspace_removed_during_pause' : entry.lastError,
          updatedAt: now,
        };
      }

      const liveAgents = agentsByWorkspace.get(entry.workspaceId) ?? [];
      const live = liveAgents.find(
        (a) =>
          (entry.terminalId !== null && a.terminalId === entry.terminalId) ||
          (entry.sessionId !== null && a.sessionId === entry.sessionId),
      );

      if (live && live.state === 'working' && entry.pausedByUsageGuard) {
        // User manually resumed while plugin was asleep/restarting -> respect user precedence.
        return {
          ...entry,
          state: 'running',
          pausedByUsageGuard: false,
          stopReasons: [],
          lastError: null,
          updatedAt: now,
        };
      }

      return entry;
    });
  }
}
