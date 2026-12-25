/**
 * REQ-05: Cache-aware Context Management & Rotation Economics Policy.
 *
 * Pure deterministic policy evaluation with zero I/O and zero LLM inference.
 *
 * Core invariants:
 * - Strictly separates harness (e.g., 'claude') from actual provider/plan (e.g., 'zai-glm' V1/V2).
 * - Never applies Anthropic API pricing or TTL multipliers to 'zai-glm'.
 * - Never guesses unverified Z.ai V1/V2 cache discount rates (marks multipliers as null/unknown).
 * - Accounts for cached input tokens still occupying the context window.
 * - Never recommends rotation solely on fixed elapsed time, compact count, or % threshold alone.
 * - Never suggests empty-prompt keepalives or model/effort overrides.
 * - Falls back conservatively when cache telemetry is unavailable (confidence === 'unknown').
 */

import type {
  ObservationConfidence,
  RotationEconomicsAssessment,
  RotationEconomicsInput,
} from './context-types.ts';

export type ProviderCacheProfileId =
  | 'zai-glm-v1'
  | 'zai-glm-v2'
  | 'zai-glm-unknown'
  | 'anthropic'
  | 'openai-codex'
  | 'antigravity-gemini'
  | 'unknown';

export interface ProviderCacheProfile {
  readonly id: ProviderCacheProfileId;
  readonly provider: string;
  readonly harness: string | null;
  readonly planTier: 'v1' | 'v2' | 'unknown';
  /** True only when cache discount/write multipliers are explicitly verified for this provider/plan. */
  readonly pricingVerified: boolean;
  /** Verified cache read multiplier relative to uncached input, or null if unknown/unverified. */
  readonly cacheReadMultiplier: number | null;
  /** Verified cache write multiplier relative to uncached input, or null if unknown/unverified. */
  readonly cacheWriteMultiplier: number | null;
  /** Verified default TTL in seconds, or null if unknown/unverified. */
  readonly defaultTtlSeconds: number | null;
  readonly notes: string;
}

export interface ResolveProviderCacheProfileInput {
  readonly harness?: string | null;
  readonly provider: string;
  readonly planTier?: 'v1' | 'v2' | 'unknown' | null;
}

/**
 * Resolves the provider cache profile without ever conflating harness with billing provider.
 * Example: harness='claude' + provider='zai-glm' ALWAYS resolves to a zai-glm-* profile,
 * never 'anthropic'.
 */
export function resolveProviderCacheProfile(
  input: ResolveProviderCacheProfileInput,
): ProviderCacheProfile {
  const provider = input.provider.trim().toLowerCase();
  const harness = input.harness?.trim().toLowerCase() || null;
  const planTier = input.planTier ?? 'unknown';

  if (provider === 'zai-glm' || provider === 'zcode' || provider === 'zai') {
    const id: ProviderCacheProfileId =
      planTier === 'v1'
        ? 'zai-glm-v1'
        : planTier === 'v2'
          ? 'zai-glm-v2'
          : 'zai-glm-unknown';
    return {
      id,
      provider: 'zai-glm',
      harness,
      planTier,
      pricingVerified: false,
      cacheReadMultiplier: null,
      cacheWriteMultiplier: null,
      defaultTtlSeconds: null,
      notes:
        'Z.ai GLM cache discount and TTL rates are unverified for this plan tier; never apply Anthropic API pricing or TTL assumptions.',
    };
  }

  if (provider === 'anthropic') {
    return {
      id: 'anthropic',
      provider: 'anthropic',
      harness,
      planTier: 'unknown',
      pricingVerified: false,
      cacheReadMultiplier: null,
      cacheWriteMultiplier: null,
      defaultTtlSeconds: null,
      notes:
        'Anthropic provider profile; multipliers are left null unless supplied by verified plan/contract data.',
    };
  }

  if (provider === 'openai-codex' || provider === 'codex') {
    return {
      id: 'openai-codex',
      provider: 'openai-codex',
      harness,
      planTier: 'unknown',
      pricingVerified: false,
      cacheReadMultiplier: null,
      cacheWriteMultiplier: null,
      defaultTtlSeconds: null,
      notes:
        'OpenAI Codex provider profile; cached_input_tokens observed via JSONL token_count, pricing multipliers unverified.',
    };
  }

  if (provider === 'antigravity-gemini' || provider === 'antigravity') {
    return {
      id: 'antigravity-gemini',
      provider: 'antigravity-gemini',
      harness,
      planTier: 'unknown',
      pricingVerified: false,
      cacheReadMultiplier: null,
      cacheWriteMultiplier: null,
      defaultTtlSeconds: null,
      notes:
        'Antigravity Gemini provider profile; cache token telemetry is not exposed via official statusline.',
    };
  }

  return {
    id: 'unknown',
    provider: provider || 'unknown',
    harness,
    planTier: 'unknown',
    pricingVerified: false,
    cacheReadMultiplier: null,
    cacheWriteMultiplier: null,
    defaultTtlSeconds: null,
    notes: 'Unknown provider cache profile; fall back to conservative boundary policy.',
  };
}

export interface PrefixInvalidationInput {
  readonly previousModel?: string | null;
  readonly currentModel?: string | null;
  readonly previousCwd?: string | null;
  readonly currentCwd?: string | null;
  readonly previousToolSchemaHash?: string | null;
  readonly currentToolSchemaHash?: string | null;
  readonly previousSystemPromptHash?: string | null;
  readonly currentSystemPromptHash?: string | null;
  readonly compacted?: boolean;
  readonly rotated?: boolean;
  readonly existingReasons?: readonly string[];
}

/**
 * Detects prefix cache invalidation factors from structural session changes.
 * Only compares identifiers/hashes — never retains raw prompts or tool schemas.
 */
export function detectPrefixInvalidationFactors(
  input: PrefixInvalidationInput,
): readonly string[] {
  const reasons = new Set<string>(input.existingReasons ?? []);

  if (
    input.previousModel &&
    input.currentModel &&
    input.previousModel !== input.currentModel
  ) {
    reasons.add('model_changed');
  }
  if (
    input.previousCwd &&
    input.currentCwd &&
    input.previousCwd !== input.currentCwd
  ) {
    reasons.add('cwd_changed');
  }
  if (
    input.previousToolSchemaHash &&
    input.currentToolSchemaHash &&
    input.previousToolSchemaHash !== input.currentToolSchemaHash
  ) {
    reasons.add('tool_schema_changed');
  }
  if (
    input.previousSystemPromptHash &&
    input.currentSystemPromptHash &&
    input.previousSystemPromptHash !== input.currentSystemPromptHash
  ) {
    reasons.add('system_prompt_changed');
  }
  if (input.compacted) {
    reasons.add('compact_boundary');
  }
  if (input.rotated) {
    reasons.add('session_rotated');
  }

  return [...reasons];
}

function isFiniteNonNegative(value: number | null): value is number {
  return value !== null && Number.isFinite(value) && value >= 0;
}

/**
 * Computes:
 *   (expectedContinueCost - expectedFreshCost)
 *   - (handoffCost + launchCost + reResearchCost + cacheRebuildCost + drainWaitPenalty)
 * Returns null if any required cost component is missing/invalid.
 */
function computeNetBenefit(input: RotationEconomicsInput): number | null {
  if (
    !isFiniteNonNegative(input.expectedContinueCost) ||
    !isFiniteNonNegative(input.expectedFreshCost) ||
    !isFiniteNonNegative(input.handoffCost) ||
    !isFiniteNonNegative(input.launchCost) ||
    !isFiniteNonNegative(input.reResearchCost) ||
    !isFiniteNonNegative(input.cacheRebuildCost) ||
    !isFiniteNonNegative(input.drainWaitPenalty)
  ) {
    return null;
  }

  const savings = input.expectedContinueCost - input.expectedFreshCost;
  const switchingCosts =
    input.handoffCost +
    input.launchCost +
    input.reResearchCost +
    input.cacheRebuildCost +
    input.drainWaitPenalty;
  return savings - switchingCosts;
}

/**
 * Evaluates whether continuing in the current session or rotating at a task boundary
 * is preferable, honoring REQ-05 cache-aware rules.
 */
export function evaluateRotationEconomics(
  input: RotationEconomicsInput,
): RotationEconomicsAssessment {
  const provider = input.provider ?? input.context.correlation.provider;
  const profile = resolveProviderCacheProfile({
    provider,
    harness: input.harness ?? null,
    planTier: input.planTier ?? null,
  });

  const invalidationSet = new Set<string>([
    ...input.context.cache.invalidationReasons,
    ...(input.prefixInvalidationFactors ?? []),
  ]);
  const invalidationFactors = [...invalidationSet];

  const reasons: string[] = [];
  const usedCacheFallback = input.context.cache.confidence === 'unknown';
  const netBenefit = computeNetBenefit(input);

  // Explicit harness vs provider separation note when they differ.
  if (profile.harness === 'claude' && profile.provider === 'zai-glm') {
    reasons.push('harness_claude_provider_zai_glm_no_anthropic_assumptions');
  }

  // Remind downstream consumers that cached input tokens still occupy context window.
  if (
    input.context.cache.cacheReadTokens !== null &&
    input.context.cache.cacheReadTokens > 0
  ) {
    reasons.push('cached_tokens_occupy_context_window');
  }

  if (usedCacheFallback) {
    reasons.push('cache_telemetry_unavailable_conservative_fallback');
  }

  if (invalidationFactors.length > 0) {
    reasons.push(`prefix_invalidation_factors:${invalidationFactors.join(',')}`);
  }

  // Never rotate mid-task solely on metrics, elapsed time, compact count, or %.
  if (!input.atTaskBoundary) {
    reasons.push('not_at_task_boundary_wait_to_rotate');
    const confidence: ObservationConfidence =
      netBenefit !== null && !usedCacheFallback
        ? input.context.cache.confidence
        : input.context.currentContextTokens !== null
          ? 'estimated'
          : 'unknown';
    return {
      estimatedNetBenefit: netBenefit,
      recommendedAction: 'continue',
      confidence,
      reasons,
      usedCacheFallback,
      providerCacheProfileId: profile.id,
      invalidationFactors,
    };
  }

  // At a task boundary with full economics estimate: decision is driven by net benefit.
  if (netBenefit !== null) {
    const remainingWork = input.remainingWorkEstimate ?? 'unknown';
    const highCacheHit =
      input.context.cache.cacheHitRatio !== null &&
      input.context.cache.cacheHitRatio >= 0.7;

    if (netBenefit > 0) {
      if (
        input.taskRelatedness === 'same_task' &&
        highCacheHit &&
        invalidationFactors.length === 0 &&
        remainingWork === 'low'
      ) {
        reasons.push('same_task_high_cache_hit_low_remaining_work_continue');
        return {
          estimatedNetBenefit: netBenefit,
          recommendedAction: 'continue',
          confidence: usedCacheFallback ? 'estimated' : input.context.cache.confidence,
          reasons,
          usedCacheFallback,
          providerCacheProfileId: profile.id,
          invalidationFactors,
        };
      }

      reasons.push('positive_net_rotation_benefit_at_boundary');
      return {
        estimatedNetBenefit: netBenefit,
        recommendedAction: 'rotate_at_boundary',
        confidence: usedCacheFallback ? 'estimated' : input.context.cache.confidence,
        reasons,
        usedCacheFallback,
        providerCacheProfileId: profile.id,
        invalidationFactors,
      };
    }

    reasons.push('non_positive_net_rotation_benefit_continue');
    return {
      estimatedNetBenefit: netBenefit,
      recommendedAction: 'continue',
      confidence: usedCacheFallback ? 'estimated' : input.context.cache.confidence,
      reasons,
      usedCacheFallback,
      providerCacheProfileId: profile.id,
      invalidationFactors,
    };
  }

  // Missing full cost breakdown: never rotate on fixed elapsed time / compact count / % alone.
  // Require task relatedness + boundary + observable context signals.
  if (input.taskRelatedness === 'unknown') {
    reasons.push('insufficient_data_missing_cost_and_task_relatedness');
    return {
      estimatedNetBenefit: null,
      recommendedAction: 'insufficient_data',
      confidence: 'unknown',
      reasons,
      usedCacheFallback,
      providerCacheProfileId: profile.id,
      invalidationFactors,
    };
  }

  const highCacheHit =
    input.context.cache.cacheHitRatio !== null &&
    input.context.cache.cacheHitRatio >= 0.7;
  const occupancy = input.context.occupancyRatio;
  const autoCompactRatio = input.context.autoCompactThresholdRatio ?? null;
  const nearAutoCompact =
    occupancy !== null &&
    autoCompactRatio !== null &&
    occupancy >= autoCompactRatio;
  const remainingWork = input.remainingWorkEstimate ?? 'unknown';

  // Same task with intact high cache hit: avoid premature rotation.
  if (
    input.taskRelatedness === 'same_task' &&
    highCacheHit &&
    invalidationFactors.length === 0
  ) {
    reasons.push('same_task_high_cache_hit_intact_prefix_continue');
    return {
      estimatedNetBenefit: null,
      recommendedAction: 'continue',
      confidence: usedCacheFallback ? 'estimated' : input.context.cache.confidence,
      reasons,
      usedCacheFallback,
      providerCacheProfileId: profile.id,
      invalidationFactors,
    };
  }

  // Independent task at a clean boundary with observed context pressure, invalidation, or compaction history
  // (never based on a single fixed threshold alone).
  if (input.taskRelatedness === 'independent_task') {
    const hasObservedPressure =
      nearAutoCompact ||
      (input.context.compactionCount ?? 0) > 0 ||
      invalidationFactors.length > 0 ||
      (occupancy !== null && remainingWork === 'high');
    if (hasObservedPressure) {
      reasons.push('independent_task_at_boundary_with_context_pressure_rotate');
      return {
        estimatedNetBenefit: null,
        recommendedAction: 'rotate_at_boundary',
        confidence: usedCacheFallback ? 'estimated' : 'estimated',
        reasons,
        usedCacheFallback,
        providerCacheProfileId: profile.id,
        invalidationFactors,
      };
    }

    reasons.push('independent_task_no_observed_pressure_insufficient_data');
    return {
      estimatedNetBenefit: null,
      recommendedAction: 'insufficient_data',
      confidence: 'unknown',
      reasons,
      usedCacheFallback,
      providerCacheProfileId: profile.id,
      invalidationFactors,
    };
  }

  // Related follow-up or same_task without high cache hit and without cost breakdown:
  // be conservative and report insufficient_data unless clear invalidation + low cache exists.
  if (usedCacheFallback) {
    reasons.push('conservative_fallback_insufficient_cost_data_continue');
    return {
      estimatedNetBenefit: null,
      recommendedAction:
        input.taskRelatedness === 'same_task' ? 'continue' : 'insufficient_data',
      confidence: input.context.currentContextTokens !== null ? 'estimated' : 'unknown',
      reasons,
      usedCacheFallback,
      providerCacheProfileId: profile.id,
      invalidationFactors,
    };
  }

  reasons.push('missing_cost_inputs_insufficient_data');
  return {
    estimatedNetBenefit: null,
    recommendedAction: 'insufficient_data',
    confidence: 'unknown',
    reasons,
    usedCacheFallback,
    providerCacheProfileId: profile.id,
    invalidationFactors,
  };
}
