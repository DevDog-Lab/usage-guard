/**
 * Unified Coordinator Auto-Switching Engine.
 *
 * Pure, deterministic, Usage-linked & multi-trigger switching policy with
 * zero runtime dependencies, zero Node I/O, and zero AI calls.
 *
 * Core safety invariants:
 * - Strict separation of harness vs billing provider vs account fingerprint.
 * - Pay-as-you-go (PAYG) API-billed targets are blocked unless explicitly opted in.
 * - Target eligibility fails closed on missing, non-ok, aging/stale/unknown usage,
 *   null/non-finite/estimated windows, account mismatch, or stopped target policy.
 * - Effort validation is driven strictly by dynamic model descriptors (never hardcoded versions).
 * - Anti-oscillation & anti-loop guards (cooldown, rolling window cap, ping-pong cycle guard,
 *   consecutive failure circuit breaker) prevent switching storms.
 * - `quota_reset_return` is explicitly exempt from ping-pong blocking after verified recovery.
 */

import type { AgentModelDescriptor } from '../adapters/execution/orchestration-cli.ts';
import type { UsageWithFreshness } from '../protocol.ts';
import type { CoordinatorGenerationBinding, EffortSupportKind } from './generation-rotation.ts';

export type SwitchTriggerKind =
  | 'context_pressure'
  | 'usage_threshold'
  | 'quota_exhausted'
  | 'schedule_stop'
  | 'quota_reset_return'
  | 'manual';

export const VALID_SWITCH_TRIGGER_KINDS: ReadonlySet<string> = new Set<SwitchTriggerKind>([
  'context_pressure',
  'usage_threshold',
  'quota_exhausted',
  'schedule_stop',
  'quota_reset_return',
  'manual',
]);

export const VALID_SWITCH_OUTCOMES: ReadonlySet<string> = new Set<SwitchHistoryEntry['outcome']>([
  'committed',
  'blocked',
  'rolled_back',
  'held',
  'failed',
]);

const VALID_EFFORT_SUPPORTS: ReadonlySet<string> = new Set<EffortSupportKind>([
  'supported',
  'unsupported_fixed',
  'unknown',
]);

const VALID_VERIFICATION_LEVELS: ReadonlySet<string> = new Set([
  'verified',
  'admitted_only',
  'configured_only',
  'inferred_only',
  'unverified',
]);

export const MAX_SWITCH_HISTORY_ENTRIES = 50;
export const MAX_GLOBAL_SWITCH_RULES = 20;
export const MAX_PROJECT_SWITCH_RULES = 20;
export const MAX_SWITCH_RULE_CANDIDATES = 8;
export const MAX_SWITCH_RULE_ID_LENGTH = 64;
export const MAX_SWITCH_RULE_NAME_LENGTH = 100;
export const MAX_SWITCH_RULE_PROJECT_KEY_LENGTH = 512;
export const MAX_SWITCH_RULE_QUOTA_KEY_LENGTH = 128;
export const MAX_SWITCH_RULE_FIELD_LENGTH = 128;

export const MIN_SWITCH_ROLLING_WINDOW_MS = 2 * 60 * 60_000;

export interface SwitchTargetProfile {
  readonly harness: string;
  readonly provider: string;
  readonly accountFingerprint: string | null;
  readonly model: string;
  readonly effort: string | null;
  readonly minAvailableHeadroomPercent: number;
  readonly allowPayAsYouGo: boolean;
}

export interface CoordinatorSwitchSourceFilter {
  readonly provider: string | null;
  readonly harness: string | null;
  readonly model: string | null;
  readonly accountFingerprint: string | null;
}

export interface CoordinatorSwitchRule {
  readonly id: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly scope: 'global' | 'project';
  readonly projectKey: string | null;
  readonly source: CoordinatorSwitchSourceFilter;
  readonly triggerKind: SwitchTriggerKind;
  readonly quotaKey: string | null;
  readonly thresholdPercent: number | null;
  readonly candidates: readonly SwitchTargetProfile[];
  readonly autoReturnToOriginal: boolean;
  readonly returnMaxUsedPercent: number;
  readonly cooldownMs: number;
  readonly maxConsecutiveFailures: number;
  readonly maxSwitchesPerWindow: number;
}

export interface RequestedSwitchTarget {
  readonly harness: string;
  readonly provider: string;
  readonly accountFingerprint: string;
  readonly model: string;
  readonly effort: string | null;
  readonly effortSupport?: EffortSupportKind;
  readonly minAvailableHeadroomPercent?: number;
  readonly allowPayAsYouGo?: boolean;
}

export interface SwitchOriginRecord {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly original: {
    readonly harness: string;
    readonly provider: string;
    readonly accountFingerprint: string;
    readonly model: string;
    readonly effort: string | null;
    readonly effortSupport?: EffortSupportKind;
  };
  readonly switchedByRuleId: string;
  readonly switchedAt: number;
}

export interface SwitchHistoryTargetSnapshot {
  readonly harness: string;
  readonly provider: string;
  readonly model: string | null;
  readonly effort: string | null;
  readonly accountFingerprint: string;
}

export interface SwitchHistoryEntry {
  readonly at: number;
  readonly projectId: string;
  readonly fromRunId: string;
  readonly toRunId: string | null;
  readonly triggerKind: SwitchTriggerKind;
  readonly ruleId: string | null;
  readonly fromTarget: SwitchHistoryTargetSnapshot;
  readonly toTarget: SwitchHistoryTargetSnapshot;
  readonly outcome: 'committed' | 'blocked' | 'rolled_back' | 'held' | 'failed';
  readonly reason: string;
  readonly verificationLevel?:
    | 'verified'
    | 'admitted_only'
    | 'configured_only'
    | 'inferred_only'
    | 'unverified';
}

export interface TargetPolicyStatus {
  readonly shouldStop: boolean;
  readonly reason?: string | null;
}

export type ProviderPolicyLookup =
  | Readonly<Record<string, TargetPolicyStatus>>
  | ReadonlyMap<string, TargetPolicyStatus>;

export interface SwitchTargetValidationResult {
  readonly ok: boolean;
  readonly reason: string | null;
  readonly effortSupport: EffortSupportKind;
}

export interface TargetEligibilityInput {
  readonly current: {
    readonly harness: string;
    readonly provider: string;
    readonly accountFingerprint: string | null;
    readonly model: string | null;
    readonly effort: string | null;
  };
  readonly candidate: SwitchTargetProfile;
  readonly usageWithFreshness: readonly UsageWithFreshness[];
  readonly providerPolicies: ProviderPolicyLookup;
  readonly availableModelsByHarness: Readonly<Record<string, readonly AgentModelDescriptor[]>>;
  readonly claudeRoutedToZai: boolean;
}

export interface TargetEligibilityResult {
  readonly eligible: boolean;
  readonly reason: string;
  readonly remainingHeadroomPercent: number | null;
  readonly effortSupport?: EffortSupportKind;
  readonly resolvedAccountFingerprint?: string | null;
}

export interface SkippedSwitchCandidate {
  readonly target: SwitchTargetProfile;
  readonly reason: string;
}

export interface CoordinatorSwitchDecisionInput {
  readonly binding: CoordinatorGenerationBinding;
  readonly rules: readonly CoordinatorSwitchRule[];
  readonly origin: SwitchOriginRecord | null;
  readonly history: readonly SwitchHistoryEntry[];
  readonly usageWithFreshness: readonly UsageWithFreshness[];
  readonly providerPolicies: ProviderPolicyLookup;
  readonly availableModelsByHarness: Readonly<Record<string, readonly AgentModelDescriptor[]>>;
  readonly claudeRoutedToZai: boolean;
  readonly rateLimitedProvider?: boolean;
  readonly safeBoundaryReached: boolean;
  readonly now: number;
}

export interface CoordinatorSwitchDecision {
  readonly action: 'switch' | 'return_to_original' | 'hold' | 'noop';
  readonly ruleId: string | null;
  readonly triggerKind: SwitchTriggerKind | null;
  readonly selectedTarget: SwitchTargetProfile | null;
  readonly skippedCandidates: readonly SkippedSwitchCandidate[];
  readonly reason: string;
}

// ---------------------------------------------------------------------------
// Internal & Shared Helpers
// ---------------------------------------------------------------------------

const SUBSCRIPTION_PROVIDERS: ReadonlySet<string> = new Set([
  'antigravity',
  'antigravity-gemini',
  'codex',
  'openai-codex',
  'zai-glm',
  'zai',
  'zcode',
  'opencode-go',
  'kimi',
  'minimax',
  'cursor',
  'grok',
  'muse',
]);

const PAYG_PROVIDERS: ReadonlySet<string> = new Set([
  'anthropic',
  'anthropic-api',
  'claude-api',
  'openai',
  'openai-api',
  'azure-openai',
  'google-api',
  'gemini-api',
  'google-ai-studio',
  'vertex',
  'vertex-ai',
  'openrouter',
  'bedrock',
  'aws-bedrock',
  'together',
  'fireworks',
  'groq',
  'deepseek-api',
  'mistral-api',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

function isNormalizedNullableString(value: unknown): value is string | null {
  if (value === null || value === undefined) return true;
  return typeof value === 'string' && value.trim().length > 0;
}

function normalizeOptionalString(value: unknown): { readonly ok: true; readonly value: string | null } | { readonly ok: false } {
  if (value === null || value === undefined) return { ok: true, value: null };
  if (typeof value !== 'string') return { ok: false };
  const trimmed = value.trim();
  if (!trimmed) return { ok: false };
  return { ok: true, value: trimmed };
}

export function normalizeSwitchProviderId(provider: string): string {
  const p = provider.trim().toLowerCase();
  if (p === 'google' || p === 'antigravity-gemini') return 'antigravity';
  if (p === 'openai' || p === 'openai-codex') return 'codex';
  if (p === 'zai' || p === 'zcode') return 'zai-glm';
  return p;
}

export function makeSwitchOriginKey(projectId: string, worktreeId: string): string {
  return `${projectId}::${worktreeId}`;
}

function findModelDescriptor(
  models: readonly AgentModelDescriptor[] | undefined,
  model: string | null,
): AgentModelDescriptor | null {
  if (!models || models.length === 0 || !model || !model.trim()) return null;
  const target = model.trim().toLowerCase();
  return (
    models.find(
      (m) =>
        m.id.trim().toLowerCase() === target ||
        (m.resolvedModel !== null && m.resolvedModel.trim().toLowerCase() === target),
    ) ?? null
  );
}

/**
 * Classifies effort configurability strictly from dynamically discovered model descriptors.
 * Returns `'unsupported_fixed'` ONLY when `effortsKnown === true && efforts.length === 0`.
 */
export function resolveEffortSupportFromModels(
  models: readonly AgentModelDescriptor[] | undefined,
  model: string | null,
): EffortSupportKind {
  const matched = findModelDescriptor(models, model);
  if (!matched) return 'unknown';
  if (matched.effortsKnown && matched.efforts.length === 0) return 'unsupported_fixed';
  if (matched.efforts.length > 0) return 'supported';
  return 'unknown';
}

function lookupProviderPolicy(
  policies: ProviderPolicyLookup,
  provider: string,
): TargetPolicyStatus | null {
  const raw = provider.trim();
  const rawLower = raw.toLowerCase();
  const norm = normalizeSwitchProviderId(provider);
  if (policies instanceof Map) {
    return policies.get(raw) ?? policies.get(rawLower) ?? policies.get(norm) ?? null;
  }
  const rec = policies as Readonly<Record<string, TargetPolicyStatus>>;
  return rec[raw] ?? rec[rawLower] ?? rec[norm] ?? null;
}

function normalizeEffortForCompare(effort: string | null | undefined): string | null {
  if (typeof effort !== 'string') return null;
  const trimmed = effort.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeModelForCompare(model: string | null | undefined): string | null {
  if (typeof model !== 'string') return null;
  const trimmed = model.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeAccountForCompare(account: string | null | undefined): string | null {
  if (typeof account !== 'string') return null;
  const trimmed = account.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function targetsMatch(
  a: {
    readonly harness: string;
    readonly provider: string;
    readonly accountFingerprint: string | null;
    readonly model: string | null;
    readonly effort: string | null;
  },
  b: {
    readonly harness: string;
    readonly provider: string;
    readonly accountFingerprint: string | null;
    readonly model: string | null;
    readonly effort: string | null;
  },
): boolean {
  if (a.harness.trim().toLowerCase() !== b.harness.trim().toLowerCase()) return false;
  if (normalizeSwitchProviderId(a.provider) !== normalizeSwitchProviderId(b.provider)) return false;
  if (normalizeAccountForCompare(a.accountFingerprint) !== normalizeAccountForCompare(b.accountFingerprint)) {
    return false;
  }
  if (normalizeModelForCompare(a.model) !== normalizeModelForCompare(b.model)) return false;
  if (normalizeEffortForCompare(a.effort) !== normalizeEffortForCompare(b.effort)) return false;
  return true;
}

function matchesSourceFilter(
  source: CoordinatorSwitchSourceFilter,
  binding: CoordinatorGenerationBinding,
): boolean {
  if (
    source.provider !== null &&
    normalizeSwitchProviderId(source.provider) !== normalizeSwitchProviderId(binding.provider)
  ) {
    return false;
  }
  if (
    source.harness !== null &&
    source.harness.trim().toLowerCase() !== binding.harness.trim().toLowerCase()
  ) {
    return false;
  }
  if (
    source.model !== null &&
    normalizeModelForCompare(source.model) !== normalizeModelForCompare(binding.model)
  ) {
    return false;
  }
  if (
    source.accountFingerprint !== null &&
    normalizeAccountForCompare(source.accountFingerprint) !==
      normalizeAccountForCompare(binding.accountFingerprint)
  ) {
    return false;
  }
  return true;
}

function pickFreshestSnapshot(
  items: readonly UsageWithFreshness[],
): UsageWithFreshness | null {
  if (items.length === 0) return null;
  let best = items[0]!;
  for (let i = 1; i < items.length; i += 1) {
    const candidate = items[i]!;
    const bestTs = best.snapshot.sourceUpdatedAt ?? -Infinity;
    const candTs = candidate.snapshot.sourceUpdatedAt ?? -Infinity;
    if (candTs > bestTs || (candTs === bestTs && candidate.snapshot.readAt > best.snapshot.readAt)) {
      best = candidate;
    }
  }
  return best;
}

function evaluateSnapshotWindows(
  item: UsageWithFreshness,
): { readonly ok: true; readonly maxUsedPercent: number; readonly minRemainingPercent: number } | { readonly ok: false; readonly reason: string } {
  const { snapshot, freshness } = item;
  if (snapshot.status !== 'ok') {
    return { ok: false, reason: 'target_usage_not_ok' };
  }
  if (freshness.state !== 'fresh') {
    return { ok: false, reason: `target_usage_${freshness.state}` };
  }
  if (snapshot.windows.length === 0) {
    return { ok: false, reason: 'target_usage_windows_missing' };
  }
  let maxUsedPercent = -Infinity;
  let minRemainingPercent = Infinity;
  for (const w of snapshot.windows) {
    if (w.estimatedOnly) {
      return { ok: false, reason: 'target_usage_estimated_only' };
    }
    if (w.usedPercent === null || !Number.isFinite(w.usedPercent) || w.usedPercent < 0 || w.usedPercent > 100) {
      return { ok: false, reason: 'target_usage_window_unknown' };
    }
    const remaining = 100 - w.usedPercent;
    if (w.usedPercent > maxUsedPercent) maxUsedPercent = w.usedPercent;
    if (remaining < minRemainingPercent) minRemainingPercent = remaining;
  }
  return { ok: true, maxUsedPercent, minRemainingPercent };
}

function getModelsForHarness(
  availableModelsByHarness: Readonly<Record<string, readonly AgentModelDescriptor[]>>,
  harness: string,
): readonly AgentModelDescriptor[] | undefined {
  const trimmed = harness.trim();
  return availableModelsByHarness[trimmed] ?? availableModelsByHarness[trimmed.toLowerCase()];
}

// ---------------------------------------------------------------------------
// Public Pure Functions
// ---------------------------------------------------------------------------

/**
 * Returns true for pay-as-you-go API-billed providers (`anthropic` unless Claude CLI is routed
 * to `zai-glm`, `openai` raw API, `google-api` / `gemini-api`, etc.).
 * Returns false for flat-rate / subscription plans (`antigravity`, `codex`, `zai-glm`,
 * `opencode-go`, `kimi`, `minimax`, `cursor`, `grok`, `muse`).
 */
export function isPayAsYouGoTarget(
  target: { readonly provider: string; readonly harness: string },
  claudeRoutedToZai: boolean,
): boolean {
  const provider = target.provider.trim().toLowerCase();
  const harness = target.harness.trim().toLowerCase();
  if (!provider) return false;

  if (harness === 'claude' && !claudeRoutedToZai) {
    return true;
  }
  if (provider === 'anthropic') {
    return !(claudeRoutedToZai && harness === 'claude');
  }
  if (SUBSCRIPTION_PROVIDERS.has(provider)) {
    return false;
  }
  if (PAYG_PROVIDERS.has(provider) || provider.endsWith('-api')) {
    return true;
  }
  return false;
}

/**
 * Strictly validates a switch target profile against non-empty identifiers, headroom bounds,
 * PAYG opt-in policy, and dynamic model effort support descriptors.
 */
export function validateSwitchTargetProfile(
  target: SwitchTargetProfile,
  availableModelsByHarness: Readonly<Record<string, readonly AgentModelDescriptor[]>>,
  claudeRoutedToZai: boolean,
): SwitchTargetValidationResult {
  const harness = typeof target.harness === 'string' ? target.harness.trim() : '';
  const provider = typeof target.provider === 'string' ? target.provider.trim() : '';
  const model = typeof target.model === 'string' ? target.model.trim() : '';

  if (!harness || harness.toLowerCase() === 'unknown') {
    return { ok: false, reason: 'missing_harness', effortSupport: 'unknown' };
  }
  if (!provider || provider.toLowerCase() === 'unknown') {
    return { ok: false, reason: 'missing_provider', effortSupport: 'unknown' };
  }
  if (!model) {
    return { ok: false, reason: 'missing_model', effortSupport: 'unknown' };
  }
  if (
    !isFiniteNumber(target.minAvailableHeadroomPercent) ||
    target.minAvailableHeadroomPercent < 0 ||
    target.minAvailableHeadroomPercent > 100
  ) {
    return { ok: false, reason: 'invalid_min_available_headroom', effortSupport: 'unknown' };
  }
  if (typeof target.allowPayAsYouGo !== 'boolean') {
    return { ok: false, reason: 'invalid_allow_payg_flag', effortSupport: 'unknown' };
  }

  const models = getModelsForHarness(availableModelsByHarness, harness);
  const descriptor = findModelDescriptor(models, model);
  const effortSupport = resolveEffortSupportFromModels(models, model);

  if (
    harness.toLowerCase() === 'claude' &&
    normalizeSwitchProviderId(provider) === 'zai-glm' &&
    !claudeRoutedToZai
  ) {
    return { ok: false, reason: 'claude_not_routed_to_zai', effortSupport };
  }

  if (isPayAsYouGoTarget({ provider, harness }, claudeRoutedToZai) && !target.allowPayAsYouGo) {
    return { ok: false, reason: 'pay_as_you_go_blocked', effortSupport };
  }

  const hasEffort = typeof target.effort === 'string' && target.effort.trim().length > 0;
  if (effortSupport === 'unsupported_fixed') {
    if (hasEffort) {
      return { ok: false, reason: 'effort_unsupported_by_model', effortSupport };
    }
  } else {
    if (!hasEffort) {
      return { ok: false, reason: 'missing_effort_or_unverified', effortSupport };
    }
    if (descriptor && descriptor.efforts.length > 0) {
      const targetEffortNorm = target.effort!.trim().toLowerCase();
      const supported = descriptor.efforts.some((e) => e.trim().toLowerCase() === targetEffortNorm);
      if (!supported) {
        return { ok: false, reason: 'unsupported_effort_value', effortSupport };
      }
    }
  }

  return { ok: true, reason: null, effortSupport };
}

/**
 * Strict runtime validator for persisted or user-supplied CoordinatorSwitchRule entries.
 * Returns a normalized typed CoordinatorSwitchRule or null on any invalid field.
 */
export function validateCoordinatorSwitchRule(raw: unknown): CoordinatorSwitchRule | null {
  if (!isPlainRecord(raw)) return null;

  const id = typeof raw['id'] === 'string' ? raw['id'].trim() : '';
  const name = typeof raw['name'] === 'string' ? raw['name'].trim() : '';
  if (!id || id.length > MAX_SWITCH_RULE_ID_LENGTH) return null;
  if (!name || name.length > MAX_SWITCH_RULE_NAME_LENGTH) return null;
  if (typeof raw['enabled'] !== 'boolean') return null;

  const scope = raw['scope'];
  if (scope !== 'global' && scope !== 'project') return null;

  const projectKeyOpt = normalizeOptionalString(raw['projectKey']);
  if (!projectKeyOpt.ok) return null;
  if (projectKeyOpt.value !== null && projectKeyOpt.value.length > MAX_SWITCH_RULE_PROJECT_KEY_LENGTH) {
    return null;
  }
  if (scope === 'project' && projectKeyOpt.value === null) return null;
  if (scope === 'global' && projectKeyOpt.value !== null) return null;

  if (!isPlainRecord(raw['source'])) return null;
  const srcProvider = normalizeOptionalString(raw['source']['provider']);
  const srcHarness = normalizeOptionalString(raw['source']['harness']);
  const srcModel = normalizeOptionalString(raw['source']['model']);
  const srcAccount = normalizeOptionalString(raw['source']['accountFingerprint']);
  if (!srcProvider.ok || !srcHarness.ok || !srcModel.ok || !srcAccount.ok) return null;
  if (
    (srcProvider.value !== null && srcProvider.value.length > MAX_SWITCH_RULE_FIELD_LENGTH) ||
    (srcHarness.value !== null && srcHarness.value.length > MAX_SWITCH_RULE_FIELD_LENGTH) ||
    (srcModel.value !== null && srcModel.value.length > MAX_SWITCH_RULE_FIELD_LENGTH) ||
    (srcAccount.value !== null && srcAccount.value.length > MAX_SWITCH_RULE_FIELD_LENGTH)
  ) {
    return null;
  }

  const triggerKind = raw['triggerKind'];
  if (typeof triggerKind !== 'string' || !VALID_SWITCH_TRIGGER_KINDS.has(triggerKind)) {
    return null;
  }

  const quotaKeyOpt = normalizeOptionalString(raw['quotaKey']);
  if (!quotaKeyOpt.ok) return null;
  if (quotaKeyOpt.value !== null && quotaKeyOpt.value.length > MAX_SWITCH_RULE_QUOTA_KEY_LENGTH) {
    return null;
  }

  const rawThreshold = raw['thresholdPercent'];
  let thresholdPercent: number | null;
  if (rawThreshold === null || rawThreshold === undefined) {
    if (triggerKind === 'usage_threshold' || triggerKind === 'context_pressure') {
      return null;
    }
    thresholdPercent = null;
  } else {
    if (!isFiniteNumber(rawThreshold) || rawThreshold <= 0 || rawThreshold > 100) {
      return null;
    }
    thresholdPercent = rawThreshold;
  }

  if (
    !Array.isArray(raw['candidates']) ||
    raw['candidates'].length === 0 ||
    raw['candidates'].length > MAX_SWITCH_RULE_CANDIDATES
  ) {
    return null;
  }
  const candidates: SwitchTargetProfile[] = [];
  for (const item of raw['candidates']) {
    if (!isPlainRecord(item)) return null;
    const harness = typeof item['harness'] === 'string' ? item['harness'].trim() : '';
    const provider = typeof item['provider'] === 'string' ? item['provider'].trim() : '';
    const model = typeof item['model'] === 'string' ? item['model'].trim() : '';
    if (!harness || harness.toLowerCase() === 'unknown' || harness.length > MAX_SWITCH_RULE_FIELD_LENGTH) return null;
    if (!provider || provider.toLowerCase() === 'unknown' || provider.length > MAX_SWITCH_RULE_FIELD_LENGTH) return null;
    if (!model || model.length > MAX_SWITCH_RULE_FIELD_LENGTH) return null;

    const accountOpt = normalizeOptionalString(item['accountFingerprint']);
    const effortOpt = normalizeOptionalString(item['effort']);
    if (!accountOpt.ok || !effortOpt.ok) return null;
    if (
      (accountOpt.value !== null && accountOpt.value.length > MAX_SWITCH_RULE_FIELD_LENGTH) ||
      (effortOpt.value !== null && effortOpt.value.length > MAX_SWITCH_RULE_FIELD_LENGTH)
    ) {
      return null;
    }

    const headroom = item['minAvailableHeadroomPercent'];
    if (!isFiniteNumber(headroom) || headroom < 0 || headroom > 100) return null;
    if (typeof item['allowPayAsYouGo'] !== 'boolean') return null;

    candidates.push({
      harness,
      provider,
      accountFingerprint: accountOpt.value,
      model,
      effort: effortOpt.value,
      minAvailableHeadroomPercent: headroom,
      allowPayAsYouGo: item['allowPayAsYouGo'],
    });
  }

  if (typeof raw['autoReturnToOriginal'] !== 'boolean') return null;

  const returnMaxUsedPercent = raw['returnMaxUsedPercent'];
  if (
    !isFiniteNumber(returnMaxUsedPercent) ||
    returnMaxUsedPercent < 0 ||
    returnMaxUsedPercent > 100
  ) {
    return null;
  }

  const cooldownMs = raw['cooldownMs'];
  if (!isFiniteNumber(cooldownMs) || cooldownMs < 0) return null;

  const maxConsecutiveFailures = raw['maxConsecutiveFailures'];
  if (
    !isFiniteNumber(maxConsecutiveFailures) ||
    !Number.isInteger(maxConsecutiveFailures) ||
    maxConsecutiveFailures < 1
  ) {
    return null;
  }

  const maxSwitchesPerWindow = raw['maxSwitchesPerWindow'];
  if (
    !isFiniteNumber(maxSwitchesPerWindow) ||
    !Number.isInteger(maxSwitchesPerWindow) ||
    maxSwitchesPerWindow < 1
  ) {
    return null;
  }

  return {
    id,
    name,
    enabled: raw['enabled'],
    scope,
    projectKey: projectKeyOpt.value,
    source: {
      provider: srcProvider.value,
      harness: srcHarness.value,
      model: srcModel.value,
      accountFingerprint: srcAccount.value,
    },
    triggerKind: triggerKind as SwitchTriggerKind,
    quotaKey: quotaKeyOpt.value,
    thresholdPercent,
    candidates,
    autoReturnToOriginal: raw['autoReturnToOriginal'],
    returnMaxUsedPercent,
    cooldownMs,
    maxConsecutiveFailures,
    maxSwitchesPerWindow,
  };
}

/**
 * Strict runtime validator for persisted SwitchOriginRecord values.
 */
export function isValidSwitchOriginRecord(value: unknown): value is SwitchOriginRecord {
  if (!isPlainRecord(value)) return false;
  if (!isNonEmptyString(value['projectId']) || !isNonEmptyString(value['worktreeId'])) {
    return false;
  }
  if (!isNonEmptyString(value['switchedByRuleId'])) return false;
  if (!isFiniteNumber(value['switchedAt'])) return false;
  const orig = value['original'];
  if (!isPlainRecord(orig)) return false;
  if (
    !isNonEmptyString(orig['harness']) ||
    !isNonEmptyString(orig['provider']) ||
    typeof orig['accountFingerprint'] !== 'string' ||
    !isNonEmptyString(orig['model']) ||
    !isNullableString(orig['effort'])
  ) {
    return false;
  }
  if (
    orig['effortSupport'] !== undefined &&
    (typeof orig['effortSupport'] !== 'string' || !VALID_EFFORT_SUPPORTS.has(orig['effortSupport']))
  ) {
    return false;
  }
  return true;
}

function isValidSwitchHistoryTargetSnapshot(value: unknown): value is SwitchHistoryTargetSnapshot {
  if (!isPlainRecord(value)) return false;
  return (
    typeof value['harness'] === 'string' &&
    typeof value['provider'] === 'string' &&
    isNullableString(value['model']) &&
    isNullableString(value['effort']) &&
    typeof value['accountFingerprint'] === 'string'
  );
}

/**
 * Strict runtime validator for persisted SwitchHistoryEntry values.
 */
export function isValidSwitchHistoryEntry(value: unknown): value is SwitchHistoryEntry {
  if (!isPlainRecord(value)) return false;
  if (!isFiniteNumber(value['at'])) return false;
  if (!isNonEmptyString(value['projectId'])) return false;
  if (!isNonEmptyString(value['fromRunId'])) return false;
  if (!isNormalizedNullableString(value['toRunId'])) return false;
  if (typeof value['triggerKind'] !== 'string' || !VALID_SWITCH_TRIGGER_KINDS.has(value['triggerKind'])) {
    return false;
  }
  if (!isNullableString(value['ruleId'])) return false;
  if (!isValidSwitchHistoryTargetSnapshot(value['fromTarget'])) return false;
  if (!isValidSwitchHistoryTargetSnapshot(value['toTarget'])) return false;
  if (typeof value['outcome'] !== 'string' || !VALID_SWITCH_OUTCOMES.has(value['outcome'])) {
    return false;
  }
  if (typeof value['reason'] !== 'string') return false;
  if (
    value['verificationLevel'] !== undefined &&
    (typeof value['verificationLevel'] !== 'string' ||
      !VALID_VERIFICATION_LEVELS.has(value['verificationLevel']))
  ) {
    return false;
  }
  return true;
}

/**
 * Fail-closed eligibility evaluation for a single switch candidate target.
 */
export function isTargetEligibleForSwitch(input: TargetEligibilityInput): TargetEligibilityResult {
  const { current, candidate, usageWithFreshness, providerPolicies, availableModelsByHarness, claudeRoutedToZai } =
    input;

  // 1. Reject switching to exact same coordinator target.
  if (
    candidate.accountFingerprint !== null &&
    targetsMatch(current, candidate)
  ) {
    return {
      eligible: false,
      reason: 'same_as_current_target',
      remainingHeadroomPercent: null,
    };
  }

  // 2. Validate profile structure, PAYG opt-in, and dynamic effort compatibility.
  const validation = validateSwitchTargetProfile(
    candidate,
    availableModelsByHarness,
    claudeRoutedToZai,
  );
  if (!validation.ok) {
    return {
      eligible: false,
      reason: validation.reason ?? 'invalid_target_profile',
      remainingHeadroomPercent: null,
      effortSupport: validation.effortSupport,
    };
  }

  // 3. Reject target if its provider policy is currently stopped (quota latch, schedule, manual pause, legacy conflict).
  const targetPolicy = lookupProviderPolicy(providerPolicies, candidate.provider);
  if (targetPolicy?.shouldStop) {
    return {
      eligible: false,
      reason: targetPolicy.reason
        ? `target_policy_stopped:${targetPolicy.reason}`
        : 'target_policy_stopped',
      remainingHeadroomPercent: null,
      effortSupport: validation.effortSupport,
    };
  }

  // 4. Require fresh, ok usage snapshot matching (provider, accountFingerprint) with all windows meeting headroom.
  const normalizedTargetProvider = normalizeSwitchProviderId(candidate.provider);
  const providerMatches = usageWithFreshness.filter(
    (item) => normalizeSwitchProviderId(item.snapshot.provider) === normalizedTargetProvider,
  );

  const accountMatches =
    candidate.accountFingerprint !== null
      ? providerMatches.filter(
          (item) =>
            normalizeAccountForCompare(item.snapshot.accountFingerprint) ===
            normalizeAccountForCompare(candidate.accountFingerprint),
        )
      : providerMatches;

  if (accountMatches.length === 0) {
    return {
      eligible: false,
      reason:
        candidate.accountFingerprint !== null && providerMatches.length > 0
          ? 'account_fingerprint_mismatch'
          : 'target_usage_missing',
      remainingHeadroomPercent: null,
      effortSupport: validation.effortSupport,
    };
  }

  const okAndFresh = accountMatches.filter(
    (item) => item.snapshot.status === 'ok' && item.freshness.state === 'fresh',
  );
  if (okAndFresh.length === 0) {
    const hasNonOk = accountMatches.some((item) => item.snapshot.status !== 'ok');
    const reason =
      accountMatches.every((item) => item.snapshot.status !== 'ok') && hasNonOk
        ? 'target_usage_not_ok'
        : 'target_usage_not_fresh';
    return {
      eligible: false,
      reason,
      remainingHeadroomPercent: null,
      effortSupport: validation.effortSupport,
    };
  }

  // When accountFingerprint is wildcard (null), pick the freshest snapshot PER account and
  // select the freshest account that actually passes window checks, headroom, and non-self check.
  if (candidate.accountFingerprint === null) {
    const byAccount = new Map<string, UsageWithFreshness[]>();
    for (const item of okAndFresh) {
      const key = normalizeAccountForCompare(item.snapshot.accountFingerprint) ?? '';
      const list = byAccount.get(key) ?? [];
      list.push(item);
      byAccount.set(key, list);
    }
    const perAccountFreshest = [...byAccount.values()]
      .map((items) => pickFreshestSnapshot(items)!)
      .sort((a, b) => {
        const aTs = a.snapshot.sourceUpdatedAt ?? -Infinity;
        const bTs = b.snapshot.sourceUpdatedAt ?? -Infinity;
        if (bTs !== aTs) return bTs - aTs;
        return b.snapshot.readAt - a.snapshot.readAt;
      });

    let firstFailure: TargetEligibilityResult | null = null;
    for (const snap of perAccountFreshest) {
      const windowCheck = evaluateSnapshotWindows(snap);
      if (!windowCheck.ok) {
        if (!firstFailure) {
          firstFailure = {
            eligible: false,
            reason: windowCheck.reason,
            remainingHeadroomPercent: null,
            effortSupport: validation.effortSupport,
            resolvedAccountFingerprint: snap.snapshot.accountFingerprint,
          };
        }
        continue;
      }
      if (windowCheck.minRemainingPercent < candidate.minAvailableHeadroomPercent) {
        if (!firstFailure) {
          firstFailure = {
            eligible: false,
            reason: 'insufficient_headroom',
            remainingHeadroomPercent: windowCheck.minRemainingPercent,
            effortSupport: validation.effortSupport,
            resolvedAccountFingerprint: snap.snapshot.accountFingerprint,
          };
        }
        continue;
      }
      if (
        targetsMatch(current, {
          harness: candidate.harness,
          provider: candidate.provider,
          accountFingerprint: snap.snapshot.accountFingerprint,
          model: candidate.model,
          effort: candidate.effort,
        })
      ) {
        if (!firstFailure) {
          firstFailure = {
            eligible: false,
            reason: 'same_as_current_target',
            remainingHeadroomPercent: windowCheck.minRemainingPercent,
            effortSupport: validation.effortSupport,
            resolvedAccountFingerprint: snap.snapshot.accountFingerprint,
          };
        }
        continue;
      }
      return {
        eligible: true,
        reason: 'eligible',
        remainingHeadroomPercent: windowCheck.minRemainingPercent,
        effortSupport: validation.effortSupport,
        resolvedAccountFingerprint: snap.snapshot.accountFingerprint,
      };
    }
    return (
      firstFailure ?? {
        eligible: false,
        reason: 'target_usage_missing',
        remainingHeadroomPercent: null,
        effortSupport: validation.effortSupport,
      }
    );
  }

  const selectedSnapshot = pickFreshestSnapshot(okAndFresh)!;
  const windowCheck = evaluateSnapshotWindows(selectedSnapshot);
  if (!windowCheck.ok) {
    return {
      eligible: false,
      reason: windowCheck.reason,
      remainingHeadroomPercent: null,
      effortSupport: validation.effortSupport,
      resolvedAccountFingerprint: selectedSnapshot.snapshot.accountFingerprint,
    };
  }

  if (windowCheck.minRemainingPercent < candidate.minAvailableHeadroomPercent) {
    return {
      eligible: false,
      reason: 'insufficient_headroom',
      remainingHeadroomPercent: windowCheck.minRemainingPercent,
      effortSupport: validation.effortSupport,
      resolvedAccountFingerprint: selectedSnapshot.snapshot.accountFingerprint,
    };
  }

  return {
    eligible: true,
    reason: 'eligible',
    remainingHeadroomPercent: windowCheck.minRemainingPercent,
    effortSupport: validation.effortSupport,
    resolvedAccountFingerprint: selectedSnapshot.snapshot.accountFingerprint,
  };
}

// ---------------------------------------------------------------------------
// Decision Engine
// ---------------------------------------------------------------------------

function checkAntiOscillationGuards(
  rule: CoordinatorSwitchRule,
  projectHistoryNewestFirst: readonly SwitchHistoryEntry[],
  now: number,
): { readonly blocked: false; readonly windowMs: number } | { readonly blocked: true; readonly reason: string } {
  const windowMs = Math.max(rule.cooldownMs * 4, MIN_SWITCH_ROLLING_WINDOW_MS);

  // 1. Consecutive failure circuit breaker (counts failed, rolled_back, and held).
  let consecutiveFailures = 0;
  for (const entry of projectHistoryNewestFirst) {
    if (
      entry.outcome === 'failed' ||
      entry.outcome === 'rolled_back' ||
      entry.outcome === 'held'
    ) {
      consecutiveFailures += 1;
    } else if (entry.outcome === 'committed') {
      break;
    }
  }
  if (consecutiveFailures >= rule.maxConsecutiveFailures) {
    return { blocked: true, reason: 'switch_consecutive_failures_breaker' };
  }

  // 2. Cooldown since last committed switch on project.
  const lastCommitted = projectHistoryNewestFirst.find((entry) => entry.outcome === 'committed');
  if (lastCommitted && rule.cooldownMs > 0 && now - lastCommitted.at < rule.cooldownMs) {
    return { blocked: true, reason: 'switch_cooldown_active' };
  }

  // 3. Rolling window cap on committed switches.
  const switchesInWindow = projectHistoryNewestFirst.filter(
    (entry) => entry.outcome === 'committed' && now - entry.at <= windowMs,
  ).length;
  if (switchesInWindow >= rule.maxSwitchesPerWindow) {
    return { blocked: true, reason: 'switch_window_cap_reached' };
  }

  return { blocked: false, windowMs };
}

function wouldCreatePingPongCycle(
  candidate: SwitchTargetProfile,
  resolvedAccountFingerprint: string | null,
  projectHistoryNewestFirst: readonly SwitchHistoryEntry[],
  windowMs: number,
  now: number,
): boolean {
  const proposed = {
    harness: candidate.harness,
    provider: candidate.provider,
    accountFingerprint: candidate.accountFingerprint ?? resolvedAccountFingerprint,
    model: candidate.model,
    effort: candidate.effort,
  };
  for (const entry of projectHistoryNewestFirst) {
    if (entry.outcome !== 'committed') continue;
    if (now - entry.at > windowMs) continue;
    if (targetsMatch(entry.fromTarget, proposed)) {
      return true;
    }
  }
  return false;
}

function classifyStopTriggerKinds(
  policy: TargetPolicyStatus | null,
  rateLimitedProvider: boolean,
): readonly ('quota_exhausted' | 'schedule_stop')[] {
  const kinds = new Set<'quota_exhausted' | 'schedule_stop'>();
  if (rateLimitedProvider) {
    kinds.add('quota_exhausted');
  }
  if (policy?.shouldStop) {
    const reason = (policy.reason ?? '').toLowerCase();
    if (reason.includes('schedule')) {
      kinds.add('schedule_stop');
    } else if (reason.includes('quota') || reason.includes('latch') || reason.includes('429')) {
      kinds.add('quota_exhausted');
    } else {
      kinds.add('quota_exhausted');
      kinds.add('schedule_stop');
    }
  }
  return [...kinds];
}

function evaluateUsageThresholdTriggered(
  rule: CoordinatorSwitchRule,
  binding: CoordinatorGenerationBinding,
  usageWithFreshness: readonly UsageWithFreshness[],
): boolean {
  if (rule.thresholdPercent === null) return false;
  const currentProvider = normalizeSwitchProviderId(binding.provider);
  const expectedAccount =
    rule.source.accountFingerprint !== null
      ? normalizeAccountForCompare(rule.source.accountFingerprint)
      : normalizeAccountForCompare(binding.accountFingerprint);

  const matchingFresh = usageWithFreshness.filter((item) => {
    if (normalizeSwitchProviderId(item.snapshot.provider) !== currentProvider) return false;
    if (
      expectedAccount !== null &&
      normalizeAccountForCompare(item.snapshot.accountFingerprint) !== expectedAccount
    ) {
      return false;
    }
    return item.snapshot.status === 'ok' && item.freshness.state === 'fresh';
  });

  if (matchingFresh.length === 0) return false;
  const freshest = pickFreshestSnapshot(matchingFresh)!;

  if (rule.quotaKey !== null) {
    const win = freshest.snapshot.windows.find((w) => w.quotaKey === rule.quotaKey);
    if (!win || win.estimatedOnly || win.usedPercent === null || !Number.isFinite(win.usedPercent)) {
      return false;
    }
    return win.usedPercent >= rule.thresholdPercent;
  }

  let maxUsed = -Infinity;
  let foundValid = false;
  for (const w of freshest.snapshot.windows) {
    if (w.estimatedOnly || w.usedPercent === null || !Number.isFinite(w.usedPercent)) continue;
    foundValid = true;
    if (w.usedPercent > maxUsed) maxUsed = w.usedPercent;
  }
  return foundValid && maxUsed >= rule.thresholdPercent;
}

function selectFirstEligibleCandidate(
  rule: CoordinatorSwitchRule,
  input: CoordinatorSwitchDecisionInput,
  projectHistoryNewestFirst: readonly SwitchHistoryEntry[],
  windowMs: number,
  allowPingPong: boolean,
): {
  readonly selectedTarget: SwitchTargetProfile | null;
  readonly skippedCandidates: readonly SkippedSwitchCandidate[];
  readonly allSkippedByPingPong: boolean;
} {
  const skippedCandidates: SkippedSwitchCandidate[] = [];
  let eligibleCount = 0;
  let pingPongBlockedCount = 0;

  for (const candidate of rule.candidates) {
    const eligibility = isTargetEligibleForSwitch({
      current: {
        harness: input.binding.harness,
        provider: input.binding.provider,
        accountFingerprint: input.binding.accountFingerprint,
        model: input.binding.model,
        effort: input.binding.effort,
      },
      candidate,
      usageWithFreshness: input.usageWithFreshness,
      providerPolicies: input.providerPolicies,
      availableModelsByHarness: input.availableModelsByHarness,
      claudeRoutedToZai: input.claudeRoutedToZai,
    });
    if (!eligibility.eligible) {
      skippedCandidates.push({ target: candidate, reason: eligibility.reason });
      continue;
    }
    eligibleCount += 1;
    if (
      !allowPingPong &&
      wouldCreatePingPongCycle(
        candidate,
        eligibility.resolvedAccountFingerprint ?? null,
        projectHistoryNewestFirst,
        windowMs,
        input.now,
      )
    ) {
      pingPongBlockedCount += 1;
      skippedCandidates.push({ target: candidate, reason: 'ping_pong_cycle_blocked' });
      continue;
    }
    return {
      selectedTarget:
        candidate.accountFingerprint === null && eligibility.resolvedAccountFingerprint
          ? { ...candidate, accountFingerprint: eligibility.resolvedAccountFingerprint }
          : candidate,
      skippedCandidates,
      allSkippedByPingPong: false,
    };
  }

  return {
    selectedTarget: null,
    skippedCandidates,
    allSkippedByPingPong: eligibleCount > 0 && eligibleCount === pingPongBlockedCount,
  };
}

/**
 * Evaluates whether the active coordinator should switch targets, return to its original
 * target after quota reset, hold (guard/boundary/no eligible target), or noop.
 *
 * Trigger priority order:
 * 1. `quota_exhausted` / `schedule_stop` (allowed without waiting for safe boundary; drain still waits for workers)
 * 2. `usage_threshold` (requires fresh source usage & `safeBoundaryReached === true`)
 * 3. `quota_reset_return` (requires origin, `autoReturnToOriginal`, fresh recovery <= `returnMaxUsedPercent`, `safeBoundaryReached === true`; exempt from ping-pong guard)
 */
export function evaluateCoordinatorSwitchDecision(
  input: CoordinatorSwitchDecisionInput,
): CoordinatorSwitchDecision {
  const { binding, rules, origin, history, usageWithFreshness, providerPolicies, now } = input;

  // Project rules take priority over global rules, preserving declaration order within each tier.
  const applicableRules = [
    ...rules.filter((r) => r.enabled && r.scope === 'project' && r.projectKey === binding.projectId),
    ...rules.filter((r) => r.enabled && r.scope === 'global'),
  ];

  const projectHistoryNewestFirst = history
    .filter((entry) => entry.projectId === binding.projectId)
    .slice()
    .sort((a, b) => b.at - a.at);

  const sourceMatchingRules = applicableRules.filter((r) => matchesSourceFilter(r.source, binding));

  // -------------------------------------------------------------------------
  // Priority 1: quota_exhausted / schedule_stop
  // -------------------------------------------------------------------------
  const currentPolicy = lookupProviderPolicy(providerPolicies, binding.provider);
  const activeStopKinds = classifyStopTriggerKinds(
    currentPolicy,
    input.rateLimitedProvider === true,
  );
  if (activeStopKinds.length > 0) {
    const stopRules = sourceMatchingRules.filter(
      (r) =>
        (r.triggerKind === 'quota_exhausted' || r.triggerKind === 'schedule_stop') &&
        activeStopKinds.includes(r.triggerKind),
    );
    for (const rule of stopRules) {
      const guard = checkAntiOscillationGuards(rule, projectHistoryNewestFirst, now);
      if (guard.blocked) {
        return {
          action: 'hold',
          ruleId: rule.id,
          triggerKind: rule.triggerKind,
          selectedTarget: null,
          skippedCandidates: [],
          reason: guard.reason,
        };
      }
      const selection = selectFirstEligibleCandidate(
        rule,
        input,
        projectHistoryNewestFirst,
        guard.windowMs,
        false,
      );
      if (selection.selectedTarget) {
        return {
          action: 'switch',
          ruleId: rule.id,
          triggerKind: rule.triggerKind,
          selectedTarget: selection.selectedTarget,
          skippedCandidates: selection.skippedCandidates,
          reason: `triggered:${rule.triggerKind}`,
        };
      }
      return {
        action: 'hold',
        ruleId: rule.id,
        triggerKind: rule.triggerKind,
        selectedTarget: null,
        skippedCandidates: selection.skippedCandidates,
        reason: selection.allSkippedByPingPong
          ? 'ping_pong_cycle_blocked'
          : 'no_eligible_switch_candidate',
      };
    }
  }

  // -------------------------------------------------------------------------
  // Priority 2: usage_threshold (strictly requires fresh source usage + safe boundary)
  // -------------------------------------------------------------------------
  const thresholdRules = sourceMatchingRules.filter((r) => r.triggerKind === 'usage_threshold');
  for (const rule of thresholdRules) {
    if (!evaluateUsageThresholdTriggered(rule, binding, usageWithFreshness)) {
      continue;
    }
    if (!input.safeBoundaryReached) {
      return {
        action: 'hold',
        ruleId: rule.id,
        triggerKind: 'usage_threshold',
        selectedTarget: null,
        skippedCandidates: [],
        reason: 'awaiting_safe_boundary',
      };
    }
    const guard = checkAntiOscillationGuards(rule, projectHistoryNewestFirst, now);
    if (guard.blocked) {
      return {
        action: 'hold',
        ruleId: rule.id,
        triggerKind: 'usage_threshold',
        selectedTarget: null,
        skippedCandidates: [],
        reason: guard.reason,
      };
    }
    const selection = selectFirstEligibleCandidate(
      rule,
      input,
      projectHistoryNewestFirst,
      guard.windowMs,
      false,
    );
    if (selection.selectedTarget) {
      return {
        action: 'switch',
        ruleId: rule.id,
        triggerKind: 'usage_threshold',
        selectedTarget: selection.selectedTarget,
        skippedCandidates: selection.skippedCandidates,
        reason: 'triggered:usage_threshold',
      };
    }
    return {
      action: 'hold',
      ruleId: rule.id,
      triggerKind: 'usage_threshold',
      selectedTarget: null,
      skippedCandidates: selection.skippedCandidates,
      reason: selection.allSkippedByPingPong
        ? 'ping_pong_cycle_blocked'
        : 'no_eligible_switch_candidate',
    };
  }

  // -------------------------------------------------------------------------
  // Priority 3: quota_reset_return (explicitly exempt from ping-pong guard)
  // -------------------------------------------------------------------------
  if (
    origin !== null &&
    origin.projectId === binding.projectId &&
    origin.worktreeId === binding.worktreeId &&
    !targetsMatch(binding, origin.original)
  ) {
    const returnRule =
      applicableRules.find((r) => r.id === origin.switchedByRuleId && r.autoReturnToOriginal) ??
      sourceMatchingRules.find((r) => r.triggerKind === 'quota_reset_return' && r.autoReturnToOriginal) ??
      null;

    if (returnRule) {
      const origPolicy = lookupProviderPolicy(providerPolicies, origin.original.provider);
      if (!origPolicy?.shouldStop) {
        const origProviderNorm = normalizeSwitchProviderId(origin.original.provider);
        const origAccountNorm = normalizeAccountForCompare(origin.original.accountFingerprint);
        const origMatches = usageWithFreshness.filter((item) => {
          if (normalizeSwitchProviderId(item.snapshot.provider) !== origProviderNorm) return false;
          if (
            origAccountNorm !== null &&
            normalizeAccountForCompare(item.snapshot.accountFingerprint) !== origAccountNorm
          ) {
            return false;
          }
          return item.snapshot.status === 'ok' && item.freshness.state === 'fresh';
        });
        const freshestOrig = pickFreshestSnapshot(origMatches);
        if (freshestOrig) {
          const check = evaluateSnapshotWindows(freshestOrig);
          if (check.ok && check.maxUsedPercent <= returnRule.returnMaxUsedPercent) {
            if (!input.safeBoundaryReached) {
              return {
                action: 'hold',
                ruleId: returnRule.id,
                triggerKind: 'quota_reset_return',
                selectedTarget: null,
                skippedCandidates: [],
                reason: 'awaiting_safe_boundary',
              };
            }
            const guard = checkAntiOscillationGuards(returnRule, projectHistoryNewestFirst, now);
            if (guard.blocked) {
              return {
                action: 'hold',
                ruleId: returnRule.id,
                triggerKind: 'quota_reset_return',
                selectedTarget: null,
                skippedCandidates: [],
                reason: guard.reason,
              };
            }
            const returnTarget: SwitchTargetProfile = {
              harness: origin.original.harness,
              provider: origin.original.provider,
              accountFingerprint: origin.original.accountFingerprint || null,
              model: origin.original.model,
              effort: origin.original.effort,
              minAvailableHeadroomPercent: Math.max(0, 100 - returnRule.returnMaxUsedPercent),
              allowPayAsYouGo: false,
            };
            const returnValidation = validateSwitchTargetProfile(
              returnTarget,
              input.availableModelsByHarness,
              input.claudeRoutedToZai,
            );
            if (!returnValidation.ok) {
              return {
                action: 'hold',
                ruleId: returnRule.id,
                triggerKind: 'quota_reset_return',
                selectedTarget: null,
                skippedCandidates: [
                  {
                    target: returnTarget,
                    reason: returnValidation.reason ?? 'invalid_return_target',
                  },
                ],
                reason: returnValidation.reason ?? 'invalid_return_target',
              };
            }
            return {
              action: 'return_to_original',
              ruleId: returnRule.id,
              triggerKind: 'quota_reset_return',
              selectedTarget: returnTarget,
              skippedCandidates: [],
              reason: 'quota_reset_return_eligible',
            };
          }
        }
      }
    }
  }

  return {
    action: 'noop',
    ruleId: null,
    triggerKind: null,
    selectedTarget: null,
    skippedCandidates: [],
    reason: 'no_switch_trigger_matched',
  };
}
