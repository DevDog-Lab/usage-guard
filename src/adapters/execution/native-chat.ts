import type { SessionLedgerEntry } from '../../core/types.ts';

export type NativeChatRole = 'coordinator_chat' | 'standalone_chat';

export interface NativeChatSessionView {
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly agent: string | null;
  readonly role: NativeChatRole;
  readonly state: 'working' | 'blocked' | 'waiting' | 'done';
  readonly controllable: false;
  readonly limitationReason: 'orca_native_chat_api_gap';
}

export interface NativeChatActionResult {
  readonly status: 'unsupported';
  readonly reason: 'orca_native_chat_api_gap';
  readonly detail: string;
}

/**
 * Execution adapter for Coordinator Native Chat and Standalone Native Chat (`kind: "chat"`).
 *
 * Orca 1.4.286 (Host API 1.10 / `orca` CLI) provides NO official interrupt or continue API
 * for non-orchestration Native Chat sessions. Per project policy, Usage Guard never uses
 * private RPCs or unapproved GUI clicks; this adapter provides read-only visibility and
 * clean future drop-in compatibility once Orca ships official `chat.interrupt` / `chat.continue`.
 */
export class NativeChatExecutionAdapter {
  classifySession(params: {
    readonly sessionId: string;
    readonly workspaceId: string;
    readonly agent: string | null;
    readonly state: 'working' | 'blocked' | 'waiting' | 'done';
    readonly isCoordinator: boolean;
  }): NativeChatSessionView {
    return {
      sessionId: params.sessionId,
      workspaceId: params.workspaceId,
      agent: params.agent,
      role: params.isCoordinator ? 'coordinator_chat' : 'standalone_chat',
      state: params.state,
      controllable: false,
      limitationReason: 'orca_native_chat_api_gap',
    };
  }

  interrupt(_entry: SessionLedgerEntry): NativeChatActionResult {
    return {
      status: 'unsupported',
      reason: 'orca_native_chat_api_gap',
      detail:
        'Standalone and coordinator Native Chat interruption is not yet exposed by Orca Host API 1.10 or official CLI.',
    };
  }

  resume(_entry: SessionLedgerEntry): NativeChatActionResult {
    return {
      status: 'unsupported',
      reason: 'orca_native_chat_api_gap',
      detail:
        'Standalone and coordinator Native Chat continuation is not yet exposed by Orca Host API 1.10 or official CLI.',
    };
  }
}
