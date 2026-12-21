import type { AuditEntry } from './audit.ts';
import type { TrackedOrchestrationWorker } from '../adapters/execution/orchestration.ts';
import type { TrackedStandaloneChat } from './standalone-chat.ts';
import {
  createDefaultHealthMonitorState,
  type PersistedHealthMonitorState,
  type ResetCheckTarget,
} from './health-monitor.ts';
import type {
  FreshnessConfig,
  QuotaLatchState,
  QuotaRule,
  ScheduleRule,
  SessionIdentity,
  SessionLedgerEntry,
  TemporaryOverride,
} from './types.ts';
import { DEFAULT_FRESHNESS_CONFIG } from './freshness.ts';

export const STORE_SCHEMA_VERSION = 1;

export interface ProviderControlConfig {
  readonly providerId: string;
  readonly enabled: boolean;
  /** Optional account/model filter applied only when session identity confidence is verified. */
  readonly accountFilter?: string | null;
  readonly modelFilter?: string | null;
}

export interface PersistedUserConfig {
  readonly enabled: boolean;
  readonly dryRun: boolean;
  readonly autoResume: boolean;
  readonly allowContinuationPrompt: boolean;
  readonly continuationPromptTemplate: string;
  readonly readIntervalSeconds: number;
  readonly freshness: FreshnessConfig;
  readonly locale: 'auto' | 'en' | 'ja';
  readonly statusBarMode: 'icon_only' | 'compact' | 'detailed';
  readonly providers: readonly ProviderControlConfig[];
  readonly quotaRules: readonly QuotaRule[];
  readonly scheduleRules: readonly ScheduleRule[];
  /** Explicit user-approved Usage Guard caller handles keyed by runId (empty by default). */
  readonly authorizedCallersByRun?: Record<string, string>;
  /**
   * When true (default), if a Run has `coordinator_handle === null` (vacant) and needs
   * auto-resume after quota reset, Usage Guard automatically creates a lightweight monitoring
   * terminal, binds it via `run-use`, and persists it to `authorizedCallersByRun`.
   * Active AI coordinators are NEVER usurped.
   */
  readonly autoBindVacantRuns?: boolean;
  /**
   * Optional allowlist restricting live orchestration control exclusively to specific Run IDs
   * (e.g., an isolated disposable test Run). Empty/undefined allows all Runs.
   */
  readonly allowedRunIds?: readonly string[];
}

export interface PersistedGuardState {
  readonly schemaVersion: number;
  readonly config: PersistedUserConfig;
  readonly quotaLatches: Record<string, QuotaLatchState>;
  readonly activeScheduleStops: Record<string, { readonly ruleId: string; readonly since: number }>;
  readonly trackedOrchestration: Record<string, TrackedOrchestrationWorker>;
  readonly trackedStandaloneChats?: Record<string, TrackedStandaloneChat>;
  readonly sessionLedger: Record<string, SessionLedgerEntry>;
  readonly observedIdentities: Record<string, SessionIdentity>;
  readonly manualPausedTargets: readonly string[];
  readonly overrides: readonly TemporaryOverride[];
  readonly auditEntries: readonly AuditEntry[];
  readonly lastReconciledAt: number | null;
  readonly healthMonitor?: PersistedHealthMonitorState;
}

export interface StorageBackend {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
}

export const STORAGE_KEYS = {
  state: 'usage-guard.state.v1',
} as const;

export function createDefaultConfig(): PersistedUserConfig {
  return {
    enabled: true,
    dryRun: true,
    autoResume: false,
    allowContinuationPrompt: false,
    continuationPromptTemplate: '',
    readIntervalSeconds: 60,
    freshness: { ...DEFAULT_FRESHNESS_CONFIG },
    locale: 'auto',
    statusBarMode: 'compact',
    providers: [
      { providerId: 'codex', enabled: true },
      { providerId: 'zai-glm', enabled: true },
      { providerId: 'antigravity', enabled: true },
      { providerId: 'anthropic', enabled: true },
    ],
    quotaRules: [
      {
        id: 'codex-5h',
        enabled: true,
        quotaKey: 'codex:default:session',
        stopThresholdPercent: 90,
      },
      {
        id: 'zai-glm-5h',
        enabled: true,
        quotaKey: 'zai-glm:default:session',
        stopThresholdPercent: 90,
      },
      {
        id: 'antigravity-gemini-5h',
        enabled: true,
        quotaKey: 'antigravity:default:gemini-5h',
        stopThresholdPercent: 90,
      },
    ],
    scheduleRules: [],
    authorizedCallersByRun: {},
    autoBindVacantRuns: true,
    allowedRunIds: [],
  };
}

export function createDefaultPersistedState(): PersistedGuardState {
  return {
    schemaVersion: STORE_SCHEMA_VERSION,
    config: createDefaultConfig(),
    quotaLatches: {},
    activeScheduleStops: {},
    trackedOrchestration: {},
    trackedStandaloneChats: {},
    sessionLedger: {},
    observedIdentities: {},
    manualPausedTargets: [],
    overrides: [],
    auditEntries: [],
    lastReconciledAt: null,
    healthMonitor: createDefaultHealthMonitorState(),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Safely hydrates persisted state from `storage:own`.
 * On schema mismatch or corruption, falls back to fail-safe defaults (dryRun: true, autoResume: false)
 * so corrupted storage never causes unintended stops or duplicate resumes.
 */
export function hydratePersistedState(raw: unknown): PersistedGuardState {
  const defaults = createDefaultPersistedState();
  if (!isRecord(raw) || raw['schemaVersion'] !== STORE_SCHEMA_VERSION) {
    return defaults;
  }

  const rawCfg = isRecord(raw['config']) ? raw['config'] : {};
  const rawFreshness = isRecord(rawCfg['freshness']) ? rawCfg['freshness'] : {};

  const config: PersistedUserConfig = {
    enabled: typeof rawCfg['enabled'] === 'boolean' ? rawCfg['enabled'] : defaults.config.enabled,
    dryRun: typeof rawCfg['dryRun'] === 'boolean' ? rawCfg['dryRun'] : true,
    autoResume: typeof rawCfg['autoResume'] === 'boolean' ? rawCfg['autoResume'] : false,
    allowContinuationPrompt:
      typeof rawCfg['allowContinuationPrompt'] === 'boolean'
        ? rawCfg['allowContinuationPrompt']
        : false,
    continuationPromptTemplate:
      typeof rawCfg['continuationPromptTemplate'] === 'string'
        ? rawCfg['continuationPromptTemplate']
        : '',
    readIntervalSeconds:
      typeof rawCfg['readIntervalSeconds'] === 'number' && rawCfg['readIntervalSeconds'] >= 15
        ? rawCfg['readIntervalSeconds']
        : defaults.config.readIntervalSeconds,
    freshness: {
      freshThresholdMs:
        typeof rawFreshness['freshThresholdMs'] === 'number' && rawFreshness['freshThresholdMs'] >= 60_000
          ? rawFreshness['freshThresholdMs']
          : DEFAULT_FRESHNESS_CONFIG.freshThresholdMs,
      staleThresholdMs:
        typeof rawFreshness['staleThresholdMs'] === 'number' && rawFreshness['staleThresholdMs'] >= 60_000
          ? rawFreshness['staleThresholdMs']
          : DEFAULT_FRESHNESS_CONFIG.staleThresholdMs,
      staleSafetyAction:
        rawFreshness['staleSafetyAction'] === 'fail_safe_stop'
          ? 'fail_safe_stop'
          : 'warn_and_block_resume',
    },
    locale:
      rawCfg['locale'] === 'en' || rawCfg['locale'] === 'ja' ? rawCfg['locale'] : 'auto',
    statusBarMode:
      rawCfg['statusBarMode'] === 'icon_only' ||
      rawCfg['statusBarMode'] === 'compact' ||
      rawCfg['statusBarMode'] === 'detailed'
        ? rawCfg['statusBarMode']
        : 'compact',
    providers: Array.isArray(rawCfg['providers'])
      ? (rawCfg['providers'] as ProviderControlConfig[])
      : defaults.config.providers,
    quotaRules: Array.isArray(rawCfg['quotaRules'])
      ? (rawCfg['quotaRules'] as QuotaRule[])
      : defaults.config.quotaRules,
    scheduleRules: Array.isArray(rawCfg['scheduleRules'])
      ? (rawCfg['scheduleRules'] as ScheduleRule[])
      : defaults.config.scheduleRules,
    authorizedCallersByRun: isRecord(rawCfg['authorizedCallersByRun'])
      ? (rawCfg['authorizedCallersByRun'] as Record<string, string>)
      : {},
    autoBindVacantRuns:
      typeof rawCfg['autoBindVacantRuns'] === 'boolean' ? rawCfg['autoBindVacantRuns'] : true,
    allowedRunIds: Array.isArray(rawCfg['allowedRunIds'])
      ? rawCfg['allowedRunIds'].filter((x): x is string => typeof x === 'string')
      : [],
  };

  return {
    schemaVersion: STORE_SCHEMA_VERSION,
    config,
    quotaLatches: isRecord(raw['quotaLatches'])
      ? (raw['quotaLatches'] as Record<string, QuotaLatchState>)
      : {},
    activeScheduleStops: isRecord(raw['activeScheduleStops'])
      ? (raw['activeScheduleStops'] as Record<string, { readonly ruleId: string; readonly since: number }>)
      : {},
    trackedOrchestration: isRecord(raw['trackedOrchestration'])
      ? (raw['trackedOrchestration'] as Record<string, TrackedOrchestrationWorker>)
      : {},
    trackedStandaloneChats: isRecord(raw['trackedStandaloneChats'])
      ? (raw['trackedStandaloneChats'] as Record<string, TrackedStandaloneChat>)
      : {},
    sessionLedger: isRecord(raw['sessionLedger'])
      ? (raw['sessionLedger'] as Record<string, SessionLedgerEntry>)
      : {},
    observedIdentities: isRecord(raw['observedIdentities'])
      ? (raw['observedIdentities'] as Record<string, SessionIdentity>)
      : {},
    manualPausedTargets: Array.isArray(raw['manualPausedTargets'])
      ? raw['manualPausedTargets'].filter((x): x is string => typeof x === 'string')
      : [],
    overrides: Array.isArray(raw['overrides'])
      ? (raw['overrides'] as TemporaryOverride[])
      : [],
    auditEntries: Array.isArray(raw['auditEntries'])
      ? (raw['auditEntries'] as AuditEntry[])
      : [],
    lastReconciledAt:
      typeof raw['lastReconciledAt'] === 'number' && Number.isFinite(raw['lastReconciledAt'])
        ? raw['lastReconciledAt']
        : null,
    healthMonitor: hydrateHealthMonitorState(raw['healthMonitor']),
  };
}

function hydrateHealthMonitorState(raw: unknown): PersistedHealthMonitorState {
  const defaults = createDefaultHealthMonitorState();
  if (!isRecord(raw)) return defaults;
  const resetTargets: Record<string, ResetCheckTarget> = {};
  if (isRecord(raw['resetTargets'])) {
    for (const [key, value] of Object.entries(raw['resetTargets'])) {
      if (!isRecord(value)) continue;
      if (
        typeof value['quotaKey'] === 'string' &&
        typeof value['provider'] === 'string' &&
        typeof value['resetsAt'] === 'number' &&
        Number.isFinite(value['resetsAt'])
      ) {
        resetTargets[key] = {
          quotaKey: value['quotaKey'],
          provider: value['provider'],
          resetsAt: value['resetsAt'],
          peakUsedPercent:
            typeof value['peakUsedPercent'] === 'number' && Number.isFinite(value['peakUsedPercent'])
              ? value['peakUsedPercent']
              : 0,
          checkedAt:
            typeof value['checkedAt'] === 'number' && Number.isFinite(value['checkedAt'])
              ? value['checkedAt']
              : null,
        };
      }
    }
  }
  const status = raw['lastResetCheckStatus'];
  return {
    resetTargets,
    lastResetCheckAt:
      typeof raw['lastResetCheckAt'] === 'number' && Number.isFinite(raw['lastResetCheckAt'])
        ? raw['lastResetCheckAt']
        : null,
    lastResetCheckStatus:
      status === 'ok' || status === 'warning' || status === 'error' ? status : null,
    lastResetCheckSummary:
      typeof raw['lastResetCheckSummary'] === 'string' ? raw['lastResetCheckSummary'] : null,
  };
}

export interface StoreLoadResult {
  readonly state: PersistedGuardState;
  readonly healthy: boolean;
  readonly error: string | null;
}

export class PersistentGuardStore {
  private readonly backend: StorageBackend;

  constructor(backend: StorageBackend) {
    this.backend = backend;
  }

  async loadWithStatus(): Promise<StoreLoadResult> {
    try {
      const raw = await this.backend.get(STORAGE_KEYS.state);
      if (raw === undefined || raw === null) {
        return { state: createDefaultPersistedState(), healthy: true, error: null };
      }
      if (!isRecord(raw) || raw['schemaVersion'] !== STORE_SCHEMA_VERSION) {
        return {
          state: createDefaultPersistedState(),
          healthy: false,
          error: 'storage_schema_mismatch_or_corrupt',
        };
      }
      return { state: hydratePersistedState(raw), healthy: true, error: null };
    } catch (err) {
      return {
        state: createDefaultPersistedState(),
        healthy: false,
        error: err instanceof Error ? err.message : 'storage_read_failed',
      };
    }
  }

  async load(): Promise<PersistedGuardState> {
    const res = await this.loadWithStatus();
    return res.state;
  }

  async save(state: PersistedGuardState): Promise<void> {
    await this.backend.set(STORAGE_KEYS.state, state);
  }
}
