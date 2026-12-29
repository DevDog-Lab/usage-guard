/**
 * Remote Control Mode adapter for Usage Guard.
 *
 * Allows a client machine (e.g., MacBook Pro paired to a Mac mini Orca host) to
 * view and operate the remote host's running Usage Guard worker strictly through
 * Orca's official paired-environment CLI (`--environment <selector>`):
 * - Zero local agent control, zero local hook blocking, zero dual execution
 * - Zero pairing codes, tokens, or secrets persisted or logged
 * - Strictly validated selectors and explicit RPC allowlist (never shell-interpolated)
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { redactSensitiveText } from '../../core/audit.ts';

const execFileAsync = promisify(execFile);

export const DEFAULT_REMOTE_PLUGIN_KEY = 'local.usage-guard';
export const DEFAULT_REMOTE_POLL_INTERVAL_SECONDS = 30;
export const MIN_REMOTE_POLL_INTERVAL_SECONDS = 10;
export const MAX_REMOTE_POLL_INTERVAL_SECONDS = 300;
export const DEFAULT_REMOTE_RPC_TIMEOUT_MS = 25_000;

export interface DiscoveredRemoteEnvironment {
  readonly selector: string;
  readonly id: string;
  readonly name: string;
  readonly platform: string | null;
  readonly connected: boolean | null;
  readonly source: 'environment_list' | 'host_list';
}

export interface RemotePluginInspection {
  readonly ok: boolean;
  readonly pluginKey: string | null;
  readonly status: string | null;
  readonly isDev: boolean;
  readonly hasWorker: boolean;
  readonly needsReconsent: boolean;
  readonly errorCode:
    | 'none'
    | 'not_found'
    | 'not_dev_plugin'
    | 'not_running'
    | 'needs_reconsent'
    | 'unreachable'
    | 'invalid_response';
  readonly errorMessage: string | null;
}

export interface RemoteRpcResult<T = unknown> {
  readonly ok: boolean;
  readonly result?: T;
  readonly pluginKey?: string;
  readonly errorCode?: string;
  readonly errorMessage?: string;
}

export type RemoteCliRunner = (
  args: readonly string[],
  timeoutMs: number,
) => Promise<{ readonly stdout: string; readonly stderr: string }>;

/**
 * Explicitly allowlisted Panel <-> Worker RPC methods that Remote Control Mode may
 * forward to the paired Orca host's Usage Guard worker.
 * Local-only RPCs (`remote.*`, `worker.open`) are intentionally excluded here.
 */
export const FORWARDABLE_REMOTE_RPC_METHODS: ReadonlySet<string> = new Set([
  'dashboard.get',
  'refresh.now',
  'config.patch',
  'schedule.upsert',
  'schedule.delete',
  'quota.upsert',
  'quota.delete',
  'override.create',
  'override.revoke',
  'manual.togglePause',
  'audit.clear',
  'tracked.dismiss',
  'latch.reset',
  'worker.dismiss',
  'coordinator.stopNow',
  'standalone.stopNow',
  'standalone.dismiss',
  'run.bindAuthority',
  'run.unbindAuthority',
  'guard.forceRestartAndResume',
  'context.setConfig',
  'context.hideProject',
  'context.addProject',
  'context.runMigrationDryRun',
  'context.applyMigration',
  'context.rollbackMigration',
  'context.requestRotation',
  'context.confirmOldFence',
  'context.cancelRotation',
  'context.saveSwitchRule',
  'context.deleteSwitchRule',
  'context.requestSwitch',
]);

const PLUGIN_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;

export function validateRemoteEnvironmentSelector(
  raw: unknown,
): { readonly ok: true; readonly selector: string } | { readonly ok: false; readonly reason: string } {
  if (typeof raw !== 'string') {
    return { ok: false, reason: 'environment_selector_required' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, reason: 'environment_selector_required' };
  }
  if (trimmed.length > 128) {
    return { ok: false, reason: 'environment_selector_too_long' };
  }
  if (trimmed.startsWith('-')) {
    return { ok: false, reason: 'environment_selector_cannot_start_with_dash' };
  }
  if (/[\r\n\0]/.test(trimmed)) {
    return { ok: false, reason: 'environment_selector_invalid_characters' };
  }
  const lower = trimmed.toLowerCase();
  if (lower === 'local' || lower === 'this machine') {
    return { ok: false, reason: 'environment_cannot_target_local' };
  }
  if (lower.startsWith('orca://')) {
    return { ok: false, reason: 'pairing_code_not_allowed_use_saved_environment' };
  }
  return { ok: true, selector: trimmed };
}

export function validateRemotePluginKey(
  raw: unknown,
): { readonly ok: true; readonly pluginKey: string } | { readonly ok: false; readonly reason: string } {
  if (typeof raw !== 'string') {
    return { ok: false, reason: 'invalid_plugin_key' };
  }
  const trimmed = raw.trim();
  if (!trimmed || !PLUGIN_KEY_PATTERN.test(trimmed) || trimmed.includes('..')) {
    return { ok: false, reason: 'invalid_plugin_key' };
  }
  return { ok: true, pluginKey: trimmed };
}

export function clampRemotePollIntervalSeconds(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_REMOTE_POLL_INTERVAL_SECONDS;
  return Math.max(
    MIN_REMOTE_POLL_INTERVAL_SECONDS,
    Math.min(MAX_REMOTE_POLL_INTERVAL_SECONDS, Math.round(n)),
  );
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function asNonEmptyString(v: unknown): string | null {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : null;
}

function extractEnvironmentSelectorFromFlag(selectorStr: string | null): string | null {
  if (!selectorStr) return null;
  const match = /^--environment\s+(.+)$/i.exec(selectorStr.trim());
  if (!match?.[1]) return null;
  const unquoted = match[1].trim().replace(/^["'](.*)["']$/, '$1').trim();
  const check = validateRemoteEnvironmentSelector(unquoted);
  return check.ok ? check.selector : null;
}

/**
 * Defensively parses `orca environment list --json`.
 * Never reads or returns pairing codes / tokens.
 */
export function parsePairedEnvironmentsFromEnvironmentList(
  raw: unknown,
): readonly DiscoveredRemoteEnvironment[] {
  if (!isRecord(raw)) return [];
  const root = isRecord(raw['result']) ? raw['result'] : raw;
  const list = Array.isArray(root['environments'])
    ? root['environments']
    : Array.isArray(root['items'])
      ? root['items']
      : [];
  const out: DiscoveredRemoteEnvironment[] = [];
  const seen = new Set<string>();

  for (const item of list) {
    if (!isRecord(item)) continue;
    const id =
      asNonEmptyString(item['id']) ??
      asNonEmptyString(item['environmentId']) ??
      asNonEmptyString(item['runtimeId']);
    const name =
      asNonEmptyString(item['name']) ??
      asNonEmptyString(item['machineName']) ??
      asNonEmptyString(item['label']) ??
      id;
    const rawSelector =
      extractEnvironmentSelectorFromFlag(asNonEmptyString(item['selector'])) ??
      id ??
      name;
    if (!rawSelector) continue;
    const validated = validateRemoteEnvironmentSelector(rawSelector);
    if (!validated.ok) continue;
    const dedupKey = (id ?? validated.selector).toLowerCase();
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    const platform = asNonEmptyString(item['platform']) ?? asNonEmptyString(item['hostPlatform']);
    const connected =
      typeof item['connected'] === 'boolean'
        ? item['connected']
        : typeof item['online'] === 'boolean'
          ? item['online']
          : null;
    out.push({
      selector: validated.selector,
      id: id ?? validated.selector,
      name: name ?? validated.selector,
      platform,
      connected,
      source: 'environment_list',
    });
  }
  return out;
}

/**
 * Defensively parses paired Orca server rows from `orca host list --json`.
 * Strictly excludes `kind === 'local'` and `kind === 'ssh'` (SSH targets use `--host`, not `--environment`).
 */
export function parsePairedEnvironmentsFromHostList(
  raw: unknown,
): readonly DiscoveredRemoteEnvironment[] {
  if (!isRecord(raw)) return [];
  const root = isRecord(raw['result']) ? raw['result'] : raw;
  const hosts = Array.isArray(root['hosts']) ? root['hosts'] : [];
  const out: DiscoveredRemoteEnvironment[] = [];
  const seen = new Set<string>();

  for (const row of hosts) {
    if (!isRecord(row)) continue;
    const kind = (asNonEmptyString(row['kind']) ?? '').toLowerCase();
    if (kind === 'local' || kind === 'ssh') continue;

    const flagSelector = extractEnvironmentSelectorFromFlag(asNonEmptyString(row['selector']));
    const isPairedKind =
      kind === 'paired' ||
      kind === 'remote' ||
      kind === 'environment' ||
      kind === 'runtime' ||
      kind === 'server';
    if (!flagSelector && !isPairedKind) continue;

    const id = asNonEmptyString(row['id']) ?? flagSelector;
    const name =
      asNonEmptyString(row['machineName']) ??
      asNonEmptyString(row['name']) ??
      id;
    const selectorCandidate = flagSelector ?? id ?? name;
    if (!selectorCandidate) continue;
    const validated = validateRemoteEnvironmentSelector(selectorCandidate);
    if (!validated.ok) continue;

    const dedupKey = (id ?? validated.selector).toLowerCase();
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);

    out.push({
      selector: validated.selector,
      id: id ?? validated.selector,
      name: name ?? validated.selector,
      platform: asNonEmptyString(row['platform']),
      connected: typeof row['connected'] === 'boolean' ? row['connected'] : null,
      source: 'host_list',
    });
  }
  return out;
}

export function mergeDiscoveredEnvironments(
  fromEnvList: readonly DiscoveredRemoteEnvironment[],
  fromHostList: readonly DiscoveredRemoteEnvironment[],
): readonly DiscoveredRemoteEnvironment[] {
  const byKey = new Map<string, DiscoveredRemoteEnvironment>();
  for (const item of fromEnvList) {
    byKey.set(item.id.toLowerCase(), item);
  }
  for (const item of fromHostList) {
    const key = item.id.toLowerCase();
    const existing = byKey.get(key);
    if (!existing) {
      // Also check matching selector or name
      const bySel = Array.from(byKey.values()).find(
        (e) =>
          e.selector.toLowerCase() === item.selector.toLowerCase() ||
          e.name.toLowerCase() === item.name.toLowerCase(),
      );
      if (bySel) {
        byKey.set(bySel.id.toLowerCase(), {
          ...bySel,
          platform: bySel.platform ?? item.platform,
          connected: bySel.connected ?? item.connected,
        });
      } else {
        byKey.set(key, item);
      }
    } else {
      byKey.set(key, {
        ...existing,
        name: existing.name || item.name,
        platform: existing.platform ?? item.platform,
        connected: existing.connected ?? item.connected,
      });
    }
  }
  return Array.from(byKey.values()).sort((a, b) => a.name.localeCompare(b.name));
}

export function parseRemoteUsageGuardPlugin(
  raw: unknown,
  preferredPluginKey?: string | null,
): RemotePluginInspection {
  if (!isRecord(raw)) {
    return {
      ok: false,
      pluginKey: null,
      status: null,
      isDev: false,
      hasWorker: false,
      needsReconsent: false,
      errorCode: 'invalid_response',
      errorMessage: 'Unexpected plugin list response from remote Orca host.',
    };
  }
  if (raw['ok'] === false) {
    const errObj = isRecord(raw['error']) ? raw['error'] : null;
    const msg = asNonEmptyString(errObj?.['message']) ?? 'Remote host returned an error.';
    return {
      ok: false,
      pluginKey: null,
      status: null,
      isDev: false,
      hasWorker: false,
      needsReconsent: false,
      errorCode: 'unreachable',
      errorMessage: redactSensitiveText(msg),
    };
  }
  const result = isRecord(raw['result']) ? raw['result'] : raw;
  const plugins = Array.isArray(result['plugins']) ? result['plugins'] : null;
  if (!plugins) {
    return {
      ok: false,
      pluginKey: null,
      status: null,
      isDev: false,
      hasWorker: false,
      needsReconsent: false,
      errorCode: 'invalid_response',
      errorMessage: 'Remote plugin list did not include a plugins array.',
    };
  }

  const prefLower = preferredPluginKey?.trim().toLowerCase() || null;
  const matches = plugins.filter((p): p is Record<string, unknown> => {
    if (!isRecord(p)) return false;
    const pk = (asNonEmptyString(p['pluginKey']) ?? '').toLowerCase();
    const name = (asNonEmptyString(p['name']) ?? '').toLowerCase();
    if (prefLower && pk === prefLower) return true;
    return pk === 'local.usage-guard' || pk.endsWith('.usage-guard') || name === 'usage guard';
  });

  if (matches.length === 0) {
    return {
      ok: false,
      pluginKey: null,
      status: null,
      isDev: false,
      hasWorker: false,
      needsReconsent: false,
      errorCode: 'not_found',
      errorMessage: 'Usage Guard plugin was not found on the remote Orca host.',
    };
  }

  // Prefer dev plugin with running worker matching preferredPluginKey
  const picked =
    matches.find((p) => prefLower && (asNonEmptyString(p['pluginKey']) ?? '').toLowerCase() === prefLower) ??
    matches.find((p) => p['isDev'] === true && p['status'] === 'running') ??
    matches.find((p) => p['isDev'] === true) ??
    matches[0]!;

  const pluginKey = asNonEmptyString(picked['pluginKey']) ?? DEFAULT_REMOTE_PLUGIN_KEY;
  const status = asNonEmptyString(picked['status']);
  const isDev = picked['isDev'] === true;
  const hasWorker = picked['hasWorker'] !== false;
  const needsReconsent = picked['needsReconsent'] === true;

  if (needsReconsent) {
    return {
      ok: false,
      pluginKey,
      status,
      isDev,
      hasWorker,
      needsReconsent: true,
      errorCode: 'needs_reconsent',
      errorMessage: `Remote Usage Guard (${pluginKey}) needs approval on the remote host.`,
    };
  }
  if (!isDev) {
    return {
      ok: false,
      pluginKey,
      status,
      isDev: false,
      hasWorker,
      needsReconsent: false,
      errorCode: 'not_dev_plugin',
      errorMessage: `Remote Usage Guard (${pluginKey}) is not loaded as a development plugin; Orca plugin dev request requires dev-loaded Usage Guard on the host.`,
    };
  }
  if (status === 'disabled' || status === 'errored' || status === 'invalid') {
    return {
      ok: false,
      pluginKey,
      status,
      isDev,
      hasWorker,
      needsReconsent: false,
      errorCode: 'not_running',
      errorMessage: `Remote Usage Guard (${pluginKey}) status is "${status}".`,
    };
  }
  return {
    ok: true,
    pluginKey,
    status,
    isDev,
    hasWorker,
    needsReconsent: false,
    errorCode: 'none',
    errorMessage: null,
  };
}

export function buildRemotePluginRequestArgs(params: {
  readonly environment: string;
  readonly pluginKey: string;
  readonly method: string;
  readonly input?: unknown;
  readonly timeoutMs?: number;
}): readonly string[] {
  const envCheck = validateRemoteEnvironmentSelector(params.environment);
  if (!envCheck.ok) {
    throw new Error(`Invalid remote environment: ${envCheck.reason}`);
  }
  const keyCheck = validateRemotePluginKey(params.pluginKey);
  if (!keyCheck.ok) {
    throw new Error(`Invalid remote pluginKey: ${keyCheck.reason}`);
  }
  if (!FORWARDABLE_REMOTE_RPC_METHODS.has(params.method)) {
    throw new Error(`RPC method not allowlisted for remote forwarding: ${params.method}`);
  }
  const timeoutMs = Math.max(3_000, Math.min(120_000, Math.round(params.timeoutMs ?? DEFAULT_REMOTE_RPC_TIMEOUT_MS)));
  const args: string[] = [
    'plugin',
    'dev',
    'request',
    keyCheck.pluginKey,
    params.method,
    '--environment',
    envCheck.selector,
    '--panel',
    'usage-guard-remote',
    '--timeout-ms',
    String(timeoutMs),
    '--json',
  ];
  if (params.input !== undefined) {
    args.push('--data', JSON.stringify(params.input));
  }
  return args;
}

export function parseRemotePluginRequestResponse<T = unknown>(raw: unknown): RemoteRpcResult<T> {
  if (!isRecord(raw)) {
    return {
      ok: false,
      errorCode: 'invalid_response',
      errorMessage: 'Invalid JSON response from remote Usage Guard.',
    };
  }
  if (raw['ok'] === false) {
    const err = isRecord(raw['error']) ? raw['error'] : null;
    const data = isRecord(err?.['data']) ? err['data'] : null;
    const code =
      asNonEmptyString(data?.['requestCode']) ??
      asNonEmptyString(err?.['code']) ??
      'remote_request_failed';
    const message = asNonEmptyString(err?.['message']) ?? code;
    return {
      ok: false,
      errorCode: code,
      errorMessage: redactSensitiveText(message),
    };
  }
  const outer = isRecord(raw['result']) ? raw['result'] : null;
  if (!outer || !('result' in outer)) {
    return {
      ok: false,
      errorCode: 'invalid_response',
      errorMessage: 'Remote plugin request response did not contain result payload.',
    };
  }
  const pluginKey = asNonEmptyString(outer['pluginKey']) ?? undefined;
  return {
    ok: true,
    result: outer['result'] as T,
    ...(pluginKey ? { pluginKey } : {}),
  };
}

function tryParseJson(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    // Some CLIs print warnings before JSON; attempt to parse from first '{'
    const firstBrace = trimmed.indexOf('{');
    if (firstBrace > 0) {
      try {
        return JSON.parse(trimmed.slice(firstBrace));
      } catch {
        return null;
      }
    }
    return null;
  }
}

export class OrcaRemoteProxyClient {
  private readonly orcaBin: string;
  private readonly runner: RemoteCliRunner;
  private readonly resolvedPluginKeys = new Map<string, string>();

  constructor(options?: { readonly orcaBin?: string; readonly runner?: RemoteCliRunner }) {
    this.orcaBin = options?.orcaBin ?? '/Applications/Orca.app/Contents/Resources/bin/orca';
    this.runner =
      options?.runner ??
      (async (args, timeoutMs) => {
        const res = await execFileAsync(this.orcaBin, [...args], {
          timeout: timeoutMs,
          maxBuffer: 8 * 1024 * 1024,
        });
        return { stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') };
      });
  }

  private async runOrcaJson(
    args: readonly string[],
    timeoutMs: number,
  ): Promise<{ readonly ok: true; readonly json: unknown } | { readonly ok: false; readonly error: string }> {
    try {
      const { stdout, stderr } = await this.runner(args, timeoutMs);
      const parsed = tryParseJson(stdout) ?? tryParseJson(stderr);
      if (parsed !== null) {
        return { ok: true, json: parsed };
      }
      return {
        ok: false,
        error: redactSensitiveText(stderr.trim() || stdout.trim() || 'empty_cli_output'),
      };
    } catch (err) {
      const e = err as { stdout?: unknown; stderr?: unknown; message?: unknown };
      const parsed =
        (typeof e.stdout === 'string' ? tryParseJson(e.stdout) : null) ??
        (typeof e.stderr === 'string' ? tryParseJson(e.stderr) : null);
      if (parsed !== null) {
        return { ok: true, json: parsed };
      }
      const msg =
        (typeof e.stderr === 'string' && e.stderr.trim()) ||
        (typeof e.message === 'string' && e.message.trim()) ||
        'orca_cli_failed';
      return { ok: false, error: redactSensitiveText(msg) };
    }
  }

  clearCachedPluginKey(environment?: string): void {
    if (environment) {
      this.resolvedPluginKeys.delete(environment.trim().toLowerCase());
    } else {
      this.resolvedPluginKeys.clear();
    }
  }

  async discoverEnvironments(): Promise<readonly DiscoveredRemoteEnvironment[]> {
    const [envRes, hostRes] = await Promise.all([
      this.runOrcaJson(['environment', 'list', '--json'], 8_000),
      this.runOrcaJson(['host', 'list', '--json'], 8_000),
    ]);
    const fromEnv = envRes.ok ? parsePairedEnvironmentsFromEnvironmentList(envRes.json) : [];
    const fromHost = hostRes.ok ? parsePairedEnvironmentsFromHostList(hostRes.json) : [];
    return mergeDiscoveredEnvironments(fromEnv, fromHost);
  }

  async inspectRemotePlugin(
    environment: string,
    preferredPluginKey?: string | null,
  ): Promise<RemotePluginInspection> {
    const envCheck = validateRemoteEnvironmentSelector(environment);
    if (!envCheck.ok) {
      return {
        ok: false,
        pluginKey: null,
        status: null,
        isDev: false,
        hasWorker: false,
        needsReconsent: false,
        errorCode: 'unreachable',
        errorMessage: envCheck.reason,
      };
    }
    const res = await this.runOrcaJson(
      ['plugin', 'list', '--environment', envCheck.selector, '--json'],
      12_000,
    );
    if (!res.ok) {
      return {
        ok: false,
        pluginKey: null,
        status: null,
        isDev: false,
        hasWorker: false,
        needsReconsent: false,
        errorCode: 'unreachable',
        errorMessage: res.error,
      };
    }
    const parsed = parseRemoteUsageGuardPlugin(res.json, preferredPluginKey);
    if (parsed.ok && parsed.pluginKey) {
      this.resolvedPluginKeys.set(envCheck.selector.toLowerCase(), parsed.pluginKey);
    }
    return parsed;
  }

  async request<T = unknown>(params: {
    readonly environment: string;
    readonly preferredPluginKey?: string | null;
    readonly method: string;
    readonly input?: unknown;
    readonly timeoutMs?: number;
  }): Promise<RemoteRpcResult<T>> {
    const envCheck = validateRemoteEnvironmentSelector(params.environment);
    if (!envCheck.ok) {
      return {
        ok: false,
        errorCode: 'invalid_environment',
        errorMessage: envCheck.reason,
      };
    }
    if (!FORWARDABLE_REMOTE_RPC_METHODS.has(params.method)) {
      return {
        ok: false,
        errorCode: 'method_not_allowed',
        errorMessage: `Method "${params.method}" is not forwardable in Remote Control Mode.`,
      };
    }

    const cacheKey = envCheck.selector.toLowerCase();
    let pluginKey =
      (params.preferredPluginKey && validateRemotePluginKey(params.preferredPluginKey).ok
        ? params.preferredPluginKey.trim()
        : null) ??
      this.resolvedPluginKeys.get(cacheKey) ??
      null;

    if (!pluginKey) {
      const inspected = await this.inspectRemotePlugin(envCheck.selector, params.preferredPluginKey);
      if (!inspected.ok || !inspected.pluginKey) {
        return {
          ok: false,
          errorCode: inspected.errorCode,
          errorMessage: inspected.errorMessage ?? 'Remote Usage Guard unavailable.',
        };
      }
      pluginKey = inspected.pluginKey;
    }

    const timeoutMs = params.timeoutMs ?? DEFAULT_REMOTE_RPC_TIMEOUT_MS;
    const args = buildRemotePluginRequestArgs({
      environment: envCheck.selector,
      pluginKey,
      method: params.method,
      ...(params.input !== undefined ? { input: params.input } : {}),
      timeoutMs,
    });

    const rawRes = await this.runOrcaJson(args, timeoutMs + 5_000);
    if (!rawRes.ok) {
      // Clear cached plugin key on connectivity/unknown-plugin failure so next attempt re-probes cleanly
      this.resolvedPluginKeys.delete(cacheKey);
      return {
        ok: false,
        errorCode: 'unreachable',
        errorMessage: rawRes.error,
      };
    }
    const parsed = parseRemotePluginRequestResponse<T>(rawRes.json);
    if (!parsed.ok) {
      if (parsed.errorCode === 'not_found' || parsed.errorCode === 'unavailable') {
        this.resolvedPluginKeys.delete(cacheKey);
      }
    }
    return parsed;
  }
}
