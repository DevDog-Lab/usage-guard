import type { PolicyEvaluation } from '../../core/types.ts';
import type { ControlTransactionRegistry } from '../../core/transactions.ts';

export type HookDecision =
  | { readonly action: 'allow'; readonly reason: string; readonly dryRunWouldDeny?: boolean }
  | { readonly action: 'deny'; readonly deny: string };

export interface HookGuardContext {
  readonly dryRun: boolean;
  readonly transactions: ControlTransactionRegistry;
  /** Synchronous in-memory lookup of current policy evaluation for a terminal or workspace+agent. */
  readonly getPolicyForTerminal: (terminalId: string) => PolicyEvaluation | null;
  readonly getPolicyForLaunch: (workspaceId: string | null, agent: string) => PolicyEvaluation | null;
}

function formatDenyReason(policy: PolicyEvaluation): string {
  const codes = policy.activeStopReasons.map((r) => r.code).join(', ');
  return `Usage Guard blocked execution (${codes})`;
}

/**
 * Synchronous preventive hook evaluator designed to complete in < 1ms
 * (well under Orca's 2-second hook timeout) with zero I/O.
 *
 * ALWAYS checks ControlTransactionRegistry FIRST so Usage Guard's own
 * interrupt / resume / opt-in continue operations are never self-denied.
 */
export class HookGuard {
  private readonly ctx: HookGuardContext;

  constructor(ctx: HookGuardContext) {
    this.ctx = ctx;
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
    if (!policy || !policy.shouldStop) {
      return { action: 'allow', reason: 'policy_clear' };
    }

    if (this.ctx.dryRun) {
      return { action: 'allow', reason: 'dry_run_mode', dryRunWouldDeny: true };
    }

    return { action: 'deny', deny: formatDenyReason(policy) };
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
    if (!policy || !policy.shouldStop) {
      return { action: 'allow', reason: 'policy_clear' };
    }

    if (this.ctx.dryRun) {
      return { action: 'allow', reason: 'dry_run_mode', dryRunWouldDeny: true };
    }

    return { action: 'deny', deny: formatDenyReason(policy) };
  }

  onAgentLaunchBefore(event: {
    readonly workspaceId: string | null;
    readonly agent: string;
  }): HookDecision {
    const selfTx = this.ctx.transactions.matchAndConsumeLaunch(event);
    if (selfTx !== null) {
      return { action: 'allow', reason: `self_origin_${selfTx}` };
    }

    const policy = this.ctx.getPolicyForLaunch(event.workspaceId, event.agent);
    if (!policy || !policy.shouldStop) {
      return { action: 'allow', reason: 'policy_clear' };
    }

    if (this.ctx.dryRun) {
      return { action: 'allow', reason: 'dry_run_mode', dryRunWouldDeny: true };
    }

    return { action: 'deny', deny: formatDenyReason(policy) };
  }

  onAgentToolBefore(event: {
    readonly terminalId?: string;
    readonly agent: string;
  }): HookDecision {
    if (!event.terminalId) {
      return { action: 'allow', reason: 'no_terminal_id' };
    }
    const policy = this.ctx.getPolicyForTerminal(event.terminalId);
    if (!policy || !policy.shouldStop) {
      return { action: 'allow', reason: 'policy_clear' };
    }
    if (this.ctx.dryRun) {
      return { action: 'allow', reason: 'dry_run_mode', dryRunWouldDeny: true };
    }
    return { action: 'deny', deny: formatDenyReason(policy) };
  }
}
