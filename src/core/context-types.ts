/**
 * Core domain types for Context Observation (REQ-01), Cache-Aware Policy (REQ-05),
 * and Context Capability Matrix extensions.
 *
 * Completely separate from UsageSnapshot — never conflate quota usage readings
 * with context window occupancy or session token telemetry.
 *
 * Pure data structures with zero Node I/O or Orca runtime dependencies.
 */

import type { VerificationTier } from './types.ts';

export type ObservationConfidence = 'measured' | 'estimated' | 'unknown';

export type ObservationScope = 'request' | 'session' | 'account';

export interface ObservationProvenance {
  readonly source: string;
  readonly observedAt: number;
  readonly unit: string;
  readonly scope: ObservationScope;
  readonly confidence: ObservationConfidence;
  readonly providerVersion?: string;
  readonly cliVersion?: string;
}

export type SessionRole = 'coordinator' | 'worker' | 'standalone' | 'unknown';

/**
 * Stable correlation identifiers for joining context telemetry to Orca sessions.
 * Never correlate solely by display name.
 */
export interface SessionCorrelationKey {
  readonly projectId: string | null;
  readonly hostId: string | null;
  readonly worktreeId: string | null;
  readonly sessionId: string | null;
  readonly provider: string;
  readonly accountFingerprint: string | null;
  readonly model: string | null;
  readonly effort: string | null;
  readonly role: SessionRole;
  readonly runId: string | null;
  readonly taskId: string | null;
  readonly dispatchId: string | null;
  readonly generation: number | null;
}

export interface CacheTelemetry {
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: number | null;
  readonly uncachedInputTokens: number | null;
  /** Fraction in [0, 1] when computable from observed input/cacheRead counts, else null. */
  readonly cacheHitRatio: number | null;
  /** Observed TTL in seconds if explicitly emitted by source; null/undefined if unknown. */
  readonly ttlSeconds?: number | null;
  /** Non-secret reasons the prefix cache may have been invalidated. */
  readonly invalidationReasons: readonly string[];
  readonly confidence: ObservationConfidence;
}

export type CompactionTrigger = 'auto' | 'manual' | 'microcompact' | 'unknown';

export interface CompactionEvent {
  readonly observedAt: number;
  readonly preCompactTokens: number | null;
  readonly postCompactTokens: number | null;
  readonly trigger: CompactionTrigger;
}

/**
 * Cumulative token counters across a session.
 * NEVER conflate these with current context window occupancy.
 */
export interface CumulativeSessionTokens {
  readonly input: number | null;
  readonly output: number | null;
  readonly reasoning: number | null;
  readonly cacheRead: number | null;
  readonly cacheWrite: number | null;
  readonly total: number | null;
}

export interface ContextCostMetrics {
  readonly taskTokens?: number | null;
  readonly launchTokens?: number | null;
  readonly handoffTokens?: number | null;
}

export interface DocReadTelemetry {
  readonly mdReadCalls: number;
  readonly mdReadChars: number;
  readonly mdReadApproxTokens: number;
}

/**
 * Point-in-time context window observation separated from UsageSnapshot.
 */
export interface ContextObservation {
  /** Current turn context occupancy in tokens (includes cached input tokens). */
  readonly currentContextTokens: number | null;
  /** Model context window capacity in tokens, if reported. */
  readonly modelContextWindow: number | null;
  /** Fraction in [0, +inf) computed as currentContextTokens / modelContextWindow, else null. */
  readonly occupancyRatio: number | null;
  /** Configured or reported auto-compact threshold ratio, if known. */
  readonly autoCompactThresholdRatio: number | null;
  /** Cumulative session totals — strictly separated from currentContextTokens. */
  readonly cumulativeSessionTokens: CumulativeSessionTokens;
  readonly compactionCount: number | null;
  readonly lastCompaction: CompactionEvent | null;
  readonly cache: CacheTelemetry;
  readonly provenance: ObservationProvenance;
  readonly correlation: SessionCorrelationKey;
  readonly costMetrics?: ContextCostMetrics;
  /** Optional incremental markdown Read tool telemetry (zero file content retained). */
  readonly docReads?: DocReadTelemetry;
  /** Optional lowercase 32-hex chat-scratch key extracted from session cwd. */
  readonly observedScratchKey?: string | null;
}

export type TaskRelatedness =
  | 'same_task'
  | 'related_followup'
  | 'independent_task'
  | 'unknown';

export type RemainingWorkEstimate = 'low' | 'medium' | 'high' | 'unknown';

export interface RotationEconomicsInput {
  readonly context: ContextObservation;
  /** True only when the session is at a clean task/phase boundary. */
  readonly atTaskBoundary: boolean;
  readonly taskRelatedness: TaskRelatedness;
  /** Optional harness identifier (e.g., 'claude', 'codex', 'antigravity'). Separated from provider. */
  readonly harness?: string | null;
  /** Optional billing/quota provider override (defaults to context.correlation.provider). */
  readonly provider?: string | null;
  /** Optional provider plan tier (e.g., Z.ai 'v1' vs 'v2' vs 'unknown'). */
  readonly planTier?: 'v1' | 'v2' | 'unknown' | null;
  /** Estimated remaining work in the current phase/task. */
  readonly remainingWorkEstimate?: RemainingWorkEstimate;
  /** Prefix invalidation factors observed between prior turn and next step. */
  readonly prefixInvalidationFactors?: readonly string[];
  /** Expected cost to continue in the current session (normalized units or tokens). */
  readonly expectedContinueCost: number | null;
  /** Expected cost to perform the remaining work in a fresh session. */
  readonly expectedFreshCost: number | null;
  /** Cost to produce and verify a handoff document. */
  readonly handoffCost: number | null;
  /** Cost to launch and boot the fresh session. */
  readonly launchCost: number | null;
  /** Cost for the fresh session to re-read/re-research relevant state. */
  readonly reResearchCost: number | null;
  /** Cost to rebuild the prefix cache in the fresh session. */
  readonly cacheRebuildCost: number | null;
  /** Penalty for draining/retiring the old session safely. */
  readonly drainWaitPenalty: number | null;
}

export type RotationRecommendedAction =
  | 'continue'
  | 'rotate_at_boundary'
  | 'insufficient_data';

export interface RotationEconomicsAssessment {
  /**
   * (expectedContinueCost - expectedFreshCost) -
   * (handoffCost + launchCost + reResearchCost + cacheRebuildCost + drainWaitPenalty)
   * Null when any required cost input is missing.
   */
  readonly estimatedNetBenefit: number | null;
  readonly recommendedAction: RotationRecommendedAction;
  readonly confidence: ObservationConfidence;
  readonly reasons: readonly string[];
  readonly usedCacheFallback: boolean;
  readonly providerCacheProfileId: string;
  readonly invalidationFactors: readonly string[];
}

export type CapabilitySupportState =
  | 'supported'
  | 'partial'
  | 'unsupported'
  | 'unknown';

export interface ContextCapabilitySupport {
  readonly contextObservation: CapabilitySupportState;
  readonly cacheObservation: CapabilitySupportState;
  readonly freshSessionLaunch: CapabilitySupportState;
  readonly safeRetirementFence: CapabilitySupportState;
  readonly documentManagement: CapabilitySupportState;
  readonly tier: VerificationTier;
  readonly notes: string;
}
