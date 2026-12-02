import type { SessionIdentity } from '../../core/types.ts';

export type LiveAgentState = 'working' | 'blocked' | 'waiting' | 'done';

export interface LiveAgentRecord {
  readonly workspaceId: string;
  readonly terminalId: string | null;
  readonly sessionId: string | null;
  readonly agent: string | null;
  readonly state: LiveAgentState;
  readonly stateStartedAt: number;
}

export interface LiveWorkspaceRecord {
  readonly id: string;
  readonly name: string;
}

export interface InterruptResult {
  readonly accepted: boolean;
  readonly error?: string;
}

export interface ResumeSessionResult {
  readonly terminalId: string;
  readonly started: boolean;
}

export interface ContinuationResult {
  readonly accepted: boolean;
  readonly submitted: boolean;
  readonly error?: string;
}

/**
 * Mockable abstraction over Orca Host API + official `orca` CLI commands.
 */
export interface ExecutionHostBridge {
  listWorkspaces(): Promise<readonly LiveWorkspaceRecord[]>;
  listAgents(workspaceId: string): Promise<readonly LiveAgentRecord[]>;
  /** Sends official interrupt signal (e.g., `orca terminal send --terminal <id> --interrupt --json`). */
  sendInterrupt(terminalId: string): Promise<InterruptResult>;
  /** Calls Host API `agent.resume` to restore a closed terminal session without sending a prompt. */
  resumeAgentSession(params: {
    readonly workspaceId: string;
    readonly agent: string;
    readonly sessionId: string;
  }): Promise<ResumeSessionResult>;
  /** Sends a fixed, user-approved continuation prompt (opt-in; consumes inference quota). */
  sendContinuationPrompt(params: {
    readonly terminalId: string;
    readonly prompt: string;
    readonly waitSubmitSeconds: number;
  }): Promise<ContinuationResult>;
  /** Returns current verified active identity for a harness/workspace, or null if unknown. */
  getCurrentActiveIdentity(harness: string, workspaceId: string): Promise<SessionIdentity | null>;
}
