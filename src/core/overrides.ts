import type { StopReasonKind, TemporaryOverride } from './types.ts';

export function isOverrideActive(override: TemporaryOverride, now: number): boolean {
  return now >= override.createdAt && now < override.expiresAt;
}

export function overrideMatchesTarget(
  override: TemporaryOverride,
  target: { readonly sessionKey?: string; readonly provider?: string },
): boolean {
  if (override.targetScope === 'all') return true;
  if (override.targetScope === 'provider') {
    return target.provider !== undefined && override.targetId === target.provider;
  }
  if (override.targetScope === 'session') {
    return target.sessionKey !== undefined && override.targetId === target.sessionKey;
  }
  return false;
}

export function isReasonWaived(
  reasonKind: StopReasonKind,
  overrides: readonly TemporaryOverride[],
  target: { readonly sessionKey?: string; readonly provider?: string },
  now: number,
): boolean {
  if (reasonKind === 'manual_pause') {
    // Manual pauses are explicitly controlled by the user, not silently waived by generic overrides.
    return false;
  }
  return overrides.some(
    (ov) =>
      isOverrideActive(ov, now) &&
      overrideMatchesTarget(ov, target) &&
      ov.waives.includes(reasonKind),
  );
}

export function pruneExpiredOverrides(
  overrides: readonly TemporaryOverride[],
  now: number,
): readonly TemporaryOverride[] {
  return overrides.filter((ov) => now < ov.expiresAt);
}
