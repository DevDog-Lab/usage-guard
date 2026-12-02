import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface LegacyConflictCheckResult {
  readonly active: boolean;
  readonly heartbeatAt: number | null;
  readonly ageMs: number | null;
  readonly reason: string;
}

export const DEFAULT_LEGACY_HOST_STATE_PATH = join(
  homedir(),
  'Library/Application Support/devdoglab/usage-guard/_host/state.json',
);

/** Matches usage_guard.py HOST_INTERVAL (30s) * 3 + 60s = 150s */
export const DEFAULT_LEGACY_HEARTBEAT_TTL_MS = 150_000;

/**
 * Parses `YYYY-MM-DD HH:MM:SS` local timestamps written by ~/.agents/skills/orca-usage-guard/usage_guard.py.
 */
export function parseLegacyLocalTimestamp(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const match = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const dt = new Date(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6]),
  );
  const ms = dt.getTime();
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Strictly READ-ONLY check for an active legacy `com.devdoglab.usage-guard.host` LaunchAgent.
 * Never modifies, stops, or deletes any legacy file or LaunchAgent.
 */
export async function checkLegacySkillConflict(options?: {
  readonly statePath?: string;
  readonly now?: number;
  readonly ttlMs?: number;
}): Promise<LegacyConflictCheckResult> {
  const statePath = options?.statePath ?? DEFAULT_LEGACY_HOST_STATE_PATH;
  const now = options?.now ?? Date.now();
  const ttlMs = options?.ttlMs ?? DEFAULT_LEGACY_HEARTBEAT_TTL_MS;

  let raw: string;
  try {
    raw = await readFile(statePath, 'utf8');
  } catch {
    return {
      active: false,
      heartbeatAt: null,
      ageMs: null,
      reason: 'legacy_state_not_found',
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      active: false,
      heartbeatAt: null,
      ageMs: null,
      reason: 'legacy_state_unreadable',
    };
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { active: false, heartbeatAt: null, ageMs: null, reason: 'legacy_state_invalid' };
  }

  const heartbeatAt = parseLegacyLocalTimestamp((parsed as Record<string, unknown>)['heartbeat']);
  if (heartbeatAt === null) {
    return { active: false, heartbeatAt: null, ageMs: null, reason: 'legacy_heartbeat_missing' };
  }

  const ageMs = Math.max(0, now - heartbeatAt);
  if (ageMs < ttlMs) {
    return {
      active: true,
      heartbeatAt,
      ageMs,
      reason: 'legacy_host_heartbeat_active',
    };
  }

  return {
    active: false,
    heartbeatAt,
    ageMs,
    reason: 'legacy_heartbeat_expired',
  };
}
