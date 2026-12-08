/**
 * Pure transient 429 / [1302] ("Rate limit reached for requests") auto-recovery engine.
 *
 * Distinct from 5-hour quota exhaustion ([1308]):
 * - Detects Native Chat sessions (coordinators and workers) whose turn ended (`state === 'done'`)
 *   specifically with a transient concurrency/request-rate 429 API error.
 * - Enforces a cooldown (90s -> 180s -> 360s), max 3 retries per hour per session, and
 *   staggers retries to at most 1 session per tick so waking sessions don't collide again.
 * - Never retries when the provider is stopped by Usage Guard quota/schedule policy.
 */

export const INITIAL_RATE_LIMIT_COOLDOWN_MS = 90_000;
export const MAX_RETRIES_PER_WINDOW = 3;
export const RETRY_WINDOW_MS = 60 * 60 * 1000; // 1 hour
export const MAX_ERROR_AGE_MS = 24 * 60 * 60 * 1000; // ignore stale threads > 24h old

/**
 * Returns true ONLY for genuine transient request-rate 429 API error messages
 * (e.g. `API Error: Request rejected (429) · [1302][Rate limit reached for requests]...`).
 * Strictly rejects 5h quota exhaustion ([1308]) and normal assistant prose that merely mentions "429".
 */
export function isTransientRateLimitErrorMessage(message: string | null | undefined): boolean {
  const text = (message ?? '').trim();
  if (!text) return false;
  if (!/^API Error:/i.test(text)) return false;
  if (!/\(429\)|\b429\b/.test(text)) return false;
  // Never confuse 5-hour quota exhaustion ([1308] / usage limit) with transient [1302]
  if (/\[1308\]|usage limit|quota/i.test(text)) return false;
  return /\[1302\]|rate limit reached for requests|too many requests|overloaded/i.test(text);
}

export interface RateLimitCandidateSession {
  readonly orcaSessionId: string;
  readonly repo: string | null;
  readonly workspace: string | null;
  readonly title: string | null;
  readonly agent: string | null;
  readonly provider: string;
  readonly state: string | null;
  readonly lastAssistantMessage: string | null;
  readonly updatedAt: number | null;
}

interface SessionRetryRecord {
  lastAttemptedErrorAt: number;
  lastRetrySentAt: number;
  retriesInWindow: number;
  windowStartedAt: number;
  exhaustedNotifiedAt: number | null;
}

export interface RateLimitRecoveryDecision {
  readonly retryTarget: {
    readonly session: RateLimitCandidateSession;
    readonly attemptNumber: number;
  } | null;
  readonly exhaustedAlerts: readonly RateLimitCandidateSession[];
}

export class TransientRateLimitRecoveryTracker {
  private readonly records = new Map<string, SessionRetryRecord>();

  /**
   * Evaluates all sessions and selects AT MOST ONE eligible session to retry this tick
   * (oldest error first) to avoid thundering-herd 1302 collisions.
   */
  evaluate(input: {
    readonly sessions: readonly RateLimitCandidateSession[];
    readonly isProviderStopped: (provider: string) => boolean;
    readonly now: number;
  }): RateLimitRecoveryDecision {
    const { sessions, isProviderStopped, now } = input;
    const eligible: Array<{ session: RateLimitCandidateSession; attemptNumber: number; errorAt: number }> = [];
    const exhaustedAlerts: RateLimitCandidateSession[] = [];

    for (const s of sessions) {
      if (s.state !== 'done') continue;
      if (!isTransientRateLimitErrorMessage(s.lastAssistantMessage)) continue;
      if (s.updatedAt === null || !Number.isFinite(s.updatedAt)) continue;
      if (now - s.updatedAt > MAX_ERROR_AGE_MS) continue;
      if (isProviderStopped(s.provider)) continue;

      let rec = this.records.get(s.orcaSessionId);
      if (rec && now - rec.windowStartedAt >= RETRY_WINDOW_MS) {
        // Reset hourly retry budget
        rec = undefined;
        this.records.delete(s.orcaSessionId);
      }

      // Never retry the exact same error timestamp twice
      if (rec && rec.lastAttemptedErrorAt === s.updatedAt) {
        continue;
      }

      const priorRetries = rec?.retriesInWindow ?? 0;
      if (priorRetries >= MAX_RETRIES_PER_WINDOW) {
        if (rec && rec.exhaustedNotifiedAt === null) {
          rec.exhaustedNotifiedAt = now;
          exhaustedAlerts.push(s);
        }
        continue;
      }

      // Exponential cooldown: 90s -> 180s -> 360s
      const requiredCooldownMs = INITIAL_RATE_LIMIT_COOLDOWN_MS * Math.pow(2, priorRetries);
      if (now - s.updatedAt < requiredCooldownMs) continue;
      if (rec && now - rec.lastRetrySentAt < requiredCooldownMs) continue;

      eligible.push({
        session: s,
        attemptNumber: priorRetries + 1,
        errorAt: s.updatedAt,
      });
    }

    // Stagger: pick only the oldest stuck session per tick
    eligible.sort((a, b) => a.errorAt - b.errorAt);
    const chosen = eligible[0] ?? null;

    return {
      retryTarget: chosen
        ? { session: chosen.session, attemptNumber: chosen.attemptNumber }
        : null,
      exhaustedAlerts,
    };
  }

  /**
   * Records that a retry message was dispatched for this session's current error timestamp.
   */
  markRetrySent(orcaSessionId: string, errorUpdatedAt: number, now: number): void {
    const existing = this.records.get(orcaSessionId);
    if (!existing || now - existing.windowStartedAt >= RETRY_WINDOW_MS) {
      this.records.set(orcaSessionId, {
        lastAttemptedErrorAt: errorUpdatedAt,
        lastRetrySentAt: now,
        retriesInWindow: 1,
        windowStartedAt: now,
        exhaustedNotifiedAt: null,
      });
      return;
    }
    existing.lastAttemptedErrorAt = errorUpdatedAt;
    existing.lastRetrySentAt = now;
    existing.retriesInWindow += 1;
  }
}
