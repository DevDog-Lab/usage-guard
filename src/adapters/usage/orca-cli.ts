import type {
  QuotaWindowReading,
  ResetCreditsInfo,
  UsageReadingStatus,
  UsageSnapshot,
} from '../../core/types.ts';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

const ORCA_PROVIDER_MAP: ReadonlyArray<{
  readonly rateLimitKey: string;
  readonly providerId: string;
  readonly estimatedOnly?: boolean;
}> = [
  { rateLimitKey: 'codex', providerId: 'codex' },
  { rateLimitKey: 'zcode', providerId: 'zai-glm' },
  { rateLimitKey: 'claude', providerId: 'anthropic' },
  { rateLimitKey: 'opencodeGo', providerId: 'opencode-go' },
  { rateLimitKey: 'kimi', providerId: 'kimi' },
  { rateLimitKey: 'minimax', providerId: 'minimax' },
  { rateLimitKey: 'grok', providerId: 'grok' },
  { rateLimitKey: 'cursor', providerId: 'cursor' },
  { rateLimitKey: 'muse', providerId: 'muse', estimatedOnly: true },
];

const WINDOW_FIELDS: ReadonlyArray<{
  readonly field: string;
  readonly kind: QuotaWindowReading['windowKind'];
  readonly suffix: string;
}> = [
  { field: 'session', kind: 'session', suffix: 'session' },
  { field: 'daily', kind: 'daily', suffix: 'daily' },
  { field: 'weekly', kind: 'weekly', suffix: 'weekly' },
  { field: 'monthly', kind: 'monthly', suffix: 'monthly' },
];

function mapStatus(raw: unknown): UsageReadingStatus {
  if (raw === 'ok') return 'ok';
  if (raw === 'unavailable' || raw === 'idle' || raw === 'fetching') return 'unavailable';
  return 'error';
}

function extractAccountFingerprint(entry: Record<string, unknown>): string {
  const meta = isRecord(entry['usageMetadata']) ? entry['usageMetadata'] : null;
  const readingAcc = meta && isRecord(meta['readingAccount']) ? meta['readingAccount'] : null;
  const accountId = readingAcc && typeof readingAcc['accountId'] === 'string' && readingAcc['accountId'].trim()
    ? readingAcc['accountId'].trim()
    : null;
  return accountId ?? 'default';
}

function parseWindow(
  providerId: string,
  accountFp: string,
  suffix: string,
  kind: QuotaWindowReading['windowKind'],
  raw: unknown,
  estimatedOnly: boolean,
): QuotaWindowReading | null {
  if (!isRecord(raw)) return null;
  const used = asFiniteNumber(raw['usedPercent']);
  const validPercent = used !== null && used >= 0 && used <= 100 ? used : null;
  const windowMinutes = asFiniteNumber(raw['windowMinutes']);
  const resetsAt = asFiniteNumber(raw['resetsAt']);

  const normalizedResetsAt = resetsAt !== null && resetsAt > 0 ? resetsAt : null;
  const isZaiUnusedReset =
    providerId === 'zai-glm' &&
    kind === 'session' &&
    validPercent === 0 &&
    normalizedResetsAt === null &&
    (raw['resetsAt'] === null || raw['resetsAt'] === undefined);

  return {
    quotaKey: `${providerId}:${accountFp}:${suffix}`,
    windowKind: kind,
    windowMinutes,
    usedPercent: validPercent,
    resetsAt: normalizedResetsAt,
    ...(isZaiUnusedReset ? { unusedWindowSentinel: true } : {}),
    estimatedOnly,
  };
}

/**
 * Strictly parses the JSON output of `orca account list --json` into normalized UsageSnapshots.
 * Never throws on malformed input; malformed providers are omitted or flagged as `error`.
 * Strictly separates `readAt` (call time) from `sourceUpdatedAt` (entry.updatedAt).
 */
export function parseOrcaAccountListPayload(
  payload: unknown,
  readAt: number = Date.now(),
): readonly UsageSnapshot[] {
  if (!isRecord(payload)) return [];

  // Supports both top-level `{ result: { rateLimits } }` and unwrapped `{ rateLimits }`
  const container = isRecord(payload['result']) ? payload['result'] : payload;
  const rateLimits = isRecord(container['rateLimits']) ? container['rateLimits'] : null;
  if (!rateLimits) return [];

  const snapshots: UsageSnapshot[] = [];

  for (const spec of ORCA_PROVIDER_MAP) {
    const entry = rateLimits[spec.rateLimitKey];
    if (!isRecord(entry)) continue;

    const status = mapStatus(entry['status']);
    const updatedAt = asFiniteNumber(entry['updatedAt']);
    const sourceUpdatedAt = updatedAt !== null && updatedAt > 0 ? updatedAt : null;
    const accountFp = extractAccountFingerprint(entry);
    const windows: QuotaWindowReading[] = [];

    for (const wf of WINDOW_FIELDS) {
      const parsed = parseWindow(
        spec.providerId,
        accountFp,
        wf.suffix,
        wf.kind,
        entry[wf.field],
        spec.estimatedOnly === true,
      );
      if (parsed) windows.push(parsed);
    }

    const errorKind =
      typeof entry['failureKind'] === 'string'
        ? entry['failureKind']
        : typeof entry['error'] === 'string'
          ? 'provider_error'
          : undefined;

    const rawCredits = isRecord(entry['rateLimitResetCredits'])
      ? entry['rateLimitResetCredits']
      : null;
    const availCredits = rawCredits ? asFiniteNumber(rawCredits['availableCount']) : null;
    const nextCreditExp = rawCredits ? asFiniteNumber(rawCredits['nextExpiresAt']) : null;
    const resetCredits: ResetCreditsInfo | undefined =
      availCredits !== null && availCredits >= 0
        ? {
            availableCount: Math.floor(availCredits),
            nextExpiresAt: nextCreditExp !== null && nextCreditExp > 0 ? nextCreditExp : null,
          }
        : undefined;

    snapshots.push({
      provider: spec.providerId,
      source: 'orca-cli',
      status,
      readAt,
      sourceUpdatedAt,
      serverTimestampAvailable: true,
      resetDetectionCapability: spec.estimatedOnly
        ? 'none'
        : spec.providerId === 'zai-glm'
          ? 'reset_timestamp_or_unused_null'
          : 'reset_timestamp_advance',
      accountFingerprint: accountFp,
      windows,
      ...(resetCredits ? { resetCredits } : {}),
      ...(errorKind ? { errorCode: errorKind } : {}),
    });
  }

  return snapshots;
}
