import type { AuditEntry } from './audit.ts';
import type { SemanticClassifierConfig } from '../adapters/context/semantic-classifier.ts';
import type { TrackedOrchestrationWorker } from '../adapters/execution/orchestration.ts';
import type { TrackedStandaloneChat } from './standalone-chat.ts';
import type { HandoffState } from './handoff-guard.ts';
import {
  createDefaultHealthMonitorState,
  type PersistedHealthMonitorState,
  type ResetCheckTarget,
} from './health-monitor.ts';
import {
  isValidSwitchHistoryEntry,
  isValidSwitchOriginRecord,
  MAX_GLOBAL_SWITCH_RULES,
  MAX_PROJECT_SWITCH_RULES,
  validateCoordinatorSwitchRule,
  type CoordinatorSwitchRule,
  type SwitchHistoryEntry,
  type SwitchOriginRecord,
} from './coordinator-switch.ts';
import type {
  CoordinatorGenerationBinding,
  GenerationRotationRecord,
  ProjectContextGuardMode,
} from './generation-rotation.ts';
import {
  clampRemotePollIntervalSeconds,
  validateRemoteEnvironmentSelector,
  validateRemotePluginKey,
} from '../adapters/execution/remote-proxy.ts';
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

export const STORE_SCHEMA_VERSION = 2;
const SUPPORTED_SCHEMA_VERSIONS: ReadonlySet<unknown> = new Set([1, 2]);

export interface ProjectContextGuardOverride {
  readonly mode: ProjectContextGuardMode;
  readonly approvedMigration: boolean;
  readonly allowAutoRotation: boolean;
  readonly excludedPaths?: readonly string[];
  readonly semanticClassifier?: SemanticClassifierConfig;
  readonly switchRules?: readonly CoordinatorSwitchRule[];
}

export interface ContextGuardConfig {
  readonly defaultMode: ProjectContextGuardMode;
  readonly softHandoffTokenBudget: number;
  readonly projectOverrides: Record<string, ProjectContextGuardOverride>;
  readonly semanticClassifier?: SemanticClassifierConfig;
  readonly switchRules?: readonly CoordinatorSwitchRule[];
  readonly hiddenProjects?: readonly string[];
  readonly manualProjects?: readonly string[];
}

export type ProjectMigrationStatus =
  | 'unscanned'
  | 'dry_run_ready'
  | 'migrated'
  | 'rolled_back'
  | 'blocked';

export interface PersistedProjectMigrationRecord {
  readonly projectRoot: string;
  readonly lastDryRunAt: number | null;
  readonly lastAppliedAt: number | null;
  readonly backupManifestPath: string | null;
  readonly lastHandoffHash: string | null;
  readonly managedHandoffPath?: string | null;
  readonly estimatedTokenSavings?: number | null;
  readonly conflictsCount?: number | null;
  readonly status: ProjectMigrationStatus;
  readonly lastError: string | null;
}

export interface ProviderControlConfig {
  readonly providerId: string;
  readonly enabled: boolean;
  /** Optional account/model filter applied only when session identity confidence is verified. */
  readonly accountFilter?: string | null;
  readonly modelFilter?: string | null;
}

export type GuardOperatingMode = 'local' | 'remote';

export interface RemoteControlConfig {
  /** 'local' runs normal local control (default); 'remote' runs zero-local-control RPC proxy to a paired Orca server. */
  readonly mode: GuardOperatingMode;
  /** Saved paired Orca environment selector (id or name from `orca environment list` / `orca host list`). */
  readonly environment: string | null;
  /** Optional explicit plugin key on the remote host (auto-discovered when null). */
  readonly remotePluginKey?: string | null;
  /** Polling interval in seconds for refreshing remote dashboard & status bar (10–300, default 30). */
  readonly pollIntervalSeconds?: number;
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
  /**
   * Opt-in Context Guard configuration (REQ-01..REQ-06).
   * Strictly safe-by-default: `defaultMode: 'observe_only'`, empty `projectOverrides`.
   */
  readonly contextGuard?: ContextGuardConfig;
  /**
   * Optional Remote Control Mode configuration for operating a paired Orca host's Usage Guard
   * from a client machine (e.g., MacBook Pro -> Mac mini) with zero local control.
   */
  readonly remoteControl?: RemoteControlConfig;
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
  /** Persistent Coordinator ↔ Run ↔ Project ↔ Generation registry (Gap #1). */
  readonly coordinatorGenerations?: Record<string, CoordinatorGenerationBinding>;
  /** Crash-safe active/recent generation rotation records (REQ-02). */
  readonly activeRotations?: Record<string, GenerationRotationRecord>;
  /** Non-secret project migration state records (REQ-03). */
  readonly projectMigrations?: Record<string, PersistedProjectMigrationRecord>;
  /** Persistent per-project structured handoff states for deterministic continuity. */
  readonly projectHandoffStates?: Record<string, HandoffState>;
  /** Permanently retired Run IDs that remain fenced after rotation commit. */
  readonly retiredRunIds?: readonly string[];
  /** Permanently retired old coordinator session IDs (anti-dual-execution fence; backward compatible). */
  readonly retiredSessionIds?: readonly string[];
  /** Original coordinator targets preserved across switches for quota-reset auto-return. */
  readonly switchOrigins?: Record<string, SwitchOriginRecord>;
  /** Bounded audit history of coordinator switch attempts and outcomes. */
  readonly switchHistory?: readonly SwitchHistoryEntry[];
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
    contextGuard: {
      defaultMode: 'observe_only',
      softHandoffTokenBudget: 8_000,
      projectOverrides: {},
    },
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
    coordinatorGenerations: {},
    activeRotations: {},
    projectMigrations: {},
    projectHandoffStates: {},
    retiredRunIds: [],
    retiredSessionIds: [],
    switchOrigins: {},
    switchHistory: [],
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isContextGuardMode(value: unknown): value is ProjectContextGuardMode {
  return value === 'observe_only' || value === 'dry_run' || value === 'active' || value === 'paused';
}

const VALID_CLASSIFIER_HARNESSES: ReadonlySet<string> = new Set([
  'claude',
  'antigravity',
  'codex',
]);
const VALID_CLASSIFIER_EFFORTS: ReadonlySet<string> = new Set(['low', 'medium', 'high']);
const SAFE_CLASSIFIER_MODEL_RE = /^[A-Za-z0-9._:/-]+$/;

function isValidSemanticClassifierConfig(value: unknown): value is SemanticClassifierConfig {
  if (!isRecord(value)) return false;
  if (typeof value['enabled'] !== 'boolean') return false;
  const policy = value['policy'];
  if (!isRecord(policy)) return false;
  if (typeof policy['harness'] !== 'string' || !VALID_CLASSIFIER_HARNESSES.has(policy['harness'])) {
    return false;
  }
  if (typeof policy['provider'] !== 'string' || !policy['provider'].trim()) return false;
  if (
    typeof policy['model'] !== 'string' ||
    !policy['model'].trim() ||
    !SAFE_CLASSIFIER_MODEL_RE.test(policy['model'])
  ) {
    return false;
  }
  if (
    policy['effort'] !== null &&
    (typeof policy['effort'] !== 'string' || !VALID_CLASSIFIER_EFFORTS.has(policy['effort']))
  ) {
    return false;
  }
  if (value['approvedProviders'] !== undefined) {
    if (
      !Array.isArray(value['approvedProviders']) ||
      !value['approvedProviders'].every((x) => typeof x === 'string')
    ) {
      return false;
    }
  }
  if (value['approvedHarnesses'] !== undefined) {
    if (
      !Array.isArray(value['approvedHarnesses']) ||
      !value['approvedHarnesses'].every(
        (x) => typeof x === 'string' && VALID_CLASSIFIER_HARNESSES.has(x),
      )
    ) {
      return false;
    }
  }
  if (
    value['maxCallsPerRun'] !== undefined &&
    (!isFiniteNumber(value['maxCallsPerRun']) || value['maxCallsPerRun'] < 0)
  ) {
    return false;
  }
  if (
    value['maxExcerptChars'] !== undefined &&
    (!isFiniteNumber(value['maxExcerptChars']) || value['maxExcerptChars'] < 100)
  ) {
    return false;
  }
  if (
    value['timeoutMs'] !== undefined &&
    (!isFiniteNumber(value['timeoutMs']) || value['timeoutMs'] < 1)
  ) {
    return false;
  }
  if (value['dryRunForbidsAi'] !== undefined && typeof value['dryRunForbidsAi'] !== 'boolean') {
    return false;
  }
  if (
    value['minConfidence'] !== undefined &&
    (!isFiniteNumber(value['minConfidence']) ||
      value['minConfidence'] < 0 ||
      value['minConfidence'] > 1)
  ) {
    return false;
  }
  return true;
}

function hydrateSemanticClassifierConfig(raw: unknown): SemanticClassifierConfig | undefined {
  if (!isValidSemanticClassifierConfig(raw)) return undefined;
  return {
    enabled: raw.enabled,
    policy: {
      harness: raw.policy.harness,
      provider: raw.policy.provider,
      model: raw.policy.model,
      effort: raw.policy.effort,
    },
    ...(raw.approvedProviders !== undefined ? { approvedProviders: [...raw.approvedProviders] } : {}),
    ...(raw.approvedHarnesses !== undefined ? { approvedHarnesses: [...raw.approvedHarnesses] } : {}),
    ...(raw.maxCallsPerRun !== undefined ? { maxCallsPerRun: raw.maxCallsPerRun } : {}),
    ...(raw.maxExcerptChars !== undefined ? { maxExcerptChars: raw.maxExcerptChars } : {}),
    ...(raw.timeoutMs !== undefined ? { timeoutMs: raw.timeoutMs } : {}),
    ...(raw.dryRunForbidsAi !== undefined ? { dryRunForbidsAi: raw.dryRunForbidsAi } : {}),
    ...(raw.minConfidence !== undefined ? { minConfidence: raw.minConfidence } : {}),
  };
}

function hydrateSwitchRules(
  raw: unknown,
  maxRules: number,
): readonly CoordinatorSwitchRule[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: CoordinatorSwitchRule[] = [];
  for (const item of raw) {
    if (out.length >= maxRules) break;
    const validated = validateCoordinatorSwitchRule(item);
    if (validated) out.push(validated);
  }
  return out;
}

function hydrateContextGuardConfig(raw: unknown): ContextGuardConfig {
  if (!isRecord(raw)) {
    return {
      defaultMode: 'observe_only',
      softHandoffTokenBudget: 8_000,
      projectOverrides: {},
    };
  }
  const projectOverrides: Record<string, ProjectContextGuardOverride> = {};
  if (isRecord(raw['projectOverrides'])) {
    for (const [key, value] of Object.entries(raw['projectOverrides'])) {
      if (!isRecord(value)) continue;
      const sc = hydrateSemanticClassifierConfig(value['semanticClassifier']);
      const projSwitchRules = hydrateSwitchRules(value['switchRules'], MAX_PROJECT_SWITCH_RULES);
      const override: ProjectContextGuardOverride = {
        mode: isContextGuardMode(value['mode']) ? value['mode'] : 'observe_only',
        approvedMigration: value['approvedMigration'] === true,
        allowAutoRotation: value['allowAutoRotation'] === true,
        ...(Array.isArray(value['excludedPaths'])
          ? { excludedPaths: value['excludedPaths'].filter((x): x is string => typeof x === 'string') }
          : {}),
        ...(sc !== undefined ? { semanticClassifier: sc } : {}),
        ...(projSwitchRules !== undefined ? { switchRules: projSwitchRules } : {}),
      };
      projectOverrides[key] = override;
    }
  }
  const globalClassifier = hydrateSemanticClassifierConfig(raw['semanticClassifier']);
  const globalSwitchRules = hydrateSwitchRules(raw['switchRules'], MAX_GLOBAL_SWITCH_RULES);
  const hydrateProjectKeyList = (value: unknown): readonly string[] | undefined => {
    if (!Array.isArray(value)) return undefined;
    const seen = new Set<string>();
    for (const item of value) {
      if (typeof item !== 'string') continue;
      const trimmed = item.trim();
      if (!trimmed || seen.size >= 200) continue;
      seen.add(trimmed);
    }
    return seen.size > 0 ? [...seen] : [];
  };
  const hiddenProjects = hydrateProjectKeyList(raw['hiddenProjects']);
  const manualProjects = hydrateProjectKeyList(raw['manualProjects']);
  return {
    defaultMode: isContextGuardMode(raw['defaultMode']) ? raw['defaultMode'] : 'observe_only',
    softHandoffTokenBudget:
      typeof raw['softHandoffTokenBudget'] === 'number' &&
      Number.isFinite(raw['softHandoffTokenBudget']) &&
      raw['softHandoffTokenBudget'] >= 1_000
        ? raw['softHandoffTokenBudget']
        : 8_000,
    projectOverrides,
    ...(globalClassifier !== undefined ? { semanticClassifier: globalClassifier } : {}),
    ...(globalSwitchRules !== undefined ? { switchRules: globalSwitchRules } : {}),
    ...(hiddenProjects !== undefined ? { hiddenProjects } : {}),
    ...(manualProjects !== undefined ? { manualProjects } : {}),
  };
}

function isProjectMigrationStatus(value: unknown): value is ProjectMigrationStatus {
  return (
    value === 'unscanned' ||
    value === 'dry_run_ready' ||
    value === 'migrated' ||
    value === 'rolled_back' ||
    value === 'blocked'
  );
}

function hydrateProjectMigrations(raw: unknown): Record<string, PersistedProjectMigrationRecord> {
  const out: Record<string, PersistedProjectMigrationRecord> = {};
  if (!isRecord(raw)) return out;
  for (const [key, value] of Object.entries(raw)) {
    if (!isRecord(value) || typeof value['projectRoot'] !== 'string') continue;
    out[key] = {
      projectRoot: value['projectRoot'],
      lastDryRunAt:
        typeof value['lastDryRunAt'] === 'number' && Number.isFinite(value['lastDryRunAt'])
          ? value['lastDryRunAt']
          : null,
      lastAppliedAt:
        typeof value['lastAppliedAt'] === 'number' && Number.isFinite(value['lastAppliedAt'])
          ? value['lastAppliedAt']
          : null,
      backupManifestPath:
        typeof value['backupManifestPath'] === 'string' ? value['backupManifestPath'] : null,
      lastHandoffHash:
        typeof value['lastHandoffHash'] === 'string' ? value['lastHandoffHash'] : null,
      managedHandoffPath:
        typeof value['managedHandoffPath'] === 'string' ? value['managedHandoffPath'] : null,
      ...(typeof value['estimatedTokenSavings'] === 'number' &&
      Number.isFinite(value['estimatedTokenSavings']) &&
      value['estimatedTokenSavings'] >= 0
        ? { estimatedTokenSavings: value['estimatedTokenSavings'] }
        : value['estimatedTokenSavings'] === null
          ? { estimatedTokenSavings: null }
          : {}),
      ...(typeof value['conflictsCount'] === 'number' &&
      Number.isFinite(value['conflictsCount']) &&
      value['conflictsCount'] >= 0
        ? { conflictsCount: Math.round(value['conflictsCount']) }
        : value['conflictsCount'] === null
          ? { conflictsCount: null }
          : {}),
      status: isProjectMigrationStatus(value['status']) ? value['status'] : 'unscanned',
      lastError: typeof value['lastError'] === 'string' ? value['lastError'] : null,
    };
  }
  return out;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return isRecord(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isValidCoordinatorBindingRecord(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  return (
    typeof value['projectId'] === 'string' &&
    typeof value['worktreeId'] === 'string' &&
    typeof value['runId'] === 'string' &&
    typeof value['harness'] === 'string' &&
    typeof value['provider'] === 'string' &&
    isFiniteNumber(value['generation']) &&
    typeof value['status'] === 'string' &&
    isFiniteNumber(value['updatedAt'])
  );
}

function isValidRotationRecord(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  return (
    typeof value['rotationId'] === 'string' &&
    typeof value['projectId'] === 'string' &&
    typeof value['worktreeId'] === 'string' &&
    typeof value['oldRunId'] === 'string' &&
    typeof value['phase'] === 'string' &&
    isFiniteNumber(value['fromGeneration']) &&
    isFiniteNumber(value['toGeneration']) &&
    Array.isArray(value['events']) &&
    typeof value['launchOutcomeUncertain'] === 'boolean' &&
    typeof value['holdBothGenerations'] === 'boolean' &&
    isFiniteNumber(value['createdAt']) &&
    isFiniteNumber(value['updatedAt'])
  );
}

function isValidProjectMigrationRecord(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  if (
    value['managedHandoffPath'] !== undefined &&
    value['managedHandoffPath'] !== null &&
    typeof value['managedHandoffPath'] !== 'string'
  ) {
    return false;
  }
  if (
    value['estimatedTokenSavings'] !== undefined &&
    value['estimatedTokenSavings'] !== null &&
    !isFiniteNumber(value['estimatedTokenSavings'])
  ) {
    return false;
  }
  if (
    value['conflictsCount'] !== undefined &&
    value['conflictsCount'] !== null &&
    !isFiniteNumber(value['conflictsCount'])
  ) {
    return false;
  }
  return (
    typeof value['projectRoot'] === 'string' &&
    isProjectMigrationStatus(value['status'])
  );
}

function isValidHandoffState(value: unknown): value is HandoffState {
  if (!isPlainObject(value)) return false;
  if (typeof value['goal'] !== 'string') return false;
  if (typeof value['currentPosition'] !== 'string') return false;
  if (typeof value['uncommittedState'] !== 'string') return false;
  if (typeof value['resumeInstructions'] !== 'string') return false;
  const requiredObjectArrays = [
    'completedItems',
    'inProgressItems',
    'todoItems',
    'nextPriorityTasks',
    'decisionsWithRationale',
    'changedFilesAndRefs',
  ] as const;
  for (const field of requiredObjectArrays) {
    const arr = value[field];
    if (!Array.isArray(arr) || !arr.every((item) => isPlainObject(item))) {
      return false;
    }
  }
  const requiredStringArrays = [
    'dependenciesAndBlockers',
    'userConstraintsAndProhibitions',
  ] as const;
  for (const field of requiredStringArrays) {
    const arr = value[field];
    if (!Array.isArray(arr) || !arr.every((item) => typeof item === 'string')) {
      return false;
    }
  }
  if (value['verificationStatus'] !== undefined) {
    const vs = value['verificationStatus'];
    if (
      !isPlainObject(vs) ||
      !Array.isArray(vs['passedTests']) ||
      !vs['passedTests'].every((item) => typeof item === 'string') ||
      !Array.isArray(vs['remainingChecks']) ||
      !vs['remainingChecks'].every((item) => typeof item === 'string')
    ) {
      return false;
    }
  }
  if (value['archivePath'] !== undefined && typeof value['archivePath'] !== 'string') {
    return false;
  }
  if (
    value['ingestedDispatchIds'] !== undefined &&
    (!Array.isArray(value['ingestedDispatchIds']) ||
      !value['ingestedDispatchIds'].every((item) => typeof item === 'string'))
  ) {
    return false;
  }
  if (
    value['ingestedTaskIds'] !== undefined &&
    (!Array.isArray(value['ingestedTaskIds']) ||
      !value['ingestedTaskIds'].every((item) => typeof item === 'string'))
  ) {
    return false;
  }
  return true;
}

function hydrateProjectHandoffStates(raw: unknown): Record<string, HandoffState> {
  const out: Record<string, HandoffState> = {};
  if (!isRecord(raw)) return out;
  for (const [key, value] of Object.entries(raw)) {
    if (!isValidHandoffState(value)) continue;
    out[key] = {
      ...value,
      verificationStatus: isPlainObject(value.verificationStatus)
        ? {
            passedTests: [...value.verificationStatus.passedTests],
            remainingChecks: [...value.verificationStatus.remainingChecks],
          }
        : { passedTests: [], remainingChecks: [] },
    };
  }
  return out;
}

function hydrateRemoteControlConfig(raw: unknown): RemoteControlConfig {
  if (!isRecord(raw)) {
    return {
      mode: 'local',
      environment: null,
      remotePluginKey: null,
      pollIntervalSeconds: clampRemotePollIntervalSeconds(undefined),
    };
  }
  const mode: GuardOperatingMode = raw['mode'] === 'remote' ? 'remote' : 'local';
  const envCheck = validateRemoteEnvironmentSelector(raw['environment']);
  const keyCheck = validateRemotePluginKey(raw['remotePluginKey']);
  return {
    mode,
    environment: envCheck.ok ? envCheck.selector : null,
    remotePluginKey: keyCheck.ok ? keyCheck.pluginKey : null,
    pollIntervalSeconds: clampRemotePollIntervalSeconds(raw['pollIntervalSeconds']),
  };
}

function validateV2Shape(raw: Record<string, unknown>): boolean {
  if (raw['schemaVersion'] !== 2) return true;

  if (raw['config'] !== undefined) {
    if (!isPlainObject(raw['config'])) return false;
    const cg = raw['config']['contextGuard'];
    if (cg !== undefined) {
      if (!isPlainObject(cg)) return false;
      if (cg['defaultMode'] !== undefined && !isContextGuardMode(cg['defaultMode'])) {
        return false;
      }
      if (
        cg['softHandoffTokenBudget'] !== undefined &&
        !isFiniteNumber(cg['softHandoffTokenBudget'])
      ) {
        return false;
      }
      if (
        cg['semanticClassifier'] !== undefined &&
        !isValidSemanticClassifierConfig(cg['semanticClassifier'])
      ) {
        return false;
      }
      if (cg['switchRules'] !== undefined) {
        if (!Array.isArray(cg['switchRules'])) return false;
        for (const r of cg['switchRules']) {
          if (validateCoordinatorSwitchRule(r) === null) return false;
        }
      }
      for (const listField of ['hiddenProjects', 'manualProjects'] as const) {
        if (cg[listField] !== undefined) {
          if (!Array.isArray(cg[listField]) || cg[listField].length > 200) return false;
          for (const item of cg[listField]) {
            if (typeof item !== 'string' || !item.trim()) return false;
          }
        }
      }
      if (cg['projectOverrides'] !== undefined) {
        if (!isPlainObject(cg['projectOverrides'])) return false;
        for (const v of Object.values(cg['projectOverrides'])) {
          if (!isPlainObject(v)) return false;
          if (v['mode'] !== undefined && !isContextGuardMode(v['mode'])) return false;
          if (
            v['semanticClassifier'] !== undefined &&
            !isValidSemanticClassifierConfig(v['semanticClassifier'])
          ) {
            return false;
          }
          if (v['switchRules'] !== undefined) {
            if (!Array.isArray(v['switchRules'])) return false;
            for (const r of v['switchRules']) {
              if (validateCoordinatorSwitchRule(r) === null) return false;
            }
          }
        }
      }
    }
    if (raw['config']['remoteControl'] !== undefined) {
      const rc = raw['config']['remoteControl'];
      if (!isPlainObject(rc)) return false;
      if (rc['mode'] !== undefined && rc['mode'] !== 'local' && rc['mode'] !== 'remote') {
        return false;
      }
      if (
        rc['environment'] !== undefined &&
        rc['environment'] !== null &&
        typeof rc['environment'] !== 'string'
      ) {
        return false;
      }
      if (
        rc['remotePluginKey'] !== undefined &&
        rc['remotePluginKey'] !== null &&
        typeof rc['remotePluginKey'] !== 'string'
      ) {
        return false;
      }
    }
  }

  if (raw['coordinatorGenerations'] !== undefined) {
    if (!isPlainObject(raw['coordinatorGenerations'])) return false;
    for (const v of Object.values(raw['coordinatorGenerations'])) {
      if (!isValidCoordinatorBindingRecord(v)) return false;
    }
  }

  if (raw['activeRotations'] !== undefined) {
    if (!isPlainObject(raw['activeRotations'])) return false;
    for (const v of Object.values(raw['activeRotations'])) {
      if (!isValidRotationRecord(v)) return false;
    }
  }

  if (raw['projectMigrations'] !== undefined) {
    if (!isPlainObject(raw['projectMigrations'])) return false;
    for (const v of Object.values(raw['projectMigrations'])) {
      if (!isValidProjectMigrationRecord(v)) return false;
    }
  }

  if (raw['projectHandoffStates'] !== undefined) {
    if (!isPlainObject(raw['projectHandoffStates'])) return false;
    for (const v of Object.values(raw['projectHandoffStates'])) {
      if (!isValidHandoffState(v)) return false;
    }
  }

  if (raw['retiredRunIds'] !== undefined) {
    if (!Array.isArray(raw['retiredRunIds'])) return false;
    for (const id of raw['retiredRunIds']) {
      if (typeof id !== 'string' || !id.trim()) return false;
    }
  }

  if (raw['retiredSessionIds'] !== undefined) {
    if (!Array.isArray(raw['retiredSessionIds'])) return false;
    for (const id of raw['retiredSessionIds']) {
      if (typeof id !== 'string' || !id.trim()) return false;
    }
  }

  if (raw['switchOrigins'] !== undefined) {
    if (!isPlainObject(raw['switchOrigins'])) return false;
    for (const v of Object.values(raw['switchOrigins'])) {
      if (!isValidSwitchOriginRecord(v)) return false;
    }
  }

  if (raw['switchHistory'] !== undefined) {
    if (!Array.isArray(raw['switchHistory'])) return false;
    for (const entry of raw['switchHistory']) {
      if (!isValidSwitchHistoryEntry(entry)) return false;
    }
  }

  return true;
}

/**
 * Safely hydrates persisted state from `storage:own` with seamless v1 -> v2 migration.
 * On schema mismatch or corruption, falls back to fail-safe defaults (dryRun: true, autoResume: false)
 * so corrupted storage never causes unintended stops or duplicate resumes.
 */
export function hydratePersistedState(raw: unknown): PersistedGuardState {
  const defaults = createDefaultPersistedState();
  if (!isRecord(raw) || !SUPPORTED_SCHEMA_VERSIONS.has(raw['schemaVersion'])) {
    return defaults;
  }
  if (!validateV2Shape(raw)) {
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
    contextGuard: hydrateContextGuardConfig(rawCfg['contextGuard']),
    remoteControl: hydrateRemoteControlConfig(rawCfg['remoteControl']),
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
    coordinatorGenerations: isRecord(raw['coordinatorGenerations'])
      ? (raw['coordinatorGenerations'] as Record<string, CoordinatorGenerationBinding>)
      : {},
    activeRotations: isRecord(raw['activeRotations'])
      ? (raw['activeRotations'] as Record<string, GenerationRotationRecord>)
      : {},
    projectMigrations: hydrateProjectMigrations(raw['projectMigrations']),
    projectHandoffStates: hydrateProjectHandoffStates(raw['projectHandoffStates']),
    retiredRunIds: Array.isArray(raw['retiredRunIds'])
      ? raw['retiredRunIds'].filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      : [],
    retiredSessionIds: Array.isArray(raw['retiredSessionIds'])
      ? raw['retiredSessionIds'].filter(
          (x): x is string => typeof x === 'string' && x.trim().length > 0,
        )
      : [],
    switchOrigins: hydrateSwitchOrigins(raw['switchOrigins']),
    switchHistory: hydrateSwitchHistory(raw['switchHistory']),
  };
}

function hydrateSwitchOrigins(raw: unknown): Record<string, SwitchOriginRecord> {
  const out: Record<string, SwitchOriginRecord> = {};
  if (!isRecord(raw)) return out;
  for (const [key, value] of Object.entries(raw)) {
    if (isValidSwitchOriginRecord(value)) {
      out[key] = value;
    }
  }
  return out;
}

function hydrateSwitchHistory(raw: unknown): readonly SwitchHistoryEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: SwitchHistoryEntry[] = [];
  for (const entry of raw) {
    if (isValidSwitchHistoryEntry(entry)) {
      out.push(entry);
    }
  }
  return out;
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
      if (!isRecord(raw) || !SUPPORTED_SCHEMA_VERSIONS.has(raw['schemaVersion'])) {
        return {
          state: createDefaultPersistedState(),
          healthy: false,
          error: 'storage_schema_mismatch_or_corrupt',
        };
      }
      if (!validateV2Shape(raw)) {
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
