import { createHash, randomUUID } from 'node:crypto';

export type ControlTransactionKind = 'interrupt' | 'resume' | 'continue';

export interface RegisterTransactionInput {
  readonly kind: ControlTransactionKind;
  readonly terminalId?: string;
  readonly workspaceId?: string;
  readonly agent?: string;
  readonly runId?: string;
  readonly taskId?: string;
  readonly dispatchId?: string;
  /** Exact payload text (for continue) or control sequence (for interrupt) to bind via SHA-256. */
  readonly expectedPayload?: string;
  readonly ttlMs?: number;
}

interface TransactionEntry {
  readonly id: string;
  readonly kind: ControlTransactionKind;
  readonly terminalId: string | undefined;
  readonly workspaceId: string | undefined;
  readonly agent: string | undefined;
  readonly runId: string | undefined;
  readonly taskId: string | undefined;
  readonly dispatchId: string | undefined;
  readonly expectedPayloadHash: string | undefined;
  readonly expiresAt: number;
}

function hashPayload(payload: string): string {
  return createHash('sha256').update(payload).digest('hex');
}

const INTERRUPT_SEQUENCES = new Set(['\x1b', '\x03', '\x1b\x1b']);

/**
 * In-memory, synchronous, short-lived exemption registry so Usage Guard's own
 * preventive hooks (`terminal.send`, `agent.prompt.before`, `agent.launch.before`)
 * NEVER deny Usage Guard's own outbound interrupt, resume, or opt-in continue operations.
 *
 * Security invariants:
 * - Single-use (consumed on match) and short-TTL (default 5s).
 * - Bound to exact target (terminalId or workspaceId+agent) and payload hash.
 * - Zero I/O (< 1ms lookup), staying well within Orca's 2-second hook timeout.
 */
export class ControlTransactionRegistry {
  private readonly entries = new Map<string, TransactionEntry>();
  private readonly nowFn: () => number;

  constructor(nowFn: () => number = () => Date.now()) {
    this.nowFn = nowFn;
  }

  register(input: RegisterTransactionInput): string {
    this.pruneExpired();
    const id = randomUUID();
    const ttlMs = input.ttlMs ?? 5_000;
    this.entries.set(id, {
      id,
      kind: input.kind,
      terminalId: input.terminalId,
      workspaceId: input.workspaceId,
      agent: input.agent?.toLowerCase(),
      runId: input.runId,
      taskId: input.taskId,
      dispatchId: input.dispatchId,
      expectedPayloadHash:
        input.expectedPayload !== undefined ? hashPayload(input.expectedPayload) : undefined,
      expiresAt: this.nowFn() + ttlMs,
    });
    return id;
  }

  release(id: string): void {
    this.entries.delete(id);
  }

  /**
   * Checks if a `terminal.send` hook event matches an active Usage Guard interrupt or continue transaction.
   * Consumes the token on match.
   */
  matchAndConsumeTerminalSend(event: {
    readonly terminalId: string;
    readonly text: string;
    readonly enter: boolean;
  }): ControlTransactionKind | null {
    this.pruneExpired();
    const payloadHash = hashPayload(event.text);

    for (const [id, entry] of this.entries) {
      if (entry.terminalId !== event.terminalId) continue;

      if (entry.kind === 'interrupt') {
        const matchesInterrupt =
          entry.expectedPayloadHash !== undefined
            ? entry.expectedPayloadHash === payloadHash
            : !event.enter && (event.text === '' || INTERRUPT_SEQUENCES.has(event.text));
        if (matchesInterrupt) {
          this.entries.delete(id);
          return 'interrupt';
        }
      }

      if (entry.kind === 'continue' && entry.expectedPayloadHash === payloadHash) {
        this.entries.delete(id);
        return 'continue';
      }
    }
    return null;
  }

  /**
   * Checks if an `agent.prompt.before` hook event matches an active Usage Guard opt-in continue transaction.
   */
  matchAndConsumePrompt(event: {
    readonly terminalId: string;
    readonly prompt: string;
  }): ControlTransactionKind | null {
    this.pruneExpired();
    const payloadHash = hashPayload(event.prompt);

    for (const [id, entry] of this.entries) {
      if (
        entry.kind === 'continue' &&
        entry.terminalId === event.terminalId &&
        entry.expectedPayloadHash === payloadHash
      ) {
        this.entries.delete(id);
        return 'continue';
      }
    }
    return null;
  }

  /**
   * Checks if an `agent.launch.before` hook event matches an active Usage Guard `agent.resume`
   * or `worker-start --retry-of` transaction. If runId/taskId/dispatchId are bound on the token
   * and present on the event, they MUST match to prevent cross-Task/cross-Run mis-exemption.
   */
  matchAndConsumeLaunch(event: {
    readonly workspaceId: string | null;
    readonly agent: string;
    readonly runId?: string | null;
    readonly taskId?: string | null;
    readonly dispatchId?: string | null;
  }): ControlTransactionKind | null {
    this.pruneExpired();
    const normalizedAgent = event.agent.toLowerCase();

    for (const [id, entry] of this.entries) {
      if (
        entry.kind === 'resume' &&
        entry.workspaceId === event.workspaceId &&
        entry.agent === normalizedAgent &&
        (!entry.runId || !event.runId || entry.runId === event.runId) &&
        (!entry.taskId || !event.taskId || entry.taskId === event.taskId) &&
        (!entry.dispatchId || !event.dispatchId || entry.dispatchId === event.dispatchId)
      ) {
        this.entries.delete(id);
        return 'resume';
      }
    }
    return null;
  }

  get activeCount(): number {
    this.pruneExpired();
    return this.entries.size;
  }

  private pruneExpired(): void {
    const now = this.nowFn();
    for (const [id, entry] of this.entries) {
      if (now >= entry.expiresAt) {
        this.entries.delete(id);
      }
    }
  }
}
