/**
 * Core domain types for Usage Guard.
 * Pure data structures with zero Node I/O or Orca runtime dependencies.
 */

export type VerificationTier =
  | 'live-verified'
  | 'mock-verified'
  | 'schema-only'
  | 'unsupported';

export type AgentSurface = 'terminal' | 'chat' | 'unknown';

export type IdentityConfidence = 'verified' | 'inferred' | 'unknown';

export interface SessionIdentity {
  /** Orca harness / CLI identifier (e.g., 'claude', 'codex', 'zcode', 'antigravity', 'opencode'). */
  readonly harness: string;
  /** Execution surface ('terminal' | 'chat' | 'unknown'). */
  readonly surface: AgentSurface;
  /** Billing / quota provider (e.g., 'anthropic', 'zai-glm', 'openai-codex', 'antigravity-gemini', 'unknown'). */
  readonly provider: string;
  /** Non-secret account identifier or one-way hash. Never raw tokens or email addresses. */
  readonly accountFingerprint: string | null;
  /** Model name if observed at launch, otherwise null. */
  readonly model: string | null;
  /** Confidence of provider/account attribution. */
  readonly confidence: IdentityConfidence;
}

export type UsageReadingStatus = 'ok' | 'error' | 'unavailable' | 'unsupported';

export type FreshnessState = 'fresh' | 'aging' | 'stale' | 'unknown';

export type StaleSafetyAction = 'warn_and_block_resume' | 'fail_safe_stop';

export interface FreshnessConfig {
  /** Threshold under which data is considered fresh (default 5 min). */
  readonly freshThresholdMs: number;
  /** Threshold past which data is considered stale (default 15 min). */
  readonly staleThresholdMs: number;
  /** Action taken when usage data is stale. */
  readonly staleSafetyAction: StaleSafetyAction;
}

export interface QuotaWindowReading {
  /** Shared quota key across sessions (e.g., 'codex:default:5h', 'zai-glm:default:5h'). */
  readonly quotaKey: string;
  /** Window label (e.g., 'session', 'weekly', 'monthly'). */
  readonly windowKind: 'session' | 'daily' | 'weekly' | 'monthly' | 'other';
  /** Window duration in minutes when known, else null. */
  readonly windowMinutes: number | null;
  /** Normalized usage percentage in [0, 100], or null if unavailable/invalid. */
  readonly usedPercent: number | null;
  /** Epoch ms when window resets, or null if unknown. */
  readonly resetsAt: number | null;
  /**
   * True ONLY when the provider CLI explicitly emitted a documented unused-window sentinel
   * (e.g., `agy usage --json` `status: "SUCCESS"` + `remaining_fraction === 1` + `reset_time === "1970-01-01T00:00:00Z"`).
   * Strictly distinguished from missing/unparseable reset timestamps.
   */
  readonly unusedWindowSentinel?: boolean;
  /** True when the source only provides local token estimates (never eligible for auto-resume). */
  readonly estimatedOnly: boolean;
}

export type ResetDetectionCapability =
  | 'reset_timestamp_advance'
  | 'reset_timestamp_or_unused_null'
  | 'reset_timestamp_unreliable'
  | 'none';

export interface ResetCreditsInfo {
  readonly availableCount: number;
  readonly nextExpiresAt: number | null;
}

export interface UsageSnapshot {
  /** Provider ID matching SessionIdentity.provider or Orca rate-limit provider ID. */
  readonly provider: string;
  /** Adapter that produced this snapshot (e.g., 'orca-cli', 'antigravity-standalone'). */
  readonly source: string;
  /** Status of the underlying provider reading. */
  readonly status: UsageReadingStatus;
  /** Epoch ms when Usage Guard read this snapshot (CLI poll / file read time). */
  readonly readAt: number;
  /** Epoch ms when the underlying usage data was actually updated (null if unknown). */
  readonly sourceUpdatedAt: number | null;
  /** False when source only provides local receipt time, not server fetch time (e.g. Antigravity Status Line). */
  readonly serverTimestampAvailable: boolean;
  /** Declares how reliably this adapter can prove a quota window rollover. */
  readonly resetDetectionCapability?: ResetDetectionCapability;
  /** Non-secret account fingerprint associated with this snapshot, if known. */
  readonly accountFingerprint: string | null;
  /** Quota windows reported in this snapshot. */
  readonly windows: readonly QuotaWindowReading[];
  /** Optional provider-supplied rate-limit reset credits/tickets (e.g. Codex Plus reset credits). */
  readonly resetCredits?: ResetCreditsInfo;
  /** Optional non-secret diagnostic code on error/unavailable. */
  readonly errorCode?: string;
}

export interface FreshnessAssessment {
  readonly state: FreshnessState;
  readonly dataAgeMs: number | null;
  readonly allowAutoResume: boolean;
  readonly triggerStaleSafetyStop: boolean;
  readonly reason: string;
}

/** 0 = Sunday .. 6 = Saturday */
export type Weekday = 0 | 1 | 2 | 3 | 4 | 5 | 6;

export interface ScheduleRule {
  readonly id: string;
  readonly name: string;
  readonly enabled: boolean;
  /** Target filter: provider IDs, harness IDs, or '*' for all. */
  readonly targetProviders?: readonly string[];
  readonly targetHarnesses?: readonly string[];
  /** IANA timezone (default 'Asia/Tokyo'). */
  readonly timezone: string;
  /** Weekdays when the stop window begins (0=Sun..6=Sat). Ignored if specificDates is set and non-empty. */
  readonly weekdays?: readonly Weekday[];
  /** Specific calendar dates in 'YYYY-MM-DD' format in the rule's timezone. */
  readonly specificDates?: readonly string[];
  /** Explicit all-day stop flag (00:00..24:00). Must be true instead of start===end. */
  readonly allDay?: boolean;
  /** 'HH:MM' 24-hour start time (inclusive). Required when !allDay. */
  readonly startTime?: string;
  /** 'HH:MM' 24-hour end time (exclusive). Required when !allDay. If endTime < startTime, spans overnight anchored to start weekday/date. */
  readonly endTime?: string;
}

export interface QuotaRule {
  readonly id: string;
  readonly enabled: boolean;
  readonly quotaKey: string;
  /** Stop threshold in (0, 100]. Latch activates when usedPercent >= stopThresholdPercent. */
  readonly stopThresholdPercent: number;
  /**
   * Optional fallback release threshold when a provider's resetsAt has strictly advanced
   * past expectedResetsAt and immediate usage prevents observing exact 0%.
   * Null/undefined enforces strict 0% observation.
   */
  readonly resetAdvanceMaxUsedPercent?: number | null;
}

export interface QuotaLatchState {
  readonly quotaKey: string;
  readonly provider?: string;
  readonly accountFingerprint?: string | null;
  readonly latched: boolean;
  readonly latchedAt: number | null;
  /** Underlying `sourceUpdatedAt` observed when this latch activated. */
  readonly latchedObservedAt?: number | null;
  readonly latchedPercent: number | null;
  /** Reset timestamp (`resetsAt`) of the quota window that triggered this latch. */
  readonly expectedResetsAt: number | null;
  readonly lastEvaluatedAt: number;
  readonly lastReleaseReason: string | null;
}

export interface TemporaryOverride {
  readonly id: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  /** Target scope: sessionId, terminalId, provider, or 'all'. */
  readonly targetScope: 'all' | 'provider' | 'session';
  readonly targetId: string;
  /** Which stop categories this override temporarily waives. */
  readonly waives: readonly ('schedule' | 'quota' | 'stale_safety')[];
  readonly reason: string;
}

export type StopReasonKind = 'schedule' | 'quota' | 'stale_safety' | 'manual_pause';

export interface StopReason {
  readonly kind: StopReasonKind;
  readonly code: string;
  readonly detail: string;
}

export interface PolicyEvaluation {
  /** Effective stop reasons after applying active temporary overrides. */
  readonly activeStopReasons: readonly StopReason[];
  /** Stop reasons currently waived by an active temporary override. */
  readonly waivedStopReasons: readonly StopReason[];
  /** True if execution must be stopped/blocked. */
  readonly shouldStop: boolean;
  /** True only if all stop conditions are clear AND usage freshness permits auto-resume. */
  readonly eligibleForAutoResume: boolean;
  /** Reasons why auto-resume is blocked even if shouldStop is false (e.g., stale/unknown cache, unknown identity). */
  readonly resumeBlockers: readonly string[];
}

export type SessionControlState =
  | 'idle'
  | 'running'
  | 'stopping'
  | 'paused'
  | 'resuming'
  | 'unknown'
  | 'error';

export interface SessionLedgerEntry {
  readonly key: string;
  readonly workspaceId: string;
  readonly terminalId: string | null;
  readonly sessionId: string | null;
  readonly identity: SessionIdentity;
  readonly state: SessionControlState;
  /** True ONLY when Usage Guard itself confirmed a clean interruption. */
  readonly pausedByUsageGuard: boolean;
  readonly pausedAt: number | null;
  readonly stopReasons: readonly StopReason[];
  readonly lastError: string | null;
  readonly updatedAt: number;
}
