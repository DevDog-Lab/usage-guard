/**
 * Direct provider usage adapters for background / overnight freshness.
 *
 * When Orca's desktop window is unfocused, minimized, or hidden, Orca's internal
 * `RateLimitServicePolling.shouldBackgroundPoll()` pauses background refreshes.
 * These adapters fall back to official read-only provider usage endpoints using
 * existing local CLI credentials (~/.codex/auth.json and ~/.claude/settings.json)
 * without consuming inference tokens and without ever logging or persisting secrets.
 */

import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { QuotaWindowReading, UsageSnapshot } from '../../core/types.js';

const DEFAULT_FETCH_TIMEOUT_MS = 8_000;
const CODEX_USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage';
const ZAI_USAGE_URL = 'https://api.z.ai/api/monitor/usage/quota/limit';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function clampPercent(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  if (value < 0) return 0;
  if (value > 100) return 100;
  return value;
}

/**
 * Parses `GET https://chatgpt.com/backend-api/wham/usage` response into a UsageSnapshot.
 */
export function parseCodexDirectUsage(
  raw: unknown,
  readAt: number,
  accountFingerprint = 'default',
): UsageSnapshot | null {
  if (!isRecord(raw) || !isRecord(raw['rate_limit'])) {
    return null;
  }
  const rl = raw['rate_limit'];
  const windows: QuotaWindowReading[] = [];

  const parseWindow = (
    w: unknown,
    kind: 'session' | 'weekly',
    defaultMinutes: number,
  ): QuotaWindowReading | null => {
    if (!isRecord(w)) return null;
    const usedPercent = clampPercent(w['used_percent']);
    const windowSeconds =
      typeof w['limit_window_seconds'] === 'number' && Number.isFinite(w['limit_window_seconds'])
        ? w['limit_window_seconds']
        : null;
    const resetAtSec =
      typeof w['reset_at'] === 'number' && Number.isFinite(w['reset_at']) && w['reset_at'] > 0
        ? w['reset_at']
        : null;
    return {
      quotaKey: `codex:${accountFingerprint}:${kind}`,
      windowKind: kind,
      windowMinutes: windowSeconds !== null ? Math.round(windowSeconds / 60) : defaultMinutes,
      usedPercent,
      resetsAt: resetAtSec !== null ? Math.round(resetAtSec * 1000) : null,
      estimatedOnly: false,
    };
  };

  const primary = parseWindow(rl['primary_window'], 'session', 300);
  if (primary) windows.push(primary);
  const secondary = parseWindow(rl['secondary_window'], 'weekly', 10080);
  if (secondary) windows.push(secondary);

  if (windows.length === 0) return null;

  return {
    provider: 'codex',
    source: 'codex-direct-api',
    status: 'ok',
    readAt,
    sourceUpdatedAt: readAt,
    serverTimestampAvailable: true,
    resetDetectionCapability: 'reset_timestamp_or_unused_null',
    accountFingerprint,
    windows,
  };
}

/**
 * Parses `GET https://api.z.ai/api/monitor/usage/quota/limit` response into a UsageSnapshot.
 */
export function parseZaiDirectUsage(
  raw: unknown,
  readAt: number,
  accountFingerprint = 'default',
): UsageSnapshot | null {
  if (!isRecord(raw) || !isRecord(raw['data']) || !Array.isArray(raw['data']['limits'])) {
    return null;
  }
  const limits = raw['data']['limits'];
  const windows: QuotaWindowReading[] = [];

  for (const item of limits) {
    if (!isRecord(item)) continue;
    const type = typeof item['type'] === 'string' ? item['type'] : '';
    const nextResetTime =
      typeof item['nextResetTime'] === 'number' &&
      Number.isFinite(item['nextResetTime']) &&
      item['nextResetTime'] > 0
        ? item['nextResetTime']
        : null;

    if (type === 'TOKENS_LIMIT') {
      const pct = clampPercent(item['percentage']);
      const hours = typeof item['number'] === 'number' && item['number'] > 0 ? item['number'] : 5;
      const isUnusedResetWindow = pct === 0 && nextResetTime === null;
      windows.push({
        quotaKey: `zai-glm:${accountFingerprint}:session`,
        windowKind: 'session',
        windowMinutes: hours * 60,
        usedPercent: pct,
        resetsAt: nextResetTime,
        ...(isUnusedResetWindow ? { unusedWindowSentinel: true } : {}),
        estimatedOnly: false,
      });
    } else if (type === 'TIME_LIMIT') {
      let pct = clampPercent(item['percentage']);
      const usage = typeof item['usage'] === 'number' && item['usage'] > 0 ? item['usage'] : null;
      const cur = typeof item['currentValue'] === 'number' ? item['currentValue'] : null;
      if (usage !== null && cur !== null) {
        pct = clampPercent((cur / usage) * 100);
      }
      windows.push({
        quotaKey: `zai-glm:${accountFingerprint}:monthly`,
        windowKind: 'monthly',
        windowMinutes: 43_200,
        usedPercent: pct,
        resetsAt: nextResetTime,
        estimatedOnly: false,
      });
    }
  }

  if (windows.length === 0) return null;

  return {
    provider: 'zai-glm',
    source: 'zai-direct-api',
    status: 'ok',
    readAt,
    sourceUpdatedAt: readAt,
    serverTimestampAvailable: true,
    resetDetectionCapability: 'reset_timestamp_or_unused_null',
    accountFingerprint,
    windows,
  };
}

/**
 * Reads local `~/.codex/auth.json` and fetches live Codex usage directly.
 * Never logs, returns, or persists tokens.
 */
export async function fetchCodexDirectUsage(options?: {
  readonly authPath?: string;
  readonly now?: number;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}): Promise<UsageSnapshot | null> {
  const now = options?.now ?? Date.now();
  const authPath = options?.authPath ?? join(homedir(), '.codex', 'auth.json');
  const fetchFn = options?.fetchImpl ?? fetch;

  try {
    const raw = await readFile(authPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || !isRecord(parsed['tokens'])) return null;
    const accessToken =
      typeof parsed['tokens']['access_token'] === 'string' ? parsed['tokens']['access_token'] : null;
    if (!accessToken) return null;
    const accountId =
      typeof parsed['tokens']['account_id'] === 'string' ? parsed['tokens']['account_id'] : null;

    const headers: Record<string, string> = {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
      'User-Agent': 'usage-guard/0.1',
    };
    if (accountId) {
      headers['ChatGPT-Account-Id'] = accountId;
    }

    const res = await fetchFn(CODEX_USAGE_URL, {
      headers,
      signal: AbortSignal.timeout(options?.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const json: unknown = await res.json();
    return parseCodexDirectUsage(json, now);
  } catch {
    return null;
  }
}

function isZaiBaseUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return (
      host === 'api.z.ai' ||
      host.endsWith('.z.ai') ||
      host === 'open.bigmodel.cn' ||
      host.endsWith('.bigmodel.cn')
    );
  } catch {
    return false;
  }
}

/**
 * Checks whether local `~/.claude/settings.json` routes Claude Code aliases (`opus`/`sonnet`/`haiku`)
 * to Z.ai GLM via `env.ANTHROPIC_BASE_URL`. Never logs or returns secret tokens.
 */
export async function isClaudeSettingsRoutedToZai(
  settingsPath = join(homedir(), '.claude', 'settings.json'),
): Promise<boolean> {
  try {
    const raw = await readFile(settingsPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || !isRecord(parsed['env'])) return false;
    const baseUrl =
      typeof parsed['env']['ANTHROPIC_BASE_URL'] === 'string'
        ? parsed['env']['ANTHROPIC_BASE_URL']
        : '';
    return isZaiBaseUrl(baseUrl);
  } catch {
    return false;
  }
}

/**
 * Reads local `~/.claude/settings.json` (when configured for Z.ai GLM) and fetches
 * live Z.ai GLM usage directly. Never logs, returns, or persists tokens.
 */
export async function fetchZaiDirectUsage(options?: {
  readonly settingsPath?: string;
  readonly now?: number;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}): Promise<UsageSnapshot | null> {
  const now = options?.now ?? Date.now();
  const settingsPath = options?.settingsPath ?? join(homedir(), '.claude', 'settings.json');
  const fetchFn = options?.fetchImpl ?? fetch;

  try {
    const raw = await readFile(settingsPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || !isRecord(parsed['env'])) return null;
    const env = parsed['env'];
    const baseUrl = typeof env['ANTHROPIC_BASE_URL'] === 'string' ? env['ANTHROPIC_BASE_URL'] : '';
    if (!isZaiBaseUrl(baseUrl)) return null;
    const token =
      typeof env['ANTHROPIC_AUTH_TOKEN'] === 'string'
        ? env['ANTHROPIC_AUTH_TOKEN']
        : typeof env['ANTHROPIC_API_KEY'] === 'string'
          ? env['ANTHROPIC_API_KEY']
          : null;
    if (!token) return null;

    const res = await fetchFn(ZAI_USAGE_URL, {
      headers: {
        Authorization: token,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(options?.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const json: unknown = await res.json();
    return parseZaiDirectUsage(json, now);
  } catch {
    return null;
  }
}
