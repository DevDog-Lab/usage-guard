import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface LegacyConflictCheckResult {
  readonly active: boolean;
  /** True when the legacy skill is active in full stop+resume mode (not --resume-only). */
  readonly legacyStopActive: boolean;
  /** True when the legacy skill is active in either full mode or --resume-only mode. */
  readonly legacyResumeActive: boolean;
  readonly launchAgentLoaded: boolean;
  readonly heartbeatAt: number | null;
  readonly ageMs: number | null;
  readonly pendingLegacyHolds: readonly string[];
  readonly reason: string;
}

export const DEFAULT_LEGACY_HOST_STATE_PATH = join(
  homedir(),
  'Library/Application Support/devdoglab/usage-guard/_host/state.json',
);

export const DEFAULT_LEGACY_PLIST_PATH = join(
  homedir(),
  'Library/LaunchAgents/com.devdoglab.usage-guard.host.plist',
);

export const DEFAULT_LEGACY_LAUNCHAGENT_LABEL = 'com.devdoglab.usage-guard.host';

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

async function defaultCheckLaunchAgentLoaded(label: string): Promise<boolean | null> {
  if (process.platform !== 'darwin' || typeof process.getuid !== 'function') {
    return false;
  }
  try {
    await execFileAsync('/bin/launchctl', ['print', `gui/${process.getuid()}/${label}`], {
      timeout: 3_000,
    });
    return true;
  } catch (err) {
    const e = err as { code?: number | string; stderr?: string };
    const stderr = typeof e.stderr === 'string' ? e.stderr : '';
    // launchctl exits 113 (or prints "Could not find service") when the LaunchAgent is not loaded.
    // Any other failure (timeout, permission, unknown exit code) fails closed as uncertain (null).
    if (e.code === 113 || stderr.includes('Could not find service')) {
      return false;
    }
    return null;
  }
}

/**
 * Strictly READ-ONLY multi-signal check for an active legacy `com.devdoglab.usage-guard.host`
 * LaunchAgent. Never modifies, stops, or deletes any legacy file or LaunchAgent.
 *
 * Fail-safe signals checked:
 * 1. `_host/state.json` heartbeat freshness (< 150s)
 * 2. Active `launchctl print gui/<uid>/com.devdoglab.usage-guard.host` registration
 * 3. Non-empty `account_holds` recorded in `_host/state.json`
 */
export async function checkLegacySkillConflict(options?: {
  readonly statePath?: string;
  readonly plistPath?: string;
  readonly now?: number;
  readonly ttlMs?: number;
  readonly checkLaunchAgent?: boolean;
  readonly launchAgentProbe?: () => Promise<boolean | null>;
}): Promise<LegacyConflictCheckResult> {
  const statePath = options?.statePath ?? DEFAULT_LEGACY_HOST_STATE_PATH;
  const plistPath = options?.plistPath ?? DEFAULT_LEGACY_PLIST_PATH;
  const now = options?.now ?? Date.now();
  const ttlMs = options?.ttlMs ?? DEFAULT_LEGACY_HEARTBEAT_TTL_MS;
  const shouldProbeLaunchd = options?.checkLaunchAgent ?? options?.statePath === undefined;

  let isResumeOnlyMode = false;
  const shouldReadPlist = options?.plistPath !== undefined || options?.statePath === undefined;
  if (shouldReadPlist) {
    try {
      const plistRaw = await readFile(plistPath, 'utf8');
      if (plistRaw.includes('--resume-only')) {
        isResumeOnlyMode = true;
      }
    } catch {
      // Missing or unreadable plist -> conservatively assume full mode if active
    }
  }

  let launchAgentLoaded = false;
  let launchAgentUncertain = false;
  if (shouldProbeLaunchd) {
    const probe = options?.launchAgentProbe
      ? await options.launchAgentProbe()
      : await defaultCheckLaunchAgentLoaded(DEFAULT_LEGACY_LAUNCHAGENT_LABEL);
    if (probe === true) launchAgentLoaded = true;
    else if (probe === null) launchAgentUncertain = true;
  }

  let heartbeatAt: number | null = null;
  let ageMs: number | null = null;
  let pendingLegacyHolds: string[] = [];
  let stateReadError = false;

  try {
    const raw = await readFile(statePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      heartbeatAt = parseLegacyLocalTimestamp(obj['heartbeat']);
      if (heartbeatAt !== null) {
        ageMs = Math.max(0, now - heartbeatAt);
      }
      const holds = obj['account_holds'];
      if (holds !== null && typeof holds === 'object' && !Array.isArray(holds)) {
        pendingLegacyHolds = Object.keys(holds as Record<string, unknown>);
      }
    } else {
      stateReadError = true;
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      stateReadError = true;
    }
  }

  const heartbeatFresh = ageMs !== null && ageMs < ttlMs;
  const makeActive = (reason: string, loaded: boolean): LegacyConflictCheckResult => ({
    active: true,
    legacyStopActive: !isResumeOnlyMode,
    legacyResumeActive: true,
    launchAgentLoaded: loaded,
    heartbeatAt,
    ageMs,
    pendingLegacyHolds,
    reason: isResumeOnlyMode ? `${reason}:resume_only` : reason,
  });

  if (heartbeatFresh) {
    return makeActive('legacy_host_heartbeat_active', launchAgentLoaded);
  }

  if (launchAgentLoaded) {
    return makeActive('legacy_launchagent_loaded', true);
  }

  if (pendingLegacyHolds.length > 0) {
    return makeActive('legacy_pending_account_holds', launchAgentLoaded);
  }

  if (launchAgentUncertain || stateReadError) {
    return makeActive('legacy_state_uncertain_fail_safe', launchAgentLoaded);
  }

  return {
    active: false,
    legacyStopActive: false,
    legacyResumeActive: false,
    launchAgentLoaded: false,
    heartbeatAt,
    ageMs,
    pendingLegacyHolds: [],
    reason: heartbeatAt === null ? 'legacy_state_not_found' : 'legacy_heartbeat_expired',
  };
}
