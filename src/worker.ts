/**
 * Orca `trusted-worker` entrypoint for Usage Guard (Phase 4/5 Full Integration).
 *
 * Integrates:
 * - PersistentGuardStore (`storage:own`) for rules, latches, tracked workers, overrides, and audit logs
 * - OrcaCliUsageAdapter (`orca account list --json`) + AntigravityStandaloneAdapter (`agy usage --json`)
 * - Multi-signal read-only LegacySkillConflictGuard (`com.devdoglab.usage-guard.host`)
 * - OrchestrationExecutionAdapter (Native Chat & Terminal Workers via `worker-stop` / `worker-start --retry-of`)
 * - Synchronous HookGuard with ControlTransactionRegistry self-hook exemption
 * - Panel <-> Worker RPC handlers (`dashboard.get`, `config.patch`, `schedule.*`, `quota.*`, `override.*`, `manual.*`, `audit.clear`, `refresh.now`)
 * - 11-state EN/JA StatusBarPresenter
 */
import { execFile, spawn } from 'node:child_process';
import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, relative, resolve, isAbsolute } from 'node:path';
import { performance } from 'node:perf_hooks';
import { promisify } from 'node:util';
import {
  listAntigravitySessionContexts,
  readClaudeSessionContext,
  readCodexSessionContext,
  type ClaudeSessionAccumulator,
  type CodexSessionAccumulator,
  type IncrementalJsonlCursor,
} from './adapters/context/telemetry.ts';
import { HookGuard } from './adapters/execution/hook-guard.ts';
import {
  checkLegacySkillConflict,
  type LegacyConflictCheckResult,
} from './adapters/execution/legacy-conflict.ts';
import {
  OrcaOrchestrationCliBridge,
  type AgentSessionMetadata,
  type OrchestrationGateRecord,
  type OrchestrationTaskRecord,
} from './adapters/execution/orchestration-cli.ts';
import {
  canStopOrchestrationWorker,
  OrchestrationExecutionAdapter,
  type OrchestrationWorkerSnapshot,
  type TrackedOrchestrationWorker,
} from './adapters/execution/orchestration.ts';
import {
  fetchCodexDirectUsage,
  fetchZaiDirectUsage,
  isClaudeSettingsRoutedToZai,
} from './adapters/usage/direct-providers.ts';
import {
  AntigravityStandaloneAdapter,
  DEFAULT_ORCA_BIN,
  OrcaCliUsageAdapter,
} from './adapters/usage/runners.ts';
import { AGENT_CAPABILITY_MATRIX } from './adapters/usage/types.ts';
import { AuditLogger, redactSensitiveText } from './core/audit.ts';
import type { ContextObservation, ObservationConfidence } from './core/context-types.ts';
import { evaluateFreshness } from './core/freshness.ts';
import {
  evaluateSharedSafetyGate,
  GenerationRotationEngine,
  makeCoordinatorBindingKey,
  type CoordinatorGenerationBinding,
  type GenerationRotationRecord,
  type ProjectContextGuardMode,
  type SharedSafetyGateInput,
  type StrictListResult,
} from './core/generation-rotation.ts';
import {
  createDefaultHealthMonitorState,
  evaluatePostResetHealthChecks,
  getNextResetHealthCheckTarget,
  getScheduledResetChecks,
  hasDueResetHealthCheck,
} from './core/health-monitor.ts';
import { createUnknownIdentity, resolveLaunchIdentity } from './core/identity.ts';
import { pruneExpiredOverrides } from './core/overrides.ts';
import { evaluateTargetPolicy } from './core/policy.ts';
import {
  applyMigrationPlan,
  buildMigrationDryRunPlan,
  isSecretFilename,
  rollbackMigration,
  scanProjectInventory,
  sha256Hex,
  type MigrationDryRunPlan,
} from './core/project-migration.ts';
import { evaluateQuotaLatch } from './core/quota-latch.ts';
import { findNextScheduleTransition, validateScheduleRule } from './core/schedule.ts';
import {
  isEligibleStandaloneChat,
  reconcileStandaloneChats,
  STANDALONE_STOP_PROMPT,
  type TrackedStandaloneChat,
} from './core/standalone-chat.ts';
import {
  createDefaultPersistedState,
  PersistentGuardStore,
  type ContextGuardConfig,
  type PersistedGuardState,
  type PersistedProjectMigrationRecord,
  type PersistedUserConfig,
  type ProjectContextGuardOverride,
} from './core/store.ts';
import {
  buildStopCoordinatorHandoff,
  classifyAntigravityModelPool,
  selectQuotaRulesForIdentity,
  shouldNotifyCoordinatorOnStop,
  type StoppedWorkerNoticeItem,
} from './core/stop-handoff.ts';
import { TransientRateLimitRecoveryTracker } from './core/rate-limit-recovery.ts';
import { ControlTransactionRegistry } from './core/transactions.ts';
import type {
  PolicyEvaluation,
  QuotaLatchState,
  QuotaRule,
  ScheduleRule,
  SessionIdentity,
  TemporaryOverride,
  UsageSnapshot,
} from './core/types.ts';
import { resolveLocale } from './i18n/index.ts';
import type {
  ContextGuardDashboardSummary,
  DashboardSnapshot,
  GuardHealthSummary,
  PanelCoordinatorView,
  PanelStandaloneChatView,
  PanelWorkerView,
  ProjectMigrationSummaryView,
  UsageWithFreshness,
} from './protocol.ts';
import {
  buildStatusBarPayload,
  resolveStatusBarStateKind,
  type StatusBarStateKind,
} from './ui/status-bar.ts';

interface MinimalOrcaWorkerApi {
  readonly locale?: string;
  readonly host: {
    call(method: string, params?: unknown): Promise<unknown>;
  };
  readonly settings: {
    get(): Promise<Record<string, unknown>>;
    set?(key: string, value: unknown): Promise<void>;
    onDidChange?(handler: () => void): { dispose(): void };
  };
  readonly storage: {
    get(key: string): Promise<unknown>;
    set(key: string, value: unknown): Promise<void>;
  };
  readonly panels?: {
    handle(name: string, handler: (input: unknown) => unknown | Promise<unknown>): { dispose(): void };
    post(event: string, payload?: unknown): void;
  };
  readonly commands?: {
    register(commandId: string, handler: () => unknown | Promise<unknown>): { dispose(): void };
  };
  readonly events: {
    on(event: string, handler: (payload: Record<string, unknown>) => void): { dispose(): void };
  };
  readonly hooks: {
    on(
      hook: string,
      handler: (
        event: Record<string, unknown>,
        next: (event?: Record<string, unknown>) => unknown,
      ) => unknown,
    ): { dispose(): void };
  };
  log(message: string): void;
}

const execFileAsync = promisify(execFile);

let activeTimer: ReturnType<typeof setInterval> | null = null;
const disposables: Array<{ dispose(): void }> = [];

async function resolveOwnPluginKey(): Promise<string> {
  try {
    const { stdout } = await execFileAsync(
      DEFAULT_ORCA_BIN,
      ['plugin', 'list', '--environment', 'local', '--json'],
      { timeout: 5_000, maxBuffer: 2 * 1024 * 1024 },
    );
    const parsed = JSON.parse(stdout) as {
      result?: { plugins?: Array<{ key?: string; id?: string; status?: string }> };
    };
    const plugins = parsed?.result?.plugins ?? [];
    const running = plugins.find(
      (p) =>
        (p.id === 'usage-guard' || p.key?.endsWith('.usage-guard')) &&
        (p.status === 'running' || p.status === 'idle'),
    );
    if (running?.key) return running.key;
  } catch {
    // Fall back to local dev key
  }
  return 'local.usage-guard';
}

/**
 * Infers a SessionIdentity for an orchestration worker without conflating
 * Claude Code + Anthropic with Claude Code + Z.ai GLM.
 * If a Claude worker's model does not prove GLM vs Anthropic, returns `confidence: 'unknown'`
 * so provider-specific quota rules never mis-target it.
 */
export function inferOrchestrationWorkerIdentity(
  agent: string | null,
  model: string | null,
  claudeRoutedToZai = false,
): SessionIdentity {
  const harness = (agent ?? '').trim().toLowerCase();
  const normModel = (model ?? '').trim().toLowerCase();

  if (harness === 'codex') {
    return {
      harness,
      surface: 'chat',
      provider: 'codex',
      accountFingerprint: 'default',
      model,
      confidence: 'verified',
    };
  }
  if (harness === 'zcode') {
    return {
      harness,
      surface: 'chat',
      provider: 'zai-glm',
      accountFingerprint: 'default',
      model,
      confidence: 'verified',
    };
  }
  if (harness === 'antigravity') {
    return {
      harness,
      surface: 'chat',
      provider: 'antigravity',
      accountFingerprint: 'default',
      model,
      confidence: 'verified',
    };
  }
  if (harness === 'claude') {
    if (normModel.startsWith('glm') || normModel.includes('glm-')) {
      return {
        harness,
        surface: 'chat',
        provider: 'zai-glm',
        accountFingerprint: 'default',
        model,
        confidence: 'verified',
      };
    }
    if (
      normModel === '' ||
      normModel.startsWith('claude') ||
      normModel.includes('sonnet') ||
      normModel.includes('opus') ||
      normModel.includes('haiku')
    ) {
      return {
        harness,
        surface: 'chat',
        provider: claudeRoutedToZai ? 'zai-glm' : 'anthropic',
        accountFingerprint: 'default',
        model,
        confidence: 'verified',
      };
    }
    return createUnknownIdentity('claude', 'chat');
  }
  return harness ? createUnknownIdentity(harness, 'chat') : createUnknownIdentity(null, 'chat');
}

function summarizeSnapshots(snapshots: readonly UsageSnapshot[]): string | null {
  const parts: string[] = [];
  for (const snap of snapshots) {
    if (snap.status !== 'ok') continue;
    const primary = snap.windows.find((w) => w.windowKind === 'session') ?? snap.windows[0];
    if (primary && primary.usedPercent !== null) {
      parts.push(`${snap.provider} ${Math.round(primary.usedPercent)}%`);
    }
  }
  return parts.length > 0 ? parts.slice(0, 3).join(' · ') : null;
}

function formatShortTime(epochMs: number | null, timezone: string): string | null {
  if (epochMs === null || !Number.isFinite(epochMs)) return null;
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(new Date(epochMs));
  } catch {
    return null;
  }
}

// ============================================================================
// Context Guard Helpers (AC-D Efficacy, Safety Reconciliation, Workspace Checks)
// ============================================================================

const DEFAULT_CONTEXT_GUARD_CONFIG: ContextGuardConfig = {
  defaultMode: 'observe_only',
  softHandoffTokenBudget: 8_000,
  projectOverrides: {},
};

const ACTIVE_ROTATION_PHASES: ReadonlySet<GenerationRotationRecord['phase']> = new Set([
  'requested',
  'draining',
  'checkpoint_verified',
  'candidate_prepared',
  'old_fenced',
  'new_active',
  'cleanup_pending',
]);

const MAX_JSONL_FILES_PER_TICK = 10;

export function extractWorkspacePathFromWorktreeId(worktreeId: string | null): string | null {
  if (!worktreeId || !worktreeId.trim()) return null;
  const idx = worktreeId.indexOf('::');
  const rawPath = idx >= 0 ? worktreeId.slice(idx + 2).trim() : worktreeId.trim();
  if (!rawPath || !isAbsolute(rawPath)) return null;
  return rawPath;
}

export function validateAllowedProjectRoot(
  projectRoot: string,
  allowedRoots: readonly string[],
): { readonly ok: boolean; readonly realPath: string | null; readonly reason: string | null } {
  const trimmed = projectRoot.trim();
  if (!trimmed) {
    return { ok: false, realPath: null, reason: 'project_root_required' };
  }
  if (!isAbsolute(trimmed)) {
    return { ok: false, realPath: null, reason: 'project_root_must_be_absolute' };
  }
  if (isSecretFilename(basename(trimmed))) {
    return { ok: false, realPath: null, reason: 'project_root_secret_rejected' };
  }
  let realCandidate: string;
  try {
    realCandidate = realpathSync(resolve(trimmed));
  } catch {
    return { ok: false, realPath: null, reason: 'project_root_not_found' };
  }
  const normalizedAllowed: string[] = [];
  for (const root of allowedRoots) {
    try {
      normalizedAllowed.push(realpathSync(resolve(root)));
    } catch {
      // Ignore stale/non-existent workspace paths
    }
  }
  const matched = normalizedAllowed.some((allowed) => {
    const rel = relative(allowed, realCandidate);
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
  });
  if (!matched) {
    return {
      ok: false,
      realPath: null,
      reason: 'project_root_outside_known_workspaces',
    };
  }
  return { ok: true, realPath: realCandidate, reason: null };
}

export interface EfficacyRunMetrics {
  readonly taskTokens: number | null;
  readonly launchTokens: number | null;
  readonly handoffTokens: number | null;
  readonly reResearchTokens: number | null;
  readonly cacheRebuildTokens: number | null;
  readonly migrationTokens: number | null;
  readonly drainWaitTokens: number | null;
}

export interface EfficacyComparisonInput {
  readonly baseline: EfficacyRunMetrics;
  readonly optimized: EfficacyRunMetrics;
  readonly cacheTelemetryConfidence: ObservationConfidence;
  readonly monitoringAiCalls: number;
}

export interface EfficacyComparisonResult {
  readonly insufficientData: boolean;
  readonly baselineTotalTokens: number | null;
  readonly optimizedTotalTokens: number | null;
  readonly netSavingsTokens: number | null;
  readonly roiRatio: number | null;
  readonly negativeRoi: boolean;
  readonly suppressAutoApply: boolean;
  readonly cacheTelemetryUnknown: boolean;
  readonly monitoringAiCalls: number;
  readonly missingBaselineFields: readonly string[];
  readonly missingOptimizedFields: readonly string[];
  readonly notes: readonly string[];
}

const EFFICACY_METRIC_KEYS: readonly (keyof EfficacyRunMetrics)[] = [
  'taskTokens',
  'launchTokens',
  'handoffTokens',
  'reResearchTokens',
  'cacheRebuildTokens',
  'migrationTokens',
  'drainWaitTokens',
];

function sumEfficacyMetrics(metrics: EfficacyRunMetrics): {
  readonly total: number;
  readonly missing: readonly string[];
} {
  let total = 0;
  const missing: string[] = [];
  for (const key of EFFICACY_METRIC_KEYS) {
    const val = metrics[key];
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
      total += val;
    } else {
      missing.push(key);
    }
  }
  return { total, missing };
}

/**
 * Pure AC-D empirical efficacy comparator comparing baseline vs optimized runs,
 * inclusive of migration, handoff generation, launch, re-research, cache rebuild,
 * and drain-wait costs. Honestly flags negative ROI and suppresses auto-apply
 * when optimization increased total cost. Never fabricates missing cache telemetry.
 */
export function evaluateEfficacyComparison(
  input: EfficacyComparisonInput,
): EfficacyComparisonResult {
  const baseSum = sumEfficacyMetrics(input.baseline);
  const optSum = sumEfficacyMetrics(input.optimized);
  const notes: string[] = [];
  const cacheTelemetryUnknown = input.cacheTelemetryConfidence === 'unknown';

  if (cacheTelemetryUnknown) {
    notes.push('cache_telemetry_unknown_no_fabricated_savings');
  }
  if (input.monitoringAiCalls > 0) {
    notes.push('monitoring_used_non_zero_ai_calls');
  }

  if (
    input.baseline.taskTokens === null ||
    !Number.isFinite(input.baseline.taskTokens) ||
    input.optimized.taskTokens === null ||
    !Number.isFinite(input.optimized.taskTokens)
  ) {
    notes.push('insufficient_task_token_measurements');
    return {
      insufficientData: true,
      baselineTotalTokens: null,
      optimizedTotalTokens: null,
      netSavingsTokens: null,
      roiRatio: null,
      negativeRoi: false,
      suppressAutoApply: false,
      cacheTelemetryUnknown,
      monitoringAiCalls: input.monitoringAiCalls,
      missingBaselineFields: baseSum.missing,
      missingOptimizedFields: optSum.missing,
      notes,
    };
  }

  const netSavingsTokens = baseSum.total - optSum.total;
  const roiRatio = baseSum.total > 0 ? netSavingsTokens / baseSum.total : null;
  const negativeRoi = netSavingsTokens < 0;
  const suppressAutoApply = negativeRoi;

  if (negativeRoi) {
    notes.push('negative_roi_auto_apply_suppressed');
  } else if (netSavingsTokens === 0) {
    notes.push('neutral_roi_no_net_savings');
  } else {
    notes.push('positive_roi_net_savings_measured');
  }

  return {
    insufficientData: false,
    baselineTotalTokens: baseSum.total,
    optimizedTotalTokens: optSum.total,
    netSavingsTokens,
    roiRatio,
    negativeRoi,
    suppressAutoApply,
    cacheTelemetryUnknown,
    monitoringAiCalls: input.monitoringAiCalls,
    missingBaselineFields: baseSum.missing,
    missingOptimizedFields: optSum.missing,
    notes,
  };
}

/**
 * Reconciles active/blocked rotations against live Usage Guard safety gates.
 * When a hard stop (`manual_pause`, `legacy_conflict`, `quota_latch`, `schedule_stop`,
 * `stale_safety`) is active, holds BOTH generations immediately without advancing phases
 * or bypassing Usage Guard rules.
 */
export function reconcileActiveRotationsWithSafetyGate(
  engine: GenerationRotationEngine,
  buildSafetyGate: (record: GenerationRotationRecord) => SharedSafetyGateInput,
  now: number,
): readonly {
  readonly rotationId: string;
  readonly blockingReason: string;
  readonly holdBothGenerations: boolean;
}[] {
  const exported = engine.exportState();
  const nextRotations: Record<string, GenerationRotationRecord> = { ...exported.activeRotations };
  const preempted: Array<{
    rotationId: string;
    blockingReason: string;
    holdBothGenerations: boolean;
  }> = [];
  let changed = false;

  for (const [rotationId, record] of Object.entries(exported.activeRotations)) {
    const isActive = ACTIVE_ROTATION_PHASES.has(record.phase);
    const isSoftBlocked = record.phase === 'blocked' && !record.holdBothGenerations;
    if (!isActive && !isSoftBlocked) continue;

    const gate = evaluateSharedSafetyGate(buildSafetyGate(record));
    if (!gate.allowed && gate.holdBothGenerations) {
      const priorPhase =
        record.phase === 'blocked' ? record.priorPhaseBeforeBlock : record.phase;
      const reason = gate.blockingReason ?? 'safety_gate_blocked';
      const nextEvent = {
        seq: record.events.length + 1,
        timestamp: now,
        rotationId: record.rotationId,
        generation: record.fromGeneration,
        fromPhase: record.phase,
        toPhase: 'blocked' as const,
        eventType: 'safety_gate_preempt',
        detail: gate.detail,
      };
      nextRotations[rotationId] = {
        ...record,
        phase: 'blocked',
        priorPhaseBeforeBlock: priorPhase,
        blockReason: reason,
        holdReason: gate.detail,
        holdBothGenerations: true,
        events: [...record.events, nextEvent],
        updatedAt: now,
      };
      preempted.push({
        rotationId,
        blockingReason: reason,
        holdBothGenerations: true,
      });
      changed = true;
    }
  }

  if (changed) {
    engine.hydrateState({
      coordinatorGenerations: exported.coordinatorGenerations,
      activeRotations: nextRotations,
    });
  }
  return preempted;
}

export interface ContextGuardRuntimeDeps {
  readonly getState: () => PersistedGuardState;
  readonly setState: (next: PersistedGuardState) => void;
  readonly persistState: (now: number) => Promise<void>;
  readonly getAudit: () => AuditLogger;
  readonly rotationEngine: GenerationRotationEngine;
  readonly getAllowedWorkspaceRoots: () => readonly string[];
  readonly getSafetyFlagsForProject: (projectId: string | null, runId: string | null) => {
    readonly manualPaused: boolean;
    readonly legacyConflictActive: boolean;
    readonly quotaLatched: boolean;
    readonly scheduleStopped: boolean;
    readonly staleSafetyActive: boolean;
    readonly dryRun: boolean;
  };
  readonly listWorkersStrict?: () => Promise<StrictListResult<OrchestrationWorkerSnapshot>>;
  readonly listSessionsStrict?: () => Promise<StrictListResult<{ orcaSessionId: string; state: string | null }>>;
  readonly listRunTasksStrict?: (runId: string) => Promise<StrictListResult<OrchestrationTaskRecord>>;
  readonly listRunGatesStrict?: (runId: string) => Promise<StrictListResult<OrchestrationGateRecord>>;
  readonly buildDashboard: (now: number) => DashboardSnapshot;
  readonly antigravitySessionsDir?: string;
  readonly claudeProjectsDir?: string;
  readonly codexSessionsDir?: string;
  readonly nowFn?: () => number;
}

export interface MigrationDryRunSummary {
  readonly planId: string;
  readonly projectRoot: string;
  readonly actionsCount: number;
  readonly estimatedTokenSavings: number;
  readonly conflictsCount: number;
  readonly warningsCount: number;
  readonly aiCallsMade: number;
}

export interface ContextGuardRuntime {
  readonly collectObservations: (params: {
    readonly knownSessionIds: ReadonlySet<string>;
    readonly knownWorkspacePaths: readonly string[];
    readonly claudeRoutedToZai: boolean;
    readonly now: number;
  }) => readonly ContextObservation[];
  readonly getObservations: () => readonly ContextObservation[];
  readonly buildSummary: () => ContextGuardDashboardSummary;
  readonly reconcileRotations: (now: number) => void;
  readonly handleSetConfig: (input: unknown) => Promise<DashboardSnapshot>;
  readonly handleRunMigrationDryRun: (input: unknown) => Promise<{
    readonly dashboard: DashboardSnapshot;
    readonly dryRunPlanSummary: MigrationDryRunSummary;
  }>;
  readonly handleApplyMigration: (input: unknown) => Promise<{
    readonly dashboard: DashboardSnapshot;
    readonly result: Awaited<ReturnType<typeof applyMigrationPlan>>;
  }>;
  readonly handleRollbackMigration: (input: unknown) => Promise<{
    readonly dashboard: DashboardSnapshot;
    readonly result: Awaited<ReturnType<typeof rollbackMigration>>;
  }>;
  readonly handleRequestRotation: (input: unknown) => Promise<{
    readonly dashboard: DashboardSnapshot;
    readonly rotation: GenerationRotationRecord | null;
    readonly ok: boolean;
    readonly reason: string;
  }>;
  readonly handleConfirmOldFence: (input: unknown) => Promise<{
    readonly dashboard: DashboardSnapshot;
    readonly rotation: GenerationRotationRecord | null;
    readonly ok: boolean;
    readonly reason: string;
  }>;
  readonly handleCancelRotation: (input: unknown) => Promise<{
    readonly dashboard: DashboardSnapshot;
    readonly rotation: GenerationRotationRecord | null;
    readonly ok: boolean;
    readonly reason: string;
  }>;
}

function getContextGuardConfig(state: PersistedGuardState): ContextGuardConfig {
  return state.config.contextGuard ?? DEFAULT_CONTEXT_GUARD_CONFIG;
}

export const ALLOWED_ROTATION_REASONS = [
  'manual_request',
  'context_pressure',
  'phase_boundary',
  'operator_cancelled',
  'safety_preempted',
  'other_redacted',
] as const;

export type AllowedRotationReason = (typeof ALLOWED_ROTATION_REASONS)[number];

const ALLOWED_ROTATION_REASON_SET: ReadonlySet<string> = new Set<string>(ALLOWED_ROTATION_REASONS);

export function sanitizeRotationReason(
  raw: unknown,
  fallback: AllowedRotationReason = 'other_redacted',
): AllowedRotationReason {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  return ALLOWED_ROTATION_REASON_SET.has(trimmed)
    ? (trimmed as AllowedRotationReason)
    : 'other_redacted';
}

function getProjectOverride(
  config: ContextGuardConfig,
  projectKey: string | null,
): ProjectContextGuardOverride | null {
  if (!projectKey) return null;
  // Exact canonical key match ONLY — never match by bare basename across workspaces!
  return config.projectOverrides[projectKey] ?? null;
}

function encodeClaudeProjectDirName(workspacePath: string): string {
  return workspacePath.replace(/[^a-zA-Z0-9]/g, '-');
}

function isValidMode(value: unknown): value is ProjectContextGuardMode {
  return value === 'observe_only' || value === 'dry_run' || value === 'active' || value === 'paused';
}

export function createContextGuardRuntime(deps: ContextGuardRuntimeDeps): ContextGuardRuntime {
  const nowFn = deps.nowFn ?? (() => Date.now());
  const cachedPlans = new Map<string, MigrationDryRunPlan>();
  const cachedMigrationStats = new Map<
    string,
    { estimatedTokenSavings: number; conflictsCount: number }
  >();
  const claudeCursors = new Map<
    string,
    { cursor: IncrementalJsonlCursor; state: ClaudeSessionAccumulator }
  >();
  const codexCursors = new Map<
    string,
    { cursor: IncrementalJsonlCursor; state: CodexSessionAccumulator }
  >();
  let latestObservations: readonly ContextObservation[] = [];
  let zeroChangeSkips = 0;

  const buildSafetyGateForProject = (
    operation: SharedSafetyGateInput['operation'],
    projectId: string | null,
    runId: string | null,
    capabilitySupported: boolean,
  ): SharedSafetyGateInput => {
    const state = deps.getState();
    const cgCfg = getContextGuardConfig(state);
    const override = getProjectOverride(cgCfg, projectId);
    const flags = deps.getSafetyFlagsForProject(projectId, runId);
    return {
      operation,
      manualPaused: flags.manualPaused,
      legacyConflictActive: flags.legacyConflictActive,
      quotaLatched: flags.quotaLatched,
      scheduleStopped: flags.scheduleStopped,
      staleSafetyActive: flags.staleSafetyActive,
      dryRun: flags.dryRun,
      projectMode: override?.mode ?? cgCfg.defaultMode,
      projectAllowAutoRotation: override?.allowAutoRotation === true,
      projectApprovedMigration: override?.approvedMigration === true,
      capabilitySupported,
    };
  };

  const syncEngineToState = (): void => {
    const exported = deps.rotationEngine.exportState();
    const state = deps.getState();
    deps.setState({
      ...state,
      coordinatorGenerations: exported.coordinatorGenerations,
      activeRotations: exported.activeRotations,
      retiredRunIds: [...(exported.retiredRunIds ?? [])],
    });
  };

  const updateMigrationRecord = (
    projectRoot: string,
    record: PersistedProjectMigrationRecord,
  ): void => {
    const state = deps.getState();
    deps.setState({
      ...state,
      projectMigrations: {
        ...(state.projectMigrations ?? {}),
        [projectRoot]: record,
      },
    });
  };

  const collectObservations: ContextGuardRuntime['collectObservations'] = ({
    knownSessionIds,
    knownWorkspacePaths,
    claudeRoutedToZai,
    now,
  }) => {
    const observations: ContextObservation[] = [];

    // 1. Antigravity sanitized per-session statusline JSON (fails softly if absent)
    try {
      const agyObs = deps.antigravitySessionsDir
        ? listAntigravitySessionContexts(deps.antigravitySessionsDir)
        : listAntigravitySessionContexts();
      observations.push(...agyObs);
    } catch {
      // Fail softly if directory does not exist or is unreadable
    }

    let filesRead = 0;

    // 2. Claude Code incremental JSONL (ONLY matched known workspace dirs + sessionIds)
    const claudeRoot = deps.claudeProjectsDir ?? join(homedir(), '.claude', 'projects');
    if (knownSessionIds.size > 0 && knownWorkspacePaths.length > 0 && existsSync(claudeRoot)) {
      const claudeProvider = claudeRoutedToZai ? 'zai-glm' : 'unknown';
      for (const wsPath of knownWorkspacePaths) {
        if (filesRead >= MAX_JSONL_FILES_PER_TICK) break;
        const projDir = join(claudeRoot, encodeClaudeProjectDirName(wsPath));
        if (!existsSync(projDir)) continue;
        for (const sid of knownSessionIds) {
          if (filesRead >= MAX_JSONL_FILES_PER_TICK) break;
          if (!sid || sid.includes('/') || sid.includes('..') || isSecretFilename(sid)) continue;
          const filePath = join(projDir, `${sid}.jsonl`);
          if (!existsSync(filePath)) continue;
          try {
            const prior = claudeCursors.get(filePath);
            const res = readClaudeSessionContext(
              filePath,
              { provider: claudeProvider, observedAt: now },
              prior?.cursor,
              prior?.state,
            );
            claudeCursors.set(filePath, { cursor: res.cursor, state: res.state });
            observations.push(res.observation);
            filesRead += 1;
          } catch {
            // Never block tick on I/O errors
          }
        }
      }
    }

    // 3. Codex incremental JSONL (bounded to today/yesterday day dirs & known sessions)
    const codexRoot = deps.codexSessionsDir ?? join(homedir(), '.codex', 'sessions');
    if (
      filesRead < MAX_JSONL_FILES_PER_TICK &&
      (knownSessionIds.size > 0 || knownWorkspacePaths.length > 0) &&
      existsSync(codexRoot)
    ) {
      const dateDirs: string[] = [];
      for (const offsetDays of [0, 1]) {
        const d = new Date(now - offsetDays * 86_400_000);
        const yyyy = String(d.getUTCFullYear());
        const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
        const dd = String(d.getUTCDate()).padStart(2, '0');
        const dir = join(codexRoot, yyyy, mm, dd);
        if (existsSync(dir)) dateDirs.push(dir);
      }
      for (const dir of dateDirs) {
        if (filesRead >= MAX_JSONL_FILES_PER_TICK) break;
        let entries: string[] = [];
        try {
          entries = readdirSync(dir);
        } catch {
          continue;
        }
        for (const name of entries) {
          if (filesRead >= MAX_JSONL_FILES_PER_TICK) break;
          if (!name.endsWith('.jsonl') || name.startsWith('.') || isSecretFilename(name)) continue;
          const matchesKnownSession = Array.from(knownSessionIds).some(
            (sid) => sid.length >= 6 && name.includes(sid),
          );
          if (!matchesKnownSession && !claudeCursors.has(join(dir, name)) && !codexCursors.has(join(dir, name))) {
            continue;
          }
          const filePath = join(dir, name);
          try {
            const prior = codexCursors.get(filePath);
            const res = readCodexSessionContext(
              filePath,
              { provider: 'codex', observedAt: now },
              prior?.cursor,
              prior?.state,
            );
            codexCursors.set(filePath, { cursor: res.cursor, state: res.state });
            observations.push(res.observation);
            filesRead += 1;
          } catch {
            // Never block tick on I/O errors
          }
        }
      }
    }

    latestObservations = observations;
    return observations;
  };

  const buildSummary = (): ContextGuardDashboardSummary => {
    const state = deps.getState();
    const cgCfg = getContextGuardConfig(state);
    const exported = deps.rotationEngine.exportState();
    const migrationRecords = state.projectMigrations ?? {};
    const migrations: ProjectMigrationSummaryView[] = Object.values(migrationRecords).map((rec) => {
      const stats = cachedMigrationStats.get(rec.projectRoot);
      return {
        projectRoot: rec.projectRoot,
        status: rec.status,
        lastDryRunAt: rec.lastDryRunAt,
        lastAppliedAt: rec.lastAppliedAt,
        backupManifestPath: rec.backupManifestPath,
        estimatedTokenSavings: stats?.estimatedTokenSavings ?? null,
        lastError: rec.lastError,
        conflictsCount: stats?.conflictsCount ?? 0,
      };
    });

    let estimatedMigrationSavingsTokens = 0;
    for (const m of migrations) {
      if (m.estimatedTokenSavings !== null && Number.isFinite(m.estimatedTokenSavings)) {
        estimatedMigrationSavingsTokens += m.estimatedTokenSavings;
      }
    }

    const archivedTasksCount = Object.values(exported.activeRotations).reduce(
      (sum, r) => sum + r.completedTaskIds.length,
      0,
    );

    return {
      config: cgCfg,
      coordinatorBindings: Object.values(exported.coordinatorGenerations),
      observations: latestObservations,
      rotations: Object.values(exported.activeRotations),
      migrations,
      efficacy: {
        zeroChangeSkips,
        archivedTasksCount,
        estimatedMigrationSavingsTokens,
        monitoringAiCalls: 0,
      },
    };
  };

  const reconcileRotations = (now: number): void => {
    const preempted = reconcileActiveRotationsWithSafetyGate(
      deps.rotationEngine,
      (record) =>
        buildSafetyGateForProject(
          'rotation',
          record.projectId,
          record.oldRunId,
          record.candidate?.safeRetirementFenceCapability !== 'unsupported',
        ),
      now,
    );
    if (preempted.length > 0) {
      syncEngineToState();
      const audit = deps.getAudit();
      for (const item of preempted) {
        audit.record({
          eventKind: 'reconcile',
          targetRef: item.rotationId,
          reasonCodes: ['rotation_safety_hold', item.blockingReason],
          outcome: `Held both generations mid-rotation due to ${item.blockingReason}`,
          dryRun: deps.getState().config.dryRun,
        });
      }
    }
  };

  const handleSetConfig: ContextGuardRuntime['handleSetConfig'] = async (input) => {
    const now = nowFn();
    const req = (input && typeof input === 'object' ? input : {}) as {
      defaultMode?: unknown;
      softHandoffTokenBudget?: unknown;
      projectId?: unknown;
      mode?: unknown;
      approvedMigration?: unknown;
      allowAutoRotation?: unknown;
      excludedPaths?: unknown;
    };
    const state = deps.getState();
    const current = getContextGuardConfig(state);
    let nextConfig: ContextGuardConfig = {
      defaultMode: isValidMode(req.defaultMode) ? req.defaultMode : current.defaultMode,
      softHandoffTokenBudget:
        typeof req.softHandoffTokenBudget === 'number' &&
        Number.isFinite(req.softHandoffTokenBudget) &&
        req.softHandoffTokenBudget >= 1_000
          ? Math.round(req.softHandoffTokenBudget)
          : current.softHandoffTokenBudget,
      projectOverrides: { ...current.projectOverrides },
    };

    if (typeof req.projectId === 'string' && req.projectId.trim()) {
      const pid = req.projectId.trim();
      const prev = current.projectOverrides[pid];
      const override: ProjectContextGuardOverride = {
        mode: isValidMode(req.mode) ? req.mode : (prev?.mode ?? nextConfig.defaultMode),
        approvedMigration:
          typeof req.approvedMigration === 'boolean'
            ? req.approvedMigration
            : (prev?.approvedMigration ?? false),
        allowAutoRotation:
          typeof req.allowAutoRotation === 'boolean'
            ? req.allowAutoRotation
            : (prev?.allowAutoRotation ?? false),
        ...(Array.isArray(req.excludedPaths)
          ? { excludedPaths: req.excludedPaths.filter((x): x is string => typeof x === 'string') }
          : prev?.excludedPaths !== undefined
            ? { excludedPaths: prev.excludedPaths }
            : {}),
      };
      nextConfig = {
        ...nextConfig,
        projectOverrides: {
          ...nextConfig.projectOverrides,
          [pid]: override,
        },
      };
    }

    deps.setState({
      ...state,
      config: {
        ...state.config,
        contextGuard: nextConfig,
      },
    });
    deps.getAudit().record({
      eventKind: 'reconcile',
      targetRef: typeof req.projectId === 'string' && req.projectId.trim() ? req.projectId.trim() : 'contextGuard',
      reasonCodes: ['context_config_updated'],
      outcome: `Updated contextGuard config (defaultMode=${nextConfig.defaultMode}, budget=${nextConfig.softHandoffTokenBudget})`,
      dryRun: state.config.dryRun,
    });
    await deps.persistState(now);
    return deps.buildDashboard(now);
  };

  const handleRunMigrationDryRun: ContextGuardRuntime['handleRunMigrationDryRun'] = async (input) => {
    const now = nowFn();
    const req = (input && typeof input === 'object' ? input : {}) as { projectRoot?: unknown };
    const rawRoot = typeof req.projectRoot === 'string' ? req.projectRoot.trim() : '';
    const check = validateAllowedProjectRoot(rawRoot, deps.getAllowedWorkspaceRoots());
    if (!check.ok || !check.realPath) {
      deps.getAudit().record({
        eventKind: 'reconcile',
        targetRef: rawRoot || 'unknown',
        reasonCodes: ['context_migration_dry_run_rejected', check.reason ?? 'invalid_root'],
        outcome: `Rejected migration dry-run: ${check.reason ?? 'invalid_root'}`,
        dryRun: deps.getState().config.dryRun,
      });
      await deps.persistState(now);
      throw new Error(`Invalid projectRoot: ${check.reason ?? 'invalid_root'}`);
    }

    const state = deps.getState();
    const cgCfg = getContextGuardConfig(state);
    const override = getProjectOverride(cgCfg, check.realPath);
    const inventory = await scanProjectInventory(check.realPath, {
      ...(override?.excludedPaths ? { ignorePatterns: override.excludedPaths } : {}),
      now: () => now,
    });
    const plan = await buildMigrationDryRunPlan(inventory, { now: () => now });
    cachedPlans.set(check.realPath, plan);
    cachedMigrationStats.set(check.realPath, {
      estimatedTokenSavings: plan.estimatedTokenSavings,
      conflictsCount: plan.conflictsOrAmbiguous.length,
    });

    const prev = state.projectMigrations?.[check.realPath];
    updateMigrationRecord(check.realPath, {
      projectRoot: check.realPath,
      lastDryRunAt: now,
      lastAppliedAt: prev?.lastAppliedAt ?? null,
      backupManifestPath: prev?.backupManifestPath ?? null,
      lastHandoffHash: prev?.lastHandoffHash ?? null,
      status: 'dry_run_ready',
      lastError: null,
    });
    if (plan.estimatedTokenSavings === 0) {
      zeroChangeSkips += 1;
    }

    deps.getAudit().record({
      eventKind: 'reconcile',
      targetRef: basename(check.realPath) || check.realPath,
      reasonCodes: ['context_migration_dry_run'],
      outcome: `Dry-run completed (actions=${plan.actions.length}, estSavings=${plan.estimatedTokenSavings}, conflicts=${plan.conflictsOrAmbiguous.length}, aiCalls=${plan.aiCallsMade})`,
      dryRun: true,
    });
    await deps.persistState(now);

    return {
      dashboard: deps.buildDashboard(now),
      dryRunPlanSummary: {
        planId: plan.planId,
        projectRoot: check.realPath,
        actionsCount: plan.actions.length,
        estimatedTokenSavings: plan.estimatedTokenSavings,
        conflictsCount: plan.conflictsOrAmbiguous.length,
        warningsCount: plan.inventory.warnings.length,
        aiCallsMade: plan.aiCallsMade,
      },
    };
  };

  const handleApplyMigration: ContextGuardRuntime['handleApplyMigration'] = async (input) => {
    const now = nowFn();
    const req = (input && typeof input === 'object' ? input : {}) as { projectRoot?: unknown };
    const rawRoot = typeof req.projectRoot === 'string' ? req.projectRoot.trim() : '';
    const check = validateAllowedProjectRoot(rawRoot, deps.getAllowedWorkspaceRoots());
    if (!check.ok || !check.realPath) {
      throw new Error(`Invalid projectRoot: ${check.reason ?? 'invalid_root'}`);
    }
    const plan = cachedPlans.get(check.realPath);
    if (!plan) {
      throw new Error('No cached dry-run plan found for projectRoot; run dry-run first');
    }

    const state = deps.getState();
    const gate = evaluateSharedSafetyGate(
      buildSafetyGateForProject('migration', check.realPath, null, true),
    );
    const prev = state.projectMigrations?.[check.realPath];
    if (!gate.allowed) {
      updateMigrationRecord(check.realPath, {
        projectRoot: check.realPath,
        lastDryRunAt: prev?.lastDryRunAt ?? now,
        lastAppliedAt: prev?.lastAppliedAt ?? null,
        backupManifestPath: prev?.backupManifestPath ?? null,
        lastHandoffHash: prev?.lastHandoffHash ?? null,
        status: 'blocked',
        lastError: gate.detail,
      });
      deps.getAudit().record({
        eventKind: 'conflict_guard',
        targetRef: basename(check.realPath) || check.realPath,
        reasonCodes: ['context_migration_blocked', gate.blockingReason ?? 'blocked'],
        outcome: `Blocked migration apply: ${gate.detail}`,
        dryRun: state.config.dryRun,
      });
      await deps.persistState(now);
      return {
        dashboard: deps.buildDashboard(now),
        result: {
          ok: false,
          status: 'rejected_unapproved',
          migrationId: null,
          backupManifestPath: null,
          modifiedPaths: [],
          createdPaths: [],
          conflicts: [],
          error: gate.detail,
        },
      };
    }

    const result = await applyMigrationPlan(plan, {
      approved: true,
      now: () => now,
      onManifestCreated: async (manifestPath) => {
        // Persist backupManifestPath BEFORE the first file swap for crash recovery.
        const currentPrev = deps.getState().projectMigrations?.[check.realPath!];
        updateMigrationRecord(check.realPath!, {
          projectRoot: check.realPath!,
          lastDryRunAt: currentPrev?.lastDryRunAt ?? now,
          lastAppliedAt: currentPrev?.lastAppliedAt ?? null,
          backupManifestPath: manifestPath,
          lastHandoffHash: currentPrev?.lastHandoffHash ?? null,
          status: 'blocked',
          lastError: 'migration_in_progress',
        });
        await deps.persistState(nowFn());

        // Re-evaluate shared safety gate after async journal persistence!
        const postJournalGate = evaluateSharedSafetyGate(
          buildSafetyGateForProject('migration', check.realPath!, null, true),
        );
        if (!postJournalGate.allowed) {
          throw new Error(`migration_safety_preempted: ${postJournalGate.detail}`);
        }
      },
    });
    const handoffAction = plan.actions.find((a) => a.kind === 'generate_handoff');
    const handoffHash = handoffAction?.plannedContent
      ? sha256Hex(handoffAction.plannedContent)
      : sha256Hex(plan.planId);

    updateMigrationRecord(check.realPath, {
      projectRoot: check.realPath,
      lastDryRunAt: prev?.lastDryRunAt ?? now,
      lastAppliedAt: result.ok ? now : (prev?.lastAppliedAt ?? null),
      backupManifestPath: result.backupManifestPath ?? deps.getState().projectMigrations?.[check.realPath]?.backupManifestPath ?? prev?.backupManifestPath ?? null,
      lastHandoffHash: result.ok ? handoffHash : (prev?.lastHandoffHash ?? null),
      status: result.ok ? 'migrated' : 'blocked',
      lastError: result.ok ? null : (result.error ?? result.status),
    });

    deps.getAudit().record({
      eventKind: 'reconcile',
      targetRef: basename(check.realPath) || check.realPath,
      reasonCodes: [result.ok ? 'context_migration_applied' : 'context_migration_failed'],
      outcome: result.ok
        ? `Applied migration (${result.createdPaths.length} created, ${result.modifiedPaths.length} modified)`
        : `Migration apply failed: ${result.error ?? result.status}`,
      dryRun: false,
    });
    await deps.persistState(now);

    return {
      dashboard: deps.buildDashboard(now),
      result,
    };
  };

  const handleRollbackMigration: ContextGuardRuntime['handleRollbackMigration'] = async (input) => {
    const now = nowFn();
    const req = (input && typeof input === 'object' ? input : {}) as { projectRoot?: unknown };
    const rawRoot = typeof req.projectRoot === 'string' ? req.projectRoot.trim() : '';
    const check = validateAllowedProjectRoot(rawRoot, deps.getAllowedWorkspaceRoots());
    if (!check.ok || !check.realPath) {
      throw new Error(`Invalid projectRoot: ${check.reason ?? 'invalid_root'}`);
    }
    const state = deps.getState();
    const prev = state.projectMigrations?.[check.realPath];
    if (!prev?.backupManifestPath) {
      throw new Error('No backup manifest recorded for projectRoot');
    }

    // Enforce shared safety gate on rollback too (blocks in dryRun, manualPaused, quotaLatched, etc.).
    const rollbackGate = evaluateSharedSafetyGate(
      buildSafetyGateForProject('migration', check.realPath, null, true),
    );
    if (!rollbackGate.allowed) {
      deps.getAudit().record({
        eventKind: 'conflict_guard',
        targetRef: basename(check.realPath) || check.realPath,
        reasonCodes: ['context_migration_rollback_blocked', rollbackGate.blockingReason ?? 'blocked'],
        outcome: `Blocked migration rollback: ${rollbackGate.detail}`,
        dryRun: state.config.dryRun,
      });
      await deps.persistState(now);
      return {
        dashboard: deps.buildDashboard(now),
        result: {
          ok: false,
          restoredPaths: [],
          removedPaths: [],
          verifiedHashes: 0,
          errors: [rollbackGate.detail],
        },
      };
    }

    const result = await rollbackMigration(prev.backupManifestPath, {
      expectedProjectRoot: check.realPath,
    });
    updateMigrationRecord(check.realPath, {
      ...prev,
      status: result.ok ? 'rolled_back' : 'blocked',
      lastError: result.ok ? null : result.errors.join('; '),
    });
    if (result.ok) {
      cachedPlans.delete(check.realPath);
    }

    deps.getAudit().record({
      eventKind: 'reconcile',
      targetRef: basename(check.realPath) || check.realPath,
      reasonCodes: [result.ok ? 'context_migration_rolled_back' : 'context_migration_rollback_failed'],
      outcome: result.ok
        ? `Rolled back migration (${result.restoredPaths.length} restored, ${result.removedPaths.length} removed)`
        : `Rollback failed: ${result.errors.join('; ')}`,
      dryRun: false,
    });
    await deps.persistState(now);

    return {
      dashboard: deps.buildDashboard(now),
      result,
    };
  };

  const handleRequestRotation: ContextGuardRuntime['handleRequestRotation'] = async (input) => {
    const now = nowFn();
    const req = (input && typeof input === 'object' ? input : {}) as {
      projectId?: unknown;
      runId?: unknown;
      reason?: unknown;
      handoffPath?: unknown;
      handoffHash?: unknown;
    };
    const projectId = typeof req.projectId === 'string' ? req.projectId.trim() : '';
    const runId = typeof req.runId === 'string' ? req.runId.trim() : '';
    if (!projectId || !runId) {
      throw new Error('projectId and runId are required');
    }

    const binding = deps.rotationEngine.getCoordinatorBinding(projectId, runId);
    const worktreeId = binding?.worktreeId ?? '';
    const surface = binding?.surface ?? 'chat';
    const isNativeChat = surface === 'chat';
    const safetyGate = buildSafetyGateForProject('rotation', projectId, runId, true);
    const rotationId = `rot_${now}_${sha256Hex(`${projectId}:${runId}:${now}`).slice(0, 8)}`;

    let res = deps.rotationEngine.requestRotation({
      rotationId,
      projectId,
      worktreeId,
      role: 'coordinator',
      oldRunId: runId,
      oldSessionId: binding?.coordinatorSessionId ?? null,
      oldHandle: binding?.coordinatorHandle ?? null,
      fromGeneration: binding?.generation ?? 1,
      launchOperationId: `op_${rotationId}`,
      fenceRequestId: `fence_${rotationId}`,
      safetyGate,
      now,
    });

    // If allowed by safety gate and target is Native Chat (Orca 1.4.321 lacks hard fence CLI),
    // advance through legal drain/prepare/fence checks so it fails closed at `native_chat_hard_fence_unavailable`.
    if (res.ok && res.record && isNativeChat && deps.listWorkersStrict && deps.listSessionsStrict) {
      const startRes = deps.rotationEngine.startDrain({
        rotationId: res.record.rotationId,
        generation: res.record.fromGeneration,
        safetyGate,
        now,
      });
      if (startRes.ok && startRes.record) {
        res = startRes;
        const [wRes, sRes, tRes, gRes] = await Promise.all([
          deps.listWorkersStrict(),
          deps.listSessionsStrict(),
          deps.listRunTasksStrict
            ? deps.listRunTasksStrict(runId)
            : Promise.resolve({ ok: true as const, items: [] as OrchestrationTaskRecord[] }),
          deps.listRunGatesStrict
            ? deps.listRunGatesStrict(runId)
            : Promise.resolve({ ok: true as const, items: [] as OrchestrationGateRecord[] }),
        ]);
        // Re-evaluate shared safety gate AFTER async awaits so concurrent pause/quota stop aborts!
        const postAwaitSafetyGate = buildSafetyGateForProject('rotation', projectId, runId, true);
        const drainRes = deps.rotationEngine.evaluateDrain({
          rotationId: startRes.record.rotationId,
          generation: startRes.record.fromGeneration,
          safetyGate: postAwaitSafetyGate,
          workerListResult: wRes,
          sessionListResult: sRes,
          taskListResult: tRes.ok
            ? {
                ok: true,
                items: tRes.items.map((t) => ({
                  id: t.id,
                  status: t.status,
                  dependsOn: t.dependsOn,
                  ...(t.title !== null ? { title: t.title } : {}),
                })),
              }
            : tRes,
          gateListResult: gRes.ok
            ? {
                ok: true,
                items: gRes.items.map((g) => ({
                  id: g.id,
                  taskId: g.taskId,
                  status: g.status,
                  ...(g.title !== null ? { title: g.title } : {}),
                })),
              }
            : gRes,
          now: nowFn(),
        });
        res = drainRes;
        if (drainRes.ok && drainRes.record) {
          const state = deps.getState();
          const wsPath = extractWorkspacePathFromWorktreeId(worktreeId);
          const mig = (wsPath ? state.projectMigrations?.[wsPath] : undefined) ?? state.projectMigrations?.[projectId];
          const handoffPath =
            typeof req.handoffPath === 'string' && req.handoffPath.trim()
              ? req.handoffPath.trim()
              : 'docs/HANDOFF.md';
          const handoffHash =
            typeof req.handoffHash === 'string' && req.handoffHash.trim()
              ? req.handoffHash.trim()
              : mig?.lastHandoffHash ?? sha256Hex(`pending:${projectId}:${runId}`);

          const prepRes = deps.rotationEngine.prepareCandidate({
            rotationId: drainRes.record.rotationId,
            generation: drainRes.record.fromGeneration,
            safetyGate: postAwaitSafetyGate,
            candidate: {
              projectId,
              worktreeId,
              harness: binding?.harness ?? 'claude',
              provider: binding?.provider ?? 'unknown',
              accountFingerprint: binding?.accountFingerprint ?? null,
              model: binding?.model ?? null,
              effort: binding?.effort ?? null,
              surface,
              handoffPath,
              handoffHash,
              uncommittedStateVerified: true,
              safeRetirementFenceCapability: 'manual_confirmation_required',
            },
            now: nowFn(),
          });
          res = prepRes;
          if (prepRes.ok && prepRes.record) {
            res = deps.rotationEngine.fenceOldGeneration({
              rotationId: prepRes.record.rotationId,
              generation: prepRes.record.fromGeneration,
              safetyGate: postAwaitSafetyGate,
              fenceVerified: false,
              operatorFenceConfirmed: false,
              detail: 'Native Chat hard fence unavailable on Orca 1.4.321; operator confirmation required',
              now: nowFn(),
            });
          }
        }
      }
    }

    syncEngineToState();
    const reasonCode = sanitizeRotationReason(req.reason, 'manual_request');
    deps.getAudit().record({
      eventKind: res.ok ? 'reconcile' : 'conflict_guard',
      targetRef: `${projectId}:${runId}`,
      reasonCodes: [res.ok ? 'context_rotation_requested' : 'context_rotation_blocked', res.reason, reasonCode],
      outcome: `Rotation ${res.ok ? 'requested' : 'blocked'}: ${res.reason} (${reasonCode})`,
      dryRun: deps.getState().config.dryRun,
    });
    await deps.persistState(now);
    return {
      dashboard: deps.buildDashboard(now),
      rotation: res.record,
      ok: res.ok,
      reason: res.reason,
    };
  };

  const handleConfirmOldFence: ContextGuardRuntime['handleConfirmOldFence'] = async (input) => {
    const now = nowFn();
    const req = (input && typeof input === 'object' ? input : {}) as { rotationId?: unknown };
    const rotationId = typeof req.rotationId === 'string' ? req.rotationId.trim() : '';
    if (!rotationId) {
      throw new Error('rotationId is required');
    }
    const existing = deps.rotationEngine.getRotation(rotationId);
    if (!existing) {
      throw new Error(`Rotation not found: ${rotationId}`);
    }

    // Observe live old-session state before allowing fence confirmation (fail closed to 'unknown').
    let oldSessionState: string = 'unknown';
    if (deps.listSessionsStrict) {
      const sRes = await deps.listSessionsStrict();
      if (sRes.ok) {
        const matched = existing.oldSessionId
          ? sRes.items.find((s) => s.orcaSessionId === existing.oldSessionId)
          : undefined;
        oldSessionState = matched ? (matched.state ?? 'unknown') : 'missing';
      } else {
        oldSessionState = 'unknown';
      }
    }

    // Re-evaluate shared safety gate AFTER async session list await!
    const safetyGate = buildSafetyGateForProject(
      'rotation',
      existing.projectId,
      existing.oldRunId,
      true,
    );
    const res = deps.rotationEngine.confirmOldGenerationFenced({
      rotationId,
      generation: existing.fromGeneration,
      safetyGate,
      oldSessionState,
      operatorId: 'panel-operator',
      now: nowFn(),
    });
    syncEngineToState();
    deps.getAudit().record({
      eventKind: res.ok ? 'reconcile' : 'conflict_guard',
      targetRef: rotationId,
      reasonCodes: [res.ok ? 'context_rotation_fence_confirmed' : 'context_rotation_fence_confirm_blocked', res.reason],
      outcome: `Operator fence confirmation ${res.ok ? 'accepted' : 'blocked'}: ${res.reason}`,
      dryRun: deps.getState().config.dryRun,
    });
    await deps.persistState(now);
    return {
      dashboard: deps.buildDashboard(now),
      rotation: res.record,
      ok: res.ok,
      reason: res.reason,
    };
  };

  const handleCancelRotation: ContextGuardRuntime['handleCancelRotation'] = async (input) => {
    const now = nowFn();
    const req = (input && typeof input === 'object' ? input : {}) as {
      rotationId?: unknown;
      reason?: unknown;
    };
    const rotationId = typeof req.rotationId === 'string' ? req.rotationId.trim() : '';
    if (!rotationId) {
      throw new Error('rotationId is required');
    }
    const existing = deps.rotationEngine.getRotation(rotationId);
    if (!existing) {
      throw new Error(`Rotation not found: ${rotationId}`);
    }
    const cancelReason = sanitizeRotationReason(req.reason, 'operator_cancelled');
    const res = deps.rotationEngine.rollbackRotation({
      rotationId,
      generation: existing.fromGeneration,
      reason: cancelReason,
      now,
    });
    syncEngineToState();
    deps.getAudit().record({
      eventKind: 'reconcile',
      targetRef: rotationId,
      reasonCodes: [res.ok ? 'context_rotation_cancelled' : 'context_rotation_cancel_failed', cancelReason],
      outcome: `Rotation cancel ${res.ok ? 'completed' : 'failed'}: ${res.reason} (${cancelReason})`,
      dryRun: deps.getState().config.dryRun,
    });
    await deps.persistState(now);
    return {
      dashboard: deps.buildDashboard(now),
      rotation: res.record,
      ok: res.ok,
      reason: res.reason,
    };
  };

  return {
    collectObservations,
    getObservations: () => latestObservations,
    buildSummary,
    reconcileRotations,
    handleSetConfig,
    handleRunMigrationDryRun,
    handleApplyMigration,
    handleRollbackMigration,
    handleRequestRotation,
    handleConfirmOldFence,
    handleCancelRotation,
  };
}

export default async function activate(orca: MinimalOrcaWorkerApi): Promise<void> {
  const store = new PersistentGuardStore(orca.storage);
  const transactions = new ControlTransactionRegistry();
  const orcaUsage = new OrcaCliUsageAdapter();
  const agyUsage = new AntigravityStandaloneAdapter();
  const orchBridge = new OrcaOrchestrationCliBridge();
  const rateLimitRecovery = new TransientRateLimitRecoveryTracker();
  const rotationEngine = new GenerationRotationEngine();

  const loadedStore = await store.loadWithStatus();
  let state: PersistedGuardState = loadedStore.state;
  rotationEngine.hydrateState({
    coordinatorGenerations: state.coordinatorGenerations ?? {},
    activeRotations: state.activeRotations ?? {},
    retiredRunIds: state.retiredRunIds ?? [],
  });
  let storageHealthy = loadedStore.healthy;
  let storageLoadError: string | null = storageHealthy
    ? null
    : redactSensitiveText(loadedStore.error ?? 'storage_corrupt_fail_safe');
  if (!storageHealthy) {
    orca.log(
      `Storage load failed on activate (${storageLoadError}); holding in fail-safe dry-run and retrying on subsequent ticks.`,
    );
    void orca.host
      .call('notifications.show', {
        title: 'Usage Guard — Storage Error',
        body: `Failed to load persisted state (${storageLoadError}). Holding in fail-safe mode and retrying automatically.`,
      })
      .catch(() => {});
  }
  let audit = new AuditLogger({}, state.auditEntries);
  const workerStartedAt = Date.now();
  if (storageHealthy) {
    audit.record({
      eventKind: 'system',
      targetRef: 'worker',
      reasonCodes: ['worker_activated'],
      outcome: `Usage Guard started (dryRun=${String(state.config.dryRun)}, autoResume=${String(state.config.autoResume)})`,
      dryRun: state.config.dryRun,
    });
  } else {
    audit.record({
      eventKind: 'system',
      targetRef: 'storage',
      reasonCodes: ['storage_load_failed'],
      outcome: `Storage load failed on startup (${storageLoadError ?? 'unknown'}); retrying automatically`,
      dryRun: true,
    });
  }
  const fencedOrchBridge = {
    listWorkers: () => orchBridge.listWorkers(),
    getWorkerLaunchEffort: (dispatchId: string) => orchBridge.getWorkerLaunchEffort(dispatchId),
    getTaskStatus: (runId: string, taskId: string) => orchBridge.getTaskStatus(runId, taskId),
    getRunAuthority: (runId: string, worktreeId: string | null) =>
      orchBridge.getRunAuthority(runId, worktreeId),
    stopWorker: (dispatchId: string, retryRequestId: string | null) =>
      orchBridge.stopWorker(dispatchId, retryRequestId),
    wakeRunCoordinator: async (
      runId: string,
      subject: string,
      body: string,
      worktreeId?: string | null,
    ): Promise<boolean> => {
      const fence = rotationEngine.checkDispatchFence({
        runId,
        workspaceId: worktreeId ?? null,
      });
      if (fence?.fenced) {
        audit.record({
          eventKind: 'conflict_guard',
          targetRef: runId,
          reasonCodes: ['rotation_fence_blocked_wake', fence.reason],
          outcome: `Blocked coordinator wake on fenced run ${runId}: ${fence.reason}`,
          dryRun: state.config.dryRun,
        });
        return false;
      }
      return orchBridge.wakeRunCoordinator(runId, subject, body, worktreeId);
    },
    startWorkerRetry: async (params: Parameters<typeof orchBridge.startWorkerRetry>[0]) => {
      const fence = rotationEngine.checkDispatchFence({
        runId: params.runId,
        workspaceId: params.worktreeId,
        agent: params.agent,
        taskId: params.taskId,
        dispatchId: params.retryOfDispatchId,
      });
      if (fence?.fenced) {
        throw new Error(`Usage Guard blocked worker retry on fenced run ${params.runId} (${fence.reason})`);
      }
      return orchBridge.startWorkerRetry(params);
    },
  };
  const orchAdapter = new OrchestrationExecutionAdapter(fencedOrchBridge, {
    dryRun: storageHealthy ? state.config.dryRun : true,
    autoResume: storageHealthy ? state.config.autoResume : false,
    authorizedCallerForRun: (runId) => state.config.authorizedCallersByRun?.[runId] ?? null,
    isRunCoordinatorWorking: (runId) =>
      latestCoordinators.some((c) => c.runId === runId && c.state === 'working'),
    hasLiveCoordinatorSession: (runId) =>
      latestCoordinators.some((c) => c.runId === runId && c.sessionId !== null),
    provisionVacantRunCaller: async (runId, worktreeId) => {
      if (state.config.autoBindVacantRuns === false) return null;
      try {
        const handle = await orchBridge.provisionAndBindVacantRun(runId, worktreeId);
        if (!handle) return null;
        state = {
          ...state,
          config: {
            ...state.config,
            authorizedCallersByRun: {
              ...(state.config.authorizedCallersByRun ?? {}),
              [runId]: handle,
            },
          },
        };
        audit.record({
          eventKind: 'reconcile',
          targetRef: runId,
          reasonCodes: ['auto_bound_vacant_run'],
          outcome: `Auto-bound monitoring terminal ${handle} to vacant Run ${runId} for 24/7 auto-resume`,
          dryRun: state.config.dryRun,
        });
        await persistState(Date.now());
        return handle;
      } catch (err) {
        const msg = redactSensitiveText(err instanceof Error ? err.message : 'auto_bind_failed');
        orca.log(`Auto-bind vacant Run ${runId} failed: ${msg}`);
        return null;
      }
    },
    transactions,
  });

  let latestSnapshots: readonly UsageSnapshot[] = [];
  let latestWorkers: readonly OrchestrationWorkerSnapshot[] = [];
  let latestCoordinators: readonly PanelCoordinatorView[] = [];
  let latestStandaloneChats: readonly PanelStandaloneChatView[] = [];
  const coordinatorSessionByRun = new Map<string, string>();
  const runObjectiveCache = new Map<string, string>();
  let claudeRoutedToZai = false;
  let latestLegacyConflict: LegacyConflictCheckResult = {
    active: false,
    legacyStopActive: false,
    legacyResumeActive: false,
    launchAgentLoaded: false,
    heartbeatAt: null,
    ageMs: null,
    pendingLegacyHolds: [],
    reason: 'not_checked',
  };
  let lastUsageReadAt = 0;
  let lastTickCompletedAt: number | null = null;
  let lastError: string | null = null;
  let lastLoggedWorkerError: string | null = null;
  let lastLoggedSessionListError: string | null = null;
  let lastSessionListOk = false;
  const getEffectiveError = (): string | null => storageLoadError ?? lastError;
  let lastWallClock = Date.now();
  let lastMonotonic = performance.now();
  let tickInFlight = false;
  let pendingTickRequested = false;
  let pendingForceRefresh = false;
  let persistChain: Promise<void> = Promise.resolve();

  // Synchronous in-memory cache of latest policies for <1ms HookGuard decisions
  const terminalPolicyCache = new Map<string, PolicyEvaluation>();
  const providerPolicyCache = new Map<string, PolicyEvaluation>();

  function getEffectiveProviderConfig(providerId: string): boolean {
    const entry = state.config.providers.find((p) => p.providerId === providerId);
    return entry ? entry.enabled : true;
  }

  function evaluateProviderPolicy(
    providerId: string,
    harness: string,
    sessionKey: string,
    identity: SessionIdentity,
    now: number,
  ): PolicyEvaluation {
    if (!state.config.enabled || !getEffectiveProviderConfig(providerId)) {
      return {
        activeStopReasons: [],
        waivedStopReasons: [],
        shouldStop: false,
        eligibleForAutoResume: false,
        resumeBlockers: ['control_disabled'],
      };
    }

    const snap = latestSnapshots.find((s) => s.provider === providerId) ?? null;
    const providerRules = selectQuotaRulesForIdentity(state.config.quotaRules, identity);
    const latches = providerRules
      .map((r) => state.quotaLatches[r.quotaKey])
      .filter((l): l is QuotaLatchState => l !== undefined);

    return evaluateTargetPolicy({
      sessionKey,
      identity,
      scheduleRules: state.config.scheduleRules,
      quotaLatches: latches,
      requiredQuotaKeys: providerRules.map((r) => r.quotaKey),
      usageSnapshot: snap,
      hasQuotaRules: providerRules.length > 0,
      manualPaused:
        state.manualPausedTargets.includes(sessionKey) ||
        state.manualPausedTargets.includes(providerId) ||
        state.manualPausedTargets.includes('*'),
      overrides: state.overrides,
      freshnessConfig: state.config.freshness,
      now,
    });
  }

  function buildDashboard(now: number): DashboardSnapshot {
    const usageWithFreshness: UsageWithFreshness[] = latestSnapshots.map((snapshot) => ({
      snapshot,
      freshness: evaluateFreshness(snapshot, now, state.config.freshness),
    }));

    // Show active/live workers and any worker tracked by Usage Guard (avoid flooding UI with hundreds of historical exited rows)
    const relevantWorkers = latestWorkers.filter(
      (w) =>
        w.liveness === 'live' ||
        w.outcome === 'in_progress' ||
        state.trackedOrchestration[w.dispatchId] !== undefined,
    );

    const workerViews: PanelWorkerView[] = relevantWorkers.map((w) => {
      const tracked = state.trackedOrchestration[w.dispatchId];
      const effectiveAgent = w.agent ?? tracked?.agent ?? null;
      const effectiveModel = w.model ?? tracked?.model ?? null;
      const identity = inferOrchestrationWorkerIdentity(
        effectiveAgent,
        effectiveModel,
        claudeRoutedToZai,
      );
      const policy = evaluateProviderPolicy(identity.provider, identity.harness, w.dispatchId, identity, now);
      const isWorker = w.role === 'worker';
      return {
        dispatchId: w.dispatchId,
        runId: w.runId,
        taskId: w.taskId,
        worktreeId: w.worktreeId,
        terminalHandle: w.terminalHandle ?? null,
        projectName: w.projectName ?? null,
        workspaceName: w.workspaceName ?? null,
        threadTitle: w.threadTitle ?? null,
        agent: effectiveAgent,
        model: effectiveModel,
        surfaceClass: isWorker ? 'orchestration_chat_worker' : 'coordinator_chat',
        state: `${w.outcome ?? 'unknown'} (${w.activity ?? w.liveness ?? 'unknown'})`,
        controllable: canStopOrchestrationWorker(w),
        trackedByGuard: tracked !== undefined,
        stopConfirmed: tracked?.stopConfirmedAt !== null && tracked !== undefined,
        replacementDispatchId: tracked?.replacementDispatchId ?? null,
        resumeUncertain: tracked?.resumeUncertain ?? false,
        holdReason: tracked?.holdReason ?? null,
        stopReasons: policy.activeStopReasons.map((r) => r.code),
        lastError: tracked?.resumeError ?? tracked?.stopError ?? null,
      };
    });

    const allActiveStopCodes = Array.from(
      new Set([
        ...Array.from(providerPolicyCache.values()).flatMap((p) =>
          p.activeStopReasons.map((r) => r.code),
        ),
        ...workerViews.flatMap((w) => w.stopReasons),
      ]),
    );
    const hasStaleCache = usageWithFreshness.some(
      (u) => u.snapshot.status === 'ok' && u.freshness.state === 'stale',
    );
    const hasTrackedPending =
      Object.values(state.trackedOrchestration).some(
        (t) => t.stopConfirmedAt !== null && t.replacementDispatchId === null,
      ) ||
      Object.values(state.trackedStandaloneChats ?? {}).some((t) => t.stopConfirmedAt !== null);
    const isResuming = Object.values(state.trackedOrchestration).some(
      (t) => t.replacementDispatchId !== null,
    );

    const effectiveError = getEffectiveError();
    const statusKind: StatusBarStateKind = resolveStatusBarStateKind({
      dryRun: state.config.dryRun,
      legacySkillActive: latestLegacyConflict.active,
      hasStaleCache,
      hasError: effectiveError !== null,
      isResuming,
      waitingReset: hasTrackedPending,
      activeStopCodes: allActiveStopCodes,
    });

    // Aggregate next schedule transition across all configured targets (not literal '*')
    const candidateTargets = state.config.providers.map((p) => ({
      provider: p.providerId,
      harness: p.providerId,
    }));
    const transitions = candidateTargets
      .map((target) => findNextScheduleTransition(state.config.scheduleRules, target, now, 168))
      .filter((ts): ts is number => ts !== null);
    const nextTransitionAt = transitions.length > 0 ? Math.min(...transitions) : null;

    const monitor = state.healthMonitor ?? createDefaultHealthMonitorState();
    const nextResetTarget = getNextResetHealthCheckTarget(monitor, now);
    const enabledQuotaKeys = state.config.quotaRules
      .filter((r) => r.enabled)
      .map((r) => r.quotaKey);
    const scheduledResetChecks = getScheduledResetChecks({
      monitorState: monitor,
      snapshots: latestSnapshots,
      enabledQuotaKeys,
      now,
    });
    const health: GuardHealthSummary = {
      healthy:
        storageHealthy &&
        effectiveError === null &&
        state.config.enabled &&
        !state.config.dryRun &&
        !latestLegacyConflict.active &&
        !hasStaleCache,
      storageHealthy,
      startedAt: workerStartedAt,
      lastTickAt: lastTickCompletedAt ?? state.lastReconciledAt,
      lastUsageReadAt: lastUsageReadAt > 0 ? lastUsageReadAt : null,
      lastResetCheckAt: monitor.lastResetCheckAt,
      lastResetCheckStatus: monitor.lastResetCheckStatus,
      lastResetCheckSummary: monitor.lastResetCheckSummary,
      nextResetCheckAt: nextResetTarget?.at ?? null,
      nextResetCheckProvider: nextResetTarget?.provider ?? null,
      scheduledResetChecks,
    };

    return {
      generatedAt: now,
      statusKind,
      health,
      config: state.config,
      legacyConflict: {
        active: latestLegacyConflict.active,
        legacyStopActive: latestLegacyConflict.legacyStopActive,
        legacyResumeActive: latestLegacyConflict.legacyResumeActive,
        launchAgentLoaded: latestLegacyConflict.launchAgentLoaded,
        heartbeatAgeMs: latestLegacyConflict.ageMs,
        pendingLegacyHolds: latestLegacyConflict.pendingLegacyHolds,
        reason: latestLegacyConflict.reason,
      },
      usage: usageWithFreshness,
      latches: Object.values(state.quotaLatches),
      workers: workerViews,
      coordinators: latestCoordinators,
      standaloneChats: latestStandaloneChats,
      overrides: state.overrides,
      manualPausedTargets: state.manualPausedTargets,
      nextTransitionAt,
      supportMatrix: AGENT_CAPABILITY_MATRIX,
      auditEntries: audit.list(),
      lastError: effectiveError,
      contextGuard: contextGuardRuntime.buildSummary(),
    };
  }

  function getKnownWorkspaceRoots(): readonly string[] {
    const roots = new Set<string>();
    for (const c of latestCoordinators) {
      const p = extractWorkspacePathFromWorktreeId(c.worktreeId);
      if (p) roots.add(p);
    }
    for (const b of rotationEngine.listCoordinatorBindings()) {
      const p = extractWorkspacePathFromWorktreeId(b.worktreeId);
      if (p) roots.add(p);
    }
    for (const w of latestWorkers) {
      const p = extractWorkspacePathFromWorktreeId(w.worktreeId);
      if (p) roots.add(p);
    }
    // NEVER seed allowed roots from unverified projectOverrides or projectMigrations keys!
    return [...roots];
  }

  function getSafetyFlagsForProject(projectId: string | null, runId: string | null) {
    const now = Date.now();
    const binding = projectId && runId ? rotationEngine.getCoordinatorBinding(projectId, runId) : null;
    const providerPol = binding ? providerPolicyCache.get(binding.provider) : undefined;
    const allPols = providerPol ? [providerPol] : Array.from(providerPolicyCache.values());
    const hasStaleCache = latestSnapshots.some(
      (s) => s.status === 'ok' && evaluateFreshness(s, now, state.config.freshness).state === 'stale',
    );
    const manualPaused =
      state.manualPausedTargets.includes('*') ||
      (projectId !== null && state.manualPausedTargets.includes(projectId)) ||
      (runId !== null && state.manualPausedTargets.includes(runId)) ||
      allPols.some((p) => p.activeStopReasons.some((r) => r.kind === 'manual_pause'));
    const quotaLatched =
      allPols.some((p) => p.activeStopReasons.some((r) => r.kind === 'quota')) ||
      Object.values(state.quotaLatches).some((l) => l.latched);
    const scheduleStopped = allPols.some((p) =>
      p.activeStopReasons.some((r) => r.kind === 'schedule'),
    );
    const staleSafetyActive =
      (hasStaleCache && state.config.freshness.staleSafetyAction === 'fail_safe_stop') ||
      allPols.some((p) => p.activeStopReasons.some((r) => r.kind === 'stale_safety'));
    return {
      manualPaused,
      legacyConflictActive: latestLegacyConflict.active,
      quotaLatched,
      scheduleStopped,
      staleSafetyActive,
      dryRun: state.config.dryRun || !storageHealthy,
    };
  }

  const contextGuardRuntime = createContextGuardRuntime({
    getState: () => state,
    setState: (next) => {
      state = next;
    },
    persistState,
    getAudit: () => audit,
    rotationEngine,
    getAllowedWorkspaceRoots: getKnownWorkspaceRoots,
    getSafetyFlagsForProject,
    listWorkersStrict: async () => {
      try {
        const items = await orchBridge.listWorkers();
        return { ok: true, items };
      } catch (err) {
        return { ok: false, error: redactSensitiveText(err instanceof Error ? err.message : 'worker_list_failed') };
      }
    },
    listSessionsStrict: async () => {
      const res = await orchBridge.listAgentSessionMetadataStrict();
      if (!res.ok) return { ok: false, error: redactSensitiveText(res.error) };
      return {
        ok: true,
        items: Array.from(res.sessions.values()).map((s) => ({
          orcaSessionId: s.orcaSessionId,
          state: s.state,
        })),
      };
    },
    listRunTasksStrict: async (runId) => {
      const res = await orchBridge.listRunTasksStrict(runId);
      return res.ok ? { ok: true, items: res.tasks } : res;
    },
    listRunGatesStrict: async (runId) => {
      const res = await orchBridge.listRunGatesStrict(runId);
      return res.ok ? { ok: true, items: res.gates } : res;
    },
    buildDashboard,
  });

  // Restore latestCoordinators view from persistent bindings immediately on activate (Gap #1)
  latestCoordinators = rotationEngine
    .listCoordinatorBindings()
    .filter((b) => b.status !== 'retired')
    .map((b) => ({
      runId: b.runId,
      projectName: b.projectId,
      workspaceName: null,
      worktreeId: b.worktreeId || null,
      sessionId: b.coordinatorSessionId,
      agent: b.harness || null,
      state: b.status === 'active' ? null : b.status,
      threadTitle: null,
      activeWorkerCount: 0,
    }));

  async function persistState(now: number): Promise<void> {
    const write = persistChain.then(async () => {
      state = {
        ...state,
        overrides: pruneExpiredOverrides(state.overrides, now),
        auditEntries: audit.list(),
        lastReconciledAt: now,
      };
      if (!storageHealthy) {
        return;
      }
      await store.save(state);
    });
    persistChain = write.catch((err) => {
      lastError = redactSensitiveText(err instanceof Error ? err.message : 'storage_save_failed');
      orca.log(`Storage save failed: ${lastError}`);
    });
    return write;
  }

  async function syncSettingsFromOrca(): Promise<void> {
    const raw: Record<string, unknown> = await orca.settings
      .get()
      .catch((): Record<string, unknown> => ({}));
    const nextCfg: PersistedUserConfig = {
      ...state.config,
      dryRun: storageHealthy
        ? typeof raw['dryRun'] === 'boolean'
          ? raw['dryRun']
          : state.config.dryRun
        : true,
      autoResume: storageHealthy
        ? typeof raw['autoResume'] === 'boolean'
          ? raw['autoResume']
          : state.config.autoResume
        : false,
      allowContinuationPrompt:
        typeof raw['allowContinuationPrompt'] === 'boolean'
          ? raw['allowContinuationPrompt']
          : state.config.allowContinuationPrompt,
      readIntervalSeconds:
        typeof raw['readIntervalSeconds'] === 'number' && raw['readIntervalSeconds'] >= 15
          ? raw['readIntervalSeconds']
          : state.config.readIntervalSeconds,
      freshness: {
        ...state.config.freshness,
        staleThresholdMs:
          typeof raw['staleThresholdMinutes'] === 'number' && raw['staleThresholdMinutes'] >= 1
            ? raw['staleThresholdMinutes'] * 60_000
            : state.config.freshness.staleThresholdMs,
        staleSafetyAction:
          raw['staleSafetyAction'] === 'fail_safe_stop'
            ? 'fail_safe_stop'
            : raw['staleSafetyAction'] === 'warn_and_block_resume'
              ? 'warn_and_block_resume'
              : state.config.freshness.staleSafetyAction,
      },
      locale:
        raw['locale'] === 'en' || raw['locale'] === 'ja' || raw['locale'] === 'auto'
          ? raw['locale']
          : state.config.locale,
      statusBarMode:
        raw['statusBarMode'] === 'icon_only' ||
        raw['statusBarMode'] === 'compact' ||
        raw['statusBarMode'] === 'detailed'
          ? raw['statusBarMode']
          : state.config.statusBarMode,
    };
    state = { ...state, config: nextCfg };
    orchAdapter.updateOptions({
      dryRun: nextCfg.dryRun,
      autoResume: nextCfg.autoResume,
    });
  }

  const hookGuard = new HookGuard({
    get dryRun() {
      return state.config.dryRun || !state.config.enabled || latestLegacyConflict.active;
    },
    transactions,
    getPolicyForTerminal: (terminalId) => terminalPolicyCache.get(terminalId) ?? null,
    getPolicyForLaunch: (_wsId, providerOrAgent) =>
      providerPolicyCache.get(providerOrAgent) ?? null,
    getRotationFence: (target) => rotationEngine.checkDispatchFence(target),
  });

  // Register synchronous preventive hooks
  disposables.push(
    orca.hooks.on('agent.launch.before', (event, next) => {
      const agent = typeof event['agent'] === 'string' ? event['agent'] : 'unknown';
      const terminalId = typeof event['terminalId'] === 'string' ? event['terminalId'] : null;
      const command = typeof event['command'] === 'string' ? event['command'] : '';
      const env =
        event['env'] && typeof event['env'] === 'object'
          ? (event['env'] as Record<string, string | undefined>)
          : {};

      const resolved = resolveLaunchIdentity({ agent, command, env, surface: 'terminal' });
      if (terminalId) {
        state = {
          ...state,
          observedIdentities: { ...state.observedIdentities, [terminalId]: resolved },
        };
      }

      // Use resolved.provider (and pool-specific key for Antigravity Gemini vs 3P)
      // so Claude+Anthropic is never blocked by Z.ai quota and Antigravity 3P (Sonnet) is never blocked by Gemini quota
      const launchPolicyKey =
        resolved.provider === 'antigravity'
          ? (() => {
              const pool = classifyAntigravityModelPool(resolved.model);
              return pool === 'gemini' || pool === '3p' ? `antigravity:${pool}` : 'antigravity';
            })()
          : resolved.provider;
      const decision = hookGuard.onAgentLaunchBefore({
        workspaceId: typeof event['workspaceId'] === 'string' ? event['workspaceId'] : null,
        agent: launchPolicyKey,
        // Pass authoritative harness (NEVER billing provider like 'zai-glm') to rotation fence.
        fenceAgent: resolved.harness,
        sessionId: typeof event['sessionId'] === 'string' ? event['sessionId'] : null,
        runId: typeof event['runId'] === 'string' ? event['runId'] : null,
        taskId: typeof event['taskId'] === 'string' ? event['taskId'] : null,
        dispatchId: typeof event['dispatchId'] === 'string' ? event['dispatchId'] : null,
      });
      if (decision.action === 'deny') {
        audit.record({
          eventKind: 'hook_deny',
          targetRef: `launch:${agent}:${resolved.provider}`,
          reasonCodes: [decision.deny],
          outcome: 'denied',
          dryRun: state.config.dryRun,
        });
        return { deny: decision.deny };
      }
      return next(event);
    }),
  );

  disposables.push(
    orca.hooks.on('terminal.send', (event, next) => {
      const decision = hookGuard.onTerminalSend({
        terminalId: String(event['terminalId'] ?? ''),
        text: String(event['text'] ?? ''),
        enter: Boolean(event['enter']),
      });
      return decision.action === 'deny' ? { deny: decision.deny } : next(event);
    }),
  );

  disposables.push(
    orca.hooks.on('agent.prompt.before', (event, next) => {
      const decision = hookGuard.onAgentPromptBefore({
        terminalId: String(event['terminalId'] ?? ''),
        prompt: String(event['prompt'] ?? ''),
      });
      return decision.action === 'deny' ? { deny: decision.deny } : next(event);
    }),
  );

  disposables.push(
    orca.hooks.on('agent.tool.before', (event, next) => {
      const decision = hookGuard.onAgentToolBefore({
        ...(typeof event['terminalId'] === 'string' ? { terminalId: event['terminalId'] } : {}),
        workspaceId: typeof event['workspaceId'] === 'string' ? event['workspaceId'] : null,
        sessionId: typeof event['sessionId'] === 'string' ? event['sessionId'] : null,
        runId: typeof event['runId'] === 'string' ? event['runId'] : null,
        taskId: typeof event['taskId'] === 'string' ? event['taskId'] : null,
        dispatchId: typeof event['dispatchId'] === 'string' ? event['dispatchId'] : null,
        agent: String(event['agent'] ?? ''),
      });
      return decision.action === 'deny' ? { deny: decision.deny } : next(event);
    }),
  );

  async function runTick(forceUsageRefresh = false): Promise<void> {
    if (tickInFlight) {
      pendingTickRequested = true;
      if (forceUsageRefresh) pendingForceRefresh = true;
      return;
    }
    tickInFlight = true;
    try {
      const nowWall = Date.now();
      const nowMono = performance.now();
      const wokeFromSleep = Math.abs(nowWall - lastWallClock - (nowMono - lastMonotonic)) > 5_000;
      lastWallClock = nowWall;
      lastMonotonic = nowMono;

      if (wokeFromSleep) {
        audit.record({
          eventKind: 'reconcile',
          targetRef: 'worker',
          reasonCodes: ['sleep_wake_or_clock_jump'],
          outcome: 'reconciling_after_wake',
          dryRun: state.config.dryRun,
        });
      }

      if (!storageHealthy) {
        const retried = await store.loadWithStatus();
        if (retried.healthy) {
          state = retried.state;
          rotationEngine.hydrateState({
            coordinatorGenerations: state.coordinatorGenerations ?? {},
            activeRotations: state.activeRotations ?? {},
            retiredRunIds: state.retiredRunIds ?? [],
          });
          storageHealthy = true;
          storageLoadError = null;
          audit = new AuditLogger({}, state.auditEntries);
          audit.record({
            eventKind: 'system',
            targetRef: 'storage',
            reasonCodes: ['storage_recovered'],
            outcome: `Storage recovered on retry (dryRun=${String(state.config.dryRun)}, autoResume=${String(state.config.autoResume)})`,
            dryRun: state.config.dryRun,
          });
          orchAdapter.updateOptions({
            dryRun: state.config.dryRun,
            autoResume: state.config.autoResume,
          });
          orca.log('Storage recovered on retry; restored persisted Usage Guard state.');
          void orca.host
            .call('notifications.show', {
              title: 'Usage Guard — Recovered',
              body: `Persisted state restored (dryRun=${String(state.config.dryRun)}, autoResume=${String(state.config.autoResume)}).`,
            })
            .catch(() => {});
        } else {
          storageLoadError = redactSensitiveText(retried.error ?? 'storage_corrupt_fail_safe');
        }
      }

      await syncSettingsFromOrca();
      latestLegacyConflict = await checkLegacySkillConflict({ now: nowWall });

      // 1. Refresh usage snapshots on interval, wake, or due post-reset health check
      const dueResetCheck = hasDueResetHealthCheck(
        state.healthMonitor ?? createDefaultHealthMonitorState(),
        nowWall,
      );
      if (
        forceUsageRefresh ||
        wokeFromSleep ||
        dueResetCheck ||
        nowWall - lastUsageReadAt >= state.config.readIntervalSeconds * 1000
      ) {
        const [orcaSnaps, agySnaps, routedZai] = await Promise.all([
          orcaUsage.readSnapshots(nowWall),
          agyUsage.readSnapshots(nowWall),
          isClaudeSettingsRoutedToZai(),
        ]);
        claudeRoutedToZai = routedZai;
        const DIRECT_FALLBACK_AGE_MS = 120_000;
        const needsDirectRefresh = (providerId: string): boolean => {
          const s = orcaSnaps.find((x) => x.provider === providerId);
          if (!s || s.status !== 'ok' || s.sourceUpdatedAt === null) return true;
          return nowWall - s.sourceUpdatedAt > DIRECT_FALLBACK_AGE_MS;
        };
        const [directCodex, directZai] = await Promise.all([
          needsDirectRefresh('codex') ? fetchCodexDirectUsage({ now: nowWall }) : Promise.resolve(null),
          needsDirectRefresh('zai-glm') ? fetchZaiDirectUsage({ now: nowWall }) : Promise.resolve(null),
        ]);
        const mergedOrca = orcaSnaps.map((s) => {
          if (s.provider === 'codex' && directCodex) {
            return s.resetCredits && !directCodex.resetCredits
              ? { ...directCodex, resetCredits: s.resetCredits }
              : directCodex;
          }
          if (s.provider === 'zai-glm' && directZai) return directZai;
          return s;
        });
        if (directCodex && !mergedOrca.some((s) => s.provider === 'codex')) {
          mergedOrca.push(directCodex);
        }
        if (directZai && !mergedOrca.some((s) => s.provider === 'zai-glm')) {
          mergedOrca.push(directZai);
        }
        latestSnapshots = [...mergedOrca, ...agySnaps];
        lastUsageReadAt = nowWall;
      }

      // 2. Update quota latches deterministically from latest snapshots (verified window rollover)
      const nextLatches: Record<string, QuotaLatchState> = { ...state.quotaLatches };
      for (const rule of state.config.quotaRules) {
        const providerId = rule.quotaKey.split(':')[0] ?? '';
        const snap = latestSnapshots.find((s) => s.provider === providerId) ?? null;
        const freshness = evaluateFreshness(snap, nowWall, state.config.freshness);
        const reading = snap?.windows.find((w) => w.quotaKey === rule.quotaKey);
        nextLatches[rule.quotaKey] = evaluateQuotaLatch(
          nextLatches[rule.quotaKey],
          rule,
          reading,
          freshness,
          nowWall,
          snap
            ? {
                provider: snap.provider,
                accountFingerprint: snap.accountFingerprint,
                sourceUpdatedAt: snap.sourceUpdatedAt,
                ...(snap.resetDetectionCapability !== undefined
                  ? { resetDetectionCapability: snap.resetDetectionCapability }
                  : {}),
              }
            : undefined,
        );
      }
      state = { ...state, quotaLatches: nextLatches };

      // 3. Recompute synchronous provider & terminal policy caches
      providerPolicyCache.clear();
      for (const providerCfg of state.config.providers) {
        const id: SessionIdentity = {
          harness: providerCfg.providerId,
          surface: 'chat',
          provider: providerCfg.providerId,
          accountFingerprint: 'default',
          model: null,
          confidence: 'verified',
        };
        providerPolicyCache.set(
          providerCfg.providerId,
          evaluateProviderPolicy(providerCfg.providerId, id.harness, providerCfg.providerId, id, nowWall),
        );
        if (providerCfg.providerId === 'antigravity') {
          providerPolicyCache.set(
            'antigravity:gemini',
            evaluateProviderPolicy(
              'antigravity',
              'antigravity',
              'antigravity:gemini',
              { ...id, model: 'gemini' },
              nowWall,
            ),
          );
          providerPolicyCache.set(
            'antigravity:3p',
            evaluateProviderPolicy(
              'antigravity',
              'antigravity',
              'antigravity:3p',
              { ...id, model: 'claude-sonnet' },
              nowWall,
            ),
          );
        }
      }

      terminalPolicyCache.clear();
      for (const [termId, identity] of Object.entries(state.observedIdentities)) {
        terminalPolicyCache.set(
          termId,
          evaluateProviderPolicy(identity.provider, identity.harness, termId, identity, nowWall),
        );
      }

      // 4. Discover & reconcile all orchestration workers (Native Chat & Terminal)
      try {
        latestWorkers = await orchBridge.listWorkers();
        lastError = null;
        lastLoggedWorkerError = null;
      } catch (err) {
        lastError = redactSensitiveText(err instanceof Error ? err.message : 'worker_list_failed');
        if (lastError !== lastLoggedWorkerError) {
          lastLoggedWorkerError = lastError;
          audit.record({
            eventKind: 'system',
            targetRef: 'orchestration',
            reasonCodes: ['worker_list_failed'],
            outcome: `Worker list failed: ${lastError}`,
            dryRun: state.config.dryRun,
          });
        }
      }

      // 4a. Discover coordinators using strict agent session list (Gap #1 & Gap #2).
      // On strict list failure, NEVER wipe existing `latestCoordinators` or assume 0 sessions.
      let latestAgentSessions: ReadonlyMap<string, AgentSessionMetadata> = new Map();
      lastSessionListOk = false;
      if (lastError === null) {
        try {
          const sessionListRes = await orchBridge.listAgentSessionMetadataStrict();
          if (!sessionListRes.ok) {
            const safeErr = redactSensitiveText(sessionListRes.error);
            if (safeErr !== lastLoggedSessionListError) {
              lastLoggedSessionListError = safeErr;
              audit.record({
                eventKind: 'system',
                targetRef: 'agent_sessions',
                reasonCodes: ['agent_session_list_failed'],
                outcome: `Strict agent session list failed; preserving tracked coordinators (${safeErr})`,
                dryRun: state.config.dryRun,
              });
            }
          } else {
            lastSessionListOk = true;
            lastLoggedSessionListError = null;
            latestAgentSessions = sessionListRes.sessions;

            const activeByRun = new Map<string, OrchestrationWorkerSnapshot[]>();
            for (const w of latestWorkers) {
              if (!w.runId) continue;
              const isRelevant =
                w.liveness === 'live' ||
                w.outcome === 'in_progress' ||
                state.trackedOrchestration[w.dispatchId] !== undefined;
              if (!isRelevant) continue;
              const list = activeByRun.get(w.runId) ?? [];
              list.push(w);
              activeByRun.set(w.runId, list);
            }

            const sessions = latestAgentSessions;
            const prevCoordByRun = new Map(latestCoordinators.map((c) => [c.runId, c]));
            const nextCoordsByRun = new Map<string, PanelCoordinatorView>();

            for (const [runId, runWorkers] of activeByRun) {
              const projectName = runWorkers.find((w) => w.projectName)?.projectName ?? null;
              let sessionId = coordinatorSessionByRun.get(runId) ?? null;
              let matched = sessionId ? sessions.get(sessionId) ?? null : null;
              if (matched && projectName && matched.repo && matched.repo !== projectName) {
                matched = null;
                sessionId = null;
              }

              if (!matched) {
                for (const w of runWorkers.slice(0, 2)) {
                  const candidates = await orchBridge.findCoordinatorSessionIdsForDispatch(w.dispatchId);
                  const sameProject = candidates.find((id) => {
                    const meta = sessions.get(id);
                    return meta && (!projectName || !meta.repo || meta.repo === projectName);
                  });
                  const picked = sameProject ?? candidates[0] ?? null;
                  if (picked && sessions.has(picked)) {
                    sessionId = picked;
                    matched = sessions.get(picked) ?? null;
                    coordinatorSessionByRun.set(runId, picked);
                    break;
                  }
                }
              }

              if (!matched && projectName) {
                const mainCandidates = Array.from(sessions.values())
                  .filter(
                    (s) =>
                      s.repo === projectName &&
                      (s.workspace === 'main' || s.workspace === 'master'),
                  )
                  .sort((a, b) => {
                    const aCoord = /司令|coordinator|orchestrat/i.test(a.title ?? '') ? 1 : 0;
                    const bCoord = /司令|coordinator|orchestrat/i.test(b.title ?? '') ? 1 : 0;
                    if (aCoord !== bCoord) return bCoord - aCoord;
                    const aWork = a.state === 'working' ? 1 : 0;
                    const bWork = b.state === 'working' ? 1 : 0;
                    if (aWork !== bWork) return bWork - aWork;
                    return (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
                  });
                if (mainCandidates[0]) {
                  matched = mainCandidates[0];
                  sessionId = matched.orcaSessionId;
                }
              }

              const view: PanelCoordinatorView = matched
                ? {
                    runId,
                    projectName: matched.repo ?? projectName,
                    workspaceName: matched.workspace,
                    worktreeId: matched.worktreeId,
                    sessionId: matched.orcaSessionId,
                    agent: matched.agent,
                    state: matched.state,
                    threadTitle: matched.title,
                    activeWorkerCount: runWorkers.length,
                  }
                : {
                    runId,
                    projectName,
                    workspaceName: null,
                    worktreeId: runWorkers[0]?.worktreeId ?? null,
                    sessionId: null,
                    agent: null,
                    state: null,
                    threadTitle: await (async () => {
                      let objective = runObjectiveCache.get(runId) ?? null;
                      if (!objective) {
                        objective = await orchBridge.getRunObjective(runId);
                        if (objective) runObjectiveCache.set(runId, objective);
                      }
                      return objective;
                    })(),
                    activeWorkerCount: runWorkers.length,
                  };
              nextCoordsByRun.set(runId, view);

              // Persist CoordinatorGenerationBinding (Gap #1)
              const bindingProjectId = view.projectName ?? runId;
              const existingBinding = rotationEngine.getCoordinatorBinding(bindingProjectId, runId);
              const coordIdentity = inferOrchestrationWorkerIdentity(view.agent, null, claudeRoutedToZai);
              const binding: CoordinatorGenerationBinding = {
                projectId: bindingProjectId,
                worktreeId: view.worktreeId ?? existingBinding?.worktreeId ?? '',
                runId,
                coordinatorSessionId: view.sessionId ?? existingBinding?.coordinatorSessionId ?? null,
                coordinatorHandle: existingBinding?.coordinatorHandle ?? null,
                harness: coordIdentity.harness || existingBinding?.harness || 'unknown',
                provider: coordIdentity.provider || existingBinding?.provider || 'unknown',
                accountFingerprint: existingBinding?.accountFingerprint ?? null,
                model: existingBinding?.model ?? null,
                effort: existingBinding?.effort ?? null,
                surface: existingBinding?.surface ?? 'chat',
                generation: existingBinding?.generation ?? 1,
                status: existingBinding?.status ?? 'active',
                updatedAt: nowWall,
              };
              rotationEngine.registerCoordinatorBinding(binding);
            }

            // Preserve persistent non-retired bindings even when activeWorkerCount === 0 (Gap #1)
            for (const binding of rotationEngine.listCoordinatorBindings()) {
              if (binding.status === 'retired') continue;
              if (nextCoordsByRun.has(binding.runId)) continue;
              const prev = prevCoordByRun.get(binding.runId);
              const liveSession = binding.coordinatorSessionId
                ? sessions.get(binding.coordinatorSessionId) ?? null
                : null;
              nextCoordsByRun.set(binding.runId, {
                runId: binding.runId,
                projectName: liveSession?.repo ?? prev?.projectName ?? binding.projectId,
                workspaceName: liveSession?.workspace ?? prev?.workspaceName ?? null,
                worktreeId: liveSession?.worktreeId ?? prev?.worktreeId ?? (binding.worktreeId || null),
                sessionId: liveSession?.orcaSessionId ?? binding.coordinatorSessionId ?? prev?.sessionId ?? null,
                agent: liveSession?.agent ?? prev?.agent ?? (binding.harness || null),
                state: liveSession?.state ?? (binding.status === 'active' ? prev?.state ?? null : binding.status),
                threadTitle: liveSession?.title ?? prev?.threadTitle ?? null,
                activeWorkerCount: 0,
              });
            }

            latestCoordinators = Array.from(nextCoordsByRun.values());
            const exportedEngine = rotationEngine.exportState();
            state = {
              ...state,
              coordinatorGenerations: exportedEngine.coordinatorGenerations,
              activeRotations: exportedEngine.activeRotations,
              retiredRunIds: [...(exportedEngine.retiredRunIds ?? [])],
            };
          }
        } catch {
          // Keep previous coordinator list on transient lookup failure
        }
      }

      if (state.config.enabled && storageHealthy && lastError === null) {
        const allowlist = state.config.allowedRunIds ?? [];
        const isRunInScope = (runId: string): boolean =>
          allowlist.length === 0 || allowlist.includes(runId);
        const scopedWorkers = latestWorkers.filter((w) => isRunInScope(w.runId));
        const trackedMap = new Map<string, TrackedOrchestrationWorker>();
        const outOfScopeTracked = new Map<string, TrackedOrchestrationWorker>();
        for (const [k, v] of Object.entries(state.trackedOrchestration)) {
          if (isRunInScope(v.runId)) {
            trackedMap.set(k, v);
          } else {
            outOfScopeTracked.set(k, v);
          }
        }
        const mergeTracked = (
          liveMap: ReadonlyMap<string, TrackedOrchestrationWorker>,
        ): Record<string, TrackedOrchestrationWorker> => {
          const nextObj: Record<string, TrackedOrchestrationWorker> = {};
          for (const [k, v] of outOfScopeTracked) nextObj[k] = v;
          for (const [k, v] of liveMap) nextObj[k] = v;
          return nextObj;
        };
        const orchResult = await orchAdapter.reconcileTick({
          workers: scopedWorkers,
          tracked: trackedMap,
          policyForWorker: (w) => {
            const id = inferOrchestrationWorkerIdentity(w.agent, w.model, claudeRoutedToZai);
            return evaluateProviderPolicy(id.provider, id.harness, w.dispatchId, id, Date.now());
          },
          policyForTracked: (rec) => {
            const id = inferOrchestrationWorkerIdentity(rec.agent, rec.model, claudeRoutedToZai);
            return evaluateProviderPolicy(id.provider, id.harness, rec.dispatchId, id, Date.now());
          },
          legacySkillActive: latestLegacyConflict.active,
          onStateChange: async (liveMap) => {
            state = { ...state, trackedOrchestration: mergeTracked(liveMap) };
            await persistState(Date.now());
          },
          recheckCanMutate: async (runId?: string) => {
            if (!storageHealthy || !state.config.enabled || state.config.dryRun) return false;
            const currentAllowlist = state.config.allowedRunIds ?? [];
            if (runId && currentAllowlist.length > 0 && !currentAllowlist.includes(runId)) {
              return false;
            }
            const freshConflict = await checkLegacySkillConflict({ now: Date.now() });
            latestLegacyConflict = freshConflict;
            return !freshConflict.active;
          },
        });

        state = { ...state, trackedOrchestration: mergeTracked(orchResult.nextTracked) };

        for (const ev of orchResult.events) {
          audit.record({
            eventKind:
              ev.kind === 'conflict_blocked'
                ? 'conflict_guard'
                : ev.kind === 'dry_run_skip'
                  ? ev.detail.toLowerCase().includes('stop')
                    ? 'orchestration_stop'
                    : 'orchestration_resume'
                  : ev.kind.startsWith('stop')
                    ? 'orchestration_stop'
                    : 'orchestration_resume',
            targetRef: ev.dispatchId,
            reasonCodes: [ev.kind],
            outcome: ev.detail,
            dryRun: state.config.dryRun,
          });
        }

        // Notify each Run's coordinator via structured handoff immediately after stop_confirmed
        // so coordinators can switch models (e.g. Antigravity Neon -> Antigravity Sonnet) if desired.
        if (!state.config.dryRun && !latestLegacyConflict.active) {
          const stoppedIds = orchResult.events
            .filter((ev) => ev.kind === 'stop_confirmed')
            .map((ev) => ev.dispatchId);
          if (stoppedIds.length > 0) {
            const byRun = new Map<
              string,
              { worktreeId: string | null; items: StoppedWorkerNoticeItem[] }
            >();
            for (const dispatchId of stoppedIds) {
              const live = latestWorkers.find((w) => w.dispatchId === dispatchId);
              const tracked = state.trackedOrchestration[dispatchId];
              const runId = live?.runId ?? tracked?.runId ?? '';
              if (!runId) continue;
              const worktreeId = live?.worktreeId ?? tracked?.worktreeId ?? null;
              const id = inferOrchestrationWorkerIdentity(
                live?.agent ?? tracked?.agent ?? null,
                live?.model ?? tracked?.model ?? null,
                claudeRoutedToZai,
              );
              const pol = evaluateProviderPolicy(id.provider, id.harness, dispatchId, id, nowWall);
              const entry = byRun.get(runId) ?? { worktreeId, items: [] };
              if (!entry.worktreeId && worktreeId) entry.worktreeId = worktreeId;
              entry.items.push({
                dispatchId,
                taskId: live?.taskId ?? tracked?.taskId ?? null,
                workspaceName: live?.workspaceName ?? null,
                agent: live?.agent ?? tracked?.agent ?? null,
                model: live?.model ?? tracked?.model ?? null,
                stopReasons: pol.activeStopReasons.map((r) => r.code),
              });
              byRun.set(runId, entry);
            }
            for (const [runId, group] of byRun) {
              // Only wake coordinators on quota stops (for model switching); never wake on schedule-only stops
              // so we do not wake the coordinator during a user-configured quiet/peak stop window.
              if (!shouldNotifyCoordinatorOnStop(group.items)) {
                continue;
              }
              const handoff = buildStopCoordinatorHandoff({
                runId,
                stoppedWorkers: group.items,
                snapshots: latestSnapshots,
                quotaRules: state.config.quotaRules,
              });
              const notified = await fencedOrchBridge.wakeRunCoordinator(
                runId,
                handoff.subject,
                handoff.body,
                group.worktreeId,
              );
              audit.record({
                eventKind: 'orchestration_stop',
                targetRef: runId,
                reasonCodes: [notified ? 'stop_coordinator_notified' : 'stop_coordinator_notify_failed'],
                outcome: notified
                  ? `Sent stop handoff to ${runId} for ${group.items.map((i) => i.dispatchId).join(', ')}`
                  : `Failed to send stop handoff to ${runId} for ${group.items.map((i) => i.dispatchId).join(', ')}`,
                dryRun: state.config.dryRun,
              });
            }
          }
        }

        // 4a-2. Reconcile standalone Native Chat sessions (interrupt via --now & auto-resume after reset/clear)
        if (lastSessionListOk && latestAgentSessions.size > 0) {
          const excludedSessionIds = new Set<string>();
          for (const w of latestWorkers) {
            if (w.sessionId) excludedSessionIds.add(w.sessionId);
          }
          for (const c of latestCoordinators) {
            if (c.sessionId) excludedSessionIds.add(c.sessionId);
          }
          for (const sid of coordinatorSessionByRun.values()) {
            excludedSessionIds.add(sid);
          }
          const standaloneTrackedMap = new Map<string, TrackedStandaloneChat>(
            Object.entries(state.trackedStandaloneChats ?? {}),
          );
          const standaloneRes = await reconcileStandaloneChats({
            sessions: Array.from(latestAgentSessions.values()),
            excludedSessionIds,
            tracked: standaloneTrackedMap,
            policyForSession: (s) => {
              const id = inferOrchestrationWorkerIdentity(s.agent, null, claudeRoutedToZai);
              return evaluateProviderPolicy(id.provider, id.harness, s.orcaSessionId, id, Date.now());
            },
            policyForTracked: (rec) => {
              const id = inferOrchestrationWorkerIdentity(rec.agent, null, claudeRoutedToZai);
              return evaluateProviderPolicy(id.provider, id.harness, rec.sessionId, id, Date.now());
            },
            sendMessage: (sid, text, opts) => orchBridge.sendAgentMessage(sid, text, opts),
            dryRun: state.config.dryRun,
            autoResume: state.config.autoResume,
            legacySkillActive: latestLegacyConflict.active,
            now: Date.now(),
          });
          const nextStandaloneObj: Record<string, TrackedStandaloneChat> = {};
          for (const [k, v] of standaloneRes.nextTracked) nextStandaloneObj[k] = v;
          state = { ...state, trackedStandaloneChats: nextStandaloneObj };

          for (const ev of standaloneRes.events) {
            audit.record({
              eventKind:
                ev.kind === 'standalone_resumed' || ev.kind === 'standalone_resume_failed'
                  ? 'orchestration_resume'
                  : ev.kind === 'standalone_stop_sent' ||
                      ev.kind === 'standalone_stop_failed' ||
                      ev.kind === 'standalone_stop_confirmed' ||
                      ev.kind === 'standalone_dry_run_skip'
                    ? 'interrupt'
                    : 'reconcile',
              targetRef: ev.sessionId,
              reasonCodes: [ev.kind],
              outcome: ev.detail,
              dryRun: state.config.dryRun,
            });
          }
        }
      }

      // Build panel view for active or tracked standalone chats
      if (lastError === null && lastSessionListOk && latestAgentSessions.size > 0) {
        const excluded = new Set<string>();
        for (const w of latestWorkers) {
          if (w.sessionId) excluded.add(w.sessionId);
        }
        for (const c of latestCoordinators) {
          if (c.sessionId) excluded.add(c.sessionId);
        }
        for (const sid of coordinatorSessionByRun.values()) {
          excluded.add(sid);
        }
        const trackedStandalone = state.trackedStandaloneChats ?? {};
        const views: PanelStandaloneChatView[] = [];
        for (const s of latestAgentSessions.values()) {
          const rec = trackedStandalone[s.orcaSessionId];
          if (!rec && (!isEligibleStandaloneChat(s, excluded) || s.state !== 'working')) {
            continue;
          }
          views.push({
            sessionId: s.orcaSessionId,
            projectName: s.repo ?? rec?.repo ?? null,
            workspaceName: s.workspace ?? rec?.workspace ?? null,
            worktreeId: s.worktreeId ?? rec?.worktreeId ?? null,
            agent: s.agent ?? rec?.agent ?? null,
            state: s.state,
            threadTitle: s.title ?? rec?.title ?? null,
            trackedByGuard: rec !== undefined,
            stopConfirmed: rec?.stopConfirmedAt !== null && rec?.stopConfirmedAt !== undefined,
            holdReason: rec?.holdReason ?? null,
          });
        }
        latestStandaloneChats = views;
      }

      // 4b. Post-reset automatic health checks (zero-token, anomaly-only notifications)
      const freshnessByProvider = new Map(
        latestSnapshots.map((s) => [s.provider, evaluateFreshness(s, nowWall, state.config.freshness)]),
      );
      const trackedHealthViews = Object.values(state.trackedOrchestration).map((rec) => {
        const id = inferOrchestrationWorkerIdentity(rec.agent, rec.model, claudeRoutedToZai);
        return {
          dispatchId: rec.dispatchId,
          provider: id.provider,
          stopConfirmedAt: rec.stopConfirmedAt,
          replacementDispatchId: rec.replacementDispatchId,
          resumeUncertain: rec.resumeUncertain,
          resumeError: rec.resumeError,
        };
      });
      const allowlistForWake = state.config.allowedRunIds ?? [];
      const untrackedIdleWorkers = latestWorkers
        .filter(
          (w) =>
            w.role === 'worker' &&
            w.outcome === 'in_progress' &&
            w.activity === 'done' &&
            state.trackedOrchestration[w.dispatchId] === undefined &&
            (allowlistForWake.length === 0 || allowlistForWake.includes(w.runId)),
        )
        .map((w) => {
          const id = inferOrchestrationWorkerIdentity(w.agent, w.model, claudeRoutedToZai);
          return {
            dispatchId: w.dispatchId,
            runId: w.runId,
            worktreeId: w.worktreeId,
            taskId: w.taskId,
            provider: id.provider,
          };
        });
      const thresholdByQuotaKey = new Map(
        state.config.quotaRules.map((r) => [r.quotaKey, r.stopThresholdPercent]),
      );
      const healthEval = evaluatePostResetHealthChecks({
        prevState: state.healthMonitor ?? createDefaultHealthMonitorState(),
        snapshots: latestSnapshots,
        freshnessByProvider,
        trackedWorkers: trackedHealthViews,
        untrackedIdleWorkers,
        thresholdByQuotaKey,
        storageHealthy,
        effectiveError: getEffectiveError(),
        configEnabled: state.config.enabled,
        dryRun: state.config.dryRun,
        now: nowWall,
      });
      state = { ...state, healthMonitor: healthEval.nextState };
      for (const ev of healthEval.events) {
        audit.record({
          eventKind: 'health_check',
          targetRef: ev.quotaKey,
          reasonCodes: ev.reasonCodes,
          outcome: ev.outcome,
          dryRun: state.config.dryRun,
        });
        if (ev.shouldNotify) {
          void orca.host
            .call('notifications.show', {
              title: 'Usage Guard — Health Alert',
              body: ev.outcome,
            })
            .catch(() => {});
        }
      }
      if (!latestLegacyConflict.active && state.config.autoResume) {
        for (const req of healthEval.coordinatorWakeRequests) {
          const woke = await fencedOrchBridge.wakeRunCoordinator(
            req.runId,
            `Usage Guard: ${req.provider} 5h枠リセット完了 — 停止中Worker確認`,
            `${req.provider} の5時間枠（前回ピーク ${Math.round(req.peakUsedPercent)}%）がリセットされました。未追跡のまま in_progress (done) になっている Worker (${req.dispatchIds.join(', ')}) を確認し、429等で中断していたものがあれば再開してください（意図的に待機させているものはそのままにしてください）。`,
            req.worktreeId,
          );
          audit.record({
            eventKind: 'orchestration_resume',
            targetRef: req.runId,
            reasonCodes: [woke ? 'post_reset_untracked_wake' : 'post_reset_untracked_wake_failed'],
            outcome: woke
              ? `Woke coordinator for ${req.runId} to inspect untracked idle workers: ${req.dispatchIds.join(', ')}`
              : `Failed to wake coordinator for ${req.runId} (untracked idle workers: ${req.dispatchIds.join(', ')})`,
            dryRun: state.config.dryRun,
          });
          if (!woke) {
            void orca.host
              .call('notifications.show', {
                title: 'Usage Guard — Coordinator Wake Failed',
                body: `Could not wake ${req.runId} after ${req.provider} reset for idle workers: ${req.dispatchIds.join(', ')}`,
              })
              .catch(() => {});
          }
        }
      }

      // 4c. Auto-recover Native Chat sessions (coordinators & workers) stuck on transient 429 / [1302]
      // Staggered (at most 1 per tick) with 90s->180s->360s backoff and max 3 retries/hour.
      if (
        state.config.enabled &&
        storageHealthy &&
        !state.config.dryRun &&
        state.config.autoResume &&
        !latestLegacyConflict.active &&
        lastError === null &&
        lastSessionListOk &&
        latestAgentSessions.size > 0
      ) {
        const candidates = Array.from(latestAgentSessions.values()).map((s) => {
          const agent = (s.agent ?? '').trim().toLowerCase();
          const provider =
            agent === 'claude'
              ? claudeRoutedToZai
                ? 'zai-glm'
                : 'anthropic'
              : agent === 'zcode'
                ? 'zai-glm'
                : agent || 'unknown';
          return {
            orcaSessionId: s.orcaSessionId,
            repo: s.repo,
            workspace: s.workspace,
            title: s.title,
            agent: s.agent,
            provider,
            state: s.state,
            lastAssistantMessage: s.lastAssistantMessage,
            updatedAt: s.updatedAt,
          };
        });
        const recovery = rateLimitRecovery.evaluate({
          sessions: candidates,
          isProviderStopped: (provider) => providerPolicyCache.get(provider)?.shouldStop === true,
          now: nowWall,
        });
        if (recovery.retryTarget && recovery.retryTarget.session.updatedAt !== null) {
          const { session, attemptNumber } = recovery.retryTarget;
          const errorUpdatedAt = recovery.retryTarget.session.updatedAt;
          const label = session.repo
            ? `${session.repo}${session.workspace ? `/${session.workspace}` : ''}`
            : session.orcaSessionId;
          rateLimitRecovery.markRetrySent(session.orcaSessionId, errorUpdatedAt, nowWall);
          const sent = await orchBridge.sendAgentMessage(
            session.orcaSessionId,
            'Usage Guard: 一時的なレート制限 (429/1302) からの自動復帰です。中断した直前の処理の続きを再開してください。',
          );
          audit.record({
            eventKind: 'orchestration_resume',
            targetRef: label,
            reasonCodes: [sent.ok ? 'rate_limit_1302_auto_retry' : 'rate_limit_1302_retry_failed'],
            outcome: sent.ok
              ? `Auto-retried 429/1302 stopped session (${label}, attempt ${attemptNumber}/3)`
              : `Failed to auto-retry 429/1302 session (${label}): ${sent.error ?? 'unknown'}`,
            dryRun: state.config.dryRun,
          });
        }
        for (const exhausted of recovery.exhaustedAlerts) {
          const label = exhausted.repo
            ? `${exhausted.repo}${exhausted.workspace ? `/${exhausted.workspace}` : ''}`
            : exhausted.orcaSessionId;
          audit.record({
            eventKind: 'system',
            targetRef: label,
            reasonCodes: ['rate_limit_1302_retry_exhausted'],
            outcome: `Reached 429/1302 auto-retry limit (3/hour) for ${label}; manual check needed`,
            dryRun: state.config.dryRun,
          });
          void orca.host
            .call('notifications.show', {
              title: 'Usage Guard — 429/1302 Auto-Retry Limit',
              body: `${label} hit 429/1302 repeatedly (3 retries/hour). Please check concurrency or resume manually.`,
            })
            .catch(() => {});
        }
      }

      // 4d. Zero-inference Context Observation & Rotation Safety Gate Reconciliation (NO extra timer, NO AI calls)
      try {
        const knownSessionIds = new Set<string>();
        for (const c of latestCoordinators) {
          if (c.sessionId) knownSessionIds.add(c.sessionId);
        }
        for (const w of latestWorkers) {
          if (w.sessionId) knownSessionIds.add(w.sessionId);
        }
        for (const sid of latestAgentSessions.keys()) {
          knownSessionIds.add(sid);
        }
        contextGuardRuntime.collectObservations({
          knownSessionIds,
          knownWorkspacePaths: getKnownWorkspaceRoots(),
          claudeRoutedToZai,
          now: nowWall,
        });
      } catch {
        // Context observation is strictly best-effort and never blocks Usage Guard ticks
      }
      contextGuardRuntime.reconcileRotations(nowWall);

      const exportedAfterReconcile = rotationEngine.exportState();
      state = {
        ...state,
        coordinatorGenerations: exportedAfterReconcile.coordinatorGenerations,
        activeRotations: exportedAfterReconcile.activeRotations,
      };

      lastTickCompletedAt = nowWall;
      await persistState(nowWall);

      // 5. Update Status Bar & push live dashboard snapshot to open panels
      const dashboard = buildDashboard(nowWall);
      const locale = resolveLocale(state.config.locale, orca.locale);
      const allStopCodes = Array.from(
        new Set(dashboard.workers.flatMap((w) => w.stopReasons)),
      );
      const earliestReset = latestSnapshots
        .flatMap((s) => s.windows.map((w) => w.resetsAt))
        .filter((t): t is number => t !== null && t > nowWall)
        .sort((a, b) => a - b)[0] ?? null;

      const stoppedWorkerCount = Object.values(state.trackedOrchestration).filter(
        (t) => t.stopConfirmedAt !== null && t.replacementDispatchId === null,
      ).length;

      const statusPayload = buildStatusBarPayload({
        locale,
        displayMode: state.config.statusBarMode,
        stateKind: dashboard.statusKind,
        dryRun: state.config.dryRun,
        legacySkillActive: latestLegacyConflict.active,
        hasStaleCache: dashboard.usage.some(
          (u) => u.snapshot.status === 'ok' && u.freshness.state === 'stale',
        ),
        activeStopCodes: allStopCodes,
        stoppedWorkerCount,
        usageSummary: summarizeSnapshots(latestSnapshots),
        nextResetLabel: formatShortTime(earliestReset, 'Asia/Tokyo'),
        nextTransitionLabel: formatShortTime(dashboard.nextTransitionAt, 'Asia/Tokyo'),
        errorDetail: getEffectiveError(),
      });

      await orca.host.call('statusBar.update', statusPayload).catch(() => {});
      orca.panels?.post('dashboard.updated', dashboard);
    } finally {
      tickInFlight = false;
      if (pendingTickRequested) {
        const nextForce = pendingForceRefresh;
        pendingTickRequested = false;
        pendingForceRefresh = false;
        void runTick(nextForce);
      }
    }
  }

  if (orca.commands) {
    disposables.push(
      orca.commands.register('open-panel', async () => {
        const pluginKey = await resolveOwnPluginKey();
        try {
          await execFileAsync(
            DEFAULT_ORCA_BIN,
            ['plugin', 'open', pluginKey, '--panel', 'usage-guard', '--environment', 'local', '--json'],
            { timeout: 10_000 },
          );
          return { opened: true, pluginKey, panelId: 'usage-guard' };
        } catch (err) {
          const msg = redactSensitiveText(err instanceof Error ? err.message : 'open_panel_failed');
          orca.log(`Failed to open panel (${pluginKey}): ${msg}`);
          return { opened: false, error: msg };
        }
      }),
    );
  }

  // Register Panel <-> Worker RPC handlers
  if (orca.panels) {
    disposables.push(
      orca.panels.handle('dashboard.get', async () => buildDashboard(Date.now())),
      orca.panels.handle('worker.open', async (input) => {
        const req = (input && typeof input === 'object' ? input : {}) as {
          worktreeId?: string | null;
          terminalHandle?: string | null;
        };
        const res = await orchBridge.openWorkerTarget({
          terminalHandle: typeof req.terminalHandle === 'string' ? req.terminalHandle : null,
          worktreeId: typeof req.worktreeId === 'string' ? req.worktreeId : null,
        });
        if (!res.opened) {
          throw new Error(res.error ?? 'Failed to open workspace');
        }
        return buildDashboard(Date.now());
      }),
      orca.panels.handle('worker.dismiss', async (input) => {
        const dispatchId =
          typeof input === 'string'
            ? input.trim()
            : typeof (input as { dispatchId?: unknown })?.dispatchId === 'string'
              ? String((input as { dispatchId: string }).dispatchId).trim()
              : '';
        if (!dispatchId) {
          throw new Error('dispatchId is required');
        }
        if (state.trackedOrchestration[dispatchId]) {
          const nextTracked = { ...state.trackedOrchestration };
          delete nextTracked[dispatchId];
          state = { ...state, trackedOrchestration: nextTracked };
          audit.record({
            eventKind: 'reconcile',
            targetRef: dispatchId,
            reasonCodes: ['manual_dismiss_tracked_worker'],
            outcome: `Manually dismissed tracked worker ${dispatchId} from resume standby`,
            dryRun: state.config.dryRun,
          });
          await persistState(Date.now());
          await runTick(false);
        }
        return buildDashboard(Date.now());
      }),
      orca.panels.handle('coordinator.stopNow', async (input) => {
        const req = (input && typeof input === 'object' ? input : {}) as {
          sessionId?: string | null;
          projectName?: string | null;
          runId?: string | null;
        };
        const sessionId = typeof req.sessionId === 'string' && req.sessionId.trim() ? req.sessionId.trim() : null;
        if (!sessionId) {
          throw new Error('Coordinator session ID is not available');
        }
        const res = await orchBridge.sendAgentMessage(
          sessionId,
          'ユーザー操作による一時停止指示です。今すぐ進行中のツール実行・作業を中断してターンを終了し、待機してください。このあと Usage Guard から再開通知（手動停止解除・リセット後再開・強制リスタート）が届いた場合は、そのまま再開して構いません。',
          { now: true },
        );
        const label =
          (typeof req.projectName === 'string' && req.projectName) ||
          (typeof req.runId === 'string' && req.runId) ||
          sessionId;
        audit.record({
          eventKind: 'interrupt',
          targetRef: label,
          reasonCodes: [res.ok ? 'manual_coordinator_stop_now' : 'manual_coordinator_stop_now_failed'],
          outcome: res.ok
            ? `Sent immediate --now stop to coordinator (${label})`
            : `Failed to send --now stop to coordinator (${label}): ${res.error ?? 'unknown'}`,
          dryRun: state.config.dryRun,
        });
        await persistState(Date.now());
        if (!res.ok) {
          throw new Error(res.error ?? 'Failed to stop coordinator');
        }
        return buildDashboard(Date.now());
      }),
      orca.panels.handle('standalone.stopNow', async (input) => {
        const req = (input && typeof input === 'object' ? input : {}) as {
          sessionId?: string | null;
          projectName?: string | null;
        };
        const sessionId = typeof req.sessionId === 'string' && req.sessionId.trim() ? req.sessionId.trim() : null;
        if (!sessionId) {
          throw new Error('Standalone chat session ID is not available');
        }
        const res = await orchBridge.sendAgentMessage(sessionId, STANDALONE_STOP_PROMPT, { now: true });
        const label = (typeof req.projectName === 'string' && req.projectName) || sessionId;
        audit.record({
          eventKind: 'interrupt',
          targetRef: label,
          reasonCodes: [res.ok ? 'manual_standalone_stop_now' : 'manual_standalone_stop_now_failed'],
          outcome: res.ok
            ? `Sent immediate --now stop to standalone chat (${label})`
            : `Failed to send --now stop to standalone chat (${label}): ${res.error ?? 'unknown'}`,
          dryRun: state.config.dryRun,
        });
        await persistState(Date.now());
        if (!res.ok) {
          throw new Error(res.error ?? 'Failed to stop standalone chat');
        }
        return buildDashboard(Date.now());
      }),
      orca.panels.handle('standalone.dismiss', async (input) => {
        const sessionId =
          typeof input === 'string'
            ? input.trim()
            : typeof (input as { sessionId?: unknown })?.sessionId === 'string'
              ? String((input as { sessionId: string }).sessionId).trim()
              : '';
        if (!sessionId) {
          throw new Error('sessionId is required');
        }
        const existing = state.trackedStandaloneChats ?? {};
        if (existing[sessionId]) {
          const nextStandalone = { ...existing };
          delete nextStandalone[sessionId];
          state = { ...state, trackedStandaloneChats: nextStandalone };
          audit.record({
            eventKind: 'reconcile',
            targetRef: sessionId,
            reasonCodes: ['manual_dismiss_standalone_chat'],
            outcome: `Manually dismissed standalone chat ${sessionId} from auto-resume standby`,
            dryRun: state.config.dryRun,
          });
          await persistState(Date.now());
          await runTick(false);
        }
        return buildDashboard(Date.now());
      }),
      orca.panels.handle('refresh.now', async () => {
        await runTick(true);
        return buildDashboard(Date.now());
      }),
      orca.panels.handle('guard.forceRestartAndResume', async () => {
        const now = Date.now();
        // 1. Re-load persisted state if storage was unhealthy
        if (!storageHealthy) {
          const retried = await store.loadWithStatus();
          if (retried.healthy) {
            state = retried.state;
            storageHealthy = true;
            storageLoadError = null;
            audit = new AuditLogger({}, state.auditEntries);
            orchAdapter.updateOptions({
              dryRun: state.config.dryRun,
              autoResume: state.config.autoResume,
            });
          }
        }

        // 2. Force-refresh usage & reconcile tracked workers (prunes finished tasks/runs first)
        await runTick(true);

        // 3. Wake coordinators for ALL Runs that have either idle `in_progress (done)` workers
        //    OR tracked stopped workers still waiting in standby (lifting any prior emergency/manual stop).
        const allowlist = state.config.allowedRunIds ?? [];
        const wakeByRun = new Map<
          string,
          {
            worktreeId: string | null;
            idleDispatchIds: string[];
            stoppedItems: Array<{ dispatchId: string; taskId: string | null }>;
          }
        >();
        for (const w of latestWorkers) {
          if (w.role !== 'worker') continue;
          if (w.outcome !== 'in_progress' || w.activity !== 'done') continue;
          if (allowlist.length > 0 && !allowlist.includes(w.runId)) continue;
          const entry = wakeByRun.get(w.runId) ?? {
            worktreeId: w.worktreeId,
            idleDispatchIds: [],
            stoppedItems: [],
          };
          if (!entry.worktreeId && w.worktreeId) entry.worktreeId = w.worktreeId;
          entry.idleDispatchIds.push(w.dispatchId);
          wakeByRun.set(w.runId, entry);
        }
        for (const rec of Object.values(state.trackedOrchestration)) {
          if (rec.stopConfirmedAt === null || rec.replacementDispatchId !== null) continue;
          if (allowlist.length > 0 && !allowlist.includes(rec.runId)) continue;
          const entry = wakeByRun.get(rec.runId) ?? {
            worktreeId: rec.worktreeId,
            idleDispatchIds: [],
            stoppedItems: [],
          };
          if (!entry.worktreeId && rec.worktreeId) entry.worktreeId = rec.worktreeId;
          entry.stoppedItems.push({ dispatchId: rec.dispatchId, taskId: rec.taskId });
          wakeByRun.set(rec.runId, entry);
        }

        let wokeRuns = 0;
        const failedRuns: string[] = [];
        const nextTrackedAfterWake: Record<string, TrackedOrchestrationWorker> = {
          ...state.trackedOrchestration,
        };
        for (const [runId, info] of wakeByRun) {
          const lines: string[] = [
            'ユーザー操作により Usage Guard の「強制リスタート＆全プロジェクト再開」が実行されました。過去の緊急停止・手動停止は解除されています。',
          ];
          if (info.stoppedItems.length > 0) {
            lines.push('以下の停止中 Worker を再開して作業を進めてください:');
            for (const item of info.stoppedItems) {
              lines.push(
                `- dispatch ${item.dispatchId} (task ${item.taskId ?? '?'}): orca orchestration worker-start --retry-of ${item.dispatchId}${item.taskId ? ` --task ${item.taskId}` : ''} --run ${runId}`,
              );
            }
          }
          if (info.idleDispatchIds.length > 0) {
            lines.push(
              `また in_progress (done) のまま待機している Worker (${info.idleDispatchIds.join(', ')}) があれば確認し、再開対象を動かしてください。`,
            );
          }
          const ok = await fencedOrchBridge.wakeRunCoordinator(
            runId,
            'Usage Guard: 緊急停止解除・強制リスタート — 停止中Workerを再開してください',
            lines.join('\n'),
            info.worktreeId,
          );
          if (ok) {
            wokeRuns += 1;
            for (const item of info.stoppedItems) {
              const prev = nextTrackedAfterWake[item.dispatchId];
              if (prev) {
                nextTrackedAfterWake[item.dispatchId] = {
                  ...prev,
                  coordinatorWokenAt: now,
                  holdReason: 'coordinator_woken',
                };
              }
            }
          } else {
            failedRuns.push(runId);
          }
        }
        state = { ...state, trackedOrchestration: nextTrackedAfterWake };

        audit.record({
          eventKind: 'system',
          targetRef: 'worker',
          reasonCodes: ['manual_force_restart_and_resume'],
          outcome: `Manual force restart triggered (wokeRuns=${wokeRuns}/${wakeByRun.size}${failedRuns.length > 0 ? `, failed=${failedRuns.join(',')}` : ''}); reloading plugin`,
          dryRun: state.config.dryRun,
        });
        await persistState(now);
        const snap = buildDashboard(Date.now());

        // 4. Reload plugin worker process cleanly after returning the RPC response
        setTimeout(() => {
          try {
            const child = spawn(
              DEFAULT_ORCA_BIN,
              ['plugin', 'dev', 'reload', '--environment', 'local'],
              { detached: true, stdio: 'ignore' },
            );
            child.unref();
          } catch (err) {
            orca.log(
              `Manual plugin reload failed: ${redactSensitiveText(err instanceof Error ? err.message : 'reload_failed')}`,
            );
          }
        }, 300);

        return snap;
      }),
      orca.panels.handle('config.patch', async (input) => {
        const patch = (input && typeof input === 'object' ? input : {}) as Partial<PersistedUserConfig>;
        state = {
          ...state,
          config: { ...state.config, ...patch },
        };
        // Sync overlapping host settings so the next tick never overwrites panel edits
        if (orca.settings.set) {
          if (typeof patch.dryRun === 'boolean') {
            await orca.settings.set('dryRun', patch.dryRun).catch(() => {});
          }
          if (typeof patch.autoResume === 'boolean') {
            await orca.settings.set('autoResume', patch.autoResume).catch(() => {});
          }
          if (typeof patch.locale === 'string') {
            await orca.settings.set('locale', patch.locale).catch(() => {});
          }
          if (typeof patch.statusBarMode === 'string') {
            await orca.settings.set('statusBarMode', patch.statusBarMode).catch(() => {});
          }
          if (typeof patch.readIntervalSeconds === 'number') {
            await orca.settings.set('readIntervalSeconds', patch.readIntervalSeconds).catch(() => {});
          }
          if (patch.freshness) {
            if (typeof patch.freshness.staleThresholdMs === 'number') {
              await orca.settings
                .set('staleThresholdMinutes', Math.max(1, Math.round(patch.freshness.staleThresholdMs / 60_000)))
                .catch(() => {});
            }
            if (typeof patch.freshness.staleSafetyAction === 'string') {
              await orca.settings
                .set('staleSafetyAction', patch.freshness.staleSafetyAction)
                .catch(() => {});
            }
          }
        }
        orchAdapter.updateOptions({
          dryRun: state.config.dryRun,
          autoResume: state.config.autoResume,
        });
        await persistState(Date.now());
        await runTick(false);
        return buildDashboard(Date.now());
      }),
      orca.panels.handle('schedule.upsert', async (input) => {
        const rule = input as ScheduleRule;
        const validation = validateScheduleRule(rule);
        if (!validation.valid) {
          throw new Error(`Invalid schedule rule: ${validation.errors.join(', ')}`);
        }
        const filtered = state.config.scheduleRules.filter((r) => r.id !== rule.id);
        state = {
          ...state,
          config: { ...state.config, scheduleRules: [...filtered, rule] },
        };
        await persistState(Date.now());
        await runTick(false);
        return buildDashboard(Date.now());
      }),
      orca.panels.handle('schedule.delete', async (input) => {
        const id = typeof input === 'string' ? input : String((input as { id?: string })?.id ?? '');
        state = {
          ...state,
          config: {
            ...state.config,
            scheduleRules: state.config.scheduleRules.filter((r) => r.id !== id),
          },
        };
        await persistState(Date.now());
        await runTick(false);
        return buildDashboard(Date.now());
      }),
      orca.panels.handle('quota.upsert', async (input) => {
        const rule = input as QuotaRule;
        const filtered = state.config.quotaRules.filter((r) => r.id !== rule.id);
        state = {
          ...state,
          config: { ...state.config, quotaRules: [...filtered, rule] },
        };
        await persistState(Date.now());
        await runTick(false);
        return buildDashboard(Date.now());
      }),
      orca.panels.handle('quota.delete', async (input) => {
        const id = typeof input === 'string' ? input : String((input as { id?: string })?.id ?? '');
        state = {
          ...state,
          config: {
            ...state.config,
            quotaRules: state.config.quotaRules.filter((r) => r.id !== id),
          },
        };
        await persistState(Date.now());
        await runTick(false);
        return buildDashboard(Date.now());
      }),
      orca.panels.handle('override.create', async (input) => {
        const now = Date.now();
        const req = (input ?? {}) as {
          targetScope?: TemporaryOverride['targetScope'];
          targetId?: string;
          durationMinutes?: number;
          reason?: string;
        };
        const mins = Math.max(5, Math.min(480, Number(req.durationMinutes ?? 30)));
        const ov: TemporaryOverride = {
          id: `ov_${now}`,
          createdAt: now,
          expiresAt: now + mins * 60_000,
          targetScope: req.targetScope ?? 'all',
          targetId: req.targetId ?? '*',
          waives: ['schedule', 'quota', 'stale_safety'],
          reason: (req.reason ?? 'User temporary override').slice(0, 120),
        };
        state = { ...state, overrides: [...state.overrides, ov] };
        audit.record({
          eventKind: 'override',
          targetRef: `${ov.targetScope}:${ov.targetId}`,
          reasonCodes: [`duration:${mins}m`],
          outcome: ov.reason,
          dryRun: state.config.dryRun,
        });
        await persistState(now);
        await runTick(false);
        return buildDashboard(now);
      }),
      orca.panels.handle('override.revoke', async (input) => {
        const id = typeof input === 'string' ? input : String((input as { id?: string })?.id ?? '');
        state = { ...state, overrides: state.overrides.filter((o) => o.id !== id) };
        await persistState(Date.now());
        await runTick(false);
        return buildDashboard(Date.now());
      }),
      orca.panels.handle('manual.togglePause', async (input) => {
        const target = typeof input === 'string' ? input : '*';
        const exists = state.manualPausedTargets.includes(target);
        let nextTracked = state.trackedOrchestration;
        if (exists && Object.keys(state.trackedOrchestration).length > 0) {
          // Resuming from manual pause: clear coordinatorWokenAt so coordinators get a fresh wake notice
          const cleared: Record<string, TrackedOrchestrationWorker> = {};
          for (const [k, rec] of Object.entries(state.trackedOrchestration)) {
            cleared[k] = {
              ...rec,
              coordinatorWokenAt: null,
              coordinatorWakeAttempts: 0,
              holdReason: rec.holdReason === 'manual_pause' ? null : (rec.holdReason ?? null),
            };
          }
          nextTracked = cleared;
        }
        state = {
          ...state,
          manualPausedTargets: exists
            ? state.manualPausedTargets.filter((t) => t !== target)
            : [...state.manualPausedTargets, target],
          trackedOrchestration: nextTracked,
        };
        await persistState(Date.now());
        await runTick(false);
        return buildDashboard(Date.now());
      }),
      orca.panels.handle('audit.clear', async () => {
        audit.clear();
        await persistState(Date.now());
        return buildDashboard(Date.now());
      }),
      orca.panels.handle('tracked.dismiss', async (input) => {
        const dispatchId =
          typeof input === 'string'
            ? input
            : String((input as { dispatchId?: string })?.dispatchId ?? '');
        if (dispatchId && dispatchId in state.trackedOrchestration) {
          const next = { ...state.trackedOrchestration };
          delete next[dispatchId];
          state = { ...state, trackedOrchestration: next };
          await persistState(Date.now());
          await runTick(false);
        }
        return buildDashboard(Date.now());
      }),
      orca.panels.handle('latch.reset', async (input) => {
        const quotaKey =
          typeof input === 'string'
            ? input
            : String((input as { quotaKey?: string })?.quotaKey ?? '');
        if (quotaKey && quotaKey in state.quotaLatches) {
          const next = { ...state.quotaLatches };
          delete next[quotaKey];
          state = { ...state, quotaLatches: next };
          await persistState(Date.now());
          await runTick(false);
        }
        return buildDashboard(Date.now());
      }),
      orca.panels.handle('run.bindAuthority', async (input) => {
        const req = (input && typeof input === 'object' ? input : {}) as {
          runId?: string;
          worktreeId?: string;
        };
        const runId = typeof req.runId === 'string' ? req.runId : '';
        const worktreeId = typeof req.worktreeId === 'string' ? req.worktreeId : '';
        if (!runId || !worktreeId) {
          throw new Error('runId and worktreeId are required');
        }
        const auth = await orchBridge.getRunAuthority(runId, worktreeId);
        if (auth.coordinatorHandle && auth.coordinatorHandle !== state.config.authorizedCallersByRun?.[runId]) {
          throw new Error(`Run ${runId} already has an active coordinator (${auth.coordinatorHandle})`);
        }
        const handle = await orchBridge.provisionAndBindVacantRun(runId, worktreeId);
        if (!handle) {
          throw new Error('Failed to create/bind monitoring terminal');
        }
        state = {
          ...state,
          config: {
            ...state.config,
            authorizedCallersByRun: {
              ...(state.config.authorizedCallersByRun ?? {}),
              [runId]: handle,
            },
          },
        };
        audit.record({
          eventKind: 'reconcile',
          targetRef: runId,
          reasonCodes: ['manual_bound_run_authority'],
          outcome: `Bound monitoring terminal ${handle} to Run ${runId}`,
          dryRun: state.config.dryRun,
        });
        await persistState(Date.now());
        await runTick(false);
        return buildDashboard(Date.now());
      }),
      orca.panels.handle('run.unbindAuthority', async (input) => {
        const runId =
          typeof input === 'string'
            ? input
            : String((input as { runId?: string })?.runId ?? '');
        if (runId && state.config.authorizedCallersByRun?.[runId]) {
          const next = { ...state.config.authorizedCallersByRun };
          delete next[runId];
          state = {
            ...state,
            config: { ...state.config, authorizedCallersByRun: next },
          };
          await persistState(Date.now());
          await runTick(false);
        }
        return buildDashboard(Date.now());
      }),
      orca.panels.handle('context.setConfig', (input) =>
        contextGuardRuntime.handleSetConfig(input),
      ),
      orca.panels.handle('context.runMigrationDryRun', (input) =>
        contextGuardRuntime.handleRunMigrationDryRun(input),
      ),
      orca.panels.handle('context.applyMigration', (input) =>
        contextGuardRuntime.handleApplyMigration(input),
      ),
      orca.panels.handle('context.rollbackMigration', (input) =>
        contextGuardRuntime.handleRollbackMigration(input),
      ),
      orca.panels.handle('context.requestRotation', (input) =>
        contextGuardRuntime.handleRequestRotation(input),
      ),
      orca.panels.handle('context.confirmOldFence', (input) =>
        contextGuardRuntime.handleConfirmOldFence(input),
      ),
      orca.panels.handle('context.cancelRotation', (input) =>
        contextGuardRuntime.handleCancelRotation(input),
      ),
    );
  }

  // Kick off the initial tick asynchronously so `activate()` always becomes ready
  // well within Orca's 10s worker startup readiness timeout even when CLI/network calls are slow.
  void runTick(true);
  activeTimer = setInterval(() => {
    void runTick(false);
  }, 15_000);

  orca.log('Usage Guard worker activated (Phase 4/5 integrated, dryRun default, legacy conflict guard active)');
}

export async function deactivate(): Promise<void> {
  if (activeTimer) {
    clearInterval(activeTimer);
    activeTimer = null;
  }
  while (disposables.length > 0) {
    disposables.pop()?.dispose();
  }
}
