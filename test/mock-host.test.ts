import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ExecutionController } from '../src/adapters/execution/controller.ts';
import { HookGuard } from '../src/adapters/execution/hook-guard.ts';
import type {
  ExecutionHostBridge,
  LiveAgentRecord,
  LiveWorkspaceRecord,
} from '../src/adapters/execution/types.ts';
import { createUnknownIdentity, resolveLaunchIdentity } from '../src/core/identity.ts';
import { ControlTransactionRegistry } from '../src/core/transactions.ts';
import type { PolicyEvaluation, SessionIdentity, SessionLedgerEntry } from '../src/core/types.ts';

class MockOrcaHost implements ExecutionHostBridge {
  workspaces: LiveWorkspaceRecord[] = [{ id: 'ws-1', name: 'test-ws' }];
  agents: LiveAgentRecord[] = [];
  activeIdentity: SessionIdentity | null = null;
  interruptAccepts = true;
  interruptStopsAgent = true;
  hookGuard: HookGuard | null = null;
  calls: string[] = [];

  async listWorkspaces() {
    return this.workspaces;
  }

  async listAgents(workspaceId: string) {
    return this.agents.filter((a) => a.workspaceId === workspaceId);
  }

  async sendInterrupt(terminalId: string) {
    this.calls.push(`interrupt:${terminalId}`);
    // Simulate Orca invoking Usage Guard's own `terminal.send` hook!
    if (this.hookGuard) {
      const decision = this.hookGuard.onTerminalSend({
        terminalId,
        text: '\x1b',
        enter: false,
      });
      if (decision.action === 'deny') {
        return { accepted: false, error: `self_blocked_by_hook:${decision.deny}` };
      }
    }
    if (!this.interruptAccepts) {
      return { accepted: false, error: 'transport_error' };
    }
    if (this.interruptStopsAgent) {
      this.agents = this.agents.map((a) =>
        a.terminalId === terminalId ? { ...a, state: 'waiting' } : a,
      );
    }
    return { accepted: true };
  }

  async resumeAgentSession(params: { workspaceId: string; agent: string; sessionId: string }) {
    this.calls.push(`resume:${params.agent}:${params.sessionId}`);
    if (this.hookGuard) {
      const decision = this.hookGuard.onAgentLaunchBefore({
        workspaceId: params.workspaceId,
        agent: params.agent,
      });
      if (decision.action === 'deny') {
        throw new Error(`self_blocked_by_hook:${decision.deny}`);
      }
    }
    const newTerminalId = 'term-restored-1';
    this.agents.push({
      workspaceId: params.workspaceId,
      terminalId: newTerminalId,
      sessionId: params.sessionId,
      agent: params.agent,
      state: 'waiting',
      stateStartedAt: Date.now(),
    });
    return { terminalId: newTerminalId, started: true };
  }

  async sendContinuationPrompt(params: { terminalId: string; prompt: string }) {
    this.calls.push(`continue:${params.terminalId}`);
    if (this.hookGuard) {
      const decision = this.hookGuard.onAgentPromptBefore({
        terminalId: params.terminalId,
        prompt: params.prompt,
      });
      if (decision.action === 'deny') {
        return { accepted: false, submitted: false, error: `self_blocked_by_hook:${decision.deny}` };
      }
    }
    this.agents = this.agents.map((a) =>
      a.terminalId === params.terminalId ? { ...a, state: 'working' } : a,
    );
    return { accepted: true, submitted: true };
  }

  async getCurrentActiveIdentity() {
    return this.activeIdentity;
  }
}

const blockedPolicy: PolicyEvaluation = {
  activeStopReasons: [{ kind: 'schedule', code: 'schedule:peak', detail: 'Peak hours' }],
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

describe('Execution Control, Self-Hook Exemption & Identity', () => {
  it('distinguishes Claude Code + Z.ai GLM vs Claude Code + Anthropic without storing secrets', () => {
    const glm = resolveLaunchIdentity({
      agent: 'claude',
      command: 'claude --model glm-4.7',
      env: {
        ANTHROPIC_BASE_URL: 'https://api.z.ai/api/anthropic',
        ANTHROPIC_API_KEY: 'sk-super-secret-value',
      },
    });
    assert.equal(glm.provider, 'zai-glm');
    assert.equal(glm.model, 'glm-4.7');
    assert.equal(glm.confidence, 'verified');
    assert.equal(JSON.stringify(glm).includes('sk-super-secret'), false);

    const anthropic = resolveLaunchIdentity({
      agent: 'claude',
      command: 'claude',
      env: {},
    });
    assert.equal(anthropic.provider, 'anthropic');
  });

  it('exempts Usage Guard own interrupt from its own terminal.send hook while blocking external sends', async () => {
    const host = new MockOrcaHost();
    const tx = new ControlTransactionRegistry();
    const guard = new HookGuard({
      dryRun: false,
      transactions: tx,
      getPolicyForTerminal: () => blockedPolicy,
      getPolicyForLaunch: () => blockedPolicy,
    });
    host.hookGuard = guard;

    // External send while stopped MUST be denied
    const external = guard.onTerminalSend({ terminalId: 'term-1', text: 'continue', enter: true });
    assert.equal(external.action, 'deny');

    // Usage Guard's own interrupt MUST pass through its own hook and confirm state transition
    host.agents = [
      {
        workspaceId: 'ws-1',
        terminalId: 'term-1',
        sessionId: 'sess-1',
        agent: 'codex',
        state: 'working',
        stateStartedAt: 1000,
      },
    ];
    const identity = resolveLaunchIdentity({ agent: 'codex', command: 'codex', env: {} });
    const entry: SessionLedgerEntry = {
      key: 'ws-1:term-1',
      workspaceId: 'ws-1',
      terminalId: 'term-1',
      sessionId: 'sess-1',
      identity,
      state: 'running',
      pausedByUsageGuard: false,
      pausedAt: null,
      stopReasons: [],
      lastError: null,
      updatedAt: 1000,
    };

    const controller = new ExecutionController(host, tx, {
      dryRun: false,
      autoResume: false,
      allowContinuationPrompt: false,
      continuationPromptTemplate: 'Continue previous task.',
      interruptPollDelayMs: 0,
    });

    const outcome = await controller.interruptSession(entry, blockedPolicy.activeStopReasons);
    assert.equal(outcome.status, 'completed');
    assert.equal(outcome.entry.state, 'paused');
    assert.equal(outcome.entry.pausedByUsageGuard, true);
    assert.equal(tx.activeCount, 0);
  });

  it('marks state as error (NEVER paused) when interrupt fails to stop the agent', async () => {
    const host = new MockOrcaHost();
    host.interruptStopsAgent = false;
    host.agents = [
      {
        workspaceId: 'ws-1',
        terminalId: 'term-1',
        sessionId: 'sess-1',
        agent: 'codex',
        state: 'working',
        stateStartedAt: 1000,
      },
    ];

    const tx = new ControlTransactionRegistry();
    const controller = new ExecutionController(host, tx, {
      dryRun: false,
      autoResume: false,
      allowContinuationPrompt: false,
      continuationPromptTemplate: '',
      interruptConfirmAttempts: 2,
      interruptPollDelayMs: 0,
    });

    const entry: SessionLedgerEntry = {
      key: 'ws-1:term-1',
      workspaceId: 'ws-1',
      terminalId: 'term-1',
      sessionId: 'sess-1',
      identity: resolveLaunchIdentity({ agent: 'codex', command: 'codex', env: {} }),
      state: 'running',
      pausedByUsageGuard: false,
      pausedAt: null,
      stopReasons: [],
      lastError: null,
      updatedAt: 1000,
    };

    const outcome = await controller.interruptSession(entry, blockedPolicy.activeStopReasons);
    assert.equal(outcome.status, 'failed');
    assert.equal(outcome.entry.state, 'error');
    assert.equal(outcome.entry.pausedByUsageGuard, false);
  });

  it('separates closed-session restore (zero tokens) from opt-in continuation prompt, and blocks unknown account', async () => {
    const host = new MockOrcaHost();
    const tx = new ControlTransactionRegistry();
    const codexId = resolveLaunchIdentity({ agent: 'codex', command: 'codex', env: {} });
    host.activeIdentity = codexId;

    const pausedClosedEntry: SessionLedgerEntry = {
      key: 'ws-1:sess-1',
      workspaceId: 'ws-1',
      terminalId: 'term-old',
      sessionId: 'sess-1',
      identity: codexId,
      state: 'paused',
      pausedByUsageGuard: true,
      pausedAt: 1000,
      stopReasons: blockedPolicy.activeStopReasons,
      lastError: null,
      updatedAt: 1000,
    };

    // 1. autoResume=true, allowContinuationPrompt=false -> restores session WITHOUT sending prompt
    const ctrlRestoreOnly = new ExecutionController(host, tx, {
      dryRun: false,
      autoResume: true,
      allowContinuationPrompt: false,
      continuationPromptTemplate: 'Continue.',
    });
    const res1 = await ctrlRestoreOnly.resumeSession(pausedClosedEntry, clearPolicy);
    assert.equal(res1.status, 'completed');
    assert.equal(res1.reason, 'session_restored_without_prompt');
    assert.deepEqual(host.calls, ['resume:codex:sess-1']);

    // 2. Unknown account identity -> refuses auto-resume
    const unknownEntry: SessionLedgerEntry = {
      ...pausedClosedEntry,
      identity: createUnknownIdentity('codex', 'terminal'),
    };
    const resUnknown = await ctrlRestoreOnly.resumeSession(unknownEntry, clearPolicy);
    assert.equal(resUnknown.status, 'failed');
    assert.equal(resUnknown.reason, 'account_identity_mismatch_or_unknown');

    // 3. Reconcile after restart: if user manually resumed session, plugin relinquishes ownership
    host.agents = [
      {
        workspaceId: 'ws-1',
        terminalId: 'term-old',
        sessionId: 'sess-1',
        agent: 'codex',
        state: 'working',
        stateStartedAt: 2000,
      },
    ];
    const reconciled = await ctrlRestoreOnly.reconcileLedger([pausedClosedEntry]);
    assert.equal(reconciled[0]?.pausedByUsageGuard, false);
    assert.equal(reconciled[0]?.state, 'running');
  });
});
