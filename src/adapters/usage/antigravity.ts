import { createHash } from 'node:crypto';
import type { QuotaWindowReading, UsageSnapshot } from '../../core/types.ts';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function parseIsoTimestamp(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  if (!/(?:Z|[+-]\d\d:\d\d)$/.test(value)) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export interface SanitizedAntigravityBucket {
  readonly id: string;
  readonly remainingFraction: number | null;
  readonly remainingAmountUnknownUnit: boolean;
  readonly resetAt: number | null;
  readonly disabled: boolean;
  readonly invalid: boolean;
}

export interface SanitizedAntigravitySnapshot {
  readonly receivedAt: number;
  readonly accountFingerprint: string | null;
  readonly state: 'ok' | 'unauthenticated' | 'invalid' | 'empty';
  readonly buckets: readonly SanitizedAntigravityBucket[];
}

/**
 * Extracts and redacts a raw official Antigravity CLI Status Line JSON payload.
 * Strips `email` (replacing with one-way SHA-256 prefix only) and `transcript_path`.
 */
export function sanitizeAntigravityStatusLinePayload(
  input: unknown,
  receivedAt: number = Date.now(),
): SanitizedAntigravitySnapshot {
  if (!isRecord(input)) {
    return { receivedAt, accountFingerprint: null, state: 'invalid', buckets: [] };
  }

  const rawEmail = input['email'];
  if (input['agent_state'] === 'authenticating' || rawEmail === null || rawEmail === '') {
    return { receivedAt, accountFingerprint: null, state: 'unauthenticated', buckets: [] };
  }

  const accountFingerprint =
    typeof rawEmail === 'string' && rawEmail.trim()
      ? `agy:${createHash('sha256').update(rawEmail.trim().toLowerCase()).digest('hex').slice(0, 16)}`
      : null;

  const quota = input['quota'];
  if (!isRecord(quota)) {
    return { receivedAt, accountFingerprint, state: 'invalid', buckets: [] };
  }

  const entries = Object.entries(quota);
  if (entries.length === 0) {
    return { receivedAt, accountFingerprint, state: 'empty', buckets: [] };
  }

  const buckets: SanitizedAntigravityBucket[] = entries.map(([id, rawBucket]) => {
    if (!isRecord(rawBucket)) {
      return {
        id,
        remainingFraction: null,
        remainingAmountUnknownUnit: false,
        resetAt: null,
        disabled: false,
        invalid: true,
      };
    }

    const rawFraction = rawBucket['remaining_fraction'];
    const rawAmount = rawBucket['remaining_amount'];
    const validFraction = isNonNegativeFinite(rawFraction) && rawFraction <= 1 ? rawFraction : null;
    const validAmount = isNonNegativeFinite(rawAmount) ? rawAmount : null;
    const invalid =
      (rawFraction != null && validFraction === null) ||
      (rawAmount != null && validAmount === null);

    const absoluteReset = parseIsoTimestamp(rawBucket['reset_time']);
    const rawResetIn = rawBucket['reset_in_seconds'];
    const relativeReset =
      isNonNegativeFinite(rawResetIn) && rawResetIn > 0
        ? receivedAt + rawResetIn * 1000
        : null;

    const resetAt =
      absoluteReset !== null
        ? absoluteReset
        : relativeReset !== null && relativeReset <= 8.64e15
          ? relativeReset
          : null;

    return {
      id,
      remainingFraction: validFraction,
      remainingAmountUnknownUnit: validFraction === null && validAmount !== null,
      resetAt,
      disabled: rawBucket['disabled'] === true,
      invalid,
    };
  });

  return {
    receivedAt,
    accountFingerprint,
    state: 'ok',
    buckets,
  };
}

function classifyBucket(id: string): {
  readonly windowKind: QuotaWindowReading['windowKind'];
  readonly windowMinutes: number | null;
} {
  if (id.endsWith('-5h')) return { windowKind: 'session', windowMinutes: 300 };
  if (id.endsWith('-weekly')) return { windowKind: 'weekly', windowMinutes: 10080 };
  if (id.endsWith('-daily')) return { windowKind: 'daily', windowMinutes: 1440 };
  if (id.endsWith('-monthly')) return { windowKind: 'monthly', windowMinutes: 43200 };
  return { windowKind: 'other', windowMinutes: null };
}

/**
 * Converts a sanitized Antigravity snapshot into a normalized UsageSnapshot.
 * Explicitly sets `serverTimestampAvailable: false` because Antigravity's Status Line
 * does not report a server-side fetch timestamp.
 */
export function normalizeAntigravitySnapshot(
  sanitized: SanitizedAntigravitySnapshot,
  readAt: number = Date.now(),
): UsageSnapshot {
  if (sanitized.state !== 'ok') {
    return {
      provider: 'antigravity',
      source: 'antigravity-standalone',
      status: sanitized.state === 'unauthenticated' ? 'unavailable' : 'error',
      readAt,
      sourceUpdatedAt: null,
      serverTimestampAvailable: false,
      accountFingerprint: sanitized.accountFingerprint,
      windows: [],
      errorCode: `antigravity_${sanitized.state}`,
    };
  }

  const windows: QuotaWindowReading[] = [];

  for (const bucket of sanitized.buckets) {
    if (bucket.disabled) continue;
    const { windowKind, windowMinutes } = classifyBucket(bucket.id);
    const usedPercent =
      !bucket.invalid && bucket.remainingFraction !== null
        ? bucket.remainingFraction === 1
          ? 0
          : Math.max(0.01, Math.round((1 - bucket.remainingFraction) * 1000) / 10)
        : null;

    // Codex #11: Use consistent `antigravity:default:<bucketId>` quotaKey across CLI & passive fallback
    // while keeping `accountFingerprint` on the snapshot for same-account verification.
    windows.push({
      quotaKey: `antigravity:default:${bucket.id}`,
      windowKind,
      windowMinutes,
      usedPercent,
      resetsAt: bucket.resetAt,
      estimatedOnly: false,
    });
  }

  return {
    provider: 'antigravity',
    source: 'antigravity-standalone',
    status: 'ok',
    readAt,
    sourceUpdatedAt: sanitized.receivedAt,
    serverTimestampAvailable: false,
    resetDetectionCapability: 'reset_timestamp_or_unused_null',
    // Keep accountFingerprint aligned with `agy usage --json` ('default') so fallback transitions stay consistent
    accountFingerprint: 'default',
    windows,
  };
}

/**
 * Parses the official `agy usage --json` CLI output (`command.data.groups[].buckets[]`).
 * Live-verified on macOS to consume 0 tokens (`num_turns: 0`, `total_tokens: 0`) and
 * works even while Antigravity is paused or idle.
 *
 * Normalizes epoch-zero reset_time (`1970-01-01T00:00:00Z`) to `resetsAt: null`.
 */
export function parseAgyUsageJsonPayload(
  payload: unknown,
  readAt: number = Date.now(),
): UsageSnapshot {
  if (!isRecord(payload) || payload['status'] !== 'SUCCESS') {
    return {
      provider: 'antigravity',
      source: 'agy-usage-cli',
      status: 'error',
      readAt,
      sourceUpdatedAt: null,
      serverTimestampAvailable: true,
      accountFingerprint: null,
      windows: [],
      errorCode: 'agy_usage_cli_failed',
    };
  }

  const command = isRecord(payload['command']) ? payload['command'] : null;
  const data = command && isRecord(command['data']) ? command['data'] : null;
  const groups = data && Array.isArray(data['groups']) ? data['groups'] : null;
  if (!groups) {
    return {
      provider: 'antigravity',
      source: 'agy-usage-cli',
      status: 'error',
      readAt,
      sourceUpdatedAt: null,
      serverTimestampAvailable: true,
      accountFingerprint: null,
      windows: [],
      errorCode: 'agy_usage_missing_groups',
    };
  }

  const windows: QuotaWindowReading[] = [];
  const seenIds = new Set<string>();
  for (const group of groups) {
    if (!isRecord(group) || !Array.isArray(group['buckets'])) continue;
    for (const bucket of group['buckets']) {
      if (!isRecord(bucket) || typeof bucket['id'] !== 'string') continue;
      const id = bucket['id'];
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      const rawFrac = bucket['remaining_fraction'];
      const validFrac = isNonNegativeFinite(rawFrac) && rawFrac <= 1 ? rawFrac : null;
      // Never round a nonzero usage down to 0% (prevents false latch release).
      const usedPercent =
        validFrac !== null
          ? validFrac === 1
            ? 0
            : Math.max(0.01, Math.round((1 - validFrac) * 1000) / 10)
          : null;

      // Epoch-zero (1970-01-01T00:00:00Z) is explicitly emitted by `agy usage --json` for unused 100% buckets;
      // distinguish this explicit sentinel from missing/unparseable reset_time!
      const rawResetTime = bucket['reset_time'];
      const isEpochZeroSentinel =
        rawResetTime === '1970-01-01T00:00:00Z' && validFrac === 1;
      const parsedReset = parseIsoTimestamp(rawResetTime);
      const resetsAt = parsedReset !== null && parsedReset > 86_400_000 ? parsedReset : null;

      const { windowKind, windowMinutes } = classifyBucket(id);
      windows.push({
        quotaKey: `antigravity:default:${id}`,
        windowKind,
        windowMinutes,
        usedPercent,
        resetsAt,
        ...(isEpochZeroSentinel ? { unusedWindowSentinel: true } : {}),
        estimatedOnly: false,
      });
    }
  }

  const hasAnyValidReading = windows.some((w) => w.usedPercent !== null);
  return {
    provider: 'antigravity',
    source: 'agy-usage-cli',
    status: hasAnyValidReading ? 'ok' : 'unavailable',
    readAt,
    sourceUpdatedAt: hasAnyValidReading ? readAt : null,
    serverTimestampAvailable: false,
    resetDetectionCapability: 'reset_timestamp_or_unused_null',
    accountFingerprint: 'default',
    windows,
  };
}

