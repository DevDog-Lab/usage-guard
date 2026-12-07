export interface AuditEntry {
  readonly timestamp: number;
  readonly eventKind:
    | 'hook_allow'
    | 'hook_deny'
    | 'interrupt'
    | 'restore'
    | 'continue'
    | 'orchestration_stop'
    | 'orchestration_resume'
    | 'conflict_guard'
    | 'override'
    | 'reconcile'
    | 'health_check'
    | 'system';
  readonly targetRef: string;
  readonly reasonCodes: readonly string[];
  readonly outcome: string;
  readonly dryRun: boolean;
}

export interface AuditLoggerOptions {
  readonly maxEntries?: number;
  readonly retentionMs?: number;
  readonly nowFn?: () => number;
}

const SECRET_PATTERNS: readonly RegExp[] = [
  /sk-[A-Za-z0-9_-]{12,}/g,
  /Bearer\s+[A-Za-z0-9._-]{12,}/gi,
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
  /(?:api[_-]?key|token|secret|password)\s*[=:]\s*\S+/gi,
];

export function redactSensitiveText(input: string): string {
  let out = input;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, '[REDACTED]');
  }
  return out.slice(0, 200);
}

/**
 * Privacy-preserving audit log store.
 * Strips emails, tokens, API keys, and prompt/env secrets before persisting.
 */
export class AuditLogger {
  private entries: AuditEntry[] = [];
  private readonly maxEntries: number;
  private readonly retentionMs: number;
  private readonly nowFn: () => number;

  constructor(options?: AuditLoggerOptions, initialEntries?: readonly AuditEntry[]) {
    this.maxEntries = options?.maxEntries ?? 500;
    this.retentionMs = options?.retentionMs ?? 14 * 24 * 60 * 60 * 1000;
    this.nowFn = options?.nowFn ?? (() => Date.now());
    if (initialEntries) {
      this.entries = [...initialEntries];
      this.prune();
    }
  }

  record(entry: Omit<AuditEntry, 'timestamp'> & { readonly timestamp?: number }): AuditEntry {
    const now = entry.timestamp ?? this.nowFn();
    const sanitized: AuditEntry = {
      timestamp: now,
      eventKind: entry.eventKind,
      targetRef: redactSensitiveText(entry.targetRef),
      reasonCodes: entry.reasonCodes.map((c) => redactSensitiveText(c)),
      outcome: redactSensitiveText(entry.outcome),
      dryRun: entry.dryRun,
    };
    this.entries.push(sanitized);
    this.prune();
    return sanitized;
  }

  list(): readonly AuditEntry[] {
    this.prune();
    return [...this.entries];
  }

  clear(): void {
    this.entries = [];
  }

  private prune(): void {
    const cutoff = this.nowFn() - this.retentionMs;
    this.entries = this.entries.filter((e) => e.timestamp >= cutoff);
    if (this.entries.length > this.maxEntries) {
      this.entries = this.entries.slice(this.entries.length - this.maxEntries);
    }
  }
}
