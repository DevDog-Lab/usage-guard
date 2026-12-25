import type { PolicyEvaluation } from '../../core/types.ts';
import type { ControlTransactionRegistry } from '../../core/transactions.ts';

export type HookDecision =
  | { readonly action: 'allow'; readonly reason: string; readonly dryRunWouldDeny?: boolean }
  | { readonly action: 'deny'; readonly deny: string };

export interface RotationFenceTarget {
  readonly terminalId?: string | undefined;
  readonly sessionId?: string | null | undefined;
  readonly workspaceId?: string | null | undefined;
  readonly agent?: string | undefined;
  readonly runId?: string | null | undefined;
  readonly taskId?: string | null | undefined;
  readonly dispatchId?: string | null | undefined;
}

export interface RotationFenceDecision {
  readonly fenced: boolean;
  readonly reason: string;
}

export interface HookGuardContext {
  readonly dryRun: boolean;
  readonly transactions: ControlTransactionRegistry;
  /** Synchronous in-memory lookup of current policy evaluation for a terminal or workspace+agent. */
  readonly getPolicyForTerminal: (terminalId: string) => PolicyEvaluation | null;
  readonly getPolicyForLaunch: (workspaceId: string | null, agent: string) => PolicyEvaluation | null;
  /**
   * Optional synchronous zero-I/O rotation dispatch fence lookup.
   * Evaluated ONLY after ControlTransactionRegistry self-exemption and existing PolicyEvaluation.
   */
  readonly getRotationFence?: (target: RotationFenceTarget) => RotationFenceDecision | null;
}

function formatDenyReason(policy: PolicyEvaluation): string {
  const codes = policy.activeStopReasons.map((r) => r.code).join(', ');
  return `Usage Guard blocked execution (${codes})`;
}

/**
 * Synchronous preventive hook evaluator designed to complete in < 1ms
 * (well under Orca's 2-second hook timeout) with zero I/O.
 *
 * Priority order:
 * 1. ControlTransactionRegistry self-exemption (so Usage Guard's own interrupt / resume /
 *    opt-in continue / rotation launch operations are never self-denied).
 * 2. Existing PolicyEvaluation (manual stop / quota latch / schedule / stale safety).
 * 3. Optional generation rotation dispatch fence (never relaxes or overrides policy stops).
 */
export class HookGuard {
  private readonly ctx: HookGuardContext;

  constructor(ctx: HookGuardContext) {
    this.ctx = ctx;
  }

  private evaluateFence(target: RotationFenceTarget): HookDecision {
    const fence = this.ctx.getRotationFence?.(target) ?? null;
    if (!fence || !fence.fenced) {
      return { action: 'allow', reason: 'policy_clear' };
    }
    if (this.ctx.dryRun) {
      return { action: 'allow', reason: 'dry_run_mode', dryRunWouldDeny: true };
    }
    return { action: 'deny', deny: `Usage Guard blocked fenced generation (${fence.reason})` };
  }

  onTerminalSend(event: {
    readonly terminalId: string;
    readonly text: string;
    readonly enter: boolean;
  }): HookDecision {
    const selfTx = this.ctx.transactions.matchAndConsumeTerminalSend(event);
    if (selfTx !== null) {
      return { action: 'allow', reason: `self_origin_${selfTx}` };
    }

    const policy = this.ctx.getPolicyForTerminal(event.terminalId);
    if (policy && policy.shouldStop) {
      if (this.ctx.dryRun) {
        return { action: 'allow', reason: 'dry_run_mode', dryRunWouldDeny: true };
      }
      return { action: 'deny', deny: formatDenyReason(policy) };
    }

    return this.evaluateFence({ terminalId: event.terminalId });
  }

  onAgentPromptBefore(event: {
    readonly terminalId: string;
    readonly prompt: string;
  }): HookDecision {
    const selfTx = this.ctx.transactions.matchAndConsumePrompt(event);
    if (selfTx !== null) {
      return { action: 'allow', reason: `self_origin_${selfTx}` };
    }

    const policy = this.ctx.getPolicyForTerminal(event.terminalId);
    if (policy && policy.shouldStop) {
      if (this.ctx.dryRun) {
        return { action: 'allow', reason: 'dry_run_mode', dryRunWouldDeny: true };
      }
      return { action: 'deny', deny: formatDenyReason(policy) };
    }

    return this.evaluateFence({ terminalId: event.terminalId });
  }

  onAgentLaunchBefore(event: {
    readonly workspaceId: string | null;
    readonly agent: string;
    readonly fenceAgent?: string | undefined;
    readonly sessionId?: string | null | undefined;
    readonly runId?: string | null | undefined;
    readonly taskId?: string | null | undefined;
    readonly dispatchId?: string | null | undefined;
  }): HookDecision {
    const selfTx = this.ctx.transactions.matchAndConsumeLaunch({
      workspaceId: event.workspaceId,
      agent: event.agent,
      runId: event.runId ?? null,
      taskId: event.taskId ?? null,
      dispatchId: event.dispatchId ?? null,
    });
    if (selfTx !== null) {
      return { action: 'allow', reason: `self_origin_${selfTx}` };
    }

    const policy = this.ctx.getPolicyForLaunch(event.workspaceId, event.agent);
    if (policy && policy.shouldStop) {
      if (this.ctx.dryRun) {
        return { action: 'allow', reason: 'dry_run_mode', dryRunWouldDeny: true };
      }
      return { action: 'deny', deny: formatDenyReason(policy) };
    }

    return this.evaluateFence({
      workspaceId: event.workspaceId,
      agent: event.fenceAgent ?? event.agent,
      sessionId: event.sessionId,
      runId: event.runId,
      taskId: event.taskId,
      dispatchId: event.dispatchId,
    });
  }

  onAgentToolBefore(event: {
    readonly terminalId?: string;
    readonly workspaceId?: string | null | undefined;
    readonly sessionId?: string | null | undefined;
    readonly runId?: string | null | undefined;
    readonly taskId?: string | null | undefined;
    readonly dispatchId?: string | null | undefined;
    readonly agent: string;
  }): HookDecision {
    if (event.terminalId) {
      const policy = this.ctx.getPolicyForTerminal(event.terminalId);
      if (policy && policy.shouldStop) {
        if (this.ctx.dryRun) {
          return { action: 'allow', reason: 'dry_run_mode', dryRunWouldDeny: true };
        }
        return { action: 'deny', deny: formatDenyReason(policy) };
      }
    }
    if (
      !event.terminalId &&
      !event.workspaceId &&
      !event.sessionId &&
      !event.runId
    ) {
      return { action: 'allow', reason: 'no_terminal_id' };
    }
    return this.evaluateFence({
      terminalId: event.terminalId,
      workspaceId: event.workspaceId,
      sessionId: event.sessionId,
      runId: event.runId,
      taskId: event.taskId,
      dispatchId: event.dispatchId,
      agent: event.agent,
    });
  }
}
