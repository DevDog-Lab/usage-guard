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
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, relative, resolve, isAbsolute } from 'node:path';
import { performance } from 'node:perf_hooks';
import { promisify } from 'node:util';
import {
  createLightweightSemanticClassifier,
  type ExecRunner,
  type SemanticClassifierConfig,
  type SemanticClassifierEffort,
  type SemanticClassifierHarness,
} from './adapters/context/semantic-classifier.ts';
import {
  findBootstrappedSessionMetadata,
  findNewestAntigravityTranscriptForOrcaSession,
  listAntigravitySessionContexts,
  readAntigravityOrcaSessionContext,
  readClaudeSessionContext,
  readCodexSessionContext,
  readSessionMetadataForSessionId,
  snapshotHarnessTelemetryFiles,
  type AntigravityTranscriptAccumulator,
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
  extractScratchKeyFromPaneKey,
  OrcaOrchestrationCliBridge,
  type AgentModelDescriptor,
  type AgentSessionMetadata,
  type AgentSessionShowInfo,
  type LaunchFieldSource,
  type ManagedAccountInfo,
  type ManagedAccountsListResult,
  type OrchestrationGateRecord,
  type OrchestrationTaskRecord,
} from './adapters/execution/orchestration-cli.ts';
import {
  clampRemotePollIntervalSeconds,
  DEFAULT_REMOTE_POLL_INTERVAL_SECONDS,
  OrcaRemoteProxyClient,
  validateRemoteEnvironmentSelector,
  validateRemotePluginKey,
  type DiscoveredRemoteEnvironment,
} from './adapters/execution/remote-proxy.ts';
import {
  canStopOrchestrationWorker,
  OrchestrationExecutionAdapter,
  OrchestrationMutationError,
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
import { evaluateRotationEconomics } from './core/cache-policy.ts';
import {
  ContextSelfMonitor,
  type ContextSelfMonitorOptions,
} from './core/context-self-monitor.ts';
import {
  evaluateCoordinatorSwitchDecision,
  isTargetEligibleForSwitch,
  MAX_GLOBAL_SWITCH_RULES,
  MAX_PROJECT_SWITCH_RULES,
  normalizeSwitchProviderId,
  resolveEffortSupportFromModels,
  validateCoordinatorSwitchRule,
  validateSwitchTargetProfile,
  type CoordinatorSwitchRule,
  type RequestedSwitchTarget,
  type SwitchHistoryEntry,
  type SwitchTargetProfile,
  type SwitchTriggerKind,
  type TargetPolicyStatus,
} from './core/coordinator-switch.ts';
import type {
  ContextObservation,
  ObservationConfidence,
  RemainingWorkEstimate,
  RotationEconomicsInput,
  TaskRelatedness,
} from './core/context-types.ts';
import { evaluateFreshness } from './core/freshness.ts';
import {
  buildCandidateFromBinding,
  COOPERATIVE_RETIREMENT_MAX_STOP_ATTEMPTS,
  COOPERATIVE_RETIREMENT_STOP_RETRY_INTERVAL_MS,
  COORDINATOR_RETIREMENT_PROMPT,
  evaluateSharedSafetyGate,
  GenerationRotationEngine,
  isVerifiedNonWorkingSessionState,
  makeCoordinatorBindingKey,
  SAFETY_GATE_PRECEDENCE,
  verifyLaunchedSessionSettings,
  type CandidateLaunchResult,
  type CoordinatorGenerationBinding,
  type EffortSupportKind,
  type EffortVerificationStatus,
  type FieldVerificationProvenance,
  type GenerationRotationRecord,
  type PostLaunchVerificationField,
  type ProjectContextGuardMode,
  type RotationTransitionResult,
  type SharedSafetyGateInput,
  type StrictListResult,
} from './core/generation-rotation.ts';
import {
  archiveCompletedTasks,
  buildDocSearchIndex,
  DEFAULT_STATIC_BOOT_PREFIX,
  HandoffSyncController,
  ingestSettledWorkerResults,
  renderCoordinatorHandoff,
  type HandoffDecision,
  type HandoffReference,
  type HandoffState,
  type HandoffTaskItem,
  type SettledWorkerReport,
} from './core/handoff-guard.ts';
import {
  createDefaultHealthMonitorState,
  evaluatePostResetHealthChecks,
  getNextResetHealthCheckTarget,
  getScheduledResetChecks,
  hasDueResetHealthCheck,
} from './core/health-monitor.ts';
import { createUnknownIdentity, resolveLaunchIdentity } from './core/identity.ts';
import { pruneExpiredOverrides } from './core/overrides.ts';
import {
  buildTemporalConditions,
  DEFAULT_PILOT_METRICS_DIR,
  DEFAULT_UNCHANGED_HEARTBEAT_INTERVAL_MS,
  PilotTelemetryRecorder,
  sanitizeActiveTaskTitles,
  type CoordinatorAttribution,
  type PilotTelemetryConditions,
  type PilotTelemetryProviderUsage,
} from './core/pilot-telemetry.ts';
import { evaluateTargetPolicy } from './core/policy.ts';
import {
  applyMigrationPlan,
  buildMigrationDryRunPlan,
  estimateTokens,
  GENERATED_HANDOFF_MARKER,
  GENERATED_INDEX_MARKER,
  isSecretFilename,
  rollbackMigration,
  scanProjectInventory,
  sha256Hex,
  type MigrationDryRunPlan,
} from './core/project-migration.ts';
import { evaluateQuotaLatch } from './core/quota-latch.ts';
import {
  findNextScheduleTransition,
  isScheduleRuleActive,
  validateScheduleRule,
} from './core/schedule.ts';
import {
  isEligibleStandaloneChat,
  isWaitingForUsageGuardResume,
  reconcileStandaloneChats,
  STANDALONE_RESUME_PROMPT,
  STANDALONE_STOP_PROMPT,
  type TrackedStandaloneChat,
} from './core/standalone-chat.ts';
import {
  createDefaultPersistedState,
  PersistentGuardStore,
  type ContextGuardConfig,
  type PersistedGuardState,
  type PersistedProjectMigrationRecord,
  type GuardOperatingMode,
  type PersistedUserConfig,
  type ProjectContextGuardOverride,
  type RemoteControlConfig,
} from './core/store.ts';
import {
  buildStopCoordinatorHandoff,
  classifyAntigravityModelPool,
  selectQuotaRulesForIdentity,
  shouldNotifyCoordinatorOnStop,
  type StoppedWorkerNoticeItem,
} from './core/stop-handoff.ts';
import { TransientRateLimitRecoveryTracker } from './core/rate-limit-recovery.ts';
import {
  ControlTransactionRegistry,
  type RegisterTransactionInput,
} from './core/transactions.ts';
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
  DiscoveredProjectView,
  GuardHealthSummary,
  HarnessUpstreamCapabilityView,
  PanelCoordinatorView,
  PanelStandaloneChatView,
  PanelWorkerView,
  ProjectMigrationSummaryView,
  RemoteControlStatusView,
  RotationAdvisoryView,
  UsageWithFreshness,
} from './protocol.ts';
import {
  buildStatusBarPayload,
  resolveStatusBarStateKind,
  type StatusBarStateKind,
} from './ui/status-bar.ts';

interface MinimalOrcaWorkerApi {
  readonly locale?: string;
  /** Optional test-only injection for Remote Control Mode CLI proxy client. */
  readonly _remoteProxyClient?: OrcaRemoteProxyClient;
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

/**
 * Sessions that must never be auto-resumed, re-woken, 429-retried, or used to dispatch:
 * permanently retired coordinator sessions plus the old coordinator session of every active,
 * blocked, or held (rolled back with both generations held) rotation. The old chat tab does NOT
 * need to be closed — this set keeps it inert even if it stays open.
 */
export function collectFencedOrRetiredSessionIds(
  engine: GenerationRotationEngine,
): ReadonlySet<string> {
  const ids = new Set<string>([
    ...engine.getRetiredSessionIds(),
    ...engine.getFencedMismatchedSessionIds(),
  ]);
  for (const record of engine.listRotations()) {
    const isHeldRollback = record.phase === 'rolled_back' && record.holdBothGenerations;
    if (!ACTIVE_ROTATION_PHASES.has(record.phase) && record.phase !== 'blocked' && !isHeldRollback) {
      continue;
    }
    if (record.oldSessionId && record.oldSessionId.trim()) {
      ids.add(record.oldSessionId);
    }
    if (record.oldHandle && record.oldHandle.trim()) {
      ids.add(record.oldHandle);
    }
  }
  return ids;
}

const SAFE_ROTATION_IDENTIFIER_RE = /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,127}$/;

function isSafeRotationIdentifier(value: string): boolean {
  return SAFE_ROTATION_IDENTIFIER_RE.test(value) && !value.includes('..');
}

function isSafeHandoffPathForPrompt(value: string): boolean {
  const trimmed = value.trim();
  return (
    trimmed.length > 0 &&
    trimmed.length <= 260 &&
    !/[\u0000-\u001f\u007f]/.test(trimmed) &&
    !trimmed.includes('..') &&
    !isSecretFilename(basename(trimmed))
  );
}

/**
 * Bounded, redacted, single-line text for CLI / hook errors that end up in audit entries and
 * persisted rotation records.
 */
function safeErrorText(value: unknown, fallback: string): string {
  const text = value instanceof Error ? value.message : typeof value === 'string' ? value : fallback;
  const redacted = redactSensitiveText(text)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .trim();
  return redacted ? redacted.slice(0, 160) : fallback;
}

/**
 * Deterministic idempotency key shared by the pre-launch journal and the launch activation.
 */
export function buildRotationLaunchOperationId(rotationId: string): string {
  return `rot_launch_${rotationId}`;
}

export const COORDINATOR_ROLLBACK_CONTINUE_PROMPT =
  'Usage Guard: 新司令塔の起動または設定照合を完了できなかったため、世代交代を安全にロールバックしました（新セッションは隔離済みです）。現在の Run のまま作業を継続してください。';

/**
 * Returns whether Orca enforces pre-execution tool blocking during bootstrap verification.
 * Empirically verified on Orca 1.4.322: `agent.tool.before` `{ deny }` is honored for Claude Code
 * terminal sessions only; Native Chat (`surface === "chat"`) lacks pre-execution blocking for all
 * harnesses.
 */
export function hasVerifiedBootstrapPreBlock(
  surface: 'chat' | 'terminal',
  harness: string,
): boolean {
  return surface === 'terminal' && harness.trim().toLowerCase() === 'claude';
}

/**
 * Single-shot, strictly non-actionable bootstrap prompt used only when a dormant Native Chat
 * launch has not yet produced runtime telemetry. The reply text is NEVER trusted; only the
 * newly created JSONL telemetry file matching `cwd` + `nonce` is verified.
 */
export function buildVerificationBootstrapPrompt(nonce: string): string {
  return `Usage Guard 設定照合 (${nonce}): ツール実行・ファイル操作・Worker起動・コマンド実行は一切禁止です。'OK' とだけ1語返してターンを終了してください。`;
}

/**
 * Builds the concise, secret-free boot prompt for a successor coordinator. Only allow-listed,
 * validated identifiers from the rotation record are embedded (handoff path, old Run ID, carried
 * backlog task IDs) — never transcripts, raw secrets, or free-form operator text.
 */
export function buildSuccessorBootPrompt(input: {
  readonly newRunId: string;
  readonly newRunVerified: boolean;
  readonly toGeneration: number;
  readonly handoffPath: string | null;
  readonly oldRunId: string;
  readonly carriedBacklogTaskIds: readonly string[];
}): string {
  const newRunId = input.newRunVerified && isSafeRotationIdentifier(input.newRunId) ? input.newRunId : null;
  const oldRunId = isSafeRotationIdentifier(input.oldRunId) ? input.oldRunId : null;
  const handoffPath =
    input.handoffPath && isSafeHandoffPathForPrompt(input.handoffPath)
      ? input.handoffPath.trim()
      : null;
  const backlog = input.carriedBacklogTaskIds.filter(isSafeRotationIdentifier);

  const runLine = newRunId
    ? `- 最初に、自分を新しい Run に紐付けてください: \`orca orchestration run-use --id ${newRunId}\``
    : '- 新しい Run の作成を確認できませんでした。`orca orchestration run-list` で利用可能な Run を確認し、引き継ぐ Run が不明な場合はユーザーに確認してください（勝手に Run を作って進めないでください）。';
  const handoffLines = handoffPath
    ? [
        `- 引継ぎ文書を読んで現状を把握してください: \`${handoffPath}\``,
        '- 引継ぎ文書が存在しない・記載が不足している場合は、内容を推測せずユーザーに確認してください。',
      ]
    : ['- 引継ぎ文書の指定がないため、進行状況をユーザーに確認してください（推測して作業を進めないでください）。'];
  const retiredLines = oldRunId
    ? [
        `- 旧 Run \`${oldRunId}\` と旧コーディネーターの chat は退役済みです。それらへのメッセージ送信・Task の dispatch・Worker の起動・再開は行わないでください（Usage Guard により阻止されます）。`,
      ]
    : [];
  const backlogLine = `- 引き継ぐ未完了 Task（旧 Run 上の ID）: ${backlog.length > 0 ? backlog.join(', ') : 'なし'}`;

  return [
    `Usage Guard によるコーディネーターの世代交代です。あなたは第 ${input.toGeneration} 世代の後継コーディネーターとして、このワークスペースのオーケストレーションを引き継ぎます。`,
    '',
    runLine,
    ...handoffLines,
    ...retiredLines,
    backlogLine,
    '',
    `Usage Guard generation rotation: you are the successor coordinator (generation ${input.toGeneration}). ` +
      (newRunId
        ? `Run \`orca orchestration run-use --id ${newRunId}\`, `
        : 'Confirm which Run to take over, ') +
      'read the handoff document, and continue the orchestration. ' +
      (oldRunId
        ? `The old Run \`${oldRunId}\` and its chat are retired: never message, dispatch to, or resume them.`
        : 'The previous coordinator chat is retired: never message, dispatch to, or resume it.'),
  ].join('\n');
}

const MAX_CLAUDE_JSONL_FILES_PER_TICK = 24;
const MAX_CODEX_JSONL_FILES_PER_TICK = 12;
const MAX_ANTIGRAVITY_JSONL_FILES_PER_TICK = 12;
const IDLE_COORDINATOR_JSONL_WINDOW_MS = 14 * 86_400_000;
const LEDGER_MAINTENANCE_INTERVAL_MS = 10 * 60_000;
const ACTIVE_GIT_DIRTY_CHECK_INTERVAL_MS = 5 * 60_000;

export const GENERATED_ARCHIVE_MARKER = '<!-- usage-guard:generated-archive -->';

export function extractWorkspacePathFromWorktreeId(worktreeId: string | null): string | null {
  if (!worktreeId || !worktreeId.trim()) return null;
  const idx = worktreeId.indexOf('::');
  const rawPath = idx >= 0 ? worktreeId.slice(idx + 2).trim() : worktreeId.trim();
  if (!rawPath || !isAbsolute(rawPath)) return null;
  return rawPath;
}

/**
 * Resolves a canonical project identity key, preferring realpath-normalized workspace root paths
 * from `worktreeId` / `projectRoot` so same-name repositories and multi-worktree setups never collide.
 */
export function resolveCanonicalProjectKey(
  input: {
    readonly worktreeId?: string | null;
    readonly projectRoot?: string | null;
    readonly projectId?: string | null;
  },
  allowedRoots?: readonly string[],
): string {
  const normalizeAbs = (rawPath: string): string => {
    const trimmed = rawPath.trim();
    if (!trimmed || !isAbsolute(trimmed)) return '';
    if (allowedRoots && allowedRoots.length > 0) {
      const checked = validateAllowedProjectRoot(trimmed, allowedRoots);
      if (checked.ok && checked.realPath) return checked.realPath;
    }
    try {
      return realpathSync(resolve(trimmed));
    } catch {
      return resolve(trimmed);
    }
  };

  const wsPath = extractWorkspacePathFromWorktreeId(input.worktreeId ?? null);
  if (wsPath) {
    const key = normalizeAbs(wsPath);
    if (key) return key;
  }
  if (typeof input.projectRoot === 'string' && input.projectRoot.trim()) {
    const key = normalizeAbs(input.projectRoot);
    if (key) return key;
  }
  if (typeof input.projectId === 'string' && input.projectId.trim()) {
    const trimmed = input.projectId.trim();
    if (isAbsolute(trimmed)) {
      const key = normalizeAbs(trimmed);
      if (key) return key;
    }
    return trimmed;
  }
  return '';
}

/**
 * Resolves a project override by checking:
 * 1) Exact canonical real path
 * 2) Exact worktreeId
 * 3) Exact projectId (preserving legacy configs while NEVER matching bare basenames across workspaces)
 */
export function resolveProjectOverride(
  cgCfg: ContextGuardConfig,
  lookup: {
    readonly projectId?: string | null;
    readonly worktreeId?: string | null;
    readonly projectRoot?: string | null;
  },
): ProjectContextGuardOverride | null {
  const matchNormalizedAbs = (raw: string): ProjectContextGuardOverride | null => {
    if (!raw || !isAbsolute(raw)) return null;
    let targetReal: string;
    try {
      targetReal = realpathSync(resolve(raw));
    } catch {
      targetReal = resolve(raw);
    }
    for (const [k, v] of Object.entries(cgCfg.projectOverrides)) {
      if (!isAbsolute(k)) continue;
      try {
        if (realpathSync(resolve(k)) === targetReal) return v;
      } catch {
        if (resolve(k) === targetReal) return v;
      }
    }
    return null;
  };

  const canonicalKey = resolveCanonicalProjectKey(lookup);
  if (canonicalKey && cgCfg.projectOverrides[canonicalKey]) {
    return cgCfg.projectOverrides[canonicalKey]!;
  }
  if (canonicalKey && isAbsolute(canonicalKey)) {
    const absMatch = matchNormalizedAbs(canonicalKey);
    if (absMatch) return absMatch;
  }
  if (lookup.projectRoot && isAbsolute(lookup.projectRoot)) {
    if (cgCfg.projectOverrides[lookup.projectRoot]) {
      return cgCfg.projectOverrides[lookup.projectRoot]!;
    }
    const absMatch = matchNormalizedAbs(lookup.projectRoot);
    if (absMatch) return absMatch;
  }
  if (lookup.worktreeId && lookup.worktreeId.trim()) {
    const wt = lookup.worktreeId.trim();
    if (cgCfg.projectOverrides[wt]) {
      return cgCfg.projectOverrides[wt]!;
    }
  }
  if (lookup.projectId && lookup.projectId.trim()) {
    const pid = lookup.projectId.trim();
    if (cgCfg.projectOverrides[pid]) {
      return cgCfg.projectOverrides[pid]!;
    }
    if (isAbsolute(pid)) {
      const absMatch = matchNormalizedAbs(pid);
      if (absMatch) return absMatch;
    }
  }
  return null;
}

/**
 * Classifies effort configurability strictly from dynamically discovered model descriptors.
 * Returns `'unsupported_fixed'` ONLY when `effortsKnown === true && efforts.length === 0`.
 */
export function resolveEffortSupportForModel(
  models: readonly AgentModelDescriptor[] | undefined,
  model: string | null,
): EffortSupportKind {
  if (!models || models.length === 0 || !model || !model.trim()) return 'unknown';
  const target = model.trim().toLowerCase();
  const matched = models.find(
    (m) =>
      m.id.trim().toLowerCase() === target ||
      (m.resolvedModel !== null && m.resolvedModel.trim().toLowerCase() === target),
  );
  if (!matched) return 'unknown';
  if (matched.effortsKnown && matched.efforts.length === 0) return 'unsupported_fixed';
  if (matched.efforts.length > 0) return 'supported';
  return 'unknown';
}

const VALID_SEMANTIC_HARNESSES: ReadonlySet<string> = new Set([
  'claude',
  'antigravity',
  'codex',
]);
const VALID_SEMANTIC_EFFORTS: ReadonlySet<string> = new Set(['low', 'medium', 'high']);
const SAFE_SEMANTIC_MODEL_RE = /^[A-Za-z0-9._:/-]+$/;

function validateSemanticClassifierConfigInput(
  raw: unknown,
):
  | { readonly ok: true; readonly config: SemanticClassifierConfig }
  | { readonly ok: false; readonly reason: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: 'semanticClassifier_must_be_object' };
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj['enabled'] !== 'boolean') {
    return { ok: false, reason: 'semanticClassifier_enabled_must_be_boolean' };
  }
  const policyRaw = obj['policy'];
  if (!policyRaw || typeof policyRaw !== 'object' || Array.isArray(policyRaw)) {
    return { ok: false, reason: 'semanticClassifier_policy_must_be_object' };
  }
  const pObj = policyRaw as Record<string, unknown>;
  const harness = typeof pObj['harness'] === 'string' ? pObj['harness'].trim() : '';
  if (!VALID_SEMANTIC_HARNESSES.has(harness)) {
    return { ok: false, reason: 'semanticClassifier_invalid_harness' };
  }
  const provider = typeof pObj['provider'] === 'string' ? pObj['provider'].trim() : '';
  if (!provider) {
    return { ok: false, reason: 'semanticClassifier_invalid_provider' };
  }
  const model = typeof pObj['model'] === 'string' ? pObj['model'].trim() : '';
  if (!model || !SAFE_SEMANTIC_MODEL_RE.test(model)) {
    return { ok: false, reason: 'semanticClassifier_invalid_model' };
  }
  let effort: SemanticClassifierEffort | null = null;
  if (pObj['effort'] === null || pObj['effort'] === undefined || pObj['effort'] === '') {
    effort = null;
  } else if (typeof pObj['effort'] === 'string' && VALID_SEMANTIC_EFFORTS.has(pObj['effort'])) {
    effort = pObj['effort'] as SemanticClassifierEffort;
  } else {
    return { ok: false, reason: 'semanticClassifier_invalid_effort' };
  }

  let maxCallsPerRun: number | undefined;
  if (obj['maxCallsPerRun'] !== undefined) {
    if (
      typeof obj['maxCallsPerRun'] !== 'number' ||
      !Number.isInteger(obj['maxCallsPerRun']) ||
      obj['maxCallsPerRun'] < 1 ||
      obj['maxCallsPerRun'] > 50
    ) {
      return { ok: false, reason: 'semanticClassifier_invalid_maxCallsPerRun' };
    }
    maxCallsPerRun = obj['maxCallsPerRun'];
  }

  let approvedProviders: string[] | undefined;
  if (obj['approvedProviders'] !== undefined) {
    if (
      !Array.isArray(obj['approvedProviders']) ||
      !obj['approvedProviders'].every((x) => typeof x === 'string' && x.trim().length > 0)
    ) {
      return { ok: false, reason: 'semanticClassifier_invalid_approvedProviders' };
    }
    approvedProviders = obj['approvedProviders'].map((x) => x.trim());
  }

  let approvedHarnesses: SemanticClassifierHarness[] | undefined;
  if (obj['approvedHarnesses'] !== undefined) {
    if (
      !Array.isArray(obj['approvedHarnesses']) ||
      !obj['approvedHarnesses'].every(
        (x) => typeof x === 'string' && VALID_SEMANTIC_HARNESSES.has(x),
      )
    ) {
      return { ok: false, reason: 'semanticClassifier_invalid_approvedHarnesses' };
    }
    approvedHarnesses = obj['approvedHarnesses'] as SemanticClassifierHarness[];
  }

  if (obj['dryRunForbidsAi'] !== undefined && typeof obj['dryRunForbidsAi'] !== 'boolean') {
    return { ok: false, reason: 'semanticClassifier_invalid_dryRunForbidsAi' };
  }

  let minConfidence: number | undefined;
  if (obj['minConfidence'] !== undefined) {
    if (
      typeof obj['minConfidence'] !== 'number' ||
      !Number.isFinite(obj['minConfidence']) ||
      obj['minConfidence'] < 0 ||
      obj['minConfidence'] > 1
    ) {
      return { ok: false, reason: 'semanticClassifier_invalid_minConfidence' };
    }
    minConfidence = obj['minConfidence'];
  }

  let maxExcerptChars: number | undefined;
  if (obj['maxExcerptChars'] !== undefined) {
    if (
      typeof obj['maxExcerptChars'] !== 'number' ||
      !Number.isInteger(obj['maxExcerptChars']) ||
      obj['maxExcerptChars'] < 100
    ) {
      return { ok: false, reason: 'semanticClassifier_invalid_maxExcerptChars' };
    }
    maxExcerptChars = obj['maxExcerptChars'];
  }

  let timeoutMs: number | undefined;
  if (obj['timeoutMs'] !== undefined) {
    if (
      typeof obj['timeoutMs'] !== 'number' ||
      !Number.isInteger(obj['timeoutMs']) ||
      obj['timeoutMs'] < 1
    ) {
      return { ok: false, reason: 'semanticClassifier_invalid_timeoutMs' };
    }
    timeoutMs = obj['timeoutMs'];
  }

  return {
    ok: true,
    config: {
      enabled: obj['enabled'],
      policy: {
        harness: harness as SemanticClassifierHarness,
        provider,
        model,
        effort,
      },
      ...(maxCallsPerRun !== undefined ? { maxCallsPerRun } : {}),
      ...(approvedProviders !== undefined ? { approvedProviders } : {}),
      ...(approvedHarnesses !== undefined ? { approvedHarnesses } : {}),
      ...(obj['dryRunForbidsAi'] !== undefined
        ? { dryRunForbidsAi: obj['dryRunForbidsAi'] as boolean }
        : {}),
      ...(minConfidence !== undefined ? { minConfidence } : {}),
      ...(maxExcerptChars !== undefined ? { maxExcerptChars } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    },
  };
}

const PAYG_OR_API_KEY_ACCOUNT_RE =
  /api[_-]?key|payg|pay[_-]?as[_-]?you[_-]?go|usage[_-]?based|byok/i;

function isManagedAccountPaygOrApiKey(
  acct: Pick<ManagedAccountInfo, 'plan' | 'authMode'>,
): boolean {
  if (acct.plan && PAYG_OR_API_KEY_ACCOUNT_RE.test(acct.plan)) return true;
  if (acct.authMode && PAYG_OR_API_KEY_ACCOUNT_RE.test(acct.authMode)) return true;
  return false;
}

/**
 * Pure pre-launch gate verifying that the host/CLI can faithfully honor the requested billing
 * provider route and managed account without silent fallback or mutating host-global selection.
 */
export function checkLaunchAccountAndProviderSupport(params: {
  readonly harness: string;
  readonly provider: string;
  readonly accountFingerprint: string;
  readonly claudeRoutedToZai: boolean;
  readonly managedAccounts: ManagedAccountsListResult | null;
  readonly supportsLaunchProviderFlag?: boolean;
  readonly supportsLaunchAccountFlag?: boolean;
  readonly allowPayAsYouGo?: boolean;
}): { readonly ok: boolean; readonly reason: string | null } {
  const harness = params.harness.trim().toLowerCase();
  const provider = params.provider.trim().toLowerCase();
  const reqAccount = params.accountFingerprint.trim();

  if (params.supportsLaunchProviderFlag !== true) {
    if (harness === 'claude') {
      if (provider === 'zai-glm' && !params.claudeRoutedToZai) {
        return { ok: false, reason: 'provider_route_mismatch:claude_not_routed_to_zai' };
      }
      if (provider === 'anthropic' && params.claudeRoutedToZai) {
        return { ok: false, reason: 'provider_route_mismatch:claude_routed_to_zai' };
      }
      if (provider !== 'zai-glm' && provider !== 'anthropic') {
        return { ok: false, reason: 'provider_launch_selection_unsupported' };
      }
    } else if (harness === 'codex' && provider !== 'codex') {
      return { ok: false, reason: 'provider_launch_selection_unsupported' };
    } else if (harness === 'antigravity' && provider !== 'antigravity') {
      return { ok: false, reason: 'provider_launch_selection_unsupported' };
    }
  }

  let matchedOrActiveAccount: ManagedAccountInfo | undefined;
  const isExplicitNonDefault = reqAccount !== '' && reqAccount.toLowerCase() !== 'default';

  if (params.supportsLaunchAccountFlag !== true) {
    // [P1-1] Always fail closed on failed/malformed account listing, even for "" / "default".
    if (params.managedAccounts !== null && !params.managedAccounts.ok) {
      return { ok: false, reason: 'account_listing_unavailable' };
    }
    if (isExplicitNonDefault) {
      if (!params.managedAccounts || !params.managedAccounts.ok) {
        return { ok: false, reason: 'account_listing_unavailable' };
      }
      const agentEntry = params.managedAccounts.byAgent[harness];
      if (!agentEntry) {
        return { ok: false, reason: 'requested_account_unavailable' };
      }
      const idMatches = agentEntry.accounts.filter((acct) => acct.id === reqAccount);
      let matchedAccount: ManagedAccountInfo | undefined;
      if (idMatches.length === 1) {
        matchedAccount = idMatches[0];
      } else if (idMatches.length > 1) {
        return { ok: false, reason: 'ambiguous_account_label' };
      } else {
        const labelMatches = agentEntry.accounts.filter(
          (acct) => acct.label !== null && acct.label === reqAccount,
        );
        if (labelMatches.length > 1) {
          return { ok: false, reason: 'ambiguous_account_label' };
        }
        matchedAccount = labelMatches[0];
      }
      if (!matchedAccount) {
        return { ok: false, reason: 'requested_account_unavailable' };
      }
      if (agentEntry.activeAccountId !== matchedAccount.id) {
        return { ok: false, reason: 'per_launch_account_selection_unsupported' };
      }
      matchedOrActiveAccount = matchedAccount;
    } else if (params.managedAccounts?.ok) {
      const agentEntry = params.managedAccounts.byAgent[harness];
      if (agentEntry && agentEntry.accounts.length > 1 && !agentEntry.activeAccountId) {
        return { ok: false, reason: 'ambiguous_multi_account_host' };
      }
      if (agentEntry) {
        if (agentEntry.activeAccountId) {
          matchedOrActiveAccount = agentEntry.accounts.find(
            (acct) => acct.id === agentEntry.activeAccountId,
          );
        } else {
          const activeList = agentEntry.accounts.filter((acct) => acct.active);
          if (activeList.length === 1) {
            matchedOrActiveAccount = activeList[0];
          }
        }
      }
    }
  } else if (params.managedAccounts?.ok) {
    const agentEntry = params.managedAccounts.byAgent[harness];
    if (agentEntry) {
      if (isExplicitNonDefault) {
        const idMatches = agentEntry.accounts.filter((acct) => acct.id === reqAccount);
        if (idMatches.length === 1) {
          matchedOrActiveAccount = idMatches[0];
        } else if (idMatches.length > 1) {
          return { ok: false, reason: 'ambiguous_account_label' };
        } else {
          const labelMatches = agentEntry.accounts.filter(
            (acct) => acct.label !== null && acct.label === reqAccount,
          );
          if (labelMatches.length > 1) {
            return { ok: false, reason: 'ambiguous_account_label' };
          }
          matchedOrActiveAccount = labelMatches[0];
        }
      } else if (agentEntry.activeAccountId) {
        matchedOrActiveAccount = agentEntry.accounts.find(
          (acct) => acct.id === agentEntry.activeAccountId,
        );
      } else {
        const activeList = agentEntry.accounts.filter((acct) => acct.active);
        if (activeList.length === 1) {
          matchedOrActiveAccount = activeList[0];
        }
      }
    }
  }

  // [P1-2] Block unapproved PAYG / API-key active/matched managed account.
  if (
    matchedOrActiveAccount &&
    params.allowPayAsYouGo !== true &&
    isManagedAccountPaygOrApiKey(matchedOrActiveAccount)
  ) {
    return { ok: false, reason: 'active_account_payg_unapproved' };
  }

  return { ok: true, reason: null };
}

function mapLaunchFieldSourceToProvenance(
  source: LaunchFieldSource | undefined,
): FieldVerificationProvenance {
  if (source === 'runtime') return 'observed_runtime';
  if (source === 'receipt_admitted') return 'admitted_launch';
  if (source === 'configured') return 'configured_intent';
  if (source === 'none') return 'unavailable';
  return 'admitted_launch';
}

function provenanceRank(p: FieldVerificationProvenance): number {
  switch (p) {
    case 'observed_runtime':
      return 4;
    case 'admitted_launch':
      return 3;
    case 'configured_intent':
      return 2;
    case 'inferred_usage':
      return 1;
    case 'unavailable':
      return 0;
  }
}

function pickBestProvenancedValue(
  candidates: ReadonlyArray<{
    readonly value: string | null | undefined;
    readonly provenance: FieldVerificationProvenance;
  }>,
): { readonly value: string | null; readonly provenance: FieldVerificationProvenance } {
  let best: { readonly value: string | null; readonly provenance: FieldVerificationProvenance } = {
    value: null,
    provenance: 'unavailable',
  };
  for (const cand of candidates) {
    const trimmed = typeof cand.value === 'string' ? cand.value.trim() : '';
    if (!trimmed) continue;
    if (provenanceRank(cand.provenance) > provenanceRank(best.provenance)) {
      best = { value: trimmed, provenance: cand.provenance };
    }
  }
  return best;
}

export function resolveObservedLaunchIdentity(params: {
  readonly observedHarness: string | null;
  readonly observedModel: string | null;
  readonly observedProvider: string | null;
  readonly observedProviderProvenance?: FieldVerificationProvenance;
  readonly observedAccountFingerprint: string | null;
  readonly observedAccountProvenance?: FieldVerificationProvenance;
  readonly newSessionId: string | null;
  readonly newHandle: string | null;
  readonly observedIdentities: Record<string, SessionIdentity>;
  readonly latestUsage: readonly UsageSnapshot[];
  readonly latestUsageWithFreshness?: readonly UsageWithFreshness[];
  readonly expectedAccountFingerprint?: string | null;
  readonly claudeRoutedToZai: boolean;
}): {
  readonly provider: string | null;
  readonly providerProvenance: FieldVerificationProvenance;
  readonly accountFingerprint: string | null;
  readonly accountProvenance: FieldVerificationProvenance;
} {
  const rawProvider =
    typeof params.observedProvider === 'string' ? params.observedProvider.trim() : '';
  const rawAccount =
    typeof params.observedAccountFingerprint === 'string'
      ? params.observedAccountFingerprint.trim()
      : '';
  const observedId =
    (params.newSessionId ? params.observedIdentities[params.newSessionId] : undefined) ??
    (params.newHandle ? params.observedIdentities[params.newHandle] : undefined) ??
    null;

  let provider: string | null = null;
  let providerProvenance: FieldVerificationProvenance = 'unavailable';
  if (rawProvider && rawProvider.toLowerCase() !== 'unknown') {
    provider = rawProvider;
    providerProvenance = params.observedProviderProvenance ?? 'observed_runtime';
  } else if (observedId?.provider && observedId.provider.toLowerCase() !== 'unknown') {
    provider = observedId.provider;
    providerProvenance = 'configured_intent';
  } else {
    const normHarness = (params.observedHarness ?? '').trim();
    if (normHarness && normHarness.toLowerCase() !== 'unknown') {
      const inferred = inferOrchestrationWorkerIdentity(
        normHarness,
        params.observedModel,
        params.claudeRoutedToZai,
      );
      if (inferred.provider && inferred.provider.toLowerCase() !== 'unknown') {
        provider = inferred.provider;
        providerProvenance = 'inferred_usage';
      }
    }
  }

  let accountFingerprint: string | null = null;
  let accountProvenance: FieldVerificationProvenance = 'unavailable';
  if (rawAccount) {
    accountFingerprint = rawAccount;
    accountProvenance = params.observedAccountProvenance ?? 'observed_runtime';
  } else if (observedId?.accountFingerprint?.trim()) {
    accountFingerprint = observedId.accountFingerprint.trim();
    accountProvenance = 'configured_intent';
  } else if (provider && provider.toLowerCase() !== 'unknown') {
    const inferred = inferAccountFingerprintFromUsage(provider, params.latestUsage);
    const expected = params.expectedAccountFingerprint?.trim() || '';
    const isExplicitNonDefault = expected !== '' && expected.toLowerCase() !== 'default';
    if (inferred) {
      if (isExplicitNonDefault) {
        const normProv = normalizeQuotaProviderId(provider);
        const freshnessOk =
          !params.latestUsageWithFreshness ||
          (() => {
            const matching = params.latestUsageWithFreshness.filter(
              (u) => normalizeQuotaProviderId(u.snapshot.provider) === normProv,
            );
            return (
              matching.length > 0 &&
              matching.every(
                (u) => u.snapshot.status === 'ok' && u.freshness.state === 'fresh',
              )
            );
          })();
        if (inferred === expected && freshnessOk) {
          accountFingerprint = inferred;
          // Usage-based inference is NEVER proof of actual runtime account!
          accountProvenance = 'inferred_usage';
        }
      } else {
        accountFingerprint = inferred;
        // Usage-based inference is NEVER proof of actual runtime account!
        accountProvenance = 'inferred_usage';
      }
    }
  }

  return { provider, providerProvenance, accountFingerprint, accountProvenance };
}

function inferAccountFingerprintFromUsage(
  provider: string,
  snapshots: readonly UsageSnapshot[],
): string | null {
  const norm = normalizeQuotaProviderId(provider);
  const distinct = new Set<string>();
  for (const s of snapshots) {
    if (normalizeQuotaProviderId(s.provider) !== norm) continue;
    const fp = s.accountFingerprint?.trim();
    if (fp) distinct.add(fp);
  }
  if (distinct.size !== 1) return null;
  return [...distinct][0]!;
}

export const PANEL_DASHBOARD_MAX_AUDIT_ENTRIES = 100;
export const PANEL_DASHBOARD_SOFT_MAX_BYTES = 200 * 1024; // comfortably under Orca's 256 KiB panels.post limit

function stripConfigSwitchRules(cg: ContextGuardConfig): ContextGuardConfig {
  const nextOverrides: Record<string, ProjectContextGuardOverride> = {};
  for (const [k, v] of Object.entries(cg.projectOverrides)) {
    const { switchRules: _drop, ...rest } = v;
    nextOverrides[k] = rest;
  }
  const { switchRules: _dropGlobal, ...restCg } = cg;
  return { ...restCg, projectOverrides: nextOverrides };
}

/**
 * Ensures any DashboardSnapshot posted or returned to an Orca panel stays comfortably below
 * Orca's 256 KiB `panels.post` payload ceiling while preserving active controls and configured overrides.
 */
export function compactDashboardForPanel(
  snapshot: DashboardSnapshot,
  maxBytes = PANEL_DASHBOARD_SOFT_MAX_BYTES,
): DashboardSnapshot {
  let current: DashboardSnapshot =
    snapshot.auditEntries.length > PANEL_DASHBOARD_MAX_AUDIT_ENTRIES
      ? {
          ...snapshot,
          auditEntries: snapshot.auditEntries.slice(-PANEL_DASHBOARD_MAX_AUDIT_ENTRIES),
        }
      : snapshot;
  if (
    current.contextGuard?.advisoryRecommendations &&
    current.contextGuard.advisoryRecommendations.length > 20
  ) {
    current = {
      ...current,
      contextGuard: {
        ...current.contextGuard,
        advisoryRecommendations: current.contextGuard.advisoryRecommendations.slice(-20),
      },
    };
  }

  const byteLen = (v: DashboardSnapshot): number => Buffer.byteLength(JSON.stringify(v), 'utf8');
  if (byteLen(current) <= maxBytes) return current;

  for (const limit of [30, 10]) {
    if (current.auditEntries.length > limit) {
      current = { ...current, auditEntries: current.auditEntries.slice(-limit) };
      if (byteLen(current) <= maxBytes) return current;
    }
  }

  const discovered = current.contextGuard?.discoveredProjects;
  if (current.contextGuard && discovered && discovered.length > 30) {
    const keepKeys = new Set<string>([
      ...Object.keys(current.contextGuard.config.projectOverrides),
      ...current.contextGuard.coordinatorBindings
        .filter((b) => b.status !== 'retired')
        .map((b) => b.projectId),
    ]);
    const prioritized = [
      ...discovered.filter((p) => keepKeys.has(p.projectKey)),
      ...discovered
        .filter((p) => !keepKeys.has(p.projectKey))
        .slice(0, 30),
    ];
    current = {
      ...current,
      contextGuard: {
        ...current.contextGuard,
        discoveredProjects: prioritized,
      },
    };
    if (byteLen(current) <= maxBytes) return current;
  }

  if (current.contextGuard) {
    let cg = current.contextGuard;
    cg = {
      ...cg,
      rotations: cg.rotations.slice(-10),
      migrations: cg.migrations.slice(-10),
      observations: cg.observations.slice(-20),
      ...(cg.switchHistory ? { switchHistory: cg.switchHistory.slice(-10) } : {}),
      ...(cg.advisoryRecommendations
        ? { advisoryRecommendations: cg.advisoryRecommendations.slice(-20) }
        : {}),
      ...(cg.availableOrcaProjects
        ? { availableOrcaProjects: cg.availableOrcaProjects.slice(0, 40) }
        : {}),
    };
    current = {
      ...current,
      auditEntries: current.auditEntries.slice(-5),
      contextGuard: cg,
    };
    if (byteLen(current) <= maxBytes) return current;

    // Progressive hard trim fallback to guarantee <= maxBytes.
    cg = {
      ...cg,
      ...(cg.switchHistory ? { switchHistory: [] } : {}),
      ...(cg.discoveredProjects ? { discoveredProjects: [] } : {}),
      ...(cg.availableOrcaProjects ? { availableOrcaProjects: [] } : {}),
      ...(cg.switchRules ? { switchRules: [] } : {}),
      ...(cg.advisoryRecommendations ? { advisoryRecommendations: [] } : {}),
    };
    current = {
      ...current,
      auditEntries: [],
      contextGuard: cg,
    };
    if (byteLen(current) <= maxBytes) return current;

    cg = {
      ...cg,
      rotations: [],
      migrations: [],
      observations: [],
    };
    current = {
      ...current,
      contextGuard: cg,
    };
    if (byteLen(current) <= maxBytes) return current;

    // Drop duplicated switchRules from nested config copies if still over budget.
    cg = {
      ...cg,
      config: stripConfigSwitchRules(cg.config),
    };
    current = {
      ...current,
      config: current.config.contextGuard
        ? {
            ...current.config,
            contextGuard: stripConfigSwitchRules(current.config.contextGuard),
          }
        : current.config,
      contextGuard: cg,
    };
    if (byteLen(current) <= maxBytes) return current;

    cg = {
      ...cg,
      ...(cg.availableModels ? { availableModels: {} } : {}),
      ...(cg.switchOrigins ? { switchOrigins: [] } : {}),
      ...(cg.upstreamCapabilities ? { upstreamCapabilities: [] } : {}),
      coordinatorBindings: cg.coordinatorBindings.filter((b) => b.status !== 'retired'),
    };
    current = {
      ...current,
      contextGuard: cg,
    };
    if (byteLen(current) <= maxBytes) return current;

    cg = {
      ...cg,
      coordinatorBindings: [],
      config: {
        ...cg.config,
        projectOverrides: {},
      },
    };
    current = {
      ...current,
      contextGuard: cg,
      config: current.config.contextGuard
        ? {
            ...current.config,
            contextGuard: {
              ...current.config.contextGuard,
              projectOverrides: {},
            },
          }
        : current.config,
    };
    if (byteLen(current) <= maxBytes) return current;
  }

  if (byteLen(current) > maxBytes) {
    current = {
      ...current,
      auditEntries: [],
      workers: [],
      coordinators: [],
      ...(current.standaloneChats ? { standaloneChats: [] } : {}),
      overrides: [],
      latches: [],
      usage: [],
      supportMatrix: [],
    };
  }
  return current;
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

/** A successor can only be launched from a fully resolved (non-placeholder) agent/worktree identity. */
function hasLaunchableIdentity(spec: {
  readonly worktreeId: string;
  readonly harness: string;
  readonly provider: string;
}): boolean {
  return (
    spec.worktreeId.trim().length > 0 &&
    spec.harness.trim().length > 0 &&
    spec.harness !== 'unknown' &&
    spec.provider.trim().length > 0 &&
    spec.provider !== 'unknown'
  );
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
      // Never drop the permanent retired Run / Session fences on partial re-hydration.
      retiredRunIds: exported.retiredRunIds ?? [],
      retiredSessionIds: exported.retiredSessionIds ?? [],
    });
  }
  return preempted;
}

export interface GitWorktreeState {
  readonly ok: boolean;
  readonly isGitRepo: boolean;
  readonly headCommit: string | null;
  readonly statusPorcelain: string;
  readonly hasConflicts: boolean;
  readonly conflictPaths: readonly string[];
  readonly summary: string;
  readonly error?: string;
}

export interface RotationCheckpointVerification {
  readonly ok: boolean;
  readonly handoffPath: string | null;
  readonly handoffHash: string | null;
  readonly uncommittedStateVerified: boolean;
  readonly hasUncommittedConflicts: boolean;
  readonly reason: string;
}

const O_NOFOLLOW_FLAG = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
const MAX_SAFE_READ_BYTES = 2 * 1024 * 1024;
const GIT_CONFLICT_STATUS_CODES: ReadonlySet<string> = new Set([
  'UU',
  'AA',
  'DD',
  'AU',
  'UA',
  'DU',
  'UD',
]);

function normalizeQuotaProviderId(provider: string): string {
  const p = provider.trim().toLowerCase();
  if (p === 'google' || p === 'antigravity-gemini') return 'antigravity';
  if (p === 'openai' || p === 'openai-codex') return 'codex';
  if (p === 'zai' || p === 'zcode') return 'zai-glm';
  return p;
}

function normalizeDigestForCompare(hash: string): string {
  return hash.trim().toLowerCase().replace(/^sha256:/, '');
}

function resolveNoFollowPathInsideRoot(
  realProjectRoot: string,
  relPath: string,
): { readonly ok: true; readonly absPath: string; readonly normalizedRel: string } | { readonly ok: false; readonly reason: string } {
  const trimmed = relPath.trim();
  if (!trimmed || trimmed.includes('\0')) {
    return { ok: false, reason: 'handoff_path_invalid' };
  }
  if (isAbsolute(trimmed)) {
    return { ok: false, reason: 'handoff_path_must_be_relative' };
  }
  const normalizedRel = trimmed.replace(/\\/g, '/').replace(/^\.\//, '');
  const segments = normalizedRel.split('/').filter((s) => s.length > 0);
  if (segments.length === 0 || segments.some((s) => s === '.' || s === '..')) {
    return { ok: false, reason: 'handoff_path_escape' };
  }
  if (segments.some((s) => isSecretFilename(s))) {
    return { ok: false, reason: 'handoff_path_secret_rejected' };
  }

  let current = realProjectRoot;
  for (const seg of segments) {
    current = join(current, seg);
    let stat;
    try {
      stat = lstatSync(current);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT') {
        break;
      }
      return { ok: false, reason: 'handoff_path_stat_failed' };
    }
    if (stat.isSymbolicLink()) {
      return { ok: false, reason: 'handoff_symlink_or_escape' };
    }
  }

  const absPath = resolve(realProjectRoot, ...segments);
  const relBack = relative(realProjectRoot, absPath);
  if (!relBack || relBack.startsWith('..') || isAbsolute(relBack)) {
    return { ok: false, reason: 'handoff_symlink_or_escape' };
  }
  return { ok: true, absPath, normalizedRel: segments.join('/') };
}

function readFileNoFollowIfExists(
  realProjectRoot: string,
  relPath: string,
): {
  readonly ok: true;
  readonly exists: boolean;
  readonly absPath: string;
  readonly normalizedRel: string;
  readonly content: string | null;
  readonly buffer: Buffer | null;
  readonly sha256: string | null;
} | {
  readonly ok: false;
  readonly reason: string;
} {
  const checked = resolveNoFollowPathInsideRoot(realProjectRoot, relPath);
  if (!checked.ok) return checked;

  let fd: number | null = null;
  try {
    fd = openSync(checked.absPath, fsConstants.O_RDONLY | O_NOFOLLOW_FLAG);
    const st = fstatSync(fd);
    if (!st.isFile()) {
      return { ok: false, reason: 'handoff_not_regular_file' };
    }
    const readSize = Math.min(st.size, MAX_SAFE_READ_BYTES);
    const buf = Buffer.alloc(readSize);
    let offset = 0;
    while (offset < readSize) {
      const bytesRead = readSync(fd, buf, offset, readSize - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    const finalBuf = offset === readSize ? buf : buf.subarray(0, offset);
    const content = finalBuf.toString('utf8');
    return {
      ok: true,
      exists: true,
      absPath: checked.absPath,
      normalizedRel: checked.normalizedRel,
      content,
      buffer: finalBuf,
      sha256: sha256Hex(finalBuf),
    };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') {
      return {
        ok: true,
        exists: false,
        absPath: checked.absPath,
        normalizedRel: checked.normalizedRel,
        content: null,
        buffer: null,
        sha256: null,
      };
    }
    if (code === 'ELOOP') {
      return { ok: false, reason: 'handoff_symlink_or_escape' };
    }
    return { ok: false, reason: 'handoff_read_failed' };
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors
      }
    }
  }
}

function hasRequiredHandoffSections(content: string): boolean {
  const trimmed = content.trim();
  if (!trimmed) return false;
  if (trimmed.includes(GENERATED_HANDOFF_MARKER)) return true;

  const lower = trimmed.toLowerCase();
  let matched = 0;
  if (/(?:^|\n)#+\s*(goal|objective|目的|ゴール)/m.test(lower)) matched += 1;
  if (/(?:^|\n)#+\s*(current position|status|progress|現状|状況)/m.test(lower)) matched += 1;
  if (/(?:^|\n)#+\s*(next|todo|priority|次のタスク|残作業)/m.test(lower)) matched += 1;
  if (/(?:^|\n)#+\s*(.*constraint|.*prohibition|.*rule|制約|禁止)/m.test(lower)) matched += 1;
  if (/(?:^|\n)#+\s*(resume|uncommitted|handoff|再開|未コミット|引継ぎ)/m.test(lower)) matched += 1;
  return matched >= 3;
}

export async function inspectGitWorktreeState(realProjectRoot: string): Promise<GitWorktreeState> {
  let hasGitEntry = false;
  try {
    const st = lstatSync(join(realProjectRoot, '.git'));
    hasGitEntry = st.isDirectory() || st.isFile();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') {
      return {
        ok: true,
        isGitRepo: false,
        headCommit: null,
        statusPorcelain: '',
        hasConflicts: false,
        conflictPaths: [],
        summary: '(non-git workspace)',
      };
    }
    return {
      ok: false,
      isGitRepo: false,
      headCommit: null,
      statusPorcelain: '',
      hasConflicts: false,
      conflictPaths: [],
      summary: 'git_entry_stat_failed',
      error: code ?? 'stat_failed',
    };
  }

  if (!hasGitEntry) {
    return {
      ok: false,
      isGitRepo: true,
      headCommit: null,
      statusPorcelain: '',
      hasConflicts: false,
      conflictPaths: [],
      summary: 'git_entry_invalid',
      error: 'git_entry_invalid',
    };
  }

  const gitEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
  let statusPorcelain = '';
  try {
    const { stdout } = await execFileAsync('git', ['status', '--porcelain'], {
      cwd: realProjectRoot,
      timeout: 5_000,
      maxBuffer: 2 * 1024 * 1024,
      env: gitEnv,
    });
    statusPorcelain = stdout;
  } catch (err) {
    return {
      ok: false,
      isGitRepo: true,
      headCommit: null,
      statusPorcelain: '',
      hasConflicts: false,
      conflictPaths: [],
      summary: 'git_status_failed',
      error: redactSensitiveText(err instanceof Error ? err.message : 'git_status_failed'),
    };
  }

  const lines = statusPorcelain
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.length > 0);
  const conflictPaths: string[] = [];
  for (const line of lines) {
    const code = line.slice(0, 2);
    if (GIT_CONFLICT_STATUS_CODES.has(code)) {
      conflictPaths.push(line.slice(3).trim());
    }
  }

  let headCommit: string | null = null;
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: realProjectRoot,
      timeout: 5_000,
      maxBuffer: 64 * 1024,
      env: gitEnv,
    });
    const trimmed = stdout.trim();
    if (/^[0-9a-f]{4,40}$/i.test(trimmed)) headCommit = trimmed;
  } catch {
    headCommit = null;
  }

  const headPart = headCommit ? `HEAD: ${headCommit}` : 'HEAD: (unborn)';
  let summary: string;
  if (lines.length === 0) {
    summary = `${headPart}; clean`;
  } else {
    const sample = lines.slice(0, 12).map((l) => redactSensitiveText(l));
    const more = lines.length > 12 ? `\n- ... (+${lines.length - 12} more)` : '';
    const conflictNote =
      conflictPaths.length > 0 ? ` (${conflictPaths.length} conflict(s))` : '';
    summary = `${headPart}; ${lines.length} changed path(s)${conflictNote}\n${sample.map((s) => `- \`${s}\``).join('\n')}${more}`;
  }

  return {
    ok: true,
    isGitRepo: true,
    headCommit,
    statusPorcelain,
    hasConflicts: conflictPaths.length > 0,
    conflictPaths,
    summary,
  };
}

function isSettledWorkerSnapshot(w: OrchestrationWorkerSnapshot): boolean {
  const outcome = (w.outcome ?? '').trim().toLowerCase();
  if (
    outcome === 'succeeded' ||
    outcome === 'failed' ||
    outcome === 'blocked' ||
    outcome === 'completed' ||
    outcome === 'cancelled'
  ) {
    return true;
  }
  return false;
}

function isActiveWorkerSnapshot(w: OrchestrationWorkerSnapshot): boolean {
  if (isSettledWorkerSnapshot(w)) return false;
  const liveness = (w.liveness ?? '').trim().toLowerCase();
  const activity = (w.activity ?? '').trim().toLowerCase();
  if (
    liveness === 'exited' ||
    liveness === 'dead' ||
    liveness === 'stopped' ||
    liveness === 'completed'
  ) {
    return false;
  }
  if (activity === 'done' || activity === 'completed' || activity === 'cancelled') {
    return false;
  }
  return true;
}

function isOpenGateRecord(g: OrchestrationGateRecord): boolean {
  const status = (g.status ?? '').trim().toLowerCase();
  return !(
    status === 'closed' ||
    status === 'resolved' ||
    status === 'approved' ||
    status === 'passed' ||
    status === 'cancelled' ||
    status === 'canceled' ||
    status === 'dismissed'
  );
}

function normalizeSettledOutcome(raw: string | null): SettledWorkerReport['outcome'] {
  const lower = (raw ?? '').trim().toLowerCase();
  if (lower === 'succeeded' || lower === 'completed' || lower === 'done') return 'succeeded';
  if (lower === 'blocked') return 'blocked';
  return 'failed';
}

function extractPreservedConstraintLines(realProjectRoot: string): readonly string[] {
  const lines: string[] = [];
  for (const rel of ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md']) {
    const read = readFileNoFollowIfExists(realProjectRoot, rel);
    if (!read.ok || !read.exists || !read.content) continue;
    lines.push(`Preserve project instructions from \`${rel}\` (never delete or weaken user rules).`);
  }
  if (lines.length === 0) {
    lines.push('Preserve all user instructions, safety rules, permissions, and required skills.');
  }
  return lines;
}

function renderDocIndexMarkdown(
  entries: Awaited<ReturnType<typeof buildDocSearchIndex>>['entries'],
): string {
  const lines: string[] = [
    GENERATED_INDEX_MARKER,
    '# Documentation Index',
    '',
  ];
  for (const entry of entries) {
    const headingSuffix =
      entry.headings.length > 0 ? ` — ${entry.headings.slice(0, 4).join(' / ')}` : '';
    lines.push(`- [${entry.path}](${entry.path}) (~${entry.approxTokens} tok)${headingSuffix}`);
  }
  lines.push('');
  return lines.join('\n');
}

function normalizeObservationPath(raw: string | null | undefined): string {
  if (!raw || !raw.trim()) return '';
  const extracted = extractWorkspacePathFromWorktreeId(raw) ?? raw.trim();
  if (!isAbsolute(extracted)) return extracted;
  try {
    return realpathSync(resolve(extracted));
  } catch {
    return resolve(extracted);
  }
}

function inferHarnessFromObservation(obs: ContextObservation): string | null {
  const src = obs.provenance.source.trim().toLowerCase();
  if (src.startsWith('claude')) return 'claude';
  if (src.startsWith('codex')) return 'codex';
  if (src.startsWith('antigravity') || src.startsWith('agy')) return 'antigravity';
  return null;
}

export interface CoordinatorObservationResolution {
  readonly observation: ContextObservation | null;
  readonly attribution: CoordinatorAttribution;
  readonly candidateCount: number;
  readonly candidates: readonly ContextObservation[];
}

export interface ResolveCoordinatorObservationOptions {
  readonly expectedScratchKey?: string | null;
  readonly knownWorkerSessionIds?: ReadonlySet<string>;
  readonly otherCoordinatorSessionIds?: ReadonlySet<string>;
}

/**
 * Resolves a coordinator's ContextObservation with explicit attribution provenance.
 * Fails closed (`ambiguous_multi_session`, `observation: null`) when more than one distinct
 * eligible session remains in the workspace instead of guessing `wsMatches[0]`.
 */
export function resolveCoordinatorObservation(
  binding: CoordinatorGenerationBinding,
  observations: readonly ContextObservation[],
  options?: ResolveCoordinatorObservationOptions,
): CoordinatorObservationResolution {
  if (binding.coordinatorSessionId && binding.coordinatorSessionId.trim()) {
    const exact = observations.find(
      (o) => o.correlation.sessionId === binding.coordinatorSessionId,
    );
    if (exact) {
      return {
        observation: exact,
        attribution: 'exact_session',
        candidateCount: 1,
        candidates: [exact],
      };
    }
  }

  const targetWs =
    normalizeObservationPath(binding.worktreeId) ||
    (binding.projectId && isAbsolute(binding.projectId.trim())
      ? normalizeObservationPath(binding.projectId)
      : '');
  const targetHarness = binding.harness.trim().toLowerCase();
  const bindingModel = binding.model?.trim().toLowerCase() || null;
  const expectedScratchKey = options?.expectedScratchKey?.trim().toLowerCase() || null;
  const knownWorkerSessionIds = options?.knownWorkerSessionIds;
  const otherCoordinatorSessionIds = options?.otherCoordinatorSessionIds;

  const isEligibleCandidate = (o: ContextObservation): boolean => {
    const obsHarness = inferHarnessFromObservation(o);
    if (obsHarness !== null && targetHarness) {
      if (obsHarness !== targetHarness) return false;
    } else if (o.correlation.provider !== binding.provider) {
      return false;
    }
    if (o.correlation.role === 'worker') return false;
    const obsModel = o.correlation.model?.trim().toLowerCase() || null;
    if (obsModel === '<synthetic>') return false;
    const sid = o.correlation.sessionId?.trim() || null;
    if (sid) {
      if (knownWorkerSessionIds?.has(sid)) return false;
      if (otherCoordinatorSessionIds?.has(sid)) return false;
    }
    if (bindingModel !== null && obsModel !== null && obsModel !== bindingModel) {
      return false;
    }
    return true;
  };

  let rawCandidates: ContextObservation[] = [];
  if (targetWs) {
    rawCandidates = observations.filter((o) => {
      const obsWs =
        normalizeObservationPath(o.correlation.worktreeId) ||
        (o.correlation.projectId && isAbsolute(o.correlation.projectId.trim())
          ? normalizeObservationPath(o.correlation.projectId)
          : '');
      if (!obsWs || obsWs !== targetWs) return false;
      return isEligibleCandidate(o);
    });
  } else if (binding.worktreeId && binding.worktreeId.trim()) {
    rawCandidates = observations.filter(
      (o) => o.correlation.worktreeId === binding.worktreeId && isEligibleCandidate(o),
    );
  } else if (binding.projectId && binding.projectId.trim()) {
    rawCandidates = observations.filter(
      (o) =>
        o.correlation.projectId === binding.projectId &&
        o.correlation.role === 'coordinator' &&
        isEligibleCandidate(o),
    );
  }

  // Deduplicate observations sharing the same non-null sessionId (keep newest).
  rawCandidates.sort((a, b) => b.provenance.observedAt - a.provenance.observedAt);
  const seenSessionIds = new Set<string>();
  const candidates: ContextObservation[] = [];
  for (const cand of rawCandidates) {
    const sid = cand.correlation.sessionId?.trim() || null;
    if (sid) {
      if (seenSessionIds.has(sid)) continue;
      seenSessionIds.add(sid);
    }
    candidates.push(cand);
  }

  if (expectedScratchKey !== null) {
    const scratchMatches = candidates.filter(
      (o) => o.observedScratchKey?.trim().toLowerCase() === expectedScratchKey,
    );
    if (scratchMatches.length === 1) {
      return {
        observation: scratchMatches[0]!,
        attribution: 'scratch_key',
        candidateCount: 1,
        candidates: scratchMatches,
      };
    }
  }

  if (candidates.length === 1) {
    return {
      observation: candidates[0]!,
      attribution: 'unique_workspace',
      candidateCount: 1,
      candidates,
    };
  }

  if (candidates.length > 1) {
    return {
      observation: null,
      attribution: 'ambiguous_multi_session',
      candidateCount: candidates.length,
      candidates,
    };
  }

  return {
    observation: null,
    attribution: 'unobserved',
    candidateCount: 0,
    candidates: [],
  };
}

function findCoordinatorObservation(
  binding: CoordinatorGenerationBinding,
  observations: readonly ContextObservation[],
  options?: ResolveCoordinatorObservationOptions,
): ContextObservation | null {
  return resolveCoordinatorObservation(binding, observations, options).observation;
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
  /** Optional provider quota status gate for opt-in SemanticClassifier (Finding 1-2). */
  readonly getProviderQuotaStatus?: (provider: string) => {
    readonly blocked: boolean;
    readonly reason: string | null;
  };
  /** Optional provider policy evaluation lookup for cross-provider switching & rollback safety. */
  readonly getProviderPolicy?: (provider: string) => {
    readonly shouldStop: boolean;
    readonly activeStopReasons: readonly { readonly kind: string; readonly code: string }[];
    readonly quotaLatched: boolean;
    readonly scheduleStopped: boolean;
  } | null;
  /** Optional usage snapshots with freshness assessments for switch eligibility evaluation. */
  readonly getUsageWithFreshness?: () => readonly UsageWithFreshness[];
  /** Optional transient 429/rate-limit signal for switch trigger evaluation. */
  readonly isProviderRateLimited?: (provider: string) => boolean;
  /** Optional operator notification hook (e.g. Orca `notifications.show`) for unsafe rollback holds. */
  readonly notifyOperator?: (title: string, body: string) => Promise<void>;
  /** Optional deterministic CLI runner override for opt-in SemanticClassifier (Finding 1-2). */
  readonly semanticClassifierExecRunner?: ExecRunner;
  /** Optional read-only git worktree inspector override (Findings 1-3 & 1-5). */
  readonly inspectGitWorktreeState?: (realProjectRoot: string) => Promise<GitWorktreeState>;
  /** Optional rotation checkpoint verifier override (Finding 1-5). */
  readonly verifyRotationCheckpoint?: (
    record: GenerationRotationRecord,
  ) => Promise<RotationCheckpointVerification>;
  readonly listWorkersStrict?: () => Promise<StrictListResult<OrchestrationWorkerSnapshot>>;
  readonly listSessionsStrict?: () => Promise<
    StrictListResult<{
      orcaSessionId: string;
      state: string | null;
      worktreeId?: string | null;
      paneKey?: string | null;
    }>
  >;
  readonly listRunTasksStrict?: (runId: string) => Promise<StrictListResult<OrchestrationTaskRecord>>;
  readonly listRunGatesStrict?: (runId: string) => Promise<StrictListResult<OrchestrationGateRecord>>;
  /** Optional dynamic model discovery hook (`orca agent models`). */
  readonly listAgentModels?: (agent: string) => Promise<StrictListResult<AgentModelDescriptor>>;
  /** Optional managed account discovery hook (`orca account list [--agent <id>] --json`). */
  readonly listManagedAccounts?: (agent?: string) => Promise<ManagedAccountsListResult>;
  /** Optional single-session metadata hook (`orca agent show`). */
  readonly showAgentSession?: (sessionId: string) => Promise<
    | { readonly ok: true; readonly session: AgentSessionShowInfo }
    | { readonly ok: false; readonly error: string }
  >;
  /** Optional cached dynamic model catalog for dashboard summary & fast lookup. */
  readonly getAvailableModels?: () => Record<string, readonly AgentModelDescriptor[]>;
  /** Optional discovered projects catalog for unified panel opt-in rows. */
  readonly getDiscoveredProjects?: () => readonly DiscoveredProjectView[];
  /** Optional available Orca projects/workspaces catalog for manual add picker. */
  readonly getAvailableOrcaProjects?: () => readonly DiscoveredProjectView[];
  /** Optional Orca Run objective lookup for deterministic handoff enrichment. */
  readonly getRunObjective?: (runId: string) => Promise<string | null>;
  /**
   * Option B runtime hooks. All optional: when any hook is absent the runtime keeps the Option A
   * (explicit operator confirmation) behavior and never sends a stop or launches anything.
   */
  readonly sendAgentMessage?: (
    sessionId: string,
    text: string,
    options?: { readonly now?: boolean },
  ) => Promise<{ readonly ok: boolean; readonly requestId?: string | null; readonly error?: string }>;
  /** Optional turn-completion waiter (`orca agent wait --request-id`) for single-shot bootstrap. */
  readonly waitAgentTurn?: (
    requestId: string,
    timeoutSeconds?: number,
  ) => Promise<{
    readonly ok: boolean;
    readonly status: string | null;
    readonly outcome: string | null;
    readonly error?: string;
  }>;
  /** Optional pre-bootstrap telemetry file snapshot hook. */
  readonly snapshotHarnessTelemetryFiles?: typeof snapshotHarnessTelemetryFiles;
  /** Optional post-bootstrap telemetry correlation & tool-use inspection hook. */
  readonly findBootstrappedSessionMetadata?: typeof findBootstrappedSessionMetadata;
  /**
   * Test-only escape hatch allowing un-pre-blocked bootstrap verification when Orca does not
   * enforce pre-execution tool blocking (e.g. Native Chat on Orca 1.4.322).
   * MUST remain `false` / omitted in production `startWorker`.
   */
  readonly allowUnblockedBootstrapVerification?: boolean;
  readonly launchFreshAgent?: (params: {
    readonly agent: string;
    readonly worktreeId: string;
    readonly surface: 'chat' | 'terminal';
    readonly provider?: string | null;
    readonly account?: string | null;
    readonly model: string | null;
    readonly effort: string | null;
    readonly prompt: string;
    readonly retryLaunchId: string;
  }) => Promise<{
    readonly ok: boolean;
    readonly sessionId: string | null;
    readonly kind: string | null;
    readonly uncertain?: boolean;
    readonly error?: string;
    readonly terminalHandle?: string | null;
    readonly model?: string | null;
    readonly modelSource?: LaunchFieldSource;
    readonly effort?: string | null;
    readonly effortSource?: LaunchFieldSource;
    readonly worktreeId?: string | null;
    readonly agent?: string | null;
    readonly provider?: string | null;
    readonly providerSource?: LaunchFieldSource;
    readonly accountFingerprint?: string | null;
    readonly accountSource?: LaunchFieldSource;
  }>;
  /** Optional authoritative Claude→Z.ai routing state for post-launch provider verification. */
  readonly isClaudeRoutedToZai?: () => boolean;
  /** Optional latest usage snapshots for authoritative account fingerprint lookup. */
  readonly getLatestUsageSnapshots?: () => readonly UsageSnapshot[];
  /** Optional targeted runtime telemetry lookup for post-launch settings verification. */
  readonly readSessionMetadataForSessionId?: typeof readSessionMetadataForSessionId;
  readonly createRun?: (objective: string) => Promise<{
    readonly ok: boolean;
    readonly runId: string | null;
    readonly error?: string;
  }>;
  /**
   * Best-effort self-exemption (returns a release function) so Usage Guard's own cooperative
   * `--now` retirement stop and successor launch are never denied by Usage Guard's own
   * preventive hooks / rotation fence.
   */
  readonly registerControlTransaction?: (input: RegisterTransactionInput) => () => void;
  /** Invoked after a new generation is activated (lets the host bind the successor Run ↔ session). */
  readonly onGenerationActivated?: (record: GenerationRotationRecord) => void;
  readonly buildDashboard: (now: number) => DashboardSnapshot;
  readonly antigravitySessionsDir?: string;
  readonly antigravityOrcaSessionsDir?: string;
  readonly claudeProjectsDir?: string;
  readonly codexSessionsDir?: string;
  /** Optional pilot telemetry ledger directory override (used by isolated tests). */
  readonly pilotMetricsDir?: string;
  /** Optional pilot telemetry write throttle override in ms (default 60_000). */
  readonly pilotMetricsMinIntervalMs?: number;
  /** Optional unchanged heartbeat interval override in ms (default 15 min in production). */
  readonly pilotMetricsUnchangedHeartbeatMs?: number;
  /** Optional gzip rotation toggle (default true in production). */
  readonly pilotMetricsCompressRotated?: boolean;
  /** Optional unchanged providerUsage deduplication toggle (default true in production). */
  readonly pilotMetricsDeduplicateProviderUsage?: boolean;
  /** Optional self-monitor threshold overrides (used by isolated tests). */
  readonly selfMonitorOptions?: ContextSelfMonitorOptions;
  /** Optional test hook to override post-sync git tracked dirty path inspection. */
  readonly listGitTrackedDirtyPaths?: (
    realRoot: string,
  ) => Promise<{ readonly ok: boolean; readonly paths: readonly string[] }>;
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
    readonly sessionWorkspacePaths?: ReadonlyMap<string, string>;
    readonly claudeRoutedToZai: boolean;
    readonly now: number;
  }) => readonly ContextObservation[];
  readonly getObservations: () => readonly ContextObservation[];
  readonly buildSummary: () => ContextGuardDashboardSummary;
  /** Async: drives continuous handoff sync & unattended first-time migration for opted-in projects. */
  readonly reconcileProjectHandoffs: (now: number) => Promise<void>;
  /** Async: drives autonomous rotation evaluation & Option B cooperative lifecycle. */
  readonly reconcileRotations: (
    now: number,
    options?: { readonly tickDurationMs?: number },
  ) => Promise<void>;
  readonly handleSetConfig: (input: unknown) => Promise<DashboardSnapshot>;
  readonly handleHideProject: (input: unknown) => Promise<DashboardSnapshot>;
  readonly handleAddProject: (input: unknown) => Promise<DashboardSnapshot>;
  readonly handleDismissHealthAlert: (input: unknown) => Promise<DashboardSnapshot>;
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
  readonly handleSaveSwitchRule: (input: unknown) => Promise<{
    readonly dashboard: DashboardSnapshot;
    readonly ok: boolean;
    readonly rule: CoordinatorSwitchRule | null;
    readonly reason: string;
  }>;
  readonly handleDeleteSwitchRule: (input: unknown) => Promise<{
    readonly dashboard: DashboardSnapshot;
    readonly ok: boolean;
  }>;
  readonly handleRequestSwitch: (input: unknown) => Promise<{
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
  const antigravityCursors = new Map<
    string,
    { cursor: IncrementalJsonlCursor; state: AntigravityTranscriptAccumulator }
  >();
  const selfMonitor = new ContextSelfMonitor(deps.selfMonitorOptions);
  let lastLedgerMaintenanceAt = 0;
  const cachedGitDirtyCountByRoot = new Map<
    string,
    { checkedAt: number; dirtyCount: number | null }
  >();
  let latestObservations: readonly ContextObservation[] = [];
  const advisoryRecommendations = new Map<string, RotationAdvisoryView>();
  const lastAdvisoryActionByKey = new Map<string, string>();
  let zeroChangeSkips = 0;
  const handoffControllers = new Map<string, HandoffSyncController>();
  const projectHandoffStates = new Map<string, HandoffState>();
  // Hydrate persistent per-project handoff states on runtime creation so restarts/rotations keep progress
  const initialPersistedHandoffs = deps.getState().projectHandoffStates;
  if (initialPersistedHandoffs) {
    for (const [k, v] of Object.entries(initialPersistedHandoffs)) {
      projectHandoffStates.set(k, v);
    }
  }
  const modelCatalogCache = new Map<string, readonly AgentModelDescriptor[]>();
  const pilotRecorder = deps.pilotMetricsDir
    ? new PilotTelemetryRecorder({
        dir: deps.pilotMetricsDir,
        ...(deps.pilotMetricsMinIntervalMs !== undefined
          ? { minWriteIntervalMs: deps.pilotMetricsMinIntervalMs }
          : {}),
        unchangedHeartbeatIntervalMs:
          deps.pilotMetricsUnchangedHeartbeatMs ??
          (deps.pilotMetricsMinIntervalMs !== undefined
            ? deps.pilotMetricsMinIntervalMs
            : DEFAULT_UNCHANGED_HEARTBEAT_INTERVAL_MS),
        compressRotated: deps.pilotMetricsCompressRotated ?? true,
        deduplicateProviderUsage: deps.pilotMetricsDeduplicateProviderUsage ?? true,
      })
    : null;
  const lastHandoffSyncDurationByRoot = new Map<string, number>();
  const docOrgAiCallsByRoot = new Map<string, number>();
  let handoffReconcileInFlight = false;
  const inspectGitState = deps.inspectGitWorktreeState ?? inspectGitWorktreeState;

  const getModelsForHarness = async (
    harness: string,
  ): Promise<readonly AgentModelDescriptor[] | undefined> => {
    const key = harness.trim().toLowerCase();
    if (!key) return undefined;
    const fromHost = deps.getAvailableModels?.();
    if (fromHost && fromHost[key] && fromHost[key]!.length > 0) {
      modelCatalogCache.set(key, fromHost[key]!);
      return fromHost[key];
    }
    const cached = modelCatalogCache.get(key);
    if (cached && cached.length > 0) return cached;
    if (deps.listAgentModels) {
      try {
        const res = await deps.listAgentModels(key);
        if (res.ok) {
          modelCatalogCache.set(key, res.items);
          return res.items;
        }
      } catch {
        // Fail closed to 'unknown' effortSupport
      }
    }
    return cached;
  };

  const getHandoffController = (realRoot: string): HandoffSyncController => {
    let ctrl = handoffControllers.get(realRoot);
    if (!ctrl) {
      ctrl = new HandoffSyncController({ debounceMs: 0 });
      handoffControllers.set(realRoot, ctrl);
    }
    return ctrl;
  };

  const resolveSemanticClassifierConfig = (
    cgCfg: ContextGuardConfig,
    override: ProjectContextGuardOverride | null,
  ): SemanticClassifierConfig | undefined => override?.semanticClassifier ?? cgCfg.semanticClassifier;

  const createMigrationSemanticClassifier = (
    realRoot: string,
    override: ProjectContextGuardOverride | null,
  ) => {
    const state = deps.getState();
    const cgCfg = getContextGuardConfig(state);
    const cfg = resolveSemanticClassifierConfig(cgCfg, override);
    if (!cfg || cfg.enabled !== true) return undefined;
    const targetProviderNorm = normalizeQuotaProviderId(cfg.policy.provider);
    return createLightweightSemanticClassifier({
      config: {
        ...cfg,
        dryRunForbidsAi: cfg.dryRunForbidsAi === true || state.config.dryRun === true,
      },
      ...(deps.semanticClassifierExecRunner ? { execRunner: deps.semanticClassifierExecRunner } : {}),
      checkQuotaAndSafety: () => {
        const latestState = deps.getState();
        if (latestState.config.dryRun) {
          return { allowed: false, reason: 'dry_run_forbids_ai' };
        }
        const gate = evaluateSharedSafetyGate(
          buildSafetyGateForProject('migration', realRoot, null, true),
        );
        if (!gate.allowed) {
          return { allowed: false, reason: gate.blockingReason ?? gate.detail };
        }
        // Check quota latches directly as defense-in-depth
        for (const latch of Object.values(latestState.quotaLatches)) {
          if (!latch.latched) continue;
          const latchProvider = latch.provider ? normalizeQuotaProviderId(latch.provider) : '';
          const keyPrefix = normalizeQuotaProviderId(latch.quotaKey.split(':')[0] ?? '');
          if (latchProvider === targetProviderNorm || keyPrefix === targetProviderNorm) {
            return { allowed: false, reason: `quota_latched:${latch.quotaKey}` };
          }
        }
        if (deps.getProviderQuotaStatus) {
          const qs = deps.getProviderQuotaStatus(cfg.policy.provider);
          if (qs.blocked) {
            return { allowed: false, reason: qs.reason ?? 'provider_quota_blocked' };
          }
        }
        return { allowed: true };
      },
    });
  };

  const isPathTrackedInGit = async (realRoot: string, relPath: string): Promise<boolean> => {
    try {
      await execFileAsync(
        'git',
        ['-C', realRoot, 'ls-files', '--error-unmatch', '--', relPath],
        { timeout: 5_000, maxBuffer: 256 * 1024 },
      );
      return true;
    } catch (err) {
      const e = err as { code?: unknown; stderr?: unknown; message?: unknown };
      const stderr = typeof e.stderr === 'string' ? e.stderr : '';
      // Exit code 1 means file is not tracked by git; "not a git repository" (128) also means not tracked.
      if (e.code === 1 || /did not match any file|not a git repository/i.test(stderr)) {
        return false;
      }
      // Fail-closed on unexpected git errors when inside a git repo so we never risk dirtying tracked files.
      return existsSync(join(realRoot, '.git'));
    }
  };

  const isPathIgnoredByGit = async (realRoot: string, relPath: string): Promise<boolean> => {
    try {
      await execFileAsync('git', ['-C', realRoot, 'check-ignore', '-q', '--', relPath], {
        timeout: 5_000,
        maxBuffer: 64 * 1024,
      });
      return true;
    } catch {
      return false;
    }
  };

  const listGitTrackedDirtyPaths = async (
    realRoot: string,
  ): Promise<{ readonly ok: boolean; readonly paths: readonly string[] }> => {
    if (deps.listGitTrackedDirtyPaths) {
      return deps.listGitTrackedDirtyPaths(realRoot);
    }
    try {
      const { stdout } = await execFileAsync(
        'git',
        ['-C', realRoot, 'status', '--porcelain', '--untracked-files=no'],
        { timeout: 5_000, maxBuffer: 512 * 1024 },
      );
      const paths: string[] = [];
      for (const rawLine of stdout.split('\n')) {
        if (!rawLine || rawLine.length < 4) continue;
        const rawPath = rawLine.slice(3).trim();
        if (!rawPath) continue;
        // Handle rename lines (`old -> new`) by keeping destination path
        const arrowIdx = rawPath.indexOf(' -> ');
        paths.push(arrowIdx >= 0 ? rawPath.slice(arrowIdx + 4).trim() : rawPath);
      }
      return { ok: true, paths };
    } catch {
      return { ok: false, paths: [] };
    }
  };

  const autoDemoteProjectToObserveOnly = (realRoot: string): boolean => {
    const st = deps.getState();
    const cg = getContextGuardConfig(st);
    const nextOverrides: Record<string, ProjectContextGuardOverride> = {
      ...cg.projectOverrides,
    };
    let demoted = false;
    for (const [key, ov] of Object.entries(cg.projectOverrides)) {
      if (ov.mode !== 'active') continue;
      const keyRaw = extractWorkspacePathFromWorktreeId(key) ?? key;
      let keyCanon = keyRaw.trim().replace(/\/+$/, '');
      try {
        if (isAbsolute(keyCanon)) keyCanon = realpathSync(keyCanon).replace(/\/+$/, '');
      } catch {
        // leave normalized raw
      }
      if (key === realRoot || keyCanon === realRoot) {
        nextOverrides[key] = { ...ov, mode: 'observe_only' };
        demoted = true;
      }
    }
    const existingRootOv = nextOverrides[realRoot];
    if (!demoted && existingRootOv && existingRootOv.mode === 'active') {
      nextOverrides[realRoot] = { ...existingRootOv, mode: 'observe_only' };
      demoted = true;
    } else if (!existingRootOv) {
      nextOverrides[realRoot] = {
        mode: 'observe_only',
        approvedMigration: false,
        allowAutoRotation: false,
      };
      demoted = true;
    }
    deps.setState({
      ...st,
      config: {
        ...st.config,
        contextGuard: {
          ...cg,
          projectOverrides: nextOverrides,
        },
      },
    });
    return demoted;
  };

  const resolveManagedHandoffPath = (realRoot: string): string => {
    const mig = deps.getState().projectMigrations?.[realRoot];
    if (mig?.managedHandoffPath && mig.managedHandoffPath.trim()) {
      const checked = resolveNoFollowPathInsideRoot(realRoot, mig.managedHandoffPath);
      if (checked.ok) return checked.normalizedRel;
    }
    const defaultRead = readFileNoFollowIfExists(realRoot, 'docs/HANDOFF.md');
    if (defaultRead.ok && !defaultRead.exists) {
      return 'docs/HANDOFF.md';
    }
    if (
      defaultRead.ok &&
      defaultRead.exists &&
      defaultRead.content &&
      (defaultRead.content.includes(GENERATED_HANDOFF_MARKER) ||
        defaultRead.content.includes(DEFAULT_STATIC_BOOT_PREFIX))
    ) {
      return 'docs/HANDOFF.md';
    }
    return 'docs/USAGE_GUARD_HANDOFF.md';
  };

  const resolveOwnedIndexPath = (realRoot: string): string | null => {
    const idxRead = readFileNoFollowIfExists(realRoot, 'docs/DOC_INDEX.md');
    if (
      idxRead.ok &&
      idxRead.exists &&
      idxRead.content &&
      idxRead.content.includes(GENERATED_INDEX_MARKER)
    ) {
      return 'docs/DOC_INDEX.md';
    }
    return null;
  };

  const resolveOwnedArchivePath = (realRoot: string): string => {
    const primary = 'docs/archive/completed-tasks.md';
    const fallback = 'docs/archive/usage-guard-completed-tasks.md';
    const checkOwned = (relPath: string): boolean => {
      const read = readFileNoFollowIfExists(realRoot, relPath);
      if (!read.ok) return false;
      if (!read.exists) return true;
      return Boolean(read.content && read.content.includes(GENERATED_ARCHIVE_MARKER));
    };
    if (checkOwned(primary)) return primary;
    if (checkOwned(fallback)) return fallback;
    return fallback;
  };

  const extractSectionBullets = (content: string, headingRe: RegExp, maxItems: number): readonly string[] => {
    const lines = content.split(/\r?\n/);
    const out: string[] = [];
    let inSection = false;
    for (const rawLine of lines) {
      const line = rawLine.trim();
      const headingMatch = /^(#{1,6})\s+(.+)$/.exec(line);
      if (headingMatch) {
        inSection = headingRe.test(headingMatch[2] ?? '');
        continue;
      }
      if (!inSection || !line) continue;
      const bulletMatch = /^[-*+]\s+(.+)$/.exec(line) ?? /^\d+\.\s+(.+)$/.exec(line);
      if (bulletMatch?.[1]) {
        const cleaned = redactSensitiveText(bulletMatch[1].trim()).slice(0, 240);
        if (cleaned) out.push(cleaned);
        if (out.length >= maxItems) break;
      }
    }
    return out;
  };

  const extractSectionParagraph = (content: string, headingRe: RegExp): string | null => {
    const lines = content.split(/\r?\n/);
    let inSection = false;
    const para: string[] = [];
    for (const rawLine of lines) {
      const line = rawLine.trim();
      const headingMatch = /^(#{1,6})\s+(.+)$/.exec(line);
      if (headingMatch) {
        if (inSection && para.length > 0) break;
        inSection = headingRe.test(headingMatch[2] ?? '');
        continue;
      }
      if (!inSection) continue;
      if (!line) {
        if (para.length > 0) break;
        continue;
      }
      if (/^<!--/.test(line)) continue;
      para.push(line.replace(/^[-*+]\s+/, ''));
      if (para.join(' ').length >= 300) break;
    }
    const text = redactSensitiveText(para.join(' ').trim()).slice(0, 320);
    return text || null;
  };

  const extractFirstParagraph = (content: string): string | null => {
    const lines = content.split(/\r?\n/);
    const para: string[] = [];
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) {
        if (para.length > 0) break;
        continue;
      }
      if (/^#/.test(line) || /^<!--/.test(line) || /^```/.test(line) || /^!\[/.test(line)) {
        if (para.length > 0) break;
        continue;
      }
      para.push(line);
      if (para.join(' ').length >= 260) break;
    }
    const text = redactSensitiveText(para.join(' ').trim()).slice(0, 320);
    return text || null;
  };

  const extractDocFileRefs = (content: string, maxItems: number): readonly HandoffReference[] => {
    const refs: HandoffReference[] = [];
    const seen = new Set<string>();
    const re = /`((?:src|docs|test|scripts|lib|app|packages)\/[A-Za-z0-9_./-]+\.[A-Za-z0-9]+)`/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(content)) !== null) {
      const rel = m[1]!;
      if (seen.has(rel) || isSecretFilename(basename(rel))) continue;
      seen.add(rel);
      refs.push({ title: basename(rel), path: rel });
      if (refs.length >= maxItems) break;
    }
    return refs;
  };

  const buildInitialHandoffState = (realRoot: string, runObjective?: string | null): HandoffState => {
    const managedRel = resolveManagedHandoffPath(realRoot);
    const docPaths = Array.from(
      new Set([
        managedRel,
        'docs/DEV_STATUS.md',
        'USAGE_GUARD_REQUIREMENTS.md',
        'docs/ARCHITECTURE.md',
        'README.md',
        'AGENTS.md',
        'CLAUDE.md',
        'GEMINI.md',
      ]),
    );

    const loadedDocs = new Map<string, string>();
    for (const rel of docPaths) {
      const read = readFileNoFollowIfExists(realRoot, rel);
      if (read.ok && read.exists && read.content && read.content.trim()) {
        loadedDocs.set(rel, read.content);
      }
    }

    // 1. Goal: Orca Run objective -> Goal/Objective section -> first descriptive README/requirements paragraph
    let goal: string | null =
      runObjective && runObjective.trim()
        ? redactSensitiveText(runObjective.trim()).slice(0, 320)
        : null;
    if (!goal) {
      for (const rel of [managedRel, 'docs/DEV_STATUS.md', 'USAGE_GUARD_REQUIREMENTS.md', 'docs/ARCHITECTURE.md', 'README.md']) {
        const content = loadedDocs.get(rel);
        if (!content) continue;
        const found = extractSectionParagraph(content, /(goal|objective|overview|purpose|目的|ゴール|概要)/i);
        if (found) {
          goal = found;
          break;
        }
      }
    }
    if (!goal) {
      for (const rel of ['README.md', 'USAGE_GUARD_REQUIREMENTS.md', 'docs/DEV_STATUS.md']) {
        const content = loadedDocs.get(rel);
        if (!content) continue;
        const found = extractFirstParagraph(content);
        if (found) {
          goal = found;
          break;
        }
      }
    }

    // 2. Decisions with rationale from ADR / Decision sections
    const decisions: HandoffDecision[] = [];
    const seenDecisions = new Set<string>();
    for (const rel of [managedRel, 'docs/ARCHITECTURE.md', 'docs/DEV_STATUS.md', 'USAGE_GUARD_REQUIREMENTS.md', 'README.md']) {
      const content = loadedDocs.get(rel);
      if (!content) continue;
      const bullets = extractSectionBullets(content, /(decision|adr|rationale|決定事項|設計判断|方針)/i, 8);
      for (const b of bullets) {
        const norm = b.toLowerCase();
        if (seenDecisions.has(norm)) continue;
        seenDecisions.add(norm);
        const parts = b.split(/\s*(?:—|--|:\s*rationale:?|理由[:：])\s*/i);
        const decisionText = (parts[0] ?? b).trim();
        const rationaleText = (parts.slice(1).join(' — ') || `Recorded in ${rel}`).trim();
        decisions.push({
          decision: decisionText,
          rationale: rationaleText,
          refs: [{ title: basename(rel), path: rel }],
        });
        if (decisions.length >= 12) break;
      }
      if (decisions.length >= 12) break;
    }

    // 3. Constraints & prohibitions from AGENTS.md / CLAUDE.md / GEMINI.md
    const constraints: string[] = [];
    const seenConstraints = new Set<string>();
    const addConstraint = (line: string): void => {
      const cleaned = redactSensitiveText(line.trim()).slice(0, 240);
      const norm = cleaned.toLowerCase();
      if (!cleaned || seenConstraints.has(norm)) return;
      seenConstraints.add(norm);
      constraints.push(cleaned);
    };
    for (const rel of ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md']) {
      const content = loadedDocs.get(rel);
      if (!content) continue;
      const sectionRules = extractSectionBullets(
        content,
        /(constraint|prohibition|rule|policy|must|never|safety|制約|禁止|方針|原則|ルール)/i,
        10,
      );
      for (const r of sectionRules) {
        addConstraint(r);
        if (constraints.length >= 15) break;
      }
      if (constraints.length < 15 && sectionRules.length === 0) {
        for (const rawLine of content.split(/\r?\n/)) {
          const m = /^[-*+]\s+(.+)$/.exec(rawLine.trim());
          if (m?.[1] && /(never|must|do not|forbidden|prohibit|禁止|厳守|しない)/i.test(m[1])) {
            addConstraint(m[1]);
            if (constraints.length >= 15) break;
          }
        }
      }
    }
    if (constraints.length === 0) {
      for (const line of extractPreservedConstraintLines(realRoot)) {
        addConstraint(line);
      }
    }

    // 4. Verification status (passed tests & remaining checks) from status/handoff/README
    const passedTests: string[] = [];
    const remainingChecks: string[] = [];
    const seenPassed = new Set<string>();
    const seenRemaining = new Set<string>();
    for (const rel of ['docs/DEV_STATUS.md', managedRel, 'README.md']) {
      const content = loadedDocs.get(rel);
      if (!content) continue;
      const lines = content.split(/\r?\n/);
      let inVerification = false;
      for (const rawLine of lines) {
        const line = rawLine.trim();
        const hm = /^(#{1,6})\s+(.+)$/.exec(line);
        if (hm) {
          inVerification = /(verification|test|check|validation|検証|テスト|確認)/i.test(hm[2] ?? '');
          continue;
        }
        if (!line) continue;
        const passMatch =
          /^[-*+]\s+\[x\]\s+(.+)$/i.exec(line) ??
          /^[-*+]\s+PASS:\s*(.+)$/i.exec(line) ??
          (inVerification ? /^[-*+]\s+(.+(?:pass|passed|ok|成功|合格|完了).*)$/i.exec(line) : null);
        if (passMatch?.[1] && passedTests.length < 12) {
          const cleaned = redactSensitiveText(passMatch[1].trim()).slice(0, 220);
          if (cleaned && !seenPassed.has(cleaned.toLowerCase())) {
            seenPassed.add(cleaned.toLowerCase());
            passedTests.push(cleaned);
          }
          continue;
        }
        const remMatch =
          /^[-*+]\s+\[\s\]\s+(.+)$/.exec(line) ??
          /^[-*+]\s+(?:PENDING|TODO):\s*(.+)$/i.exec(line) ??
          (inVerification ? /^[-*+]\s+(.+(?:pending|remaining|todo|unverified|未検証|未完了|残).*)$/i.exec(line) : null);
        if (remMatch?.[1] && remainingChecks.length < 12) {
          const cleaned = redactSensitiveText(remMatch[1].trim()).slice(0, 220);
          if (cleaned && !seenRemaining.has(cleaned.toLowerCase())) {
            seenRemaining.add(cleaned.toLowerCase());
            remainingChecks.push(cleaned);
          }
        }
      }
    }

    // 5. Completed items & changed file references from status/handoff docs
    const completedItems: HandoffTaskItem[] = [];
    const seenCompleted = new Set<string>();
    for (const rel of ['docs/DEV_STATUS.md', managedRel]) {
      const content = loadedDocs.get(rel);
      if (!content) continue;
      const doneBullets = extractSectionBullets(content, /(completed|done|完了|実施済み)/i, 10);
      for (let i = 0; i < doneBullets.length && completedItems.length < 10; i++) {
        const cleaned = doneBullets[i]!.replace(/^\[x\]\s*/i, '').trim();
        if (!cleaned || seenCompleted.has(cleaned.toLowerCase())) continue;
        seenCompleted.add(cleaned.toLowerCase());
        completedItems.push({
          id: `doc_${completedItems.length + 1}`,
          title: cleaned.slice(0, 120),
          status: 'completed',
          summary: cleaned,
          refs: [{ title: basename(rel), path: rel }],
        });
      }
    }

    const changedFilesAndRefs: HandoffReference[] = [];
    const seenRefs = new Set<string>();
    for (const rel of ['docs/DEV_STATUS.md', managedRel, 'docs/ARCHITECTURE.md']) {
      const content = loadedDocs.get(rel);
      if (!content) continue;
      for (const r of extractDocFileRefs(content, 15)) {
        if (seenRefs.has(r.path)) continue;
        seenRefs.add(r.path);
        changedFilesAndRefs.push(r);
        if (changedFilesAndRefs.length >= 15) break;
      }
      if (changedFilesAndRefs.length >= 15) break;
    }

    return {
      goal: goal ?? `Maintain verified continuity for ${basename(realRoot) || realRoot}.`,
      currentPosition: 'Active coordinated session.',
      completedItems,
      inProgressItems: [],
      todoItems: [],
      nextPriorityTasks: [],
      dependenciesAndBlockers: [],
      decisionsWithRationale: decisions,
      userConstraintsAndProhibitions: constraints,
      changedFilesAndRefs,
      verificationStatus: {
        passedTests,
        remainingChecks,
      },
      uncommittedState: '(not inspected yet)',
      resumeInstructions:
        'Read this managed handoff document, inspect `git status`, verify active tasks/blockers, and continue without duplicating settled work.',
      archivePath: resolveOwnedArchivePath(realRoot),
      ingestedDispatchIds: [],
      ingestedTaskIds: [],
    };
  };

  const syncSingleProjectHandoff = async (
    realRoot: string,
    now: number,
    options?: { readonly allowAutoMigrate?: boolean },
  ): Promise<{
    readonly synced: boolean;
    readonly written: boolean;
    readonly skippedNoOp: boolean;
    readonly handoffPath: string | null;
    readonly contentHash: string | null;
  }> => {
    const syncStartMono = performance.now();
    const state = deps.getState();
    const cgCfg = getContextGuardConfig(state);
    const bindings = deps.rotationEngine.listCoordinatorBindings().filter((b) => {
      if (b.status === 'retired') return false;
      const bRoot = extractWorkspacePathFromWorktreeId(b.worktreeId);
      if (!bRoot) return false;
      try {
        return realpathSync(resolve(bRoot)) === realRoot;
      } catch {
        return false;
      }
    });
    const runIds = new Set(bindings.map((b) => b.runId));
    const override = resolveProjectOverride(cgCfg, {
      projectRoot: realRoot,
      worktreeId: bindings[0]?.worktreeId ?? null,
    });
    if (!override || override.mode !== 'active' || override.approvedMigration !== true) {
      return { synced: false, written: false, skippedNoOp: false, handoffPath: null, contentHash: null };
    }
    if (state.config.dryRun) {
      return { synced: false, written: false, skippedNoOp: false, handoffPath: null, contentHash: null };
    }
    const gate = evaluateSharedSafetyGate(
      buildSafetyGateForProject('migration', realRoot, null, true),
    );
    if (!gate.allowed) {
      return { synced: false, written: false, skippedNoOp: false, handoffPath: null, contentHash: null };
    }

    // Read live workers & sessions once for idle-boundary safety AND settled worker ingestion
    let workersListOk = false;
    let workersItems: readonly OrchestrationWorkerSnapshot[] = [];
    if (deps.listWorkersStrict) {
      try {
        const wRes = await deps.listWorkersStrict();
        if (wRes.ok) {
          workersListOk = true;
          workersItems = wRes.items;
        }
      } catch {
        workersListOk = false;
      }
    }

    let sessionsListOk = false;
    let sessionsItems: readonly { orcaSessionId: string; state: string | null; worktreeId?: string | null }[] = [];
    if (deps.listSessionsStrict) {
      try {
        const sRes = await deps.listSessionsStrict();
        if (sRes.ok) {
          sessionsListOk = true;
          sessionsItems = sRes.items;
        }
      } catch {
        sessionsListOk = false;
      }
    }

    const workerBelongsToProject = (w: OrchestrationWorkerSnapshot): boolean => {
      if (runIds.has(w.runId)) return true;
      const wPath = extractWorkspacePathFromWorktreeId(w.worktreeId);
      if (!wPath) return false;
      try {
        return realpathSync(resolve(wPath)) === realRoot;
      } catch {
        return false;
      }
    };

    const projectSessionIds = new Set(
      bindings
        .map((b) => b.coordinatorSessionId)
        .filter((sid): sid is string => typeof sid === 'string' && sid.trim().length > 0),
    );
    const sessionBelongsToProject = (s: { orcaSessionId: string; worktreeId?: string | null }): boolean => {
      if (projectSessionIds.has(s.orcaSessionId)) return true;
      const sPath = extractWorkspacePathFromWorktreeId(s.worktreeId ?? null);
      if (!sPath) return false;
      try {
        return realpathSync(resolve(sPath)) === realRoot;
      } catch {
        return false;
      }
    };

    const hasWorkingSession = sessionsItems.some(
      (s) => sessionBelongsToProject(s) && (s.state ?? '').trim().toLowerCase() === 'working',
    );
    const hasWorkingWorker = workersItems.some(
      (w) =>
        workerBelongsToProject(w) &&
        (isActiveWorkerSnapshot(w) || (w.activity ?? '').trim().toLowerCase() === 'working'),
    );

    // 1. Safe idle boundary for unattended first-time auto-migration after explicit project opt-in
    if (options?.allowAutoMigrate !== false) {
      const mig = deps.getState().projectMigrations?.[realRoot];
      if (!mig || mig.status === 'unscanned' || mig.status === 'dry_run_ready') {
        if (!workersListOk || !sessionsListOk || hasWorkingSession || hasWorkingWorker) {
          auditHoldOnce(
            realRoot,
            `auto_migrate_deferred:${!workersListOk || !sessionsListOk ? 'list_unverified' : 'busy'}`,
            'auto_migration_deferred_unsafe_boundary',
            `Deferred unattended first-time migration for ${basename(realRoot) || realRoot} (workersOk=${workersListOk}, sessionsOk=${sessionsListOk}, workingSession=${hasWorkingSession}, workingWorker=${hasWorkingWorker})`,
          );
          return { synced: false, written: false, skippedNoOp: false, handoffPath: null, contentHash: null };
        }

        try {
          if (!cachedPlans.has(realRoot) || !mig || mig.status === 'unscanned') {
            await handleRunMigrationDryRun({ projectRoot: realRoot });
          }
          const postDryGate = evaluateSharedSafetyGate(
            buildSafetyGateForProject('migration', realRoot, null, true),
          );
          if (postDryGate.allowed && !deps.getState().config.dryRun) {
            await handleApplyMigration({ projectRoot: realRoot });
          }
        } catch (err) {
          deps.getAudit().record({
            eventKind: 'conflict_guard',
            targetRef: basename(realRoot) || realRoot,
            reasonCodes: ['auto_migration_failed'],
            outcome: `Automatic opt-in migration failed: ${safeErrorText(err, 'migration_failed')}`,
            dryRun: false,
          });
          await deps.persistState(nowFn());
          return { synced: false, written: false, skippedNoOp: false, handoffPath: null, contentHash: null };
        }
      }
    }

    // 1b. Never mutate project files during background continuous handoff sync while a
    //     coordinator session or worker is actively working (prevents dirtying main mid-merge).
    if ((sessionsListOk && hasWorkingSession) || (workersListOk && hasWorkingWorker)) {
      auditHoldOnce(
        realRoot,
        'handoff_sync_deferred:busy',
        'handoff_sync_deferred_active_work',
        `Deferred background handoff sync for ${basename(realRoot) || realRoot} while session/worker is working`,
      );
      return { synced: false, written: false, skippedNoOp: false, handoffPath: null, contentHash: null };
    }

    // 2. Collect settled workers, Run tasks, open gates, and real read-only git state
    const settledReports: SettledWorkerReport[] = [];
    if (workersListOk) {
      for (const w of workersItems) {
        if (!workerBelongsToProject(w) || !isSettledWorkerSnapshot(w)) continue;
        settledReports.push({
          dispatchId: w.dispatchId,
          ...(w.taskId ? { taskId: w.taskId } : {}),
          ...(w.role ? { role: w.role } : {}),
          outcome: normalizeSettledOutcome(w.outcome),
          summary: redactSensitiveText(
            `${w.agent ?? 'worker'} ${w.outcome ?? 'settled'}${w.taskId ? ` on task ${w.taskId}` : ''}`,
          ),
        });
      }
    }

    const inProgressItems: HandoffTaskItem[] = [];
    const todoItems: HandoffTaskItem[] = [];
    const openGateLines: string[] = [];
    let tasksListOk = runIds.size > 0 && Boolean(deps.listRunTasksStrict);
    let gatesListOk = runIds.size > 0 && Boolean(deps.listRunGatesStrict);
    for (const runId of runIds) {
      if (deps.listRunTasksStrict) {
        try {
          const tRes = await deps.listRunTasksStrict(runId);
          if (tRes.ok) {
            for (const t of tRes.items) {
              const st = t.status.trim().toLowerCase();
              if (st === 'in_progress' || st === 'running' || st === 'active' || st === 'working') {
                inProgressItems.push({
                  id: t.id,
                  title: redactSensitiveText(t.title ?? t.id),
                  status: 'in_progress',
                  taskId: t.id,
                });
              } else if (st === 'pending' || st === 'todo' || st === 'ready' || st === 'open' || st === 'queued') {
                todoItems.push({
                  id: t.id,
                  title: redactSensitiveText(t.title ?? t.id),
                  status: 'todo',
                  taskId: t.id,
                });
              }
            }
          } else {
            tasksListOk = false;
          }
        } catch {
          tasksListOk = false;
        }
      }
      if (deps.listRunGatesStrict) {
        try {
          const gRes = await deps.listRunGatesStrict(runId);
          if (gRes.ok) {
            for (const g of gRes.items) {
              if (!isOpenGateRecord(g)) continue;
              openGateLines.push(
                `Open gate \`${g.id}\` (${g.status})${g.title ? `: ${redactSensitiveText(g.title)}` : ''}`,
              );
            }
          } else {
            gatesListOk = false;
          }
        } catch {
          gatesListOk = false;
        }
      }
    }

    const gitState = await inspectGitState(realRoot);
    let runObjective: string | null = null;
    const primaryRunId = bindings[0]?.runId ?? null;
    const existingPersisted =
      projectHandoffStates.get(realRoot) ?? deps.getState().projectHandoffStates?.[realRoot];
    if (!existingPersisted && primaryRunId && deps.getRunObjective) {
      try {
        runObjective = await deps.getRunObjective(primaryRunId);
      } catch {
        runObjective = null;
      }
    }
    const prevState = existingPersisted ?? buildInitialHandoffState(realRoot, runObjective);
    const ingested = ingestSettledWorkerResults(prevState, settledReports);

    // Never wipe task lists, blockers, or uncommitted state with empty data on fetch failure!
    const nextInProgress = tasksListOk ? inProgressItems : prevState.inProgressItems;
    const nextTodo = tasksListOk ? todoItems : prevState.todoItems;
    const nextPriority = tasksListOk ? todoItems.slice(0, 5) : prevState.nextPriorityTasks;

    const mergedBlockers = gatesListOk
      ? Array.from(
          new Set([
            ...ingested.state.dependenciesAndBlockers.filter((b) => !b.startsWith('Open gate `')),
            ...openGateLines,
          ]),
        )
      : Array.from(new Set(ingested.state.dependenciesAndBlockers));

    const nextUncommittedState = gitState.ok
      ? gitState.summary
      : prevState.uncommittedState && prevState.uncommittedState !== '(not inspected yet)'
        ? prevState.uncommittedState
        : `git_status_unverified (${gitState.error ?? 'unknown'})`;

    const rawArchiveRelPath = resolveOwnedArchivePath(realRoot);
    const rawHandoffRelPath = resolveManagedHandoffPath(realRoot);
    const [handoffTracked, archiveTracked] = await Promise.all([
      isPathTrackedInGit(realRoot, rawHandoffRelPath),
      isPathTrackedInGit(realRoot, rawArchiveRelPath),
    ]);
    // Never overwrite Git-tracked files in background continuous sync: dirtying tracked files on
    // `main` causes active coordinators to halt merges thinking another agent has uncommitted work.
    let relHandoffPath = rawHandoffRelPath;
    let archiveRelPath = rawArchiveRelPath;
    if (handoffTracked || archiveTracked) {
      const usageGuardIgnored = await isPathIgnoredByGit(
        realRoot,
        '.usage-guard/handoff/HANDOFF.md',
      );
      if (!usageGuardIgnored) {
        auditHoldOnce(
          realRoot,
          `handoff_skip_tracked:${rawHandoffRelPath}`,
          'handoff_sync_skipped_git_tracked',
          `Skipped background disk write for ${basename(realRoot) || realRoot} (${rawHandoffRelPath} is Git-tracked and .usage-guard/ is not gitignored); handoff state preserved in plugin storage only`,
        );
        return { synced: false, written: false, skippedNoOp: false, handoffPath: null, contentHash: null };
      }
      if (handoffTracked) relHandoffPath = '.usage-guard/handoff/HANDOFF.md';
      if (archiveTracked) archiveRelPath = '.usage-guard/handoff/completed-tasks.md';
      auditHoldOnce(
        realRoot,
        `handoff_redirect:${relHandoffPath}`,
        'handoff_sync_redirected_git_tracked',
        `Redirected background handoff sync for ${basename(realRoot) || realRoot} to ${relHandoffPath} to avoid dirtying Git-tracked files`,
      );
    }

    const updatedState: HandoffState = {
      ...ingested.state,
      currentPosition:
        nextInProgress.length > 0
          ? `${nextInProgress.length} task(s) in progress; ${ingested.state.completedItems.length} completed item(s) recorded.`
          : nextTodo.length > 0
            ? `At task boundary: ${nextTodo.length} remaining task(s); ${ingested.state.completedItems.length} completed item(s) recorded.`
            : `${ingested.state.completedItems.length} completed item(s) recorded; no open tasks.`,
      inProgressItems: nextInProgress,
      todoItems: nextTodo,
      nextPriorityTasks: nextPriority,
      dependenciesAndBlockers: mergedBlockers,
      userConstraintsAndProhibitions:
        prevState.userConstraintsAndProhibitions.length > 0
          ? prevState.userConstraintsAndProhibitions
          : extractPreservedConstraintLines(realRoot),
      uncommittedState: nextUncommittedState,
      archivePath: archiveRelPath,
    };
    projectHandoffStates.set(realRoot, updatedState);
    const stateBeforeSave = deps.getState();
    deps.setState({
      ...stateBeforeSave,
      projectHandoffStates: {
        ...(stateBeforeSave.projectHandoffStates ?? {}),
        [realRoot]: updatedState,
      },
    });

    // 3. Archive overflow completed items + render deterministically (zero AI calls!)
    const archived = archiveCompletedTasks(updatedState.completedItems, {
      archivePath: archiveRelPath,
      keepRecentCount: 5,
    });
    const rendered = renderCoordinatorHandoff(updatedState, {
      softTokenBudget: cgCfg.softHandoffTokenBudget,
      staticPrefix: DEFAULT_STATIC_BOOT_PREFIX,
      archivePath: archiveRelPath,
      maxCompletedInline: 5,
    });

    const allArchived = rendered.archivedCompletedItems.length > 0
      ? rendered.archivedCompletedItems
      : archived.archivedItems;
    const archiveOutput = allArchived.length > archived.archivedItems.length
      ? archiveCompletedTasks(allArchived, {
          archivePath: archiveRelPath,
          keepRecentCount: 0,
        })
      : archived;
    const archiveContentWithMarker = `${GENERATED_ARCHIVE_MARKER}\n${archiveOutput.archiveMarkdown}`;

    const finalContent = `${rendered.staticPrefix}\n\n${GENERATED_HANDOFF_MARKER}\n${rendered.dynamicBody}\n`;
    const finalHash = sha256Hex(finalContent);
    const absHandoffCheck = resolveNoFollowPathInsideRoot(realRoot, relHandoffPath);
    if (!absHandoffCheck.ok) {
      return { synced: false, written: false, skippedNoOp: false, handoffPath: null, contentHash: null };
    }

    const ctrl = getHandoffController(realRoot);
    const preTrackedDirty = await listGitTrackedDirtyPaths(realRoot);
    let anyWritten = false;

    if (allArchived.length > 0) {
      const archiveCheck = resolveNoFollowPathInsideRoot(realRoot, archiveRelPath);
      if (archiveCheck.ok) {
        const archiveRes = await ctrl.syncContent(archiveCheck.absPath, archiveContentWithMarker);
        if (archiveRes.written) anyWritten = true;
      }
    }

    const syncRes = await ctrl.syncContent(absHandoffCheck.absPath, finalContent, finalHash);
    if (syncRes.written) {
      anyWritten = true;
    } else if (syncRes.skippedNoOp) {
      zeroChangeSkips += 1;
    }

    // Update docs/DOC_INDEX.md only if Usage Guard owns it AND it is NOT tracked by Git
    const ownedIndexRel = resolveOwnedIndexPath(realRoot);
    if (ownedIndexRel && anyWritten) {
      const indexTracked = await isPathTrackedInGit(realRoot, ownedIndexRel);
      if (!indexTracked) {
        try {
          const idxCheck = resolveNoFollowPathInsideRoot(realRoot, ownedIndexRel);
          if (idxCheck.ok) {
            const index = await buildDocSearchIndex(realRoot, { now: () => 0 });
            const idxMd = renderDocIndexMarkdown(index.entries);
            await ctrl.syncContent(idxCheck.absPath, idxMd);
          }
        } catch {
          // Best-effort index refresh
        }
      }
    }

    // Post-sync Git invariant check: if ANY newly modified Git-tracked file appeared after writing,
    // immediately auto-demote this project to observe_only and raise a critical self-monitor alert.
    if (anyWritten && preTrackedDirty.ok) {
      const postTrackedDirty = await listGitTrackedDirtyPaths(realRoot);
      if (postTrackedDirty.ok) {
        const preSet = new Set(preTrackedDirty.paths);
        const newlyDirtied = postTrackedDirty.paths.filter((p) => !preSet.has(p));
        if (newlyDirtied.length > 0) {
          const projectLabel = basename(realRoot) || realRoot;
          const demoted = autoDemoteProjectToObserveOnly(realRoot);
          selfMonitor.recordPostSyncGitDirty({
            projectId: realRoot,
            projectName: projectLabel,
            newlyDirtiedPaths: newlyDirtied,
            autoDemoted: demoted,
            now,
          });
          deps.getAudit().record({
            eventKind: 'conflict_guard',
            targetRef: projectLabel,
            reasonCodes: ['context_self_monitor_auto_demoted', 'git_tracked_dirty_after_sync'],
            outcome: `Auto-demoted ${projectLabel} to observe_only: background handoff sync modified Git-tracked file(s): ${newlyDirtied.slice(0, 5).join(', ')}`,
            dryRun: false,
          });
          await deps.persistState(nowFn());
          void deps.notifyOperator?.(
            `Usage Guard — Auto-Demoted ${projectLabel}`,
            `Context Guard detected newly modified Git-tracked file(s) (${newlyDirtied.slice(0, 3).join(', ')}) after handoff sync and automatically switched ${projectLabel} to observe_only.`,
          );
        }
      }
    }

    if (anyWritten) {
      deps.getAudit().record({
        eventKind: 'reconcile',
        targetRef: basename(realRoot) || realRoot,
        reasonCodes: ['context_handoff_synced'],
        outcome: `Synced background handoff to ${absHandoffCheck.normalizedRel}`,
        dryRun: false,
      });
    }

    if (syncRes.written || ingested.ingestedCount > 0 || !existingPersisted) {
      const latestMig = deps.getState().projectMigrations?.[realRoot];
      updateMigrationRecord(realRoot, {
        projectRoot: realRoot,
        lastDryRunAt: latestMig?.lastDryRunAt ?? null,
        lastAppliedAt: latestMig?.lastAppliedAt ?? now,
        backupManifestPath: latestMig?.backupManifestPath ?? null,
        lastHandoffHash: syncRes.written ? syncRes.contentHash : (latestMig?.lastHandoffHash ?? syncRes.contentHash),
        managedHandoffPath: absHandoffCheck.normalizedRel,
        ...(latestMig?.estimatedTokenSavings !== undefined
          ? { estimatedTokenSavings: latestMig.estimatedTokenSavings }
          : {}),
        ...(latestMig?.conflictsCount !== undefined
          ? { conflictsCount: latestMig.conflictsCount }
          : {}),
        status: latestMig?.status ?? 'migrated',
        lastError: latestMig?.status === 'blocked' ? latestMig.lastError : null,
      });
      await deps.persistState(nowFn());
    }

    lastHandoffSyncDurationByRoot.set(
      realRoot,
      Math.round((performance.now() - syncStartMono) * 100) / 100,
    );

    return {
      synced: true,
      written: syncRes.written,
      skippedNoOp: syncRes.skippedNoOp,
      handoffPath: absHandoffCheck.normalizedRel,
      contentHash: syncRes.contentHash,
    };
  };

  const isProjectHidden = (
    cgCfg: ContextGuardConfig,
    candidate: string | null | undefined,
  ): boolean => {
    const hidden = cgCfg.hiddenProjects;
    if (!hidden || hidden.length === 0 || !candidate) return false;
    const raw = extractWorkspacePathFromWorktreeId(candidate) ?? candidate.trim();
    if (!raw) return false;
    const normRaw = normalizeObservationPath(raw) || raw.replace(/\/+$/, '');
    let canonRaw = normRaw;
    try {
      if (isAbsolute(raw)) canonRaw = realpathSync(raw).replace(/\/+$/, '');
    } catch {
      // ignore missing path
    }
    for (const h of hidden) {
      const hTrim = h.trim().replace(/\/+$/, '');
      if (!hTrim) continue;
      if (hTrim === raw || hTrim === normRaw || hTrim === canonRaw) return true;
      const hNorm = normalizeObservationPath(hTrim);
      if (hNorm && (hNorm === normRaw || hNorm === canonRaw)) return true;
    }
    return false;
  };

  const reconcileProjectHandoffs = async (now: number): Promise<void> => {
    if (handoffReconcileInFlight) return;
    handoffReconcileInFlight = true;
    try {
      const state = deps.getState();
      const cgCfg = getContextGuardConfig(state);
      const allowedRoots = deps.getAllowedWorkspaceRoots();
      const seenRoots = new Set<string>();
      for (const [overrideKey, override] of Object.entries(cgCfg.projectOverrides)) {
        if (override.mode !== 'active' || override.approvedMigration !== true) continue;
        if (isProjectHidden(cgCfg, overrideKey)) continue;
        const rawCandidate = extractWorkspacePathFromWorktreeId(overrideKey) ?? overrideKey;
        const check = validateAllowedProjectRoot(rawCandidate, allowedRoots);
        if (!check.ok || !check.realPath) continue;
        if (isProjectHidden(cgCfg, check.realPath)) continue;
        if (seenRoots.has(check.realPath)) continue;
        seenRoots.add(check.realPath);
        await syncSingleProjectHandoff(check.realPath, now, { allowAutoMigrate: true });
      }
      // Also check bindings whose legacy projectId matches an opted-in override
      for (const binding of deps.rotationEngine.listCoordinatorBindings()) {
        if (binding.status === 'retired') continue;
        if (isProjectHidden(cgCfg, binding.worktreeId || binding.projectId)) continue;
        const ov = resolveProjectOverride(cgCfg, {
          projectId: binding.projectId,
          worktreeId: binding.worktreeId,
        });
        if (!ov || ov.mode !== 'active' || ov.approvedMigration !== true) continue;
        const rawPath = extractWorkspacePathFromWorktreeId(binding.worktreeId);
        if (!rawPath) continue;
        const check = validateAllowedProjectRoot(rawPath, allowedRoots);
        if (!check.ok || !check.realPath || seenRoots.has(check.realPath)) continue;
        if (isProjectHidden(cgCfg, check.realPath)) continue;
        seenRoots.add(check.realPath);
        await syncSingleProjectHandoff(check.realPath, now, { allowAutoMigrate: true });
      }
    } finally {
      handoffReconcileInFlight = false;
    }
  };

  const defaultVerifyRotationCheckpoint = async (
    record: GenerationRotationRecord,
  ): Promise<RotationCheckpointVerification> => {
    const rawWsPath = extractWorkspacePathFromWorktreeId(record.worktreeId);
    if (!rawWsPath) {
      return {
        ok: false,
        handoffPath: null,
        handoffHash: null,
        uncommittedStateVerified: false,
        hasUncommittedConflicts: false,
        reason: 'checkpoint_worktree_invalid:missing_worktree_path',
      };
    }
    const rootCheck = validateAllowedProjectRoot(rawWsPath, deps.getAllowedWorkspaceRoots());
    if (!rootCheck.ok || !rootCheck.realPath) {
      return {
        ok: false,
        handoffPath: null,
        handoffHash: null,
        uncommittedStateVerified: false,
        hasUncommittedConflicts: false,
        reason: `checkpoint_worktree_invalid:${rootCheck.reason ?? 'unknown'}`,
      };
    }
    const realRoot = rootCheck.realPath;

    // If continuous handoff sync is opted in & allowed, flush the managed handoff first
    const cgCfg = getContextGuardConfig(deps.getState());
    const override = resolveProjectOverrideForRoot(cgCfg, realRoot);
    if (
      override?.mode === 'active' &&
      override.approvedMigration === true &&
      !deps.getState().config.dryRun &&
      evaluateSharedSafetyGate(buildSafetyGateForProject('migration', realRoot, null, true)).allowed
    ) {
      await syncSingleProjectHandoff(realRoot, nowFn(), { allowAutoMigrate: false });
    }

    // Resolve candidate handoff file path (NEVER invent a hash or fall back to fake text!)
    const mig = deps.getState().projectMigrations?.[realRoot];
    const candidateRelPaths: string[] = [];
    if (record.requestedHandoffPath && record.requestedHandoffPath.trim()) {
      candidateRelPaths.push(record.requestedHandoffPath.trim());
    } else if (mig?.managedHandoffPath && mig.managedHandoffPath.trim()) {
      candidateRelPaths.push(mig.managedHandoffPath.trim());
    } else {
      candidateRelPaths.push('docs/HANDOFF.md', 'docs/USAGE_GUARD_HANDOFF.md');
    }

    let resolvedRelPath: string | null = null;
    let handoffContent: string | null = null;
    let actualSha256: string | null = null;

    for (const rel of candidateRelPaths) {
      const readRes = readFileNoFollowIfExists(realRoot, rel);
      if (!readRes.ok) {
        return {
          ok: false,
          handoffPath: null,
          handoffHash: null,
          uncommittedStateVerified: false,
          hasUncommittedConflicts: false,
          reason: readRes.reason,
        };
      }
      if (readRes.exists) {
        resolvedRelPath = readRes.normalizedRel;
        handoffContent = readRes.content;
        actualSha256 = readRes.sha256;
        break;
      }
    }

    if (!resolvedRelPath || handoffContent === null || actualSha256 === null) {
      return {
        ok: false,
        handoffPath: candidateRelPaths[0] ?? null,
        handoffHash: null,
        uncommittedStateVerified: false,
        hasUncommittedConflicts: false,
        reason: 'handoff_file_missing',
      };
    }

    if (!handoffContent.trim()) {
      return {
        ok: false,
        handoffPath: resolvedRelPath,
        handoffHash: null,
        uncommittedStateVerified: false,
        hasUncommittedConflicts: false,
        reason: 'handoff_file_empty',
      };
    }

    if (!hasRequiredHandoffSections(handoffContent)) {
      return {
        ok: false,
        handoffPath: resolvedRelPath,
        handoffHash: null,
        uncommittedStateVerified: false,
        hasUncommittedConflicts: false,
        reason: 'handoff_sections_incomplete',
      };
    }

    if (record.requestedHandoffHash && record.requestedHandoffHash.trim()) {
      if (normalizeDigestForCompare(actualSha256) !== normalizeDigestForCompare(record.requestedHandoffHash)) {
        return {
          ok: false,
          handoffPath: resolvedRelPath,
          handoffHash: null,
          uncommittedStateVerified: false,
          hasUncommittedConflicts: false,
          reason: 'handoff_hash_mismatch',
        };
      }
    }

    const gitState = await inspectGitState(realRoot);
    if (!gitState.ok) {
      return {
        ok: false,
        handoffPath: resolvedRelPath,
        handoffHash: actualSha256,
        uncommittedStateVerified: false,
        hasUncommittedConflicts: false,
        reason: 'uncommitted_state_unverified',
      };
    }

    if (gitState.hasConflicts) {
      return {
        ok: false,
        handoffPath: resolvedRelPath,
        handoffHash: actualSha256,
        uncommittedStateVerified: true,
        hasUncommittedConflicts: true,
        reason: 'uncommitted_conflicts_present',
      };
    }

    return {
      ok: true,
      handoffPath: resolvedRelPath,
      handoffHash: actualSha256,
      uncommittedStateVerified: true,
      hasUncommittedConflicts: false,
      reason: 'verified',
    };
  };

  const verifyCheckpoint = deps.verifyRotationCheckpoint ?? defaultVerifyRotationCheckpoint;

  const resolveProjectOverrideForRoot = (
    cgCfg: ContextGuardConfig,
    projectKey: string | null,
    worktreeId?: string | null,
  ): ProjectContextGuardOverride | null => {
    if (!projectKey && !worktreeId) return null;
    return resolveProjectOverride(cgCfg, {
      projectId: projectKey,
      worktreeId: worktreeId ?? null,
      projectRoot: projectKey && isAbsolute(projectKey) ? projectKey : null,
    });
  };

  const buildSafetyGateForProject = (
    operation: SharedSafetyGateInput['operation'],
    projectId: string | null,
    runId: string | null,
    capabilitySupported: boolean,
  ): SharedSafetyGateInput => {
    const state = deps.getState();
    const cgCfg = getContextGuardConfig(state);
    const binding =
      projectId && runId
        ? deps.rotationEngine.getCoordinatorBinding(projectId, runId)
        : runId
          ? deps.rotationEngine
              .listCoordinatorBindings()
              .find((b) => b.runId === runId && b.status !== 'retired') ?? null
          : null;
    const override = resolveProjectOverride(cgCfg, {
      projectId,
      worktreeId: binding?.worktreeId ?? null,
      projectRoot: projectId && isAbsolute(projectId) ? projectId : null,
    });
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
      retiredSessionIds: [...(exported.retiredSessionIds ?? [])],
      switchOrigins: exported.switchOrigins ?? {},
      switchHistory: [...(exported.switchHistory ?? [])],
    });
  };

  const buildUpstreamCapabilities = (): readonly HarnessUpstreamCapabilityView[] =>
    (['claude', 'codex', 'antigravity'] as const).map((harness) => ({
      harness,
      isolatedTelemetryVerified: true,
      nativeChatPreBlockAvailable: hasVerifiedBootstrapPreBlock('chat', harness),
      launchAccountFlagSupported: false,
      runtimeAccountObservable: false,
      productionAutoSwitchStatus: 'blocked_upstream',
      reason: 'bootstrap_preblock_unavailable',
    }));

  const buildEffectiveSwitchRules = (
    cgCfg: ContextGuardConfig,
    binding: { readonly projectId: string; readonly worktreeId?: string | null },
  ): readonly CoordinatorSwitchRule[] => {
    const override = resolveProjectOverride(cgCfg, {
      projectId: binding.projectId,
      worktreeId: binding.worktreeId ?? null,
      projectRoot: isAbsolute(binding.projectId) ? binding.projectId : null,
    });
    const projectRules = override?.switchRules ?? [];
    const globalRules = cgCfg.switchRules ?? [];
    const seen = new Set<string>();
    const merged: CoordinatorSwitchRule[] = [];
    for (const r of projectRules) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      merged.push(r);
    }
    for (const r of globalRules) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      merged.push(r);
    }
    return merged;
  };

  const buildAllConfiguredSwitchRules = (
    cgCfg: ContextGuardConfig,
  ): readonly CoordinatorSwitchRule[] => {
    const rules: CoordinatorSwitchRule[] = [...(cgCfg.switchRules ?? [])];
    for (const ov of Object.values(cgCfg.projectOverrides)) {
      if (ov?.switchRules && ov.switchRules.length > 0) {
        rules.push(...ov.switchRules);
      }
    }
    return rules;
  };

  const buildProviderPoliciesLookup = (
    binding: CoordinatorGenerationBinding,
    rules: readonly CoordinatorSwitchRule[],
    origin: { readonly original: { readonly provider: string } } | null,
    usageWithFreshness: readonly UsageWithFreshness[],
  ): Record<string, TargetPolicyStatus> => {
    const providers = new Set<string>([binding.provider]);
    if (origin) providers.add(origin.original.provider);
    for (const u of usageWithFreshness) providers.add(u.snapshot.provider);
    for (const r of rules) {
      if (r.source.provider) providers.add(r.source.provider);
      for (const c of r.candidates) providers.add(c.provider);
    }
    const map: Record<string, TargetPolicyStatus> = {};
    for (const prov of providers) {
      const pol = deps.getProviderPolicy?.(prov) ?? null;
      if (pol) {
        const first = pol.activeStopReasons[0];
        const status: TargetPolicyStatus = {
          shouldStop: pol.shouldStop,
          reason: first ? `${first.kind}:${first.code}` : pol.quotaLatched ? 'quota_latch' : pol.scheduleStopped ? 'schedule_stop' : null,
        };
        map[prov] = status;
        map[normalizeSwitchProviderId(prov)] = status;
      }
    }
    if (!map[normalizeSwitchProviderId(binding.provider)]) {
      const flags = deps.getSafetyFlagsForProject(binding.projectId, binding.runId);
      if (flags.quotaLatched || flags.scheduleStopped || flags.manualPaused) {
        const reason = flags.manualPaused
          ? 'manual_pause'
          : flags.quotaLatched
            ? 'quota_latch'
            : 'schedule_stop';
        const status: TargetPolicyStatus = { shouldStop: true, reason };
        map[binding.provider] = status;
        map[normalizeSwitchProviderId(binding.provider)] = status;
      }
    }
    return map;
  };

  const isTargetProviderBlockedForSwitch = (
    targetProvider: string,
    binding: CoordinatorGenerationBinding | null,
    requestedTarget: RequestedSwitchTarget | null | undefined,
  ): { readonly blocked: boolean; readonly detail?: string } => {
    const pol = deps.getProviderPolicy?.(targetProvider) ?? null;
    if (pol?.shouldStop) {
      const first = pol.activeStopReasons[0];
      return {
        blocked: true,
        detail: first
          ? `target_policy_stopped:${first.kind}:${first.code}`
          : pol.quotaLatched
            ? 'target_policy_stopped:quota_latch'
            : pol.scheduleStopped
              ? 'target_policy_stopped:schedule_stop'
              : 'target_policy_stopped',
      };
    }
    const usageWithFreshness = deps.getUsageWithFreshness?.();
    if (usageWithFreshness && requestedTarget && binding) {
      const policies: Record<string, TargetPolicyStatus> = {};
      if (pol) {
        policies[targetProvider] = { shouldStop: pol.shouldStop, reason: null };
        policies[normalizeSwitchProviderId(targetProvider)] = {
          shouldStop: pol.shouldStop,
          reason: null,
        };
      }
      const eligibility = isTargetEligibleForSwitch({
        current: {
          harness: binding.harness,
          provider: binding.provider,
          accountFingerprint: binding.accountFingerprint,
          model: binding.model,
          effort: binding.effort,
        },
        candidate: {
          harness: requestedTarget.harness,
          provider: requestedTarget.provider,
          accountFingerprint: requestedTarget.accountFingerprint || null,
          model: requestedTarget.model,
          effort: requestedTarget.effort,
          minAvailableHeadroomPercent:
            typeof requestedTarget.minAvailableHeadroomPercent === 'number' &&
            Number.isFinite(requestedTarget.minAvailableHeadroomPercent)
              ? requestedTarget.minAvailableHeadroomPercent
              : 0,
          allowPayAsYouGo: requestedTarget.allowPayAsYouGo === true,
        },
        usageWithFreshness,
        providerPolicies: policies,
        availableModelsByHarness: deps.getAvailableModels?.() ?? {},
        claudeRoutedToZai: deps.isClaudeRoutedToZai?.() ?? false,
      });
      if (!eligibility.eligible) {
        return { blocked: true, detail: eligibility.reason };
      }
    }
    return { blocked: false };
  };

  const recordSwitchOutcome = (
    record: GenerationRotationRecord,
    outcome: SwitchHistoryEntry['outcome'],
    reason: string,
    verificationLevel?: SwitchHistoryEntry['verificationLevel'],
  ): void => {
    const isSwitch =
      record.switchTriggerKind !== undefined || record.requestedTarget != null;
    if (!isSwitch) return;
    const oldBinding = deps.rotationEngine.getCoordinatorBinding(record.projectId, record.oldRunId);
    const target = record.requestedTarget ?? record.candidate ?? null;
    deps.rotationEngine.recordSwitchHistory({
      at: nowFn(),
      projectId: record.projectId,
      fromRunId: record.oldRunId,
      toRunId: record.newRunId,
      triggerKind: record.switchTriggerKind ?? 'manual',
      ruleId: record.switchRuleId ?? null,
      fromTarget: {
        harness: oldBinding?.harness ?? '',
        provider: oldBinding?.provider ?? '',
        model: oldBinding?.model ?? null,
        effort: oldBinding?.effort ?? null,
        accountFingerprint: oldBinding?.accountFingerprint ?? '',
      },
      toTarget: {
        harness: target?.harness ?? oldBinding?.harness ?? '',
        provider: target?.provider ?? oldBinding?.provider ?? '',
        model: target?.model ?? null,
        effort: target?.effort ?? null,
        accountFingerprint: target?.accountFingerprint ?? '',
      },
      outcome,
      reason,
      ...(verificationLevel !== undefined ? { verificationLevel } : {}),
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
    sessionWorkspacePaths,
    claudeRoutedToZai,
    now,
  }) => {
    const observations: ContextObservation[] = [];
    const ACTIVE_JSONL_WINDOW_MS = 86_400_000;
    const MAX_ACTIVE_CLAUDE_FILES_PER_WS = 2;

    const canonicalWorkspacePaths = new Set<string>();
    for (const ws of knownWorkspacePaths) {
      const norm = normalizeObservationPath(ws);
      if (norm) canonicalWorkspacePaths.add(norm);
    }

    const activeCoordinatorWorkspacePaths = new Set<string>();
    const bindingWorkspaceBySessionId = new Map<string, string>();
    for (const b of deps.rotationEngine.listCoordinatorBindings()) {
      if (b.status === 'retired') continue;
      const bWs =
        normalizeObservationPath(extractWorkspacePathFromWorktreeId(b.worktreeId)) ||
        (isAbsolute(b.projectId) ? normalizeObservationPath(b.projectId) : '');
      if (bWs) {
        activeCoordinatorWorkspacePaths.add(bWs);
        if (b.coordinatorSessionId) {
          bindingWorkspaceBySessionId.set(b.coordinatorSessionId, bWs);
        }
      }
    }

    const attachWorkspaceCorrelation = (
      obs: ContextObservation,
      fallbackWsPath: string,
      observedCwd: string | null,
    ): ContextObservation => {
      // Prefer authoritative workspace root (e.g. ~/.claude/projects/<encoded-ws>) over transient
      // shell cwd which can drift into Orca chat-scratch or nested subdirectories.
      const resolvedWs = normalizeObservationPath(fallbackWsPath || observedCwd);
      if (!resolvedWs) return obs;
      const nextWorktreeId =
        obs.correlation.worktreeId && obs.correlation.worktreeId.trim()
          ? obs.correlation.worktreeId
          : resolvedWs;
      const nextProjectId =
        obs.correlation.projectId && obs.correlation.projectId.trim()
          ? obs.correlation.projectId
          : resolvedWs;
      if (
        nextWorktreeId === obs.correlation.worktreeId &&
        nextProjectId === obs.correlation.projectId
      ) {
        return obs;
      }
      return {
        ...obs,
        correlation: {
          ...obs.correlation,
          worktreeId: nextWorktreeId,
          projectId: nextProjectId,
        },
      };
    };

    const inspectSafeJsonl = (
      dirReal: string,
      filePath: string,
    ): { readonly realPath: string; readonly mtimeMs: number } | null => {
      try {
        const ls = lstatSync(filePath);
        if (ls.isSymbolicLink() || !ls.isFile()) return null;
        const fileReal = realpathSync(filePath);
        const rel = relative(dirReal, fileReal);
        if (rel.startsWith('..') || isAbsolute(rel)) return null;
        return { realPath: fileReal, mtimeMs: ls.mtimeMs };
      } catch {
        return null;
      }
    };

    // 1. Antigravity sanitized per-session statusline JSON (fails softly if absent)
    try {
      const agyObs = deps.antigravitySessionsDir
        ? listAntigravitySessionContexts(deps.antigravitySessionsDir)
        : listAntigravitySessionContexts();
      observations.push(...agyObs);
    } catch {
      // Fail softly if directory does not exist or is unreadable
    }

    // 1b. Antigravity Orca Native Chat incremental transcript.jsonl (O(1) deterministic sha256(orcaSessionId) lookup)
    let agyFilesRead = 0;
    for (const sid of knownSessionIds) {
      if (agyFilesRead >= MAX_ANTIGRAVITY_JSONL_FILES_PER_TICK) break;
      if (!sid || sid.includes('/') || sid.includes('..') || isSecretFilename(sid)) continue;
      try {
        const found = findNewestAntigravityTranscriptForOrcaSession(
          sid,
          deps.antigravityOrcaSessionsDir,
        );
        if (!found) continue;
        const rawWs =
          bindingWorkspaceBySessionId.get(sid) ?? sessionWorkspacePaths?.get(sid) ?? '';
        const boundWs = normalizeObservationPath(rawWs) || null;
        const prior = antigravityCursors.get(found.path);
        const res = readAntigravityOrcaSessionContext(
          found.path,
          {
            orcaSessionId: sid,
            scratchKey: found.scratchKey,
            worktreeId: boundWs,
            projectId: boundWs,
            observedAt: now,
          },
          prior?.cursor,
          prior?.state,
        );
        antigravityCursors.set(found.path, { cursor: res.cursor, state: res.state });
        if (res.state.hasUsageObservation || res.state.model !== null) {
          observations.push(res.observation);
        }
        agyFilesRead += 1;
      } catch {
        // Never block tick on I/O errors
      }
    }

    let claudeFilesRead = 0;
    const seenJsonlRealPaths = new Set<string>();

    // 2. Claude Code incremental JSONL (exact sessionId matches + newest active workspace files)
    const claudeRoot = deps.claudeProjectsDir ?? join(homedir(), '.claude', 'projects');
    if (knownWorkspacePaths.length > 0 && existsSync(claudeRoot)) {
      const claudeProvider = claudeRoutedToZai ? 'zai-glm' : 'unknown';
      for (const wsPath of knownWorkspacePaths) {
        if (claudeFilesRead >= MAX_CLAUDE_JSONL_FILES_PER_TICK) break;
        const canonicalWs = normalizeObservationPath(wsPath);
        const candidateProjDirs = Array.from(
          new Set([
            join(claudeRoot, encodeClaudeProjectDirName(wsPath)),
            ...(canonicalWs ? [join(claudeRoot, encodeClaudeProjectDirName(canonicalWs))] : []),
          ]),
        );

        for (const projDir of candidateProjDirs) {
          if (claudeFilesRead >= MAX_CLAUDE_JSONL_FILES_PER_TICK) break;
          if (!existsSync(projDir)) continue;
          let projDirReal: string;
          try {
            const projLs = lstatSync(projDir);
            if (projLs.isSymbolicLink() || !projLs.isDirectory()) continue;
            projDirReal = realpathSync(projDir);
          } catch {
            continue;
          }

          // 2a. Exact ${sid}.jsonl matches (preserves existing deterministic lookups)
          for (const sid of knownSessionIds) {
            if (claudeFilesRead >= MAX_CLAUDE_JSONL_FILES_PER_TICK) break;
            if (!sid || sid.includes('/') || sid.includes('..') || isSecretFilename(sid)) continue;
            const filePath = join(projDir, `${sid}.jsonl`);
            if (!existsSync(filePath)) continue;
            const safe = inspectSafeJsonl(projDirReal, filePath);
            if (!safe || seenJsonlRealPaths.has(safe.realPath)) continue;
            try {
              const prior = claudeCursors.get(filePath);
              const res = readClaudeSessionContext(
                filePath,
                { provider: claudeProvider, observedAt: now },
                prior?.cursor,
                prior?.state,
              );
              claudeCursors.set(filePath, { cursor: res.cursor, state: res.state });
              seenJsonlRealPaths.add(safe.realPath);
              observations.push(attachWorkspaceCorrelation(res.observation, canonicalWs || wsPath, res.state.cwd));
              claudeFilesRead += 1;
            } catch {
              // Never block tick on I/O errors
            }
          }

          // 2b. Scan active workspace .jsonl files (provider UUID != Orca session UUID on live Orca)
          let dirEntries: string[] = [];
          try {
            dirEntries = readdirSync(projDir);
          } catch {
            continue;
          }
          const recentFiles: { filePath: string; realPath: string; mtimeMs: number }[] = [];
          const idleFallbackFiles: { filePath: string; realPath: string; mtimeMs: number }[] = [];
          const isRegisteredCoordinatorWs = Boolean(
            canonicalWs && activeCoordinatorWorkspacePaths.has(canonicalWs),
          );
          for (const name of dirEntries) {
            if (!name.endsWith('.jsonl') || name.startsWith('.') || isSecretFilename(name)) continue;
            const filePath = join(projDir, name);
            const safe = inspectSafeJsonl(projDirReal, filePath);
            if (!safe || seenJsonlRealPaths.has(safe.realPath)) continue;
            const ageMs = now - safe.mtimeMs;
            if (ageMs <= ACTIVE_JSONL_WINDOW_MS) {
              recentFiles.push({ filePath, realPath: safe.realPath, mtimeMs: safe.mtimeMs });
            } else if (isRegisteredCoordinatorWs && ageMs <= IDLE_COORDINATOR_JSONL_WINDOW_MS) {
              idleFallbackFiles.push({ filePath, realPath: safe.realPath, mtimeMs: safe.mtimeMs });
            }
          }
          recentFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);
          if (recentFiles.length === 0 && idleFallbackFiles.length > 0) {
            idleFallbackFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);
            recentFiles.push(idleFallbackFiles[0]!);
          }

          let activeReadForWs = 0;
          for (const item of recentFiles) {
            if (claudeFilesRead >= MAX_CLAUDE_JSONL_FILES_PER_TICK) break;
            if (activeReadForWs >= MAX_ACTIVE_CLAUDE_FILES_PER_WS) break;
            if (seenJsonlRealPaths.has(item.realPath)) continue;
            try {
              const prior = claudeCursors.get(item.filePath);
              const res = readClaudeSessionContext(
                item.filePath,
                { provider: claudeProvider, observedAt: now },
                prior?.cursor,
                prior?.state,
              );
              claudeCursors.set(item.filePath, { cursor: res.cursor, state: res.state });
              seenJsonlRealPaths.add(item.realPath);
              observations.push(attachWorkspaceCorrelation(res.observation, canonicalWs || wsPath, res.state.cwd));
              claudeFilesRead += 1;
              activeReadForWs += 1;
            } catch {
              // Never block tick on I/O errors
            }
          }
        }
      }
    }

    // 3. Codex incremental JSONL (independent per-tick cap so Claude worktrees never starve Codex sessions)
    let codexFilesRead = 0;
    const codexRoot = deps.codexSessionsDir ?? join(homedir(), '.codex', 'sessions');
    if (
      codexFilesRead < MAX_CODEX_JSONL_FILES_PER_TICK &&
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

      const fallbackCandidates: { filePath: string; realPath: string; mtimeMs: number }[] = [];

      for (const dir of dateDirs) {
        if (codexFilesRead >= MAX_CODEX_JSONL_FILES_PER_TICK) break;
        let dirReal: string;
        try {
          const dirLs = lstatSync(dir);
          if (dirLs.isSymbolicLink() || !dirLs.isDirectory()) continue;
          dirReal = realpathSync(dir);
        } catch {
          continue;
        }
        let entries: string[] = [];
        try {
          entries = readdirSync(dir);
        } catch {
          continue;
        }
        for (const name of entries) {
          if (codexFilesRead >= MAX_CODEX_JSONL_FILES_PER_TICK) break;
          if (!name.endsWith('.jsonl') || name.startsWith('.') || isSecretFilename(name)) continue;
          const filePath = join(dir, name);
          const safe = inspectSafeJsonl(dirReal, filePath);
          if (!safe || seenJsonlRealPaths.has(safe.realPath)) continue;

          const matchesKnownSession = Array.from(knownSessionIds).some(
            (sid) => sid.length >= 6 && name.includes(sid),
          );
          if (!matchesKnownSession && !claudeCursors.has(filePath) && !codexCursors.has(filePath)) {
            if (canonicalWorkspacePaths.size > 0 && now - safe.mtimeMs <= ACTIVE_JSONL_WINDOW_MS) {
              fallbackCandidates.push({ filePath, realPath: safe.realPath, mtimeMs: safe.mtimeMs });
            }
            continue;
          }
          try {
            const prior = codexCursors.get(filePath);
            const res = readCodexSessionContext(
              filePath,
              { provider: 'codex', observedAt: now },
              prior?.cursor,
              prior?.state,
            );
            codexCursors.set(filePath, { cursor: res.cursor, state: res.state });
            seenJsonlRealPaths.add(safe.realPath);
            observations.push(attachWorkspaceCorrelation(res.observation, '', res.state.cwd));
            codexFilesRead += 1;
          } catch {
            // Never block tick on I/O errors
          }
        }
      }

      // 3b. Read remaining recent Codex JSONLs and include only those matching a known workspace path
      if (codexFilesRead < MAX_CODEX_JSONL_FILES_PER_TICK && fallbackCandidates.length > 0) {
        fallbackCandidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
        for (const item of fallbackCandidates) {
          if (codexFilesRead >= MAX_CODEX_JSONL_FILES_PER_TICK) break;
          if (seenJsonlRealPaths.has(item.realPath)) continue;
          try {
            const prior = codexCursors.get(item.filePath);
            const res = readCodexSessionContext(
              item.filePath,
              { provider: 'codex', observedAt: now },
              prior?.cursor,
              prior?.state,
            );
            seenJsonlRealPaths.add(item.realPath);
            codexFilesRead += 1;
            const obsWs = normalizeObservationPath(res.state.cwd);
            if (obsWs && canonicalWorkspacePaths.has(obsWs)) {
              codexCursors.set(item.filePath, { cursor: res.cursor, state: res.state });
              observations.push(attachWorkspaceCorrelation(res.observation, obsWs, res.state.cwd));
            }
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
      const estSavings =
        stats?.estimatedTokenSavings ??
        (rec.estimatedTokenSavings !== undefined ? rec.estimatedTokenSavings : null);
      const conflicts =
        stats?.conflictsCount ??
        (typeof rec.conflictsCount === 'number' && Number.isFinite(rec.conflictsCount)
          ? rec.conflictsCount
          : 0);
      return {
        projectRoot: rec.projectRoot,
        status: rec.status,
        lastDryRunAt: rec.lastDryRunAt,
        lastAppliedAt: rec.lastAppliedAt,
        backupManifestPath: rec.backupManifestPath,
        estimatedTokenSavings: estSavings,
        lastError: rec.lastError,
        conflictsCount: conflicts,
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

    const availableModels = deps.getAvailableModels?.();
    const discoveredProjects = deps.getDiscoveredProjects?.();
    const availableOrcaProjects = deps.getAvailableOrcaProjects?.();
    const switchRules = buildAllConfiguredSwitchRules(cgCfg);
    const switchOrigins = Object.values(exported.switchOrigins ?? {});
    const rawSwitchHistory = exported.switchHistory ?? [];
    const switchHistory = rawSwitchHistory.slice(-20);
    const upstreamCapabilities = buildUpstreamCapabilities();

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
      ...(availableModels && Object.keys(availableModels).length > 0 ? { availableModels } : {}),
      ...(discoveredProjects ? { discoveredProjects } : {}),
      ...(availableOrcaProjects && availableOrcaProjects.length > 0 ? { availableOrcaProjects } : {}),
      switchRules,
      switchOrigins,
      switchHistory,
      upstreamCapabilities,
      ...(advisoryRecommendations.size > 0
        ? { advisoryRecommendations: Array.from(advisoryRecommendations.values()).slice(-20) }
        : {}),
      selfMonitor: selfMonitor.getSummary(),
    };
  };

  // ---------------------------------------------------------------------------
  // Option B: cooperative auto-rotation lifecycle for Native Chat coordinators
  //
  // Drivers are ONLY the explicit RPCs (`handleRequestRotation`, `handleConfirmOldFence`) and the
  // regular tick (`reconcileRotations`) — NO additional timers, sleeps, or busy-waits. Every engine
  // transition re-evaluates the shared safety gate, and the runtime re-evaluates it again after each
  // `await` BEFORE any external side effect (`--now` retirement stop / successor launch), so
  // manual pause / legacy conflict / quota latch / schedule stop / stale safety / dry-run always
  // win and both generations are held.
  // ---------------------------------------------------------------------------
  const LIFECYCLE_PHASES: ReadonlySet<GenerationRotationRecord['phase']> = new Set([
    'requested',
    'draining',
    'checkpoint_verified',
    'candidate_prepared',
    'old_fenced',
    'new_active',
    'cleanup_pending',
  ]);
  const MAX_LIFECYCLE_STEPS = 8;
  const SELF_EXEMPTION_TTL_MS = 15_000;
  const lifecycleInFlight = new Set<string>();
  /** One-time audits for conditions the lifecycle refuses to act on (avoids per-tick noise). */
  const auditedHoldIds = new Set<string>();
  /** Block reasons produced by the shared safety gate (resumable once the gate allows again). */
  const SAFETY_HOLD_REASONS: ReadonlySet<string> = new Set<string>([
    ...SAFETY_GATE_PRECEDENCE,
    'target_provider_unavailable',
  ]);

  const rotationSafetyGateFor = (record: GenerationRotationRecord): SharedSafetyGateInput => {
    const binding = deps.rotationEngine.getCoordinatorBinding(record.projectId, record.oldRunId);
    const base = buildSafetyGateForProject(
      'rotation',
      record.projectId,
      record.oldRunId,
      record.candidate?.safeRetirementFenceCapability !== 'unsupported',
    );
    const isCrossProviderSwitch = Boolean(
      record.requestedTarget &&
        binding &&
        normalizeSwitchProviderId(record.requestedTarget.provider) !==
          normalizeSwitchProviderId(binding.provider),
    );
    if (!isCrossProviderSwitch || !record.requestedTarget) {
      return base;
    }
    const targetCheck = isTargetProviderBlockedForSwitch(
      record.requestedTarget.provider,
      binding,
      record.requestedTarget,
    );
    return {
      ...base,
      isCrossProviderSwitch: true,
      targetProviderBlocked: targetCheck.blocked,
      ...(targetCheck.detail ? { detail: targetCheck.detail } : {}),
    };
  };

  const auditRotation = (
    targetRef: string,
    reasonCodes: readonly string[],
    outcome: string,
    blocked: boolean,
  ): void => {
    deps.getAudit().record({
      eventKind: blocked ? 'conflict_guard' : 'reconcile',
      targetRef,
      reasonCodes,
      outcome,
      dryRun: deps.getState().config.dryRun,
    });
  };

  const auditHoldOnce = (rotationId: string, key: string, reason: string, outcome: string): void => {
    const auditId = `${rotationId}:${key}`;
    if (auditedHoldIds.has(auditId)) return;
    auditedHoldIds.add(auditId);
    auditRotation(rotationId, [reason], outcome, true);
  };

  /**
   * True only when every Option B hook is wired AND the project explicitly opted in
   * (`allowAutoRotation`) AND the old coordinator is a Native Chat with a launchable identity.
   */
  const isCooperativeEligible = (record: GenerationRotationRecord): boolean => {
    if (
      !deps.sendAgentMessage ||
      !deps.launchFreshAgent ||
      !deps.listWorkersStrict ||
      !deps.listSessionsStrict ||
      !deps.listRunTasksStrict ||
      !deps.listRunGatesStrict
    ) {
      return false;
    }
    const binding = deps.rotationEngine.getCoordinatorBinding(record.projectId, record.oldRunId);
    if (!binding || binding.surface !== 'chat') return false;
    if (!hasLaunchableIdentity(binding)) return false;
    const cgCfg = getContextGuardConfig(deps.getState());
    return (
      resolveProjectOverride(cgCfg, {
        projectId: binding.projectId,
        worktreeId: binding.worktreeId,
      })?.allowAutoRotation === true
    );
  };

  const fallBackToManual = (
    record: GenerationRotationRecord,
    reason: string,
    detail: string,
  ): RotationTransitionResult => {
    const res = deps.rotationEngine.fenceOldGeneration({
      rotationId: record.rotationId,
      generation: record.fromGeneration,
      safetyGate: rotationSafetyGateFor(record),
      fenceVerified: false,
      fallbackToManualReason: reason,
      detail: `Cooperative retirement unverified (${reason}: ${safeErrorText(detail, reason)}); operator confirmation required`,
      now: nowFn(),
    });
    if (res.reason === 'native_chat_hard_fence_unavailable') {
      auditRotation(
        record.rotationId,
        ['cooperative_rotation_fallback_to_manual', reason],
        `Cooperative rotation fell back to operator confirmation (${reason})`,
        true,
      );
    }
    return res;
  };

  /**
   * Strict drain re-check (0 unresolved workers / descendants / gates). Missing task/gate hooks
   * keep the legacy Option A fallback; the cooperative path requires all hooks (see eligibility).
   */
  const runDrainCheck = async (
    record: GenerationRotationRecord,
  ): Promise<RotationTransitionResult> => {
    const listWorkersStrict = deps.listWorkersStrict;
    const listSessionsStrict = deps.listSessionsStrict;
    if (!listWorkersStrict || !listSessionsStrict) {
      return { ok: false, record, reason: 'strict_list_failed:workers:drain_hooks_unavailable' };
    }
    const [wRes, sRes, tRes, gRes] = await Promise.all([
      listWorkersStrict(),
      listSessionsStrict(),
      deps.listRunTasksStrict
        ? deps.listRunTasksStrict(record.oldRunId)
        : Promise.resolve({ ok: true as const, items: [] as OrchestrationTaskRecord[] }),
      deps.listRunGatesStrict
        ? deps.listRunGatesStrict(record.oldRunId)
        : Promise.resolve({ ok: true as const, items: [] as OrchestrationGateRecord[] }),
    ]);
    // Re-evaluate shared safety gate AFTER async awaits so a concurrent pause/quota stop aborts here.
    return deps.rotationEngine.evaluateDrain({
      rotationId: record.rotationId,
      generation: record.fromGeneration,
      safetyGate: rotationSafetyGateFor(record),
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
  };

  const prepareRotationCandidate = async (
    record: GenerationRotationRecord,
  ): Promise<RotationTransitionResult> => {
    const verification = await verifyCheckpoint(record);
    const binding = deps.rotationEngine.getCoordinatorBinding(record.projectId, record.oldRunId);
    const otherCoordIds = new Set<string>();
    if (binding) {
      for (const b of deps.rotationEngine.listCoordinatorBindings()) {
        const sid = b.coordinatorSessionId?.trim();
        if (sid && sid !== binding.coordinatorSessionId?.trim()) {
          otherCoordIds.add(sid);
        }
      }
    }
    const obs = binding
      ? findCoordinatorObservation(binding, latestObservations, {
          otherCoordinatorSessionIds: otherCoordIds,
        })
      : null;
    const stateNow = deps.getState();
    const observedId =
      (record.oldSessionId ? stateNow.observedIdentities[record.oldSessionId] : undefined) ??
      (record.oldHandle ? stateNow.observedIdentities[record.oldHandle] : undefined) ??
      null;

    let harness = binding?.harness || observedId?.harness || 'unknown';
    let provider = binding?.provider || observedId?.provider || 'unknown';
    let accountFingerprint =
      binding?.accountFingerprint ??
      obs?.correlation.accountFingerprint ??
      observedId?.accountFingerprint ??
      null;
    let model = binding?.model ?? obs?.correlation.model ?? observedId?.model ?? null;
    let effort = binding?.effort ?? obs?.correlation.effort ?? null;

    if ((!model || !effort || harness === 'unknown') && record.oldSessionId && deps.showAgentSession) {
      try {
        const shown = await deps.showAgentSession(record.oldSessionId);
        if (shown.ok) {
          if (harness === 'unknown' && shown.session.agent?.trim()) {
            harness = shown.session.agent.trim().toLowerCase();
          }
          if (!model && shown.session.model?.trim()) {
            model = shown.session.model.trim();
          }
          if (!effort && shown.session.effort?.trim()) {
            effort = shown.session.effort.trim();
          }
        }
      } catch {
        // Fail closed below if required fields remain missing
      }
    }

    if (provider === 'unknown' && harness !== 'unknown') {
      const inferred = inferOrchestrationWorkerIdentity(harness, model, false);
      if (inferred.provider !== 'unknown') {
        provider = inferred.provider;
      }
    }

    const target = record.requestedTarget ?? null;
    const targetHarness = target ? target.harness : harness;
    const targetModel = target ? target.model : model;
    let effortSupport: EffortSupportKind = 'unknown';
    let targetModelsResolved: readonly AgentModelDescriptor[] | undefined;
    if (targetHarness && targetHarness !== 'unknown' && targetModel) {
      const cachedModels = deps.getAvailableModels?.()?.[targetHarness];
      targetModelsResolved =
        cachedModels && cachedModels.length > 0
          ? cachedModels
          : await getModelsForHarness(targetHarness);
      effortSupport = resolveEffortSupportFromModels(targetModelsResolved, targetModel);
    }
    if (effortSupport === 'unknown' && !target && binding?.effortSupport && binding.model === model) {
      effortSupport = binding.effortSupport;
    }
    if (target) {
      const availModels = deps.getAvailableModels?.() ?? {};
      const modelsForValidation: Readonly<Record<string, readonly AgentModelDescriptor[]>> =
        availModels[targetHarness] && availModels[targetHarness]!.length > 0
          ? availModels
          : {
              ...availModels,
              ...(targetModelsResolved ? { [targetHarness]: targetModelsResolved } : {}),
            };
      const targetValidation = validateSwitchTargetProfile(
        {
          harness: target.harness,
          provider: target.provider,
          accountFingerprint: target.accountFingerprint || null,
          model: target.model,
          effort: effortSupport === 'unsupported_fixed' ? null : target.effort,
          minAvailableHeadroomPercent:
            typeof target.minAvailableHeadroomPercent === 'number' &&
            Number.isFinite(target.minAvailableHeadroomPercent)
              ? target.minAvailableHeadroomPercent
              : 0,
          allowPayAsYouGo: target.allowPayAsYouGo === true,
        },
        modelsForValidation,
        deps.isClaudeRoutedToZai?.() ?? false,
      );
      if (!targetValidation.ok) {
        const invalidReason = targetValidation.reason ?? 'invalid_switch_target';
        recordSwitchOutcome(record, 'blocked', invalidReason);
        auditHoldOnce(
          record.rotationId,
          `switch_target_invalid:${invalidReason}`,
          invalidReason,
          `Rotation candidate target validation failed closed: ${invalidReason}`,
        );
        return { ok: false, record, reason: invalidReason };
      }
    }

    const fenceCap: 'cooperative_now_fence' | 'manual_confirmation_required' =
      isCooperativeEligible(record)
        ? 'cooperative_now_fence'
        : 'manual_confirmation_required';
    const candidateSpec = binding
      ? buildCandidateFromBinding({
          binding: {
            ...binding,
            harness,
            provider,
            accountFingerprint,
            model,
            effort,
            effortSupport,
          },
          record: target
            ? { requestedTarget: { ...target, effortSupport } }
            : record,
          handoffPath: verification.handoffPath,
          handoffHash: verification.handoffHash,
          uncommittedStateVerified: verification.uncommittedStateVerified,
          hasUncommittedConflicts: verification.hasUncommittedConflicts,
          safeRetirementFenceCapability: fenceCap,
        })
      : {
          projectId: record.projectId,
          worktreeId: record.worktreeId,
          harness: target ? target.harness : harness,
          provider: target ? target.provider : provider,
          accountFingerprint: target ? target.accountFingerprint : accountFingerprint,
          model: target ? target.model : model,
          effort: effortSupport === 'unsupported_fixed' ? null : target ? target.effort : effort,
          effortSupport,
          surface: 'chat' as const,
          handoffPath: verification.handoffPath,
          handoffHash: verification.handoffHash,
          uncommittedStateVerified: verification.uncommittedStateVerified,
          hasUncommittedConflicts: verification.hasUncommittedConflicts,
          safeRetirementFenceCapability: fenceCap,
        };

    const res = deps.rotationEngine.prepareCandidate({
      rotationId: record.rotationId,
      generation: record.fromGeneration,
      safetyGate: rotationSafetyGateFor(record),
      candidate: candidateSpec,
      now: nowFn(),
    });
    if (!verification.ok) {
      auditHoldOnce(
        record.rotationId,
        `checkpoint_verify:${verification.reason}`,
        verification.reason,
        `Rotation checkpoint verification failed closed: ${verification.reason}`,
      );
      return { ok: false, record: res.record, reason: verification.reason };
    }
    if (!res.ok) {
      auditHoldOnce(
        record.rotationId,
        `candidate_prepare:${res.reason}`,
        res.reason,
        `Rotation candidate preparation failed closed before retirement: ${res.reason}`,
      );
    }
    return res;
  };

  /**
   * `candidate_prepared` + `cooperative_now_fence`: verify the old coordinator stopped.
   * - Verified non-working (strict `done` / missing / ...): auto-fence old Run AND old session.
   * - Still `working`: send at most 2 `--now` retirement stops (>= 60s apart), journaled BEFORE
   *   the send; the next tick verifies. Exhausted or unverifiable: fall back to Option A.
   */
  const advanceCooperativeRetirement = async (
    record: GenerationRotationRecord,
  ): Promise<RotationTransitionResult> => {
    const rotationId = record.rotationId;
    const listSessionsStrict = deps.listSessionsStrict;
    const sendAgentMessage = deps.sendAgentMessage;
    if (!listSessionsStrict || !sendAgentMessage) {
      return fallBackToManual(record, 'old_session_state_unverified', 'cooperative_hooks_unavailable');
    }
    const sRes = await listSessionsStrict();
    if (!sRes.ok) {
      return fallBackToManual(record, 'old_session_state_unverified', `strict_list_failed:sessions:${sRes.error}`);
    }
    if (!record.oldSessionId || !record.oldSessionId.trim()) {
      return fallBackToManual(record, 'old_session_id_unresolved', 'old_session_id_unresolved');
    }

    const matched = sRes.items.find((s) => s.orcaSessionId === record.oldSessionId);
    const state = matched ? ((matched.state ?? '').trim().toLowerCase() || 'unknown') : 'missing';

    if (isVerifiedNonWorkingSessionState(state)) {
      // Strict `done` verified: `fenceOldGeneration` re-evaluates the safety gate itself and adds
      // the old Run + old session to the permanent retired fences BEFORE anything is launched.
      const fenced = deps.rotationEngine.fenceOldGeneration({
        rotationId,
        generation: record.fromGeneration,
        safetyGate: rotationSafetyGateFor(record),
        fenceVerified: true,
        oldSessionState: state,
        detail: `Cooperative stop verified (old session state=${state})`,
        now: nowFn(),
      });
      if (fenced.ok) {
        auditRotation(
          rotationId,
          ['cooperative_old_generation_fenced', `state=${state}`],
          `Verified old coordinator is stopped (state=${state}); old Run and session reversibly fenced pending activation`,
          false,
        );
      }
      return fenced;
    }

    if (state !== 'working') {
      // `blocked` / `waiting` / unknown states are NOT proof of a stop: never auto-fence.
      return fallBackToManual(record, 'old_session_state_unverified', `old_session_state=${state}`);
    }

    const attempts = record.retirementStopAttempts ?? 0;
    const lastAttemptAt = record.lastRetirementStopAttemptAt ?? null;
    const now = nowFn();
    if (lastAttemptAt !== null && now - lastAttemptAt < COOPERATIVE_RETIREMENT_STOP_RETRY_INTERVAL_MS) {
      return { ok: false, record, reason: 'retirement_stop_retry_too_soon' }; // wait for the next tick
    }
    if (attempts >= COOPERATIVE_RETIREMENT_MAX_STOP_ATTEMPTS) {
      return fallBackToManual(
        record,
        'old_session_still_working_after_stop',
        `stop_attempts=${attempts}`,
      );
    }

    // Durable pre-send journal: a crash can never re-send the stop in a tight loop.
    const journaled = deps.rotationEngine.recordRetirementStopAttempt({
      rotationId,
      generation: record.fromGeneration,
      safetyGate: rotationSafetyGateFor(record), // re-evaluated AFTER the list await
      now,
    });
    if (!journaled.ok) return journaled;
    syncEngineToState();
    await deps.persistState(nowFn());

    // Re-check safety AND phase AFTER the persist await: the stop is never sent while held. (The
    // journaled attempt stays counted: conservative, and capped at 2.)
    const latestBeforeStop = deps.rotationEngine.getRotation(rotationId);
    const gateBeforeStop = evaluateSharedSafetyGate(rotationSafetyGateFor(record));
    const stillPrepared = latestBeforeStop?.phase === 'candidate_prepared';
    if (!gateBeforeStop.allowed || !stillPrepared) {
      return {
        ok: false,
        record: latestBeforeStop ?? journaled.record,
        reason: stillPrepared
          ? gateBeforeStop.detail
          : (latestBeforeStop?.blockReason ?? `invalid_phase:${latestBeforeStop?.phase ?? 'missing'}`),
      };
    }

    let sendError: string | null = null;
    const releaseExemptions: Array<() => void> = [];
    try {
      // Best-effort self-exemption so Usage Guard's own preventive hooks never deny its own stop.
      if (deps.registerControlTransaction) {
        releaseExemptions.push(
          deps.registerControlTransaction({
            kind: 'continue',
            terminalId: record.oldSessionId ?? undefined,
            expectedPayload: COORDINATOR_RETIREMENT_PROMPT,
            ttlMs: SELF_EXEMPTION_TTL_MS,
          }),
        );
      }
      const sent = await sendAgentMessage(record.oldSessionId ?? '', COORDINATOR_RETIREMENT_PROMPT, {
        now: true,
      });
      sendError = sent.ok ? null : safeErrorText(sent.error, 'send_failed');
    } catch (err) {
      sendError = safeErrorText(err, 'send_failed');
    } finally {
      for (const release of releaseExemptions) release();
    }
    if (sendError !== null) {
      auditRotation(
        rotationId,
        ['cooperative_retirement_stop_failed', sendError],
        `Failed to deliver --now retirement stop (attempt ${attempts + 1}): ${sendError}`,
        true,
      );
      return fallBackToManual(record, 'retirement_stop_send_failed', sendError);
    }
    auditRotation(
      rotationId,
      ['cooperative_retirement_stop_sent', `attempt=${attempts + 1}`],
      `Sent --now retirement stop to old coordinator (attempt ${attempts + 1}/${COOPERATIVE_RETIREMENT_MAX_STOP_ATTEMPTS}); waiting for verified stop`,
      false,
    );
    return { ok: false, record: journaled.record, reason: 'retirement_stop_sent_awaiting_verification' };
  };

  const advanceCandidate = async (
    record: GenerationRotationRecord,
  ): Promise<RotationTransitionResult> => {
    if (
      record.candidate?.safeRetirementFenceCapability === 'cooperative_now_fence' &&
      !record.fallbackToManualReason
    ) {
      return advanceCooperativeRetirement(record);
    }
    // Option A: fail closed until an operator explicitly confirms the old fence (exactly once).
    return deps.rotationEngine.fenceOldGeneration({
      rotationId: record.rotationId,
      generation: record.fromGeneration,
      safetyGate: rotationSafetyGateFor(record),
      fenceVerified: false,
      operatorFenceConfirmed: false,
      detail: 'Native Chat hard fence unavailable on Orca 1.4.321; operator confirmation required',
      now: nowFn(),
    });
  };

  /** Maps a raw launch hook outcome onto the engine's `launched` / `uncertain` / `failed` kinds. */
  const classifyLaunchOutcome = (outcome: LaunchHookOutcome, newRunId: string): CandidateLaunchResult => {
    const sessionId = (outcome.sessionId ?? '').trim();
    const terminalHandle = (outcome.terminalHandle ?? '').trim();
    if (outcome.ok && (sessionId || terminalHandle)) {
      return {
        kind: 'launched',
        newRunId,
        newSessionId: sessionId || null,
        newHandle: terminalHandle || null,
      };
    }
    // Only an explicit, non-uncertain failure is definitive. `ok` without a verifiable target and
    // `uncertain: true` may have started an agent: fence the workspace, never relaunch.
    return !outcome.ok && outcome.uncertain !== true
      ? { kind: 'failed', error: safeErrorText(outcome.error, 'launch_failed') }
      : { kind: 'uncertain', error: safeErrorText(outcome.error, 'launch_outcome_unresolved') };
  };

  const finishActivation = (record: GenerationRotationRecord): RotationTransitionResult | null => {
    const begun = deps.rotationEngine.beginCleanup({
      rotationId: record.rotationId,
      generation: record.toGeneration,
      safetyGate: rotationSafetyGateFor(record),
      now: nowFn(),
    });
    if (!begun.ok) return begun;
    const committed = deps.rotationEngine.commitRotation({
      rotationId: record.rotationId,
      generation: record.toGeneration,
      now: nowFn(),
    });
    if (committed.ok) {
      auditRotation(
        record.rotationId,
        ['context_rotation_committed', `generation=${record.toGeneration}`],
        `Generation rotation committed (${record.fromGeneration} -> ${record.toGeneration}); old Run ${record.oldRunId} retired`,
        false,
      );
    }
    return committed;
  };

  /** Raw outcome shape of the `launchFreshAgent` runtime hook. */
  type LaunchHookOutcome = Awaited<ReturnType<NonNullable<ContextGuardRuntimeDeps['launchFreshAgent']>>>;

  /**
   * Re-checked right before an external side effect (i.e. after the last `await`): when safety
   * flipped meanwhile, the still-uninvoked pre-launch journal is reverted and the hold applied.
   */
  const abortHeldLaunch = async (
    record: GenerationRotationRecord,
  ): Promise<RotationTransitionResult | null> => {
    const rotationId = record.rotationId;
    const latest = deps.rotationEngine.getRotation(rotationId);
    if (!latest) return { ok: false, record: null, reason: 'stale_event_rejected:unknown_rotation_id' };
    const gateNow = evaluateSharedSafetyGate(rotationSafetyGateFor(record));
    if (gateNow.allowed) {
      return latest.phase === 'old_fenced'
        ? null
        : { ok: false, record: latest, reason: latest.blockReason ?? `invalid_phase:${latest.phase}` };
    }
    const aborted = deps.rotationEngine.abortPendingLaunchForSafetyHold({
      rotationId,
      generation: record.fromGeneration,
      safetyGate: rotationSafetyGateFor(record),
      now: nowFn(),
    });
    if (aborted.ok) {
      auditRotation(
        rotationId,
        ['rotation_launch_aborted', gateNow.detail],
        `Launch aborted before invoke: ${gateNow.detail}`,
        true,
      );
    }
    syncEngineToState();
    await deps.persistState(nowFn());
    return aborted.ok ? aborted : { ok: false, record: aborted.record, reason: gateNow.detail };
  };

  /**
   * `old_fenced` → durable journal → launch successor → activate. `new_active` / `cleanup_pending`
   * → finish cleanup and commit. A pending journal that never received a receipt (crash / restart
   * mid-launch) fails closed as an uncertain launch: no duplicate launch is ever attempted.
   */
  const launchFencedGeneration = async (
    record: GenerationRotationRecord,
  ): Promise<RotationTransitionResult | null> => {
    const rotationId = record.rotationId;
    const launchOpId = buildRotationLaunchOperationId(rotationId);
    const candidate = record.candidate;

    if (record.phase === 'new_active' || record.phase === 'cleanup_pending') {
      return finishActivation(record);
    }
    if (record.phase !== 'old_fenced' || !candidate) return null;

    if (record.launchState === 'pending') {
      // Journaled earlier but this process never saw the launch return: it may or may not have
      // started. Fail closed as uncertain. NEVER relaunch.
      const res = deps.rotationEngine.activateNewGeneration({
        rotationId,
        generation: record.fromGeneration,
        launchOperationId: launchOpId,
        safetyGate: rotationSafetyGateFor(record),
        launchResult: {
          kind: 'uncertain',
          error: 'launch_outcome_unresolved: pending journal without receipt',
          operationId: launchOpId,
        },
        verifiedLaunchReceipt: false,
        now: nowFn(),
      });
      auditHoldOnce(
        rotationId,
        'unresolved_launch',
        res.reason,
        `Unresolved pending launch journal for ${rotationId}; workspace stays fenced (no relaunch)`,
      );
      return res;
    }

    if (!deps.launchFreshAgent || !hasLaunchableIdentity(candidate)) {
      // No launch wiring (or no launchable identity): stays `old_fenced` for the operator.
      if (deps.launchFreshAgent) {
        auditHoldOnce(
          rotationId,
          'launch_identity_unresolved',
          'successor_launch_identity_unresolved',
          'Successor launch skipped: candidate has no launchable agent/worktree identity',
        );
      }
      return null;
    }

    /**
     * [P2-2] Shared safe rollback helper for pre-launch, post-createRun, and post-launch failures.
     * Holds both generations when the old coordinator cannot safely resume; otherwise restores
     * old binding to `active` and sends `COORDINATOR_ROLLBACK_CONTINUE_PROMPT` if a retirement stop
     * had already been sent.
     */
    const executeSafeRollbackToOldCoordinator = async (params: {
      readonly failureReason: string;
      readonly newSessionConfirmedInactive: boolean;
      readonly launchOutcomeUncertain: boolean;
      readonly fallbackRecord: GenerationRotationRecord;
      readonly verificationLevel?: SwitchHistoryEntry['verificationLevel'];
      readonly historyOutcomeOnRollback: 'blocked' | 'rolled_back';
      readonly returnReasonOnHold?: string;
    }): Promise<RotationTransitionResult | null> => {
      const { failureReason, newSessionConfirmedInactive, launchOutcomeUncertain, fallbackRecord } = params;
      if (launchOutcomeUncertain || !newSessionConfirmedInactive) {
        recordSwitchOutcome(
          fallbackRecord,
          'held',
          `rollback_unsafe:${launchOutcomeUncertain ? 'launch_outcome_uncertain' : 'new_session_not_inactive'}:${failureReason}`,
          params.verificationLevel,
        );
        syncEngineToState();
        await deps.persistState(nowFn());
        if (deps.notifyOperator) {
          await deps
            .notifyOperator(
              'Usage Guard: 司令塔切替を安全保留しました',
              `新セッションの非稼働を確認できないため旧司令塔 (${record.oldRunId}) を自動再開せず安全保留しました (${failureReason})。`,
            )
            .catch(() => {});
        }
        return null;
      }

      const oldBinding = deps.rotationEngine.getCoordinatorBinding(record.projectId, record.oldRunId);
      const oldProviderPolicy = oldBinding
        ? (deps.getProviderPolicy?.(oldBinding.provider) ?? null)
        : null;
      const gateAfterRollback = evaluateSharedSafetyGate(
        buildSafetyGateForProject('rotation', record.projectId, record.oldRunId, true),
      );
      const oldProviderStopped = oldProviderPolicy?.shouldStop === true;
      const unsafeToResumeOld = !gateAfterRollback.allowed || oldProviderStopped;
      if (unsafeToResumeOld) {
        const stopDetail = oldProviderStopped
          ? `old_provider_stopped:${oldBinding?.provider ?? 'unknown'}`
          : (gateAfterRollback.blockingReason ?? 'safety_gate_blocked');
        const heldRec = deps.rotationEngine.holdRotationBothGenerations({
          rotationId,
          generation: record.fromGeneration,
          reason: `${failureReason}:rollback_continue_held_unsafe`,
          detail: stopDetail,
          now: nowFn(),
        });
        recordSwitchOutcome(
          heldRec.record ?? fallbackRecord,
          'held',
          `${failureReason}:rollback_continue_held_unsafe`,
          params.verificationLevel,
        );
        syncEngineToState();
        await deps.persistState(nowFn());
        auditRotation(
          rotationId,
          ['rollback_continue_held_unsafe', failureReason, stopDetail],
          `Held both generations safely after switch failure because old coordinator ${record.oldRunId} is not safely resumable (${stopDetail}; ${failureReason})`,
          true,
        );
        if (deps.notifyOperator) {
          await deps
            .notifyOperator(
              'Usage Guard: 司令塔切替を安全保留しました',
              `旧司令塔 (${record.oldRunId}) を安全に再開できないため両世代を隔離保留しました (${stopDetail}; ${failureReason})。`,
            )
            .catch(() => {});
        }
        return heldRec.record
          ? {
              ...heldRec,
              ok: false,
              reason: params.returnReasonOnHold ?? `${failureReason}:rollback_continue_held_unsafe`,
            }
          : null;
      }

      const rolled = deps.rotationEngine.rollbackFailedLaunchToOldCoordinator({
        rotationId,
        generation: record.fromGeneration,
        reason: failureReason,
        newSessionConfirmedInactive: true,
        now: nowFn(),
      });
      if (!rolled.ok || !rolled.record) {
        return null;
      }

      let continueOutcome = 'no_stop_sent';
      const hadRetirementStop = (record.retirementStopAttempts ?? 0) > 0;
      const oldSessionId = record.oldSessionId?.trim() ?? '';
      if (hadRetirementStop && oldSessionId && deps.sendAgentMessage) {
        const releaseContExemptions: Array<() => void> = [];
        try {
          if (deps.registerControlTransaction) {
            releaseContExemptions.push(
              deps.registerControlTransaction({
                kind: 'continue',
                terminalId: oldSessionId,
                expectedPayload: COORDINATOR_ROLLBACK_CONTINUE_PROMPT,
                ttlMs: SELF_EXEMPTION_TTL_MS,
              }),
            );
          }
          const contRes = await deps.sendAgentMessage(
            oldSessionId,
            COORDINATOR_ROLLBACK_CONTINUE_PROMPT,
            { now: false },
          );
          continueOutcome = contRes.ok
            ? `continue_sent:${oldSessionId}`
            : `continue_failed:${safeErrorText(contRes.error, 'agent_send_failed')}`;
        } catch (err) {
          continueOutcome = `continue_failed:${safeErrorText(err, 'agent_send_failed')}`;
        } finally {
          for (const release of releaseContExemptions) release();
        }
        recordSwitchOutcome(
          rolled.record,
          params.historyOutcomeOnRollback,
          `${failureReason}:${continueOutcome}`,
          params.verificationLevel,
        );
      } else {
        recordSwitchOutcome(
          rolled.record,
          params.historyOutcomeOnRollback,
          failureReason,
          params.verificationLevel,
        );
      }
      syncEngineToState();
      await deps.persistState(nowFn());
      auditRotation(
        rotationId,
        ['rotation_rolled_back_to_old_coordinator', failureReason, continueOutcome],
        `Safely rolled back rotation to old coordinator ${record.oldRunId} (${failureReason}; ${continueOutcome})`,
        true,
      );
      return { ...rolled, ok: false, reason: failureReason };
    };

    const runAccountAndProviderGate = async (): Promise<
      { readonly ok: true; readonly claudeRoutedToZaiNow: boolean } | { readonly ok: false; readonly reason: string }
    > => {
      const claudeRoutedToZaiNow = deps.isClaudeRoutedToZai?.() ?? false;
      let managedAccounts: ManagedAccountsListResult | null = null;
      if (deps.listManagedAccounts) {
        try {
          managedAccounts = await deps.listManagedAccounts(candidate.harness);
        } catch (err) {
          managedAccounts = {
            ok: false,
            error: safeErrorText(err, 'account_list_failed'),
          };
        }
      }
      const support = checkLaunchAccountAndProviderSupport({
        harness: candidate.harness,
        provider: candidate.provider,
        accountFingerprint: candidate.accountFingerprint ?? '',
        claudeRoutedToZai: claudeRoutedToZaiNow,
        managedAccounts,
        allowPayAsYouGo: record.requestedTarget?.allowPayAsYouGo === true,
      });
      if (!support.ok) {
        return {
          ok: false,
          reason: support.reason ?? 'pre_launch_account_or_provider_unsupported',
        };
      }
      return { ok: true, claudeRoutedToZaiNow };
    };

    // 0) Pre-launch explicit provider route & managed account gate BEFORE journaling/launch.
    const preLaunchGate = await runAccountAndProviderGate();
    if (!preLaunchGate.ok) {
      const blockReason = preLaunchGate.reason;
      auditRotation(
        rotationId,
        ['pre_launch_gate_blocked', blockReason],
        `Pre-launch provider/account check blocked successor launch (${blockReason}); no session launched`,
        true,
      );
      const rolled = await executeSafeRollbackToOldCoordinator({
        failureReason: blockReason,
        newSessionConfirmedInactive: true,
        launchOutcomeUncertain: false,
        fallbackRecord: record,
        historyOutcomeOnRollback: 'blocked',
        returnReasonOnHold: blockReason,
      });
      return rolled ?? { ok: false, record, reason: blockReason };
    }
    let claudeRoutedToZaiNow = preLaunchGate.claudeRoutedToZaiNow;

    // 1) Durable pre-launch journal BEFORE any external launch side effect.
    const journaled = deps.rotationEngine.markLaunchPending(rotationId, launchOpId, nowFn());
    if (!journaled.ok) return journaled;
    syncEngineToState();
    await deps.persistState(nowFn());

    // 2) Safety re-check AFTER the persist await: abort before invoking anything if flipped.
    const heldAfterJournal = await abortHeldLaunch(record);
    if (heldAfterJournal) return heldAfterJournal;

    // 3) Derive the successor Run (real Run when the CLI allows it; derived id otherwise).
    let newRunId = '';
    let newRunVerified = false;
    if (deps.createRun) {
      try {
        const created = await deps.createRun(
          `Usage Guard coordinator rotation: generation ${record.toGeneration} for ${record.projectId} (succeeds ${record.oldRunId})`,
        );
        if (created.ok && created.runId && created.runId.trim()) {
          newRunId = created.runId.trim();
          newRunVerified = true;
        } else {
          const createError = safeErrorText(created.error, 'empty_run_id');
          auditRotation(
            rotationId,
            ['successor_run_create_failed', createError],
            `Run creation for the successor failed (${createError}); using derived Run id`,
            true,
          );
        }
      } catch (err) {
        auditRotation(
          rotationId,
          ['successor_run_create_failed', safeErrorText(err, 'run_create_failed')],
          'Run creation for the successor failed; using derived Run id',
          true,
        );
      }
    }
    if (!newRunId) newRunId = `${record.oldRunId}_gen${record.toGeneration}`;

    // 4) Safety & host account re-check AFTER the createRun await, immediately before launch invoke.
    const heldAfterCreateRun = await abortHeldLaunch(record);
    if (heldAfterCreateRun) return heldAfterCreateRun;

    // [P1-2] Catch any host account or routing change that happened during createRun.
    const postCreateRunGate = await runAccountAndProviderGate();
    if (!postCreateRunGate.ok) {
      const blockReason = postCreateRunGate.reason;
      deps.rotationEngine.abortPendingLaunchBeforeInvoke({
        rotationId,
        generation: record.fromGeneration,
        reason: blockReason,
        now: nowFn(),
      });
      syncEngineToState();
      await deps.persistState(nowFn());
      auditRotation(
        rotationId,
        ['pre_launch_gate_blocked', 'post_create_run_recheck', blockReason],
        `Post-createRun provider/account check blocked successor launch (${blockReason}); no session launched`,
        true,
      );
      const rolled = await executeSafeRollbackToOldCoordinator({
        failureReason: blockReason,
        newSessionConfirmedInactive: true,
        launchOutcomeUncertain: false,
        fallbackRecord: deps.rotationEngine.getRotation(rotationId) ?? record,
        historyOutcomeOnRollback: 'blocked',
        returnReasonOnHold: blockReason,
      });
      return rolled ?? { ok: false, record: deps.rotationEngine.getRotation(rotationId) ?? record, reason: blockReason };
    }
    claudeRoutedToZaiNow = postCreateRunGate.claudeRoutedToZaiNow;

    // 5) Phase A: Launch dormant successor WITHOUT work prompt so unverified/mismatched sessions
    //    cannot begin real work before post-launch verification passes.
    const releaseExemptions: Array<() => void> = [];
    let raw: LaunchHookOutcome;
    try {
      if (deps.registerControlTransaction) {
        for (const agentKey of new Set([candidate.harness, candidate.provider])) {
          const key = agentKey.trim().toLowerCase();
          if (!key) continue;
          releaseExemptions.push(
            deps.registerControlTransaction({
              kind: 'resume',
              workspaceId: candidate.worktreeId,
              agent: key,
              ttlMs: SELF_EXEMPTION_TTL_MS,
            }),
          );
        }
      }
      const res = await deps.launchFreshAgent({
        agent: candidate.harness,
        worktreeId: candidate.worktreeId,
        surface: 'chat',
        provider: candidate.provider,
        account: candidate.accountFingerprint,
        model: candidate.model,
        effort:
          candidate.model && candidate.effortSupport !== 'unsupported_fixed'
            ? candidate.effort
            : null,
        prompt: '',
        retryLaunchId: launchOpId,
      });
      raw = { ...res, sessionId: res.sessionId ?? null, kind: res.kind ?? null };
    } catch (err) {
      // JSON error responses are definitive; timeouts / non-JSON transport errors are ambiguous.
      const definitive = err instanceof OrchestrationMutationError && !err.isTimeout;
      const message = safeErrorText(err, 'launch_outcome_unresolved');
      raw = {
        ok: false,
        sessionId: null,
        kind: null,
        uncertain: !definitive,
        error: definitive ? message : `launch_outcome_unresolved: ${message}`,
      };
    } finally {
      for (const release of releaseExemptions) release();
    }

    // 6) Phase B: Verify ALL 6 dimensions (harness, provider, accountFingerprint, model, effort, worktreeId).
    const lookupSessionMetadata =
      deps.readSessionMetadataForSessionId ?? readSessionMetadataForSessionId;
    const launchResult = classifyLaunchOutcome(raw, newRunId);
    let postLaunchVerification: ReturnType<typeof verifyLaunchedSessionSettings> | null = null;
    let shownState: string | null = null;
    let shownOk = false;
    let bootstrapAttemptedInLaunch = false;
    if (launchResult.kind === 'launched') {
      const rawModel = raw.model?.trim() ? raw.model.trim() : null;
      const rawModelSource = raw.modelSource;
      const rawEffort = raw.effort?.trim() ? raw.effort.trim() : null;
      const rawEffortSource = raw.effortSource;
      const rawProvider = raw.provider?.trim() ? raw.provider.trim() : null;
      const rawProviderSource = raw.providerSource;
      const rawAccount = raw.accountFingerprint?.trim() ? raw.accountFingerprint.trim() : null;
      const rawAccountSource = raw.accountSource;
      let shownModel: string | null = null;
      let shownModelSource: LaunchFieldSource | undefined;
      let shownEffort: string | null = null;
      let shownEffortSource: LaunchFieldSource | undefined;
      let shownSessionId: string | null = null;
      let shownWorktreeId: string | null = null;
      let shownHarness: string | null = null;
      let shownProvider: string | null = null;
      let shownProviderSource: LaunchFieldSource | undefined;
      let shownAccountFingerprint: string | null = null;
      let shownAccountSource: LaunchFieldSource | undefined;
      if (launchResult.newSessionId && deps.showAgentSession) {
        try {
          const shown = await deps.showAgentSession(launchResult.newSessionId);
          if (shown.ok) {
            shownOk = true;
            shownState = shown.session.state ?? null;
            shownSessionId = shown.session.orcaSessionId?.trim() || null;
            shownModel = shown.session.model ?? null;
            shownModelSource = shown.session.modelSource;
            shownEffort = shown.session.effort?.trim() ? shown.session.effort.trim() : null;
            shownEffortSource = shown.session.effortSource;
            shownWorktreeId = shown.session.worktreeId ?? null;
            shownHarness = shown.session.agent ?? null;
            shownProvider = shown.session.provider ?? null;
            shownProviderSource = shown.session.providerSource;
            shownAccountFingerprint = shown.session.accountFingerprint ?? null;
            shownAccountSource = shown.session.accountSource;
          }
        } catch {
          // Proceed strictly with receipt-only / telemetry fields; missing required fields fail closed below.
        }
      }

      let observedWorktreeId = shownWorktreeId ?? raw.worktreeId ?? null;
      let observedHarness = shownHarness ?? raw.agent ?? null;
      let telemetryFound = false;
      let telemetryModel: string | null = null;
      let telemetryEffort: string | null = null;
      let telemetryProviderHint: string | null = null;
      let telemetryAccountFingerprint: string | null = null;
      if (launchResult.newSessionId && observedHarness && observedHarness.trim().toLowerCase() !== 'unknown') {
        try {
          const meta = lookupSessionMetadata({
            harness: observedHarness,
            worktreePath: extractWorkspacePathFromWorktreeId(observedWorktreeId ?? candidate.worktreeId),
            sessionId: launchResult.newSessionId,
            ...(deps.claudeProjectsDir ? { claudeProjectsDir: deps.claudeProjectsDir } : {}),
            ...(deps.codexSessionsDir ? { codexSessionsDir: deps.codexSessionsDir } : {}),
            ...(deps.antigravitySessionsDir
              ? { antigravitySessionsDir: deps.antigravitySessionsDir }
              : {}),
          });
          if (meta.found && meta.source === 'runtime_telemetry') {
            telemetryFound = true;
            telemetryModel = meta.model?.trim() ? meta.model.trim() : null;
            telemetryEffort = meta.effort?.trim() ? meta.effort.trim() : null;
            telemetryProviderHint = meta.providerHint?.trim() ? meta.providerHint.trim() : null;
            telemetryAccountFingerprint = meta.accountFingerprint?.trim()
              ? meta.accountFingerprint.trim()
              : null;
          }
        } catch {
          // Zero-inference fail-closed: leave telemetry fields null.
        }
      }

      const preliminaryModel = telemetryModel ?? shownModel ?? raw.model ?? null;
      const preliminaryEffort =
        telemetryEffort ??
        (shownEffort && shownEffortSource === 'runtime'
          ? shownEffort
          : rawEffort && rawEffortSource === 'runtime'
            ? rawEffort
            : shownEffort ?? rawEffort);
      const effortNeedsBootstrap =
        candidate.effortSupport !== 'unsupported_fixed' &&
        !telemetryEffort &&
        !(shownEffort && shownEffortSource === 'runtime') &&
        !(rawEffort && rawEffortSource === 'runtime');
      const currentRecordForBootstrap = deps.rotationEngine.getRotation(rotationId);
      const needsBootstrap =
        (!preliminaryModel || !preliminaryEffort || effortNeedsBootstrap) &&
        launchResult.kind === 'launched' &&
        Boolean(launchResult.newSessionId) &&
        candidate.surface === 'chat' &&
        Boolean(deps.sendAgentMessage) &&
        Boolean(deps.waitAgentTurn) &&
        !currentRecordForBootstrap?.bootstrapAttempted;

      let bootstrapUnexpectedActivityReason: string | null = null;
      let bootstrapPreBlockUnavailable = false;
      if (needsBootstrap && launchResult.newSessionId && deps.sendAgentMessage && deps.waitAgentTurn) {
        const bootHarness = (observedHarness ?? candidate.harness).trim();
        const preBlockVerified = hasVerifiedBootstrapPreBlock(candidate.surface, bootHarness);
        if (!preBlockVerified && deps.allowUnblockedBootstrapVerification !== true) {
          bootstrapPreBlockUnavailable = true;
          auditRotation(
            rotationId,
            [
              'bootstrap_preblock_unavailable',
              `harness=${bootHarness || 'unknown'}`,
              `surface=${candidate.surface}`,
            ],
            `Bootstrap verification skipped fail-closed for ${launchResult.newSessionId}: pre-execution tool blocking unavailable (harness=${bootHarness || 'unknown'}, surface=${candidate.surface})`,
            true,
          );
        } else {
        const snapFn = deps.snapshotHarnessTelemetryFiles ?? snapshotHarnessTelemetryFiles;
        const findBootFn = deps.findBootstrappedSessionMetadata ?? findBootstrappedSessionMetadata;
        const bootWorktreePath = extractWorkspacePathFromWorktreeId(
          observedWorktreeId ?? candidate.worktreeId,
        );
        const nonce = `UG-VERIFY-${rotationId.slice(-8)}`;
        const bootstrapPrompt = buildVerificationBootstrapPrompt(nonce);
        const bootstrapStartedAtMs = Date.now();
        const markNow = nowFn();

        // 1) Fence newSessionId in engine/HookGuard before sending the bootstrap prompt and persist.
        bootstrapAttemptedInLaunch = true;
        deps.rotationEngine.markBootstrapVerificationStarted({
          rotationId,
          generation: record.fromGeneration,
          sessionId: launchResult.newSessionId,
          nonce,
          now: markNow,
        });
        syncEngineToState();
        await deps.persistState(markNow);

        // 2) Snapshot pre-existing telemetry files and pre-bootstrap git status.
        const preExistingFiles = snapFn({
          harness: bootHarness,
          worktreePath: bootWorktreePath,
          ...(deps.claudeProjectsDir ? { claudeProjectsDir: deps.claudeProjectsDir } : {}),
          ...(deps.codexSessionsDir ? { codexSessionsDir: deps.codexSessionsDir } : {}),
          ...(deps.antigravityOrcaSessionsDir
            ? { antigravityOrcaSessionsDir: deps.antigravityOrcaSessionsDir }
            : {}),
        });
        const preGitRoot = bootWorktreePath ? resolve(bootWorktreePath) : null;
        let preGitStatus: string | null = null;
        let preGitOk = false;
        if (preGitRoot) {
          try {
            const preGit = await inspectGitState(preGitRoot);
            if (preGit.ok && preGit.isGitRepo) {
              preGitOk = true;
              preGitStatus = preGit.statusPorcelain;
            }
          } catch {
            // Non-readable git repo: leave preGitOk=false.
          }
        }

        // 3) Send ONE strictly non-actionable bootstrap prompt with single-use ControlTransaction exemption.
        const releaseBootExemptions: Array<() => void> = [];
        let sendOk = false;
        let sendRequestId: string | null = null;
        try {
          if (deps.registerControlTransaction) {
            releaseBootExemptions.push(
              deps.registerControlTransaction({
                kind: 'continue',
                terminalId: launchResult.newSessionId,
                expectedPayload: bootstrapPrompt,
                ttlMs: SELF_EXEMPTION_TTL_MS,
              }),
            );
          }
          const sendRes = await deps.sendAgentMessage(
            launchResult.newSessionId,
            bootstrapPrompt,
            { now: false },
          );
          sendOk = sendRes.ok;
          sendRequestId = sendRes.requestId?.trim() ? sendRes.requestId.trim() : null;
          if (!sendOk) {
            auditRotation(
              rotationId,
              ['bootstrap_send_failed', safeErrorText(sendRes.error, 'agent_send_failed')],
              `Bootstrap verification send failed for ${launchResult.newSessionId}`,
              true,
            );
          }
        } catch (err) {
          auditRotation(
            rotationId,
            ['bootstrap_send_failed', safeErrorText(err, 'agent_send_failed')],
            `Bootstrap verification send threw for ${launchResult.newSessionId}`,
            true,
          );
        } finally {
          for (const release of releaseBootExemptions) release();
        }

        // 4) Wait for the single bootstrap turn to complete.
        let waitOk = false;
        if (sendOk && sendRequestId) {
          try {
            const waitRes = await deps.waitAgentTurn(sendRequestId, 30);
            waitOk = waitRes.ok;
            if (!waitOk) {
              auditRotation(
                rotationId,
                [
                  'bootstrap_wait_failed',
                  waitRes.status ?? 'unknown',
                  safeErrorText(waitRes.error, 'agent_wait_failed'),
                ],
                `Bootstrap verification wait did not finish cleanly (${waitRes.status ?? 'unknown'})`,
                true,
              );
            }
          } catch (err) {
            auditRotation(
              rotationId,
              ['bootstrap_wait_failed', safeErrorText(err, 'agent_wait_failed')],
              `Bootstrap verification wait threw for ${launchResult.newSessionId}`,
              true,
            );
          }
        }

        // 5) Re-inspect session state, post-bootstrap git status, and newly created telemetry file.
        if (deps.showAgentSession) {
          try {
            const shownAfter = await deps.showAgentSession(launchResult.newSessionId);
            if (shownAfter.ok) {
              shownOk = true;
              shownState = shownAfter.session.state ?? null;
              shownSessionId = shownAfter.session.orcaSessionId?.trim() || shownSessionId;
              if (shownAfter.session.model?.trim()) {
                shownModel = shownAfter.session.model.trim();
                shownModelSource = shownAfter.session.modelSource;
              }
              if (shownAfter.session.effort?.trim()) {
                shownEffort = shownAfter.session.effort.trim();
                shownEffortSource = shownAfter.session.effortSource;
              }
              shownWorktreeId = shownAfter.session.worktreeId ?? shownWorktreeId;
              shownHarness = shownAfter.session.agent ?? shownHarness;
              if (shownAfter.session.provider?.trim()) {
                shownProvider = shownAfter.session.provider.trim();
                shownProviderSource = shownAfter.session.providerSource;
              }
              if (shownAfter.session.accountFingerprint?.trim()) {
                shownAccountFingerprint = shownAfter.session.accountFingerprint.trim();
                shownAccountSource = shownAfter.session.accountSource;
              }
            }
          } catch {
            // Keep prior shown values.
          }
        }
        observedWorktreeId = shownWorktreeId ?? raw.worktreeId ?? null;
        observedHarness = shownHarness ?? raw.agent ?? null;

        let gitChanged = false;
        if (preGitOk && preGitRoot && preGitStatus !== null) {
          try {
            const postGit = await inspectGitState(preGitRoot);
            if (!postGit.ok || postGit.statusPorcelain !== preGitStatus) {
              gitChanged = true;
            }
          } catch {
            gitChanged = true;
          }
        }

        if (sendOk) {
          let bootMeta: ReturnType<typeof findBootstrappedSessionMetadata> | null = null;
          try {
            bootMeta = findBootFn({
              harness: bootHarness,
              worktreePath: bootWorktreePath,
              sessionId: launchResult.newSessionId,
              nonce,
              preExistingFiles,
              startedAtMs: bootstrapStartedAtMs,
              ...(deps.claudeProjectsDir ? { claudeProjectsDir: deps.claudeProjectsDir } : {}),
              ...(deps.codexSessionsDir ? { codexSessionsDir: deps.codexSessionsDir } : {}),
              ...(deps.antigravitySessionsDir
                ? { antigravitySessionsDir: deps.antigravitySessionsDir }
                : {}),
              ...(deps.antigravityOrcaSessionsDir
                ? { antigravityOrcaSessionsDir: deps.antigravityOrcaSessionsDir }
                : {}),
            });
          } catch {
            bootMeta = null;
          }

          if (bootMeta?.hasToolUse === true) {
            bootstrapUnexpectedActivityReason = 'bootstrap_tool_use_detected';
          } else if (gitChanged) {
            bootstrapUnexpectedActivityReason = 'bootstrap_git_status_changed';
          } else if (waitOk && bootMeta?.found && bootMeta.source === 'runtime_telemetry') {
            telemetryFound = true;
            if (bootMeta.model?.trim()) telemetryModel = bootMeta.model.trim();
            if (bootMeta.effort?.trim()) telemetryEffort = bootMeta.effort.trim();
            if (bootMeta.providerHint?.trim()) telemetryProviderHint = bootMeta.providerHint.trim();
            if (bootMeta.accountFingerprint?.trim()) {
              telemetryAccountFingerprint = bootMeta.accountFingerprint.trim();
            }
            auditRotation(
              rotationId,
              ['bootstrap_telemetry_verified', `harness=${bootHarness}`],
              `Bootstrap telemetry matched nonce ${nonce} with zero tool calls and unchanged git status`,
              false,
            );
          }
        } else if (gitChanged) {
          bootstrapUnexpectedActivityReason = 'bootstrap_git_status_changed';
        }
        }
      }

      if (bootstrapPreBlockUnavailable) {
        postLaunchVerification = {
          ok: false,
          mismatches: [],
          missingRequiredFields: ['bootstrap_preblock_unavailable'],
          inferredOnlyFields: [],
          configuredOnlyFields: [],
          fieldVerifications: [],
          verificationLevel: 'unverified',
          checkedFields: ['bootstrap_safety'],
        };
      } else if (bootstrapUnexpectedActivityReason) {
        postLaunchVerification = {
          ok: false,
          mismatches: [`bootstrap_unexpected_activity:${bootstrapUnexpectedActivityReason}`],
          missingRequiredFields: [],
          inferredOnlyFields: [],
          configuredOnlyFields: [],
          fieldVerifications: [],
          verificationLevel: 'unverified',
          checkedFields: ['bootstrap_safety'],
        };
      } else {
        const modelPick = pickBestProvenancedValue([
          { value: telemetryModel, provenance: 'observed_runtime' },
          {
            value: shownModel,
            provenance: mapLaunchFieldSourceToProvenance(shownModelSource),
          },
          {
            value: rawModel,
            provenance: mapLaunchFieldSourceToProvenance(rawModelSource),
          },
        ]);
        const observedModel = modelPick.value;

        const effortPick = pickBestProvenancedValue([
          { value: telemetryEffort, provenance: 'observed_runtime' },
          {
            value: shownEffort,
            provenance: mapLaunchFieldSourceToProvenance(shownEffortSource),
          },
          {
            value: rawEffort,
            provenance: mapLaunchFieldSourceToProvenance(rawEffortSource),
          },
        ]);
        const observedEffort = effortPick.value;

        const normObservedHarness = (observedHarness ?? '').trim().toLowerCase();
        const usableTelemetryProviderHint =
          telemetryProviderHint &&
          normObservedHarness !== '' &&
          normObservedHarness !== 'unknown' &&
          telemetryProviderHint !== 'customEndpoint' &&
          !(normObservedHarness === 'codex' && telemetryProviderHint.toLowerCase() === 'openai')
            ? telemetryProviderHint
            : null;
        const claudeCustomEndpointConfiguredProvider =
          telemetryProviderHint === 'customEndpoint' &&
          normObservedHarness === 'claude' &&
          claudeRoutedToZaiNow
            ? 'zai-glm'
            : null;

        const providerPick = pickBestProvenancedValue([
          { value: usableTelemetryProviderHint, provenance: 'observed_runtime' },
          {
            value: shownProvider,
            provenance: mapLaunchFieldSourceToProvenance(shownProviderSource),
          },
          {
            value: rawProvider,
            provenance: mapLaunchFieldSourceToProvenance(rawProviderSource),
          },
          { value: claudeCustomEndpointConfiguredProvider, provenance: 'configured_intent' },
        ]);

        const accountPick = pickBestProvenancedValue([
          { value: telemetryAccountFingerprint, provenance: 'observed_runtime' },
          {
            value: shownAccountFingerprint,
            provenance: mapLaunchFieldSourceToProvenance(shownAccountSource),
          },
          {
            value: rawAccount,
            provenance: mapLaunchFieldSourceToProvenance(rawAccountSource),
          },
        ]);

        const resolvedIdentity = resolveObservedLaunchIdentity({
          observedHarness,
          observedModel,
          observedProvider: providerPick.value,
          ...(providerPick.value ? { observedProviderProvenance: providerPick.provenance } : {}),
          observedAccountFingerprint: accountPick.value,
          ...(accountPick.value ? { observedAccountProvenance: accountPick.provenance } : {}),
          newSessionId: launchResult.newSessionId,
          newHandle: launchResult.newHandle,
          observedIdentities: deps.getState().observedIdentities,
          latestUsage: deps.getLatestUsageSnapshots?.() ?? [],
          ...(deps.getUsageWithFreshness
            ? { latestUsageWithFreshness: deps.getUsageWithFreshness() }
            : {}),
          expectedAccountFingerprint: candidate.accountFingerprint,
          claudeRoutedToZai: claudeRoutedToZaiNow,
        });

        const effortProvenance: FieldVerificationProvenance =
          candidate.effortSupport === 'unsupported_fixed' && !observedEffort
            ? 'observed_runtime'
            : effortPick.provenance;
        const effortVerificationStatus: EffortVerificationStatus =
          effortProvenance === 'observed_runtime'
            ? 'verified'
            : effortProvenance === 'admitted_launch'
              ? 'admitted_only'
              : 'unverified';

        const resolvedSessionId = launchResult.newSessionId ?? launchResult.newHandle;
        // [P1-3] Classify sessionId/worktreeId/harness as observed_runtime ONLY when confirmed by
        // post-launch showAgentSession or runtime harness telemetry; receipt-only stays admitted_launch.
        const sessionConfirmedByShow =
          shownOk && Boolean(shownSessionId && resolvedSessionId && shownSessionId === resolvedSessionId);
        const worktreeConfirmedByShow = shownOk && Boolean(shownWorktreeId?.trim());
        const harnessConfirmedByShow = shownOk && Boolean(shownHarness?.trim());
        const fieldProvenance: Partial<
          Record<PostLaunchVerificationField, FieldVerificationProvenance>
        > = {
          sessionId: !resolvedSessionId
            ? 'unavailable'
            : sessionConfirmedByShow || telemetryFound
              ? 'observed_runtime'
              : 'admitted_launch',
          worktreeId: !observedWorktreeId
            ? 'unavailable'
            : worktreeConfirmedByShow || telemetryFound
              ? 'observed_runtime'
              : 'admitted_launch',
          harness: !observedHarness
            ? 'unavailable'
            : harnessConfirmedByShow || telemetryFound
              ? 'observed_runtime'
              : 'admitted_launch',
          provider: resolvedIdentity.providerProvenance,
          accountFingerprint: resolvedIdentity.accountProvenance,
          model: modelPick.provenance,
          effort: effortProvenance,
        };

        postLaunchVerification = verifyLaunchedSessionSettings(candidate, {
          sessionId: resolvedSessionId,
          worktreeId: observedWorktreeId,
          harness: observedHarness,
          provider: resolvedIdentity.provider,
          accountFingerprint: resolvedIdentity.accountFingerprint,
          model: observedModel,
          effort: observedEffort,
          effortVerificationStatus,
          fieldProvenance,
        });
      }
    }

    const activated = deps.rotationEngine.activateNewGeneration({
      rotationId,
      generation: record.fromGeneration,
      launchOperationId: launchOpId,
      safetyGate: rotationSafetyGateFor(record), // re-evaluated AFTER the launch awaits
      launchResult,
      verifiedLaunchReceipt: launchResult.kind === 'launched',
      postLaunchVerification,
      now: nowFn(),
    });
    syncEngineToState();
    await deps.persistState(nowFn());

    /** Helper: safely rolls back to the old coordinator when launch failed definitively or
     *  post-launch verification failed AND the new session is confirmed inactive. */
    const maybeRollbackToOldCoordinator = async (
      failureReason: string,
      newSessionConfirmedInactive: boolean,
    ): Promise<RotationTransitionResult | null> =>
      executeSafeRollbackToOldCoordinator({
        failureReason,
        newSessionConfirmedInactive,
        launchOutcomeUncertain: activated.record?.launchOutcomeUncertain === true,
        fallbackRecord: activated.record ?? record,
        ...(postLaunchVerification?.verificationLevel !== undefined
          ? { verificationLevel: postLaunchVerification.verificationLevel }
          : {}),
        historyOutcomeOnRollback: 'rolled_back',
      });

    // 7) Phase C-Fail: NEVER send boot prompt; fence mismatched/unverified session; send --now hold if working;
    //    safely roll back to old coordinator ONLY when launch is definitive and new session is confirmed inactive.
    if (postLaunchVerification && !postLaunchVerification.ok) {
      const inferredOnlyFields = postLaunchVerification.inferredOnlyFields ?? [];
      const configuredOnlyFields = postLaunchVerification.configuredOnlyFields ?? [];
      const blockReason =
        activated.record?.blockReason ??
        ((postLaunchVerification.missingRequiredFields.length > 0 ||
          inferredOnlyFields.length > 0 ||
          configuredOnlyFields.length > 0) &&
        postLaunchVerification.mismatches.length === 0
          ? 'post_launch_settings_unverified'
          : 'post_launch_settings_mismatch');
      const issueDetails = [
        ...postLaunchVerification.mismatches,
        ...postLaunchVerification.missingRequiredFields,
        ...inferredOnlyFields,
        ...configuredOnlyFields,
      ];
      auditRotation(
        rotationId,
        [
          blockReason,
          `verificationLevel=${postLaunchVerification.verificationLevel}`,
          ...issueDetails,
        ],
        `Post-launch verification failed closed (${issueDetails.join('; ')}); boot prompt withheld and session fenced`,
        true,
      );
      const normNewState = shownState !== null ? shownState.trim().toLowerCase() : null;
      const isNewWorking = normNewState === 'working';
      if (
        isNewWorking &&
        launchResult.kind === 'launched' &&
        launchResult.newSessionId &&
        deps.sendAgentMessage
      ) {
        try {
          const holdRes = await deps.sendAgentMessage(
            launchResult.newSessionId,
            'Usage Guard: 新司令塔の設定照合で不一致または未確認項目が検出されたため、実作業を開始せず待機してください。',
            { now: true },
          );
          if (!holdRes.ok) {
            auditRotation(
              rotationId,
              ['post_launch_hold_send_failed', safeErrorText(holdRes.error, 'agent_send_failed')],
              `Failed to deliver --now hold to unverified/mismatched session ${launchResult.newSessionId}`,
              true,
            );
          } else {
            auditRotation(
              rotationId,
              ['post_launch_hold_sent', blockReason],
              `Sent --now hold to working unverified/mismatched session ${launchResult.newSessionId}`,
              true,
            );
          }
        } catch (err) {
          auditRotation(
            rotationId,
            ['post_launch_hold_send_failed', safeErrorText(err, 'agent_send_failed')],
            `Failed to deliver --now hold to unverified/mismatched session ${launchResult.newSessionId}`,
            true,
          );
        }
        return activated;
      }

      const effectiveBootstrapAttempted =
        bootstrapAttemptedInLaunch ||
        Boolean(activated.record?.bootstrapAttempted) ||
        Boolean(deps.rotationEngine.getRotation(rotationId)?.bootstrapAttempted);
      const newSessionConfirmedInactive =
        launchResult.kind === 'launched' &&
        Boolean(launchResult.newSessionId) &&
        shownOk &&
        (isVerifiedNonWorkingSessionState(normNewState) ||
          (!effectiveBootstrapAttempted && (normNewState === null || normNewState === '')));
      if (newSessionConfirmedInactive) {
        const rolled = await maybeRollbackToOldCoordinator(blockReason, true);
        if (rolled) return rolled;
      }
      if (activated.record) {
        const histOutcome: SwitchHistoryEntry['outcome'] =
          blockReason === 'bootstrap_preblock_unavailable' ||
          postLaunchVerification.missingRequiredFields.includes('bootstrap_preblock_unavailable')
            ? 'blocked'
            : 'held';
        recordSwitchOutcome(
          activated.record,
          histOutcome,
          postLaunchVerification.missingRequiredFields.includes('bootstrap_preblock_unavailable')
            ? 'bootstrap_preblock_unavailable'
            : blockReason,
          postLaunchVerification.verificationLevel,
        );
        syncEngineToState();
        await deps.persistState(nowFn());
      }
      return activated;
    }

    // 8) Phase C-Pass: Persist/commit activation first, THEN deliver boot prompt strictly after verified activation.
    if (launchResult.kind === 'launched' && activated.record?.launchState === 'verified') {
      const verificationLevel = postLaunchVerification?.verificationLevel ?? 'unverified';
      // The successor is on record. It is either active, or held (both generations) because safety
      // flipped during the launch call; the hold resumes to `new_active` without any relaunch.
      deps.onGenerationActivated?.(activated.record);
      auditRotation(
        rotationId,
        [
          activated.ok ? 'successor_launched' : 'successor_launched_held',
          `kind=${raw.kind ?? 'unknown'}`,
          `run=${newRunId}`,
          `verificationLevel=${verificationLevel}`,
        ],
        `Launched successor coordinator (generation ${record.toGeneration}) on run ${newRunId}` +
          `${newRunVerified ? '' : ' (derived run id)'} (settings=${verificationLevel})${activated.ok ? '' : `; held: ${activated.reason}`}`,
        !activated.ok,
      );
      if (!activated.ok) {
        return activated;
      }

      const finalRes = finishActivation(activated.record);
      syncEngineToState();
      await deps.persistState(nowFn());

      const gateAfterCommit = evaluateSharedSafetyGate(
        rotationSafetyGateFor(finalRes?.record ?? activated.record),
      );
      if (gateAfterCommit.allowed && finalRes?.ok !== false) {
        const prompt = buildSuccessorBootPrompt({
          newRunId,
          newRunVerified,
          toGeneration: record.toGeneration,
          handoffPath: candidate.handoffPath,
          oldRunId: record.oldRunId,
          carriedBacklogTaskIds: record.carriedBacklogTaskIds,
        });
        if (!deps.sendAgentMessage || !launchResult.newSessionId) {
          auditRotation(
            rotationId,
            ['boot_prompt_delivery_failed', !deps.sendAgentMessage ? 'send_hook_unavailable' : 'missing_session_id'],
            `Verified successor launched on run ${newRunId}, but boot prompt could not be delivered`,
            true,
          );
        } else {
          try {
            const sendRes = await deps.sendAgentMessage(launchResult.newSessionId, prompt, {
              now: false,
            });
            if (!sendRes.ok) {
              auditRotation(
                rotationId,
                ['boot_prompt_delivery_failed', safeErrorText(sendRes.error, 'agent_send_failed')],
                `Verified successor launched on run ${newRunId}, but boot prompt delivery failed (${safeErrorText(sendRes.error, 'agent_send_failed')})`,
                true,
              );
            } else {
              auditRotation(
                rotationId,
                ['boot_prompt_delivered', `verificationLevel=${verificationLevel}`],
                `Delivered boot prompt to verified successor ${launchResult.newSessionId} (settings=${verificationLevel})`,
                false,
              );
            }
          } catch (err) {
            const errText = safeErrorText(err, 'agent_send_failed');
            auditRotation(
              rotationId,
              ['boot_prompt_delivery_failed', errText],
              `Verified successor launched on run ${newRunId}, but boot prompt delivery threw (${errText})`,
              true,
            );
          }
        }
      }

      return finalRes;
    }

    const failed = launchResult.kind === 'failed';
    if (failed) {
      const failReason = `candidate_launch_failed:${launchResult.error}`;
      auditRotation(
        rotationId,
        ['launch_failed', activated.reason, raw.error ?? 'ok'],
        `Successor launch failed definitively (${raw.error ?? 'ok'}); attempting safe rollback to old coordinator`,
        true,
      );
      const rolled = await maybeRollbackToOldCoordinator(failReason, true);
      if (rolled) return rolled;
      if (activated.record) {
        recordSwitchOutcome(activated.record, 'failed', failReason, postLaunchVerification?.verificationLevel);
        syncEngineToState();
        await deps.persistState(nowFn());
      }
      return activated;
    }
    auditRotation(
      rotationId,
      ['launch_outcome_uncertain', activated.reason, raw.error ?? 'ok'],
      `Successor launch outcome uncertain (${raw.error ?? 'ok'}); workspace fenced, no relaunch: ${activated.reason}`,
      true,
    );
    if (activated.record) {
      recordSwitchOutcome(
        activated.record,
        'held',
        `launch_outcome_uncertain:${safeErrorText(raw.error, 'unresolved')}`,
        postLaunchVerification?.verificationLevel,
      );
      syncEngineToState();
      await deps.persistState(nowFn());
      if (deps.notifyOperator) {
        await deps
          .notifyOperator(
            'Usage Guard: 司令塔切替を安全保留しました',
            `新司令塔の起動結果が不確定のため、ワークスペースを隔離し自動再起動を停止しました (${record.oldRunId})。`,
          )
          .catch(() => {});
      }
    }
    return activated;
  };

  /**
   * Advances one rotation as far as it can safely go (bounded by the phase chain length). Every
   * step returns without side effects when safety is not allowed, so a hard stop always wins.
   * Returns the last transition result, or null when nothing could be done.
   */
  const advanceRotationLifecycle = async (
    rotationId: string,
    options?: {
      /** RPC entry: a non-cooperative Native Chat still advances to the Option A block (legacy flow). */
      readonly entry?: boolean;
    },
  ): Promise<RotationTransitionResult | null> => {
    if (lifecycleInFlight.has(rotationId)) return null; // Overlapping tick / RPC: the next tick re-drives.
    lifecycleInFlight.add(rotationId);
    try {
      let last: RotationTransitionResult | null = null;
      for (let step = 0; step < MAX_LIFECYCLE_STEPS; step++) {
        const before = deps.rotationEngine.getRotation(rotationId);
        if (!before) break;
        let next: RotationTransitionResult | null = null;
        switch (before.phase) {
          case 'requested':
            // Auto-start only on the fully wired cooperative path; otherwise wait for the operator.
            if (options?.entry !== true && !isCooperativeEligible(before)) return last;
            next = deps.rotationEngine.startDrain({
              rotationId,
              generation: before.fromGeneration,
              safetyGate: rotationSafetyGateFor(before),
              now: nowFn(),
            });
            break;
          case 'draining':
            next = await runDrainCheck(before);
            break;
          case 'checkpoint_verified':
            next = await prepareRotationCandidate(before);
            break;
          case 'candidate_prepared':
            next = await advanceCandidate(before);
            break;
          case 'old_fenced':
          case 'new_active':
          case 'cleanup_pending':
            next = await launchFencedGeneration(before);
            break;
          default:
            return last;
        }
        last = next;
        const after = deps.rotationEngine.getRotation(rotationId);
        // Stop as soon as a step did not advance the phase (waiting / blocked / retirement stop
        // journaled awaiting verification on a later tick / fenced for operator).
        if (!next || !after || after.phase === before.phase) break;
      }
      return last;
    } finally {
      lifecycleInFlight.delete(rotationId);
    }
  };

  /** A rotation blocked by a safety gate AFTER it was already in flight (never one blocked at request time). */
  const isResumableSafetyHold = (record: GenerationRotationRecord): boolean =>
    record.phase === 'blocked' &&
    record.blockReason !== null &&
    SAFETY_HOLD_REASONS.has(record.blockReason) &&
    record.priorPhaseBeforeBlock !== null &&
    record.priorPhaseBeforeBlock !== 'observing' &&
    record.priorPhaseBeforeBlock !== 'requested';

  const reconcileRotations = async (
    now: number,
    options?: { readonly tickDurationMs?: number },
  ): Promise<void> => {
    const preempted = reconcileActiveRotationsWithSafetyGate(
      deps.rotationEngine,
      rotationSafetyGateFor,
      now,
    );
    for (const item of preempted) {
      deps.getAudit().record({
        eventKind: 'reconcile',
        targetRef: item.rotationId,
        reasonCodes: ['rotation_safety_hold', item.blockingReason],
        outcome: `Held both generations mid-rotation due to ${item.blockingReason}`,
        dryRun: deps.getState().config.dryRun,
      });
    }

    // In-flight rotations held by a safety gate resume (never relaunch) once the gate allows again.
    let changed = preempted.length > 0;
    for (const record of deps.rotationEngine.listRotations()) {
      if (!isResumableSafetyHold(record)) continue;
      const gateInput = rotationSafetyGateFor(record);
      // Only call the engine with an ALLOWED gate: a blocked gate would append a hold event per tick.
      if (!evaluateSharedSafetyGate(gateInput).allowed) continue;
      const resumed = deps.rotationEngine.resumeFromSafetyHold({
        rotationId: record.rotationId,
        generation: record.fromGeneration,
        safetyGate: gateInput,
        now,
      });
      if (resumed.ok && resumed.record) {
        changed = true;
        auditRotation(
          record.rotationId,
          ['rotation_safety_hold_cleared', `resumed=${resumed.record.phase}`],
          `Safety hold cleared; resumed rotation at ${resumed.record.phase}`,
          false,
        );
      } else {
        auditHoldOnce(
          record.rotationId,
          'unresumable_hold',
          resumed.reason,
          `Rotation stays held after the safety stop cleared: ${resumed.reason}`,
        );
      }
    }
    if (changed) {
      syncEngineToState();
      await deps.persistState(now);
    }

    for (const record of deps.rotationEngine.listRotations()) {
      if (!LIFECYCLE_PHASES.has(record.phase)) continue;
      // `requested` rotations auto-start only on the fully wired cooperative path (Option B).
      if (record.phase === 'requested' && !isCooperativeEligible(record)) continue;
      await advanceRotationLifecycle(record.rotationId);
      if (deps.rotationEngine.getRotation(record.rotationId) !== record) {
        syncEngineToState();
        await deps.persistState(now);
      }
    }

    // Autonomous rotation economics evaluation (Finding 1-4) + read-only advisory mode (Bug 3):
    // When mode === 'active' and allowAutoRotation !== true, evaluate & record advisory recommendations
    // WITHOUT launching or requesting any rotation. When allowAutoRotation === true, trigger ONLY when
    // evaluateRotationEconomics returns 'rotate_at_boundary' at a verified task/phase boundary.
    {
      const stateNow = deps.getState();
      const cgCfg = getContextGuardConfig(stateNow);
      const activeRotations = deps.rotationEngine.listRotations();

      const buildEconomicsInput = (params: {
        binding: CoordinatorGenerationBinding;
        obs: ContextObservation;
        atTaskBoundary: boolean;
        taskRelatedness: TaskRelatedness;
        remainingWorkEstimate: RemainingWorkEstimate;
        totalTaskCount: number;
      }): RotationEconomicsInput => {
        let handoffCost = 2_000;
        const rawWs = extractWorkspacePathFromWorktreeId(params.binding.worktreeId);
        if (rawWs) {
          const rootCheck = validateAllowedProjectRoot(rawWs, deps.getAllowedWorkspaceRoots());
          if (rootCheck.ok && rootCheck.realPath) {
            const relHandoff = resolveManagedHandoffPath(rootCheck.realPath);
            const hRead = readFileNoFollowIfExists(rootCheck.realPath, relHandoff);
            if (hRead.ok && hRead.exists && hRead.content) {
              handoffCost = Math.max(100, estimateTokens(hRead.content));
            }
          }
        }

        const currentCtx = params.obs.currentContextTokens;
        const remainingTurns =
          params.remainingWorkEstimate === 'high'
            ? 10
            : params.remainingWorkEstimate === 'medium'
              ? 5
              : params.remainingWorkEstimate === 'low'
                ? 1
                : params.totalTaskCount > 0
                  ? 1
                  : null;
        const hasCosts = currentCtx !== null && currentCtx > 0 && remainingTurns !== null;
        const launchCost = params.obs.costMetrics?.launchTokens ?? 1_500;
        const cacheRebuildCost =
          params.obs.cache.confidence === 'unknown'
            ? handoffCost + launchCost
            : Math.round((params.obs.cache.cacheReadTokens ?? 0) * 0.25);
        const reResearchCost =
          params.taskRelatedness === 'same_task' && currentCtx !== null
            ? Math.round(currentCtx * 0.25)
            : 1_500;
        const drainWaitPenalty = 500;

        return {
          context: params.obs,
          atTaskBoundary: params.atTaskBoundary,
          taskRelatedness: params.taskRelatedness,
          harness: params.binding.harness,
          provider: params.binding.provider,
          remainingWorkEstimate: params.remainingWorkEstimate,
          expectedContinueCost: hasCosts ? currentCtx * remainingTurns : null,
          expectedFreshCost: hasCosts ? (handoffCost + launchCost) * remainingTurns : null,
          handoffCost: hasCosts ? handoffCost : null,
          launchCost: hasCosts ? launchCost : null,
          reResearchCost: hasCosts ? reResearchCost : null,
          cacheRebuildCost: hasCosts ? cacheRebuildCost : null,
          drainWaitPenalty: hasCosts ? drainWaitPenalty : null,
        };
      };

      const hasStrictLists = Boolean(
        deps.listWorkersStrict &&
          deps.listSessionsStrict &&
          deps.listRunTasksStrict &&
          deps.listRunGatesStrict,
      );

      const allBindings = deps.rotationEngine.listCoordinatorBindings();
      const buildAttributionOptions = (
        binding: CoordinatorGenerationBinding,
        workers: readonly OrchestrationWorkerSnapshot[],
        sessions: readonly {
          orcaSessionId: string;
          state: string | null;
          worktreeId?: string | null;
          paneKey?: string | null;
        }[],
      ): ResolveCoordinatorObservationOptions => {
        const knownWorkerSessionIds = new Set<string>();
        for (const w of workers) {
          if (w.sessionId && w.sessionId.trim()) {
            knownWorkerSessionIds.add(w.sessionId.trim());
          }
        }
        const ownSid = binding.coordinatorSessionId?.trim() || null;
        const otherCoordinatorSessionIds = new Set<string>();
        for (const b of allBindings) {
          const sid = b.coordinatorSessionId?.trim();
          if (sid && sid !== ownSid) {
            otherCoordinatorSessionIds.add(sid);
          }
        }
        const matchedSession = ownSid
          ? sessions.find((s) => s.orcaSessionId === ownSid)
          : undefined;
        const expectedScratchKey = extractScratchKeyFromPaneKey(matchedSession?.paneKey);
        return {
          expectedScratchKey,
          knownWorkerSessionIds,
          otherCoordinatorSessionIds,
        };
      };

      let cachedWorkersRes: StrictListResult<OrchestrationWorkerSnapshot> | null = null;
      let cachedSessionsRes: StrictListResult<{
        orcaSessionId: string;
        state: string | null;
        worktreeId?: string | null;
        paneKey?: string | null;
      }> | null = null;
      const getTickWorkersAndSessionsStrict = async () => {
        if (!hasStrictLists) return null;
        if (cachedWorkersRes === null || cachedSessionsRes === null) {
          const [wRes, sRes] = await Promise.all([
            deps.listWorkersStrict!(),
            deps.listSessionsStrict!(),
          ]);
          cachedWorkersRes = wRes;
          cachedSessionsRes = sRes;
        }
        return { wRes: cachedWorkersRes, sRes: cachedSessionsRes };
      };

      const recordedTelemetryRoots = new Set<string>();
      const activeMonitoredProjectIds = new Set<string>();

      const getCachedActiveDirtyTrackedCount = async (
        canonicalRoot: string,
        projectMode: 'observe_only' | 'dry_run' | 'active',
        coordinatorState: string | null,
        activeWorkersCount: number | null,
      ): Promise<number | null> => {
        if (projectMode !== 'active') return null;
        if (activeWorkersCount !== 0 || (coordinatorState ?? '').trim().toLowerCase() === 'working') {
          return null;
        }
        const cached = cachedGitDirtyCountByRoot.get(canonicalRoot);
        if (cached && now - cached.checkedAt < ACTIVE_GIT_DIRTY_CHECK_INTERVAL_MS) {
          return cached.dirtyCount;
        }
        if (!isAbsolute(canonicalRoot) || !existsSync(canonicalRoot)) return null;
        const res = await listGitTrackedDirtyPaths(canonicalRoot);
        const dirtyCount = res.ok ? res.paths.length : null;
        cachedGitDirtyCountByRoot.set(canonicalRoot, { checkedAt: now, dirtyCount });
        return dirtyCount;
      };

      const evaluateBindingSelfHealth = async (params: {
        binding: CoordinatorGenerationBinding;
        projectMode: 'observe_only' | 'dry_run' | 'active';
        resolution: CoordinatorObservationResolution;
        sessionsItems: readonly { orcaSessionId: string; state: string | null }[];
        taskCounts: {
          readonly completedCount: number | null;
          readonly inProgressCount: number | null;
          readonly pendingCount: number | null;
          readonly activeWorkersCount: number | null;
        };
      }): Promise<void> => {
        const canonicalRoot =
          resolveCanonicalProjectKey(
            { worktreeId: params.binding.worktreeId, projectId: params.binding.projectId },
            deps.getAllowedWorkspaceRoots(),
          ) || params.binding.projectId;
        if (
          !canonicalRoot ||
          canonicalRoot === params.binding.runId ||
          (!isAbsolute(canonicalRoot) && /^run_[a-f0-9]+$/i.test(canonicalRoot.trim()))
        ) {
          return;
        }
        recordedTelemetryRoots.add(canonicalRoot);
        activeMonitoredProjectIds.add(canonicalRoot);
        const matchedSession = params.binding.coordinatorSessionId
          ? params.sessionsItems.find((s) => s.orcaSessionId === params.binding.coordinatorSessionId)
          : undefined;
        const coordinatorState = matchedSession?.state ?? null;
        const safetyFlags = deps.getSafetyFlagsForProject(canonicalRoot, params.binding.runId);
        const resolvedProvider =
          params.resolution.observation?.correlation.provider ?? params.binding.provider;
        const rateLimited = resolvedProvider
          ? deps.isProviderRateLimited?.(resolvedProvider) === true
          : false;
        const isPausedByGuard =
          safetyFlags.manualPaused ||
          safetyFlags.quotaLatched ||
          safetyFlags.scheduleStopped ||
          safetyFlags.staleSafetyActive ||
          rateLimited;
        const dirtyTrackedCount = await getCachedActiveDirtyTrackedCount(
          canonicalRoot,
          params.projectMode,
          coordinatorState,
          params.taskCounts.activeWorkersCount,
        );
        selfMonitor.evaluateProjectSample({
          projectId: canonicalRoot,
          projectName: isAbsolute(canonicalRoot) ? basename(canonicalRoot) || canonicalRoot : canonicalRoot,
          projectMode: params.projectMode,
          now,
          coordinatorState,
          activeWorkersCount: params.taskCounts.activeWorkersCount,
          completedCount: params.taskCounts.completedCount,
          inProgressCount: params.taskCounts.inProgressCount,
          pendingCount: params.taskCounts.pendingCount,
          attribution: params.resolution.attribution,
          isPausedByGuard,
          dirtyTrackedCount,
        });
      };

      const recordPilotTelemetrySafe = (params: {
        binding: CoordinatorGenerationBinding;
        projectMode: 'observe_only' | 'dry_run' | 'active';
        resolution: CoordinatorObservationResolution;
        taskCounts: {
          readonly totalTasks: number | null;
          readonly completedCount: number | null;
          readonly failedCount: number | null;
          readonly inProgressCount: number | null;
          readonly pendingCount: number | null;
          readonly activeWorkersCount: number | null;
        };
        tasksItems?: readonly OrchestrationTaskRecord[];
        advisory: RotationAdvisoryView | null;
      }): void => {
        try {
          const { binding, projectMode, resolution, taskCounts, tasksItems, advisory } = params;
          const canonicalRoot =
            resolveCanonicalProjectKey(
              { worktreeId: binding.worktreeId, projectId: binding.projectId },
              deps.getAllowedWorkspaceRoots(),
            ) || binding.projectId;
          // Never record ghost telemetry ledgers keyed by bare Orca run IDs (e.g. run_91e2a188f49e)
          if (
            !canonicalRoot ||
            canonicalRoot === binding.runId ||
            (!isAbsolute(canonicalRoot) && /^run_[a-f0-9]+$/i.test(canonicalRoot.trim()))
          ) {
            return;
          }
          const obs = resolution.observation;
          const targetWs =
            normalizeObservationPath(binding.worktreeId) ||
            (binding.projectId && isAbsolute(binding.projectId.trim())
              ? normalizeObservationPath(binding.projectId)
              : '');
          const selectedSessionId = obs?.correlation.sessionId ?? null;
          const otherSessions = latestObservations
            .filter((o) => {
              if (obs && o === obs) return false;
              if (selectedSessionId && o.correlation.sessionId === selectedSessionId) return false;
              if (!targetWs) return false;
              const obsWs =
                normalizeObservationPath(o.correlation.worktreeId) ||
                (o.correlation.projectId && isAbsolute(o.correlation.projectId.trim())
                  ? normalizeObservationPath(o.correlation.projectId)
                  : '');
              return obsWs === targetWs;
            })
            .map((o) => ({
              sessionId: o.correlation.sessionId,
              worktreeId: o.correlation.worktreeId,
              model: o.correlation.model,
              currentContextTokens: o.currentContextTokens,
            }));
          const providerUsage: PilotTelemetryProviderUsage[] = (
            deps.getUsageWithFreshness?.() ?? []
          ).map(({ snapshot, freshness }) => ({
            provider: snapshot.provider,
            freshness: freshness.state,
            windows: snapshot.windows.map((w) => ({
              windowId: w.quotaKey,
              usedPercent: w.usedPercent,
              resetsAt: w.resetsAt,
            })),
          }));
          const resolvedProvider = obs?.correlation.provider ?? binding.provider;
          const resolvedModel = obs?.correlation.model ?? binding.model;
          const resolvedEffort = obs?.correlation.effort ?? binding.effort ?? null;
          const providerPolicy = resolvedProvider
            ? (deps.getProviderPolicy?.(resolvedProvider) ?? null)
            : null;
          const rateLimited = resolvedProvider
            ? deps.isProviderRateLimited?.(resolvedProvider) === true
            : false;
          const inProgressTitles: string[] = [];
          const pendingTitles: string[] = [];
          for (const t of tasksItems ?? []) {
            if (!t.title) continue;
            const st = t.status.trim().toLowerCase();
            if (st === 'in_progress' || st === 'running' || st === 'active' || st === 'working') {
              inProgressTitles.push(t.title);
            } else if (st === 'pending' || st === 'todo' || st === 'ready' || st === 'open' || st === 'queued') {
              pendingTitles.push(t.title);
            }
          }
          const activeTaskTitles = sanitizeActiveTaskTitles([
            ...inProgressTitles,
            ...pendingTitles,
          ]);
          const temporal = buildTemporalConditions(now);
          const conditions: PilotTelemetryConditions = {
            ...temporal,
            projectMode,
            migrationStatus: deps.getState().projectMigrations?.[canonicalRoot]?.status ?? null,
            model: resolvedModel,
            effort: resolvedEffort,
            usageLimits: {
              providerStopped: providerPolicy?.shouldStop === true,
              quotaLatched: providerPolicy?.quotaLatched === true,
              scheduleStopped: providerPolicy?.scheduleStopped === true,
              rateLimited,
              activeStopReasons: (providerPolicy?.activeStopReasons ?? []).map(
                (r) => `${r.kind}:${r.code}`,
              ),
            },
            workContext: {
              workspaceName: canonicalRoot ? basename(canonicalRoot) || null : null,
              runId: binding.runId,
              activeTaskTitles,
              activeWorkersCount: taskCounts.activeWorkersCount,
            },
          };
          pilotRecorder?.record({
            timestamp: now,
            projectId: canonicalRoot,
            phase: 'production',
            attribution: resolution.attribution,
            sessionId: obs?.correlation.sessionId ?? null,
            harness: obs ? inferHarnessFromObservation(obs) ?? binding.harness : binding.harness,
            provider: resolvedProvider,
            model: resolvedModel,
            effort: resolvedEffort,
            occupancy: {
              currentContextTokens: obs?.currentContextTokens ?? null,
              modelContextWindow: obs?.modelContextWindow ?? null,
              occupancyRatio: obs?.occupancyRatio ?? null,
            },
            cumulative: {
              input: obs?.cumulativeSessionTokens.input ?? null,
              output: obs?.cumulativeSessionTokens.output ?? null,
              cacheRead: obs?.cumulativeSessionTokens.cacheRead ?? null,
              cacheWrite: obs?.cumulativeSessionTokens.cacheWrite ?? null,
              total: obs?.cumulativeSessionTokens.total ?? null,
              compactionCount: obs?.compactionCount ?? null,
              mdReadCalls: obs?.docReads?.mdReadCalls ?? null,
              mdReadChars: obs?.docReads?.mdReadChars ?? null,
              mdReadApproxTokens: obs?.docReads?.mdReadApproxTokens ?? null,
            },
            providerUsage,
            tasks: {
              runId: binding.runId,
              ...taskCounts,
            },
            advisory: advisory
              ? {
                  action: advisory.action,
                  reason: advisory.reason,
                  autoRotationDisabled: advisory.autoRotationDisabled,
                }
              : null,
            overhead: {
              tickDurationMs: options?.tickDurationMs ?? null,
              handoffSyncDurationMs: lastHandoffSyncDurationByRoot.get(canonicalRoot) ?? null,
              zeroChangeSkips,
              aiCallsMade: docOrgAiCallsByRoot.get(canonicalRoot) ?? 0,
              monitoringAiCalls: 0,
            },
            otherWorkspaceSessions: {
              count: otherSessions.length,
              sessions: otherSessions,
            },
            conditions,
          });
        } catch {
          // Telemetry persistence is strictly fail-soft and must never interrupt guard ticks.
        }
      };

      const computeTaskStats = (
        runId: string,
        workers: readonly OrchestrationWorkerSnapshot[],
        tasks: readonly OrchestrationTaskRecord[],
        hasData: boolean,
      ) => {
        if (!hasData) {
          return {
            totalTasks: null,
            completedCount: null,
            failedCount: null,
            inProgressCount: null,
            pendingCount: null,
            activeWorkersCount: null,
          };
        }
        let completedCount = 0;
        let failedCount = 0;
        let inProgressCount = 0;
        let pendingCount = 0;
        for (const t of tasks) {
          const st = t.status.trim().toLowerCase();
          if (st === 'completed' || st === 'done' || st === 'succeeded') completedCount += 1;
          else if (st === 'failed' || st === 'error' || st === 'cancelled' || st === 'canceled') failedCount += 1;
          else if (st === 'in_progress' || st === 'running' || st === 'active' || st === 'working') inProgressCount += 1;
          else if (st === 'pending' || st === 'todo' || st === 'ready' || st === 'open' || st === 'queued') pendingCount += 1;
        }
        const activeWorkersCount = workers.filter(
          (w) => w.runId === runId && isActiveWorkerSnapshot(w),
        ).length;
        return {
          totalTasks: tasks.length,
          completedCount,
          failedCount,
          inProgressCount,
          pendingCount,
          activeWorkersCount,
        };
      };

      for (const binding of allBindings) {
        if (binding.status !== 'active') continue;
        if (deps.rotationEngine.isRunRetired(binding.runId)) continue;
        if (isProjectHidden(cgCfg, binding.worktreeId || binding.projectId)) continue;
        const hasOpenRotation = activeRotations.some(
          (r) =>
            r.projectId === binding.projectId &&
            r.oldRunId === binding.runId &&
            r.phase !== 'committed' &&
            r.phase !== 'rolled_back',
        );
        if (hasOpenRotation) continue;

        const override = resolveProjectOverride(cgCfg, {
          projectId: binding.projectId,
          worktreeId: binding.worktreeId,
        });
        const effectiveMode = override?.mode ?? cgCfg.defaultMode ?? 'observe_only';
        if (
          effectiveMode !== 'observe_only' &&
          effectiveMode !== 'dry_run' &&
          effectiveMode !== 'active'
        ) {
          continue;
        }

        const bindingKey = makeCoordinatorBindingKey(binding.projectId, binding.runId);

        // Passive production telemetry collection for observe_only / dry_run projects:
        // NEVER runs migrations, writes project files, adds advisories, triggers rotations, or calls AI.
        if (effectiveMode === 'observe_only' || effectiveMode === 'dry_run') {
          let workersItems: readonly OrchestrationWorkerSnapshot[] = [];
          let sessionsItems: readonly {
            orcaSessionId: string;
            state: string | null;
            worktreeId?: string | null;
            paneKey?: string | null;
          }[] = [];
          let tasksItems: readonly OrchestrationTaskRecord[] = [];
          let allStrictOk = false;

          if (hasStrictLists) {
            const [wsRes, tRes] = await Promise.all([
              getTickWorkersAndSessionsStrict(),
              deps.listRunTasksStrict!(binding.runId),
            ]);
            if (wsRes?.wRes.ok) workersItems = wsRes.wRes.items;
            if (wsRes?.sRes.ok) sessionsItems = wsRes.sRes.items;
            if (tRes.ok) tasksItems = tRes.items;
            allStrictOk = Boolean(wsRes?.wRes.ok && wsRes?.sRes.ok && tRes.ok);
          }

          const resolution = resolveCoordinatorObservation(
            binding,
            latestObservations,
            buildAttributionOptions(binding, workersItems, sessionsItems),
          );
          const taskCounts = computeTaskStats(binding.runId, workersItems, tasksItems, allStrictOk);
          recordPilotTelemetrySafe({
            binding,
            projectMode: effectiveMode,
            resolution,
            taskCounts,
            tasksItems,
            advisory: null,
          });
          await evaluateBindingSelfHealth({
            binding,
            projectMode: effectiveMode,
            resolution,
            sessionsItems,
            taskCounts,
          });
          continue;
        }

        // Read-only advisory evaluation when auto-rotation is disabled (pending upstream hard fence)
        if (override?.allowAutoRotation !== true) {
          let workersItems: readonly OrchestrationWorkerSnapshot[] = [];
          let sessionsItems: readonly {
            orcaSessionId: string;
            state: string | null;
            worktreeId?: string | null;
            paneKey?: string | null;
          }[] = [];
          let tasksItems: readonly OrchestrationTaskRecord[] = [];
          let gatesItems: readonly OrchestrationGateRecord[] = [];
          let allStrictOk = false;

          if (hasStrictLists) {
            const [wsRes, tRes, gRes] = await Promise.all([
              getTickWorkersAndSessionsStrict(),
              deps.listRunTasksStrict!(binding.runId),
              deps.listRunGatesStrict!(binding.runId),
            ]);
            if (wsRes?.wRes.ok) workersItems = wsRes.wRes.items;
            if (wsRes?.sRes.ok) sessionsItems = wsRes.sRes.items;
            if (tRes.ok) tasksItems = tRes.items;
            if (gRes.ok) gatesItems = gRes.items;
            allStrictOk = Boolean(wsRes?.wRes.ok && wsRes?.sRes.ok && tRes.ok && gRes.ok);
          }

          const resolution = resolveCoordinatorObservation(
            binding,
            latestObservations,
            buildAttributionOptions(binding, workersItems, sessionsItems),
          );
          const taskCounts = computeTaskStats(binding.runId, workersItems, tasksItems, allStrictOk);
          const obs = resolution.observation;
          if (!obs) {
            recordPilotTelemetrySafe({
              binding,
              projectMode: 'active',
              resolution,
              taskCounts,
              tasksItems,
              advisory: advisoryRecommendations.get(bindingKey) ?? null,
            });
            await evaluateBindingSelfHealth({
              binding,
              projectMode: 'active',
              resolution,
              sessionsItems,
              taskCounts,
            });
            continue;
          }

          let atTaskBoundary = false;
          let taskRelatedness: TaskRelatedness = 'unknown';
          let remainingWorkEstimate: RemainingWorkEstimate = 'unknown';
          let totalTaskCount = 0;

          if (allStrictOk) {
            totalTaskCount = tasksItems.length;
            const activeRunWorkers = workersItems.filter(
              (w) => w.runId === binding.runId && isActiveWorkerSnapshot(w),
            );
            const openRunGates = gatesItems.filter(isOpenGateRecord);
            const matchedSession = binding.coordinatorSessionId
              ? sessionsItems.find((s) => s.orcaSessionId === binding.coordinatorSessionId)
              : undefined;
            const sessionState = (matchedSession?.state ?? '').trim().toLowerCase();
            const repeatedCompactions = (obs.compactionCount ?? 0) >= 2;
            const sessionAtCleanBoundary =
              sessionState === 'done' ||
              sessionState === 'idle' ||
              (repeatedCompactions && sessionState !== 'unknown' && sessionState !== '');

            const completedTasks = tasksItems.filter((t) => {
              const st = t.status.trim().toLowerCase();
              return st === 'completed' || st === 'done' || st === 'succeeded';
            });
            const inProgressTasks = tasksItems.filter((t) => {
              const st = t.status.trim().toLowerCase();
              return st === 'in_progress' || st === 'running' || st === 'active' || st === 'working';
            });
            const remainingTasks = tasksItems.filter((t) => {
              const st = t.status.trim().toLowerCase();
              return st === 'pending' || st === 'todo' || st === 'ready' || st === 'open' || st === 'queued';
            });

            atTaskBoundary =
              activeRunWorkers.length === 0 &&
              openRunGates.length === 0 &&
              inProgressTasks.length === 0 &&
              sessionAtCleanBoundary;

            if (inProgressTasks.length > 0) {
              taskRelatedness = 'same_task';
            } else if (completedTasks.length > 0) {
              taskRelatedness = 'independent_task';
            } else if (remainingTasks.length > 0) {
              taskRelatedness = 'same_task';
            }

            remainingWorkEstimate =
              remainingTasks.length >= 3
                ? 'high'
                : remainingTasks.length >= 1
                  ? 'medium'
                  : tasksItems.length > 0
                    ? 'low'
                    : 'unknown';
          }

          const assessment = evaluateRotationEconomics(
            buildEconomicsInput({
              binding,
              obs,
              atTaskBoundary,
              taskRelatedness,
              remainingWorkEstimate,
              totalTaskCount,
            }),
          );

          const advisoryView: RotationAdvisoryView = {
            projectId: binding.projectId,
            runId: binding.runId,
            sessionId: obs.correlation.sessionId ?? binding.coordinatorSessionId,
            harness: binding.harness,
            evaluatedAt: now,
            action: assessment.recommendedAction,
            reason: assessment.reasons.join('; '),
            contextTokens: obs.currentContextTokens,
            compactionCount: obs.compactionCount,
            cacheHitRatio: obs.cache.cacheHitRatio,
            autoRotationDisabled: true,
          };
          advisoryRecommendations.set(bindingKey, advisoryView);

          const prevAction = lastAdvisoryActionByKey.get(bindingKey);
          if (prevAction !== assessment.recommendedAction) {
            lastAdvisoryActionByKey.set(bindingKey, assessment.recommendedAction);
            deps.getAudit().record({
              eventKind: 'reconcile',
              targetRef: bindingKey,
              reasonCodes: ['rotation_advisory_evaluated', assessment.recommendedAction],
              outcome: `Advisory rotation evaluation: ${assessment.recommendedAction} (autoRotationDisabled=true)`,
              dryRun: deps.getState().config.dryRun,
            });
          }

          recordPilotTelemetrySafe({
            binding,
            projectMode: 'active',
            resolution,
            taskCounts,
            tasksItems,
            advisory: advisoryView,
          });
          await evaluateBindingSelfHealth({
            binding,
            projectMode: 'active',
            resolution,
            sessionsItems,
            taskCounts,
          });
          continue;
        }

        // Auto-rotation is explicitly enabled: clear any prior read-only advisory entry.
        advisoryRecommendations.delete(bindingKey);
        lastAdvisoryActionByKey.delete(bindingKey);

        if (!hasStrictLists) continue;

        const cooldownCheck = deps.rotationEngine.canAttemptAutonomousRotation(
          binding.projectId,
          binding.runId,
          now,
        );
        if (!cooldownCheck.allowed) {
          auditHoldOnce(
            `${binding.projectId}:${binding.runId}`,
            `auto_rotation_suppressed:${cooldownCheck.reason}`,
            cooldownCheck.reason,
            `Autonomous rotation suppressed for ${binding.runId}: ${cooldownCheck.reason} (failures=${cooldownCheck.failureCount}, last=${cooldownCheck.lastFailureReason ?? 'none'})`,
          );
          continue;
        }

        const gate = evaluateSharedSafetyGate(
          buildSafetyGateForProject('rotation', binding.projectId, binding.runId, true),
        );
        const effectiveSwitchRules = buildEffectiveSwitchRules(cgCfg, binding);
        const switchOrigin = deps.rotationEngine.getSwitchOrigin(binding.projectId, binding.worktreeId);
        const hasSwitchPolicy = effectiveSwitchRules.some((r) => r.enabled) || switchOrigin !== null;
        if (!gate.allowed && !hasSwitchPolicy) continue;

        const [wsRes, tRes, gRes] = await Promise.all([
          getTickWorkersAndSessionsStrict(),
          deps.listRunTasksStrict!(binding.runId),
          deps.listRunGatesStrict!(binding.runId),
        ]);
        const wRes = wsRes?.wRes;
        const sRes = wsRes?.sRes;
        if (!wRes?.ok || !sRes?.ok || !tRes.ok || !gRes.ok) continue;

        const resolution = resolveCoordinatorObservation(
          binding,
          latestObservations,
          buildAttributionOptions(binding, wRes.items, sRes.items),
        );
        const obs = resolution.observation;
        const autoTaskCounts = computeTaskStats(binding.runId, wRes.items, tRes.items, true);
        recordPilotTelemetrySafe({
          binding,
          projectMode: 'active',
          resolution,
          taskCounts: autoTaskCounts,
          tasksItems: tRes.items,
          advisory: null,
        });
        await evaluateBindingSelfHealth({
          binding,
          projectMode: 'active',
          resolution,
          sessionsItems: sRes.items,
          taskCounts: autoTaskCounts,
        });
        if (!obs && !hasSwitchPolicy) continue;

        const activeRunWorkers = wRes.items.filter(
          (w) => w.runId === binding.runId && isActiveWorkerSnapshot(w),
        );
        const openRunGates = gRes.items.filter(isOpenGateRecord);
        const matchedSession = binding.coordinatorSessionId
          ? sRes.items.find((s) => s.orcaSessionId === binding.coordinatorSessionId)
          : undefined;
        const sessionState = (matchedSession?.state ?? '').trim().toLowerCase();
        const repeatedCompactions = (obs?.compactionCount ?? 0) >= 2;
        const sessionAtCleanBoundary =
          sessionState === 'done' ||
          sessionState === 'idle' ||
          (repeatedCompactions && sessionState !== 'unknown' && sessionState !== '');

        const completedTasks = tRes.items.filter((t) => {
          const st = t.status.trim().toLowerCase();
          return st === 'completed' || st === 'done' || st === 'succeeded';
        });
        const inProgressTasks = tRes.items.filter((t) => {
          const st = t.status.trim().toLowerCase();
          return st === 'in_progress' || st === 'running' || st === 'active' || st === 'working';
        });
        const remainingTasks = tRes.items.filter((t) => {
          const st = t.status.trim().toLowerCase();
          return st === 'pending' || st === 'todo' || st === 'ready' || st === 'open' || st === 'queued';
        });

        const atTaskBoundary =
          activeRunWorkers.length === 0 &&
          openRunGates.length === 0 &&
          inProgressTasks.length === 0 &&
          sessionAtCleanBoundary;

        // Unified Coordinator Auto-Switching decision FIRST (before context-pressure fallback)
        if (hasSwitchPolicy) {
          const safetyFlags = deps.getSafetyFlagsForProject(binding.projectId, binding.runId);
          const hardBlockedForSwitch =
            safetyFlags.manualPaused ||
            safetyFlags.legacyConflictActive ||
            safetyFlags.staleSafetyActive ||
            safetyFlags.dryRun;
          if (!hardBlockedForSwitch) {
            const usageWithFreshness = deps.getUsageWithFreshness?.() ?? [];
            const providerPolicies = buildProviderPoliciesLookup(
              binding,
              effectiveSwitchRules,
              switchOrigin,
              usageWithFreshness,
            );
            const decision = evaluateCoordinatorSwitchDecision({
              binding,
              rules: effectiveSwitchRules,
              origin: switchOrigin,
              history: deps.rotationEngine.listSwitchHistory(),
              usageWithFreshness,
              providerPolicies,
              availableModelsByHarness: deps.getAvailableModels?.() ?? {},
              claudeRoutedToZai: deps.isClaudeRoutedToZai?.() ?? false,
              rateLimitedProvider: deps.isProviderRateLimited?.(binding.provider) === true,
              safeBoundaryReached: atTaskBoundary,
              now,
            });
            if (
              (decision.action === 'switch' || decision.action === 'return_to_original') &&
              decision.selectedTarget
            ) {
              const target = decision.selectedTarget;
              const targetHarness = target.harness.trim();
              const availableModels = deps.getAvailableModels?.() ?? {};
              const targetModels =
                availableModels[targetHarness] ?? (await getModelsForHarness(targetHarness));
              const modelsForValidation: Readonly<Record<string, readonly AgentModelDescriptor[]>> =
                availableModels[targetHarness] && availableModels[targetHarness]!.length > 0
                  ? availableModels
                  : {
                      ...availableModels,
                      ...(targetModels ? { [targetHarness]: targetModels } : {}),
                    };
              const targetValidation = validateSwitchTargetProfile(
                target,
                modelsForValidation,
                deps.isClaudeRoutedToZai?.() ?? false,
              );
              if (!targetValidation.ok) {
                auditHoldOnce(
                  `${binding.projectId}:${binding.runId}`,
                  `switch_invalid:${decision.ruleId ?? 'none'}:${targetValidation.reason ?? 'invalid_switch_target'}`,
                  targetValidation.reason ?? 'invalid_switch_target',
                  `Autonomous switch rejected by server-side target validation: ${targetValidation.reason ?? 'invalid_switch_target'}`,
                );
                continue;
              }
              const targetEffortSupport = resolveEffortSupportFromModels(
                targetModels,
                target.model,
              );
              const resolvedAccount = target.accountFingerprint ?? 'default';
              const requestedTarget: RequestedSwitchTarget = {
                harness: targetHarness,
                provider: target.provider.trim(),
                accountFingerprint: resolvedAccount,
                model: target.model.trim(),
                effort: targetEffortSupport === 'unsupported_fixed' ? null : target.effort,
                effortSupport: targetEffortSupport,
                minAvailableHeadroomPercent: target.minAvailableHeadroomPercent,
                allowPayAsYouGo: target.allowPayAsYouGo,
              };
              auditRotation(
                `${binding.projectId}:${binding.runId}`,
                [
                  'autonomous_switch_triggered',
                  `trigger=${decision.triggerKind ?? 'usage_threshold'}`,
                  `rule=${decision.ruleId ?? 'none'}`,
                  `target=${requestedTarget.harness}:${requestedTarget.provider}:${requestedTarget.model}`,
                ],
                `Autonomous coordinator switch triggered (${decision.triggerKind ?? 'usage_threshold'}, rule=${decision.ruleId ?? 'none'}) -> ${requestedTarget.harness}/${requestedTarget.provider}/${requestedTarget.model}`,
                false,
              );
              await requestRotationInternal({
                projectId: binding.projectId,
                runId: binding.runId,
                reason: 'phase_boundary',
                switchTriggerKind: decision.triggerKind ?? 'usage_threshold',
                switchRuleId: decision.ruleId,
                requestedTarget,
              });
              continue;
            }
            if (decision.action === 'hold') {
              const skippedSummary = decision.skippedCandidates
                .map((s) => `${s.target.harness}/${s.target.model}:${s.reason}`)
                .join(', ');
              auditHoldOnce(
                `${binding.projectId}:${binding.runId}`,
                `switch_hold:${decision.ruleId ?? 'none'}:${decision.reason}`,
                decision.reason,
                `Autonomous switch held for ${binding.runId} (rule=${decision.ruleId ?? 'none'}, reason=${decision.reason}${skippedSummary ? `, skipped=${skippedSummary}` : ''})`,
              );
              continue;
            }
          }
        }

        if (!gate.allowed || !obs) continue;

        let taskRelatedness: TaskRelatedness = 'unknown';
        if (inProgressTasks.length > 0) {
          taskRelatedness = 'same_task';
        } else if (completedTasks.length > 0 && remainingTasks.length > 0) {
          taskRelatedness = 'independent_task';
        } else if (completedTasks.length > 0 && remainingTasks.length === 0) {
          taskRelatedness = 'independent_task';
        } else if (remainingTasks.length > 0 && completedTasks.length === 0) {
          taskRelatedness = 'same_task';
        }

        const remainingWorkEstimate: RemainingWorkEstimate =
          remainingTasks.length >= 3
            ? 'high'
            : remainingTasks.length >= 1
              ? 'medium'
              : tRes.items.length > 0
                ? 'low'
                : 'unknown';

        const economicsInput = buildEconomicsInput({
          binding,
          obs,
          atTaskBoundary,
          taskRelatedness,
          remainingWorkEstimate,
          totalTaskCount: tRes.items.length,
        });

        const assessment = evaluateRotationEconomics(economicsInput);
        if (assessment.recommendedAction === 'rotate_at_boundary') {
          auditRotation(
            `${binding.projectId}:${binding.runId}`,
            [
              'autonomous_rotation_triggered',
              `confidence=${assessment.confidence}`,
              `profile=${assessment.providerCacheProfileId}`,
            ],
            `Autonomous rotation triggered at boundary (netBenefit=${assessment.estimatedNetBenefit ?? 'unknown'}, confidence=${assessment.confidence}, cacheFallback=${assessment.usedCacheFallback})`,
            false,
          );
          await handleRequestRotation({
            projectId: binding.projectId,
            runId: binding.runId,
            reason: 'context_pressure',
          });
        }
      }

      // Passive telemetry for manually added standalone/bot projects without an orchestration Run (e.g., Codex claw02)
      for (const rawManual of cgCfg.manualProjects ?? []) {
        const trimmed = rawManual.trim().replace(/\/+$/, '');
        if (!trimmed || !isAbsolute(trimmed) || isProjectHidden(cgCfg, trimmed)) continue;
        let canonRoot = trimmed;
        try {
          canonRoot = realpathSync(trimmed).replace(/\/+$/, '');
        } catch {
          continue;
        }
        if (recordedTelemetryRoots.has(canonRoot)) continue;
        const manualOv = resolveProjectOverride(cgCfg, { projectRoot: canonRoot });
        const manualMode = manualOv?.mode ?? cgCfg.defaultMode ?? 'observe_only';
        if (manualMode !== 'observe_only' && manualMode !== 'dry_run' && manualMode !== 'active') {
          continue;
        }
        activeMonitoredProjectIds.add(canonRoot);

        const normCanon = normalizeObservationPath(canonRoot);
        const matchingObs = latestObservations
          .filter((o) => {
            if (o.correlation.role === 'worker') return false;
            if (o.correlation.model?.trim().toLowerCase() === '<synthetic>') return false;
            const obsWs =
              normalizeObservationPath(o.correlation.worktreeId) ||
              (o.correlation.projectId && isAbsolute(o.correlation.projectId.trim())
                ? normalizeObservationPath(o.correlation.projectId)
                : '');
            return Boolean(obsWs && obsWs === normCanon);
          })
          .sort((a, b) => b.provenance.observedAt - a.provenance.observedAt);

        const uniqueBySession: ContextObservation[] = [];
        const seenSids = new Set<string>();
        for (const o of matchingObs) {
          const sid = o.correlation.sessionId?.trim() || null;
          if (sid) {
            if (seenSids.has(sid)) continue;
            seenSids.add(sid);
          }
          uniqueBySession.push(o);
        }

        const attribution: CoordinatorAttribution =
          uniqueBySession.length === 1
            ? 'unique_workspace'
            : uniqueBySession.length > 1
              ? 'ambiguous_multi_session'
              : 'unobserved';
        const obs = attribution === 'unique_workspace' ? uniqueBySession[0]! : null;
        try {
          const providerUsage: PilotTelemetryProviderUsage[] = (
            deps.getUsageWithFreshness?.() ?? []
          ).map(({ snapshot, freshness }) => ({
            provider: snapshot.provider,
            freshness: freshness.state,
            windows: snapshot.windows.map((w) => ({
              windowId: w.quotaKey,
              usedPercent: w.usedPercent,
              resetsAt: w.resetsAt,
            })),
          }));
          const resolvedProvider = obs?.correlation.provider ?? null;
          const providerPolicy = resolvedProvider
            ? (deps.getProviderPolicy?.(resolvedProvider) ?? null)
            : null;
          const rateLimited = resolvedProvider
            ? deps.isProviderRateLimited?.(resolvedProvider) === true
            : false;
          const temporal = buildTemporalConditions(now);
          pilotRecorder?.record({
            timestamp: now,
            projectId: canonRoot,
            phase: 'production',
            attribution,
            sessionId: obs?.correlation.sessionId ?? null,
            harness: obs ? inferHarnessFromObservation(obs) : null,
            provider: resolvedProvider,
            model: obs?.correlation.model ?? null,
            effort: obs?.correlation.effort ?? null,
            occupancy: {
              currentContextTokens: obs?.currentContextTokens ?? null,
              modelContextWindow: obs?.modelContextWindow ?? null,
              occupancyRatio: obs?.occupancyRatio ?? null,
            },
            cumulative: {
              input: obs?.cumulativeSessionTokens.input ?? null,
              output: obs?.cumulativeSessionTokens.output ?? null,
              cacheRead: obs?.cumulativeSessionTokens.cacheRead ?? null,
              cacheWrite: obs?.cumulativeSessionTokens.cacheWrite ?? null,
              total: obs?.cumulativeSessionTokens.total ?? null,
              compactionCount: obs?.compactionCount ?? null,
              mdReadCalls: obs?.docReads?.mdReadCalls ?? null,
              mdReadChars: obs?.docReads?.mdReadChars ?? null,
              mdReadApproxTokens: obs?.docReads?.mdReadApproxTokens ?? null,
            },
            providerUsage,
            tasks: {
              runId: null,
              totalTasks: null,
              completedCount: null,
              failedCount: null,
              inProgressCount: null,
              pendingCount: null,
              activeWorkersCount: null,
            },
            advisory: null,
            overhead: {
              tickDurationMs: options?.tickDurationMs ?? null,
              handoffSyncDurationMs: lastHandoffSyncDurationByRoot.get(canonRoot) ?? null,
              zeroChangeSkips,
              aiCallsMade: docOrgAiCallsByRoot.get(canonRoot) ?? 0,
              monitoringAiCalls: 0,
            },
            otherWorkspaceSessions: {
              count: uniqueBySession.length > 1 ? uniqueBySession.length : 0,
              sessions:
                uniqueBySession.length > 1
                  ? uniqueBySession.map((o) => ({
                      sessionId: o.correlation.sessionId,
                      worktreeId: o.correlation.worktreeId,
                      model: o.correlation.model,
                      currentContextTokens: o.currentContextTokens,
                    }))
                  : [],
            },
            conditions: {
              ...temporal,
              projectMode: manualMode,
              migrationStatus: deps.getState().projectMigrations?.[canonRoot]?.status ?? null,
              model: obs?.correlation.model ?? null,
              effort: obs?.correlation.effort ?? null,
              usageLimits: {
                providerStopped: providerPolicy?.shouldStop === true,
                quotaLatched: providerPolicy?.quotaLatched === true,
                scheduleStopped: providerPolicy?.scheduleStopped === true,
                rateLimited,
                activeStopReasons: (providerPolicy?.activeStopReasons ?? []).map(
                  (r) => `${r.kind}:${r.code}`,
                ),
              },
              workContext: {
                workspaceName: basename(canonRoot) || null,
                runId: null,
                activeTaskTitles: [],
                activeWorkersCount: null,
              },
            },
          });
        } catch {
          // Fail-soft
        }
      }

      selfMonitor.pruneRemovedProjects(activeMonitoredProjectIds);

      // Periodic pilot-metrics compaction & disk usage self-check (startup + every 10 min)
      if (
        pilotRecorder &&
        (lastLedgerMaintenanceAt === 0 || now - lastLedgerMaintenanceAt >= LEDGER_MAINTENANCE_INTERVAL_MS)
      ) {
        lastLedgerMaintenanceAt = now;
        try {
          const compacted = pilotRecorder.compactOversizedLedgers();
          if (compacted.length > 0) {
            const totalBefore = compacted.reduce((s, r) => s + r.beforeBytes, 0);
            const totalAfter = compacted.reduce((s, r) => s + r.afterBytes + r.archivedBytes, 0);
            deps.getAudit().record({
              eventKind: 'reconcile',
              targetRef: 'pilot-metrics',
              reasonCodes: ['pilot_ledger_compacted'],
              outcome: `Compacted ${compacted.length} oversized pilot ledger(s): ${(totalBefore / (1024 * 1024)).toFixed(1)} MiB -> ${(totalAfter / (1024 * 1024)).toFixed(1)} MiB`,
              dryRun: false,
            });
          }
          selfMonitor.evaluateLedgerDiskUsage(pilotRecorder.getTotalLedgerBytes(), now);
        } catch {
          // Fail-soft
        }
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
      semanticClassifier?: unknown;
    };
    const state = deps.getState();
    const current = getContextGuardConfig(state);
    const hasProjectId = typeof req.projectId === 'string' && req.projectId.trim().length > 0;
    const rawPid = hasProjectId ? (req.projectId as string).trim() : '';
    const pid = hasProjectId
      ? isAbsolute(rawPid)
        ? resolveCanonicalProjectKey({ projectRoot: rawPid }, deps.getAllowedWorkspaceRoots()) || rawPid
        : rawPid
      : '';

    let validatedSc: SemanticClassifierConfig | null | undefined = undefined;
    if (req.semanticClassifier === null) {
      validatedSc = null;
    } else if (req.semanticClassifier !== undefined) {
      const checkSc = validateSemanticClassifierConfigInput(req.semanticClassifier);
      if (!checkSc.ok) {
        deps.getAudit().record({
          eventKind: 'conflict_guard',
          targetRef: pid || 'contextGuard',
          reasonCodes: ['context_config_rejected', checkSc.reason],
          outcome: `Rejected semanticClassifier config: ${checkSc.reason}`,
          dryRun: state.config.dryRun,
        });
        await deps.persistState(now);
        throw new Error(`Invalid semanticClassifier config: ${checkSc.reason}`);
      }
      validatedSc = checkSc.config;
    }

    let nextGlobalSc = current.semanticClassifier;
    if (!hasProjectId && validatedSc !== undefined) {
      nextGlobalSc = validatedSc === null ? undefined : validatedSc;
    }

    let nextConfig: ContextGuardConfig = {
      defaultMode: isValidMode(req.defaultMode) ? req.defaultMode : current.defaultMode,
      softHandoffTokenBudget:
        typeof req.softHandoffTokenBudget === 'number' &&
        Number.isFinite(req.softHandoffTokenBudget) &&
        req.softHandoffTokenBudget >= 1_000
          ? Math.round(req.softHandoffTokenBudget)
          : current.softHandoffTokenBudget,
      projectOverrides: { ...current.projectOverrides },
      ...(nextGlobalSc !== undefined ? { semanticClassifier: nextGlobalSc } : {}),
      ...(current.switchRules !== undefined ? { switchRules: current.switchRules } : {}),
    };

    if (hasProjectId) {
      const prev =
        current.projectOverrides[pid] ??
        (pid !== rawPid ? current.projectOverrides[rawPid] : undefined);
      let nextProjectSc = prev?.semanticClassifier;
      if (validatedSc !== undefined) {
        nextProjectSc = validatedSc === null ? undefined : validatedSc;
      }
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
        ...(nextProjectSc !== undefined ? { semanticClassifier: nextProjectSc } : {}),
        ...(prev?.switchRules !== undefined ? { switchRules: prev.switchRules } : {}),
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
      targetRef: pid || 'contextGuard',
      reasonCodes: ['context_config_updated'],
      outcome: `Updated contextGuard config (defaultMode=${nextConfig.defaultMode}, budget=${nextConfig.softHandoffTokenBudget}${validatedSc !== undefined ? `, semanticAi=${validatedSc === null ? 'cleared' : validatedSc.enabled}` : ''})`,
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
    const override = resolveProjectOverrideForRoot(cgCfg, check.realPath);
    const inventory = await scanProjectInventory(check.realPath, {
      ...(override?.excludedPaths ? { ignorePatterns: override.excludedPaths } : {}),
      now: () => now,
    });
    const semanticClassifier = createMigrationSemanticClassifier(check.realPath, override);
    const plan = await buildMigrationDryRunPlan(inventory, {
      ...(semanticClassifier ? { semanticClassifier } : {}),
      now: () => now,
    });
    cachedPlans.set(check.realPath, plan);
    cachedMigrationStats.set(check.realPath, {
      estimatedTokenSavings: plan.estimatedTokenSavings,
      conflictsCount: plan.conflictsOrAmbiguous.length,
    });
    docOrgAiCallsByRoot.set(check.realPath, plan.aiCallsMade);

    const handoffAction = plan.actions.find((a) => a.kind === 'generate_handoff');
    const prev = state.projectMigrations?.[check.realPath];
    updateMigrationRecord(check.realPath, {
      projectRoot: check.realPath,
      lastDryRunAt: now,
      lastAppliedAt: prev?.lastAppliedAt ?? null,
      backupManifestPath: prev?.backupManifestPath ?? null,
      lastHandoffHash: prev?.lastHandoffHash ?? null,
      managedHandoffPath: handoffAction?.targetPath ?? prev?.managedHandoffPath ?? null,
      estimatedTokenSavings: plan.estimatedTokenSavings,
      conflictsCount: plan.conflictsOrAmbiguous.length,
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
      managedHandoffPath: result.ok
        ? (handoffAction?.targetPath ?? prev?.managedHandoffPath ?? null)
        : (prev?.managedHandoffPath ?? null),
      estimatedTokenSavings: plan.estimatedTokenSavings,
      conflictsCount: plan.conflictsOrAmbiguous.length,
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

  const requestRotationInternal = async (req: {
    readonly projectId?: unknown;
    readonly runId?: unknown;
    readonly reason?: unknown;
    readonly handoffPath?: unknown;
    readonly handoffHash?: unknown;
    readonly switchTriggerKind?: SwitchTriggerKind;
    readonly switchRuleId?: string | null;
    readonly requestedTarget?: RequestedSwitchTarget | null;
  }): Promise<ReturnType<ContextGuardRuntime['handleRequestRotation']>> => {
    const now = nowFn();
    const rawProjectId = typeof req.projectId === 'string' ? req.projectId.trim() : '';
    const runId = typeof req.runId === 'string' ? req.runId.trim() : '';
    if (!rawProjectId || !runId) {
      throw new Error('projectId and runId are required');
    }
    const canonicalProjectId = isAbsolute(rawProjectId)
      ? resolveCanonicalProjectKey({ projectRoot: rawProjectId }, deps.getAllowedWorkspaceRoots()) || rawProjectId
      : rawProjectId;

    const binding =
      deps.rotationEngine.getCoordinatorBinding(rawProjectId, runId) ??
      deps.rotationEngine.getCoordinatorBinding(canonicalProjectId, runId);
    const projectId = binding?.projectId ?? canonicalProjectId;
    const worktreeId = binding?.worktreeId ?? '';
    const surface = binding?.surface ?? 'chat';
    const isNativeChat = surface === 'chat';
    const baseGate = buildSafetyGateForProject('rotation', projectId, runId, true);
    const isCrossProviderSwitch = Boolean(
      req.requestedTarget &&
        binding &&
        normalizeSwitchProviderId(req.requestedTarget.provider) !==
          normalizeSwitchProviderId(binding.provider),
    );
    const targetCheck =
      isCrossProviderSwitch && req.requestedTarget
        ? isTargetProviderBlockedForSwitch(req.requestedTarget.provider, binding, req.requestedTarget)
        : { blocked: false };
    const safetyGate: SharedSafetyGateInput = isCrossProviderSwitch
      ? {
          ...baseGate,
          isCrossProviderSwitch: true,
          targetProviderBlocked: targetCheck.blocked,
          ...(targetCheck.detail ? { detail: targetCheck.detail } : {}),
        }
      : baseGate;
    const rotationId = `rot_${now}_${sha256Hex(`${projectId}:${runId}:${now}`).slice(0, 8)}`;
    const reasonCode = sanitizeRotationReason(req.reason, 'manual_request');
    const rejectRotation = async (reason: string, outcome: string): Promise<ReturnType<ContextGuardRuntime['handleRequestRotation']>> => {
      if (req.switchTriggerKind !== undefined || req.requestedTarget != null) {
        const target = req.requestedTarget ?? null;
        deps.rotationEngine.recordSwitchHistory({
          at: now,
          projectId,
          fromRunId: runId,
          toRunId: null,
          triggerKind: req.switchTriggerKind ?? 'manual',
          ruleId: req.switchRuleId ?? null,
          fromTarget: {
            harness: binding?.harness ?? '',
            provider: binding?.provider ?? '',
            model: binding?.model ?? null,
            effort: binding?.effort ?? null,
            accountFingerprint: binding?.accountFingerprint ?? '',
          },
          toTarget: {
            harness: target?.harness ?? binding?.harness ?? '',
            provider: target?.provider ?? binding?.provider ?? '',
            model: target?.model ?? null,
            effort: target?.effort ?? null,
            accountFingerprint: target?.accountFingerprint ?? '',
          },
          outcome: 'blocked',
          reason,
        });
        syncEngineToState();
      }
      deps.getAudit().record({
        eventKind: 'conflict_guard',
        targetRef: `${projectId}:${runId}`,
        reasonCodes: ['context_rotation_blocked', reason, reasonCode],
        outcome,
        dryRun: deps.getState().config.dryRun,
      });
      await deps.persistState(now);
      return { dashboard: deps.buildDashboard(now), rotation: null, ok: false, reason };
    };

    // A retired coordinator (its Run and session are permanently fenced) can never be rotated again.
    const retiredReason =
      deps.rotationEngine.isRunRetired(runId) || binding?.status === 'retired'
        ? (`retired_run_fenced:${runId}` as string)
        : null;
    if (retiredReason !== null) {
      return rejectRotation(retiredReason, 'Rotation blocked: retired coordinator Run cannot be rotated again');
    }
    // A Run still fenced by an earlier rotation (held rollback / uncertain launch) can neither: a new
    // successor would land in a permanently fenced workspace next to a possibly-live one. A Run with
    // a live rotation falls through so the engine reports `rotation_already_in_progress`.
    const hasLiveRotation = deps.rotationEngine
      .listRotations()
      .some((r) => r.oldRunId === runId && r.phase !== 'committed' && r.phase !== 'rolled_back');
    const priorFence = hasLiveRotation
      ? null
      : deps.rotationEngine.checkDispatchFence({
          runId,
          sessionId: binding?.coordinatorSessionId ?? null,
          terminalId: binding?.coordinatorHandle ?? undefined,
        });
    if (priorFence?.fenced) {
      return rejectRotation(
        priorFence.reason,
        `Rotation blocked: coordinator Run is still fenced (${priorFence.reason})`,
      );
    }

    const rawHandoffPath = typeof req.handoffPath === 'string' ? req.handoffPath.trim() : '';
    const rawHandoffHash = typeof req.handoffHash === 'string' ? req.handoffHash.trim() : '';
    const res = deps.rotationEngine.requestRotation({
      rotationId,
      projectId,
      worktreeId,
      role: 'coordinator',
      oldRunId: runId,
      oldSessionId: binding?.coordinatorSessionId ?? null,
      oldHandle: binding?.coordinatorHandle ?? null,
      fromGeneration: binding?.generation ?? 1,
      // Deterministic launch idempotency key: one rotation can never launch twice.
      launchOperationId: buildRotationLaunchOperationId(rotationId),
      fenceRequestId: `fence_${rotationId}`,
      safetyGate,
      // Journaled on the rotation so a later tick prepares the candidate with the same handoff.
      ...(rawHandoffPath && isSafeHandoffPathForPrompt(rawHandoffPath) ? { requestedHandoffPath: rawHandoffPath } : {}),
      ...(rawHandoffHash ? { requestedHandoffHash: rawHandoffHash } : {}),
      ...(req.switchTriggerKind !== undefined ? { switchTriggerKind: req.switchTriggerKind } : {}),
      ...(req.switchRuleId !== undefined ? { switchRuleId: req.switchRuleId } : {}),
      ...(req.requestedTarget !== undefined ? { requestedTarget: req.requestedTarget } : {}),
      now,
    });

    // Advance through drain / prepare / fence checks:
    // - Option B (cooperative hooks wired + project opt-in): retires the old coordinator with a
    //   verified `--now` stop and launches the successor automatically.
    // - Otherwise (legacy Option A flow): fails closed at `native_chat_hard_fence_unavailable`
    //   so an operator must confirm the old fence exactly once.
    const advanceFromEntry =
      res.ok &&
      res.record !== null &&
      isNativeChat &&
      ((!!deps.listWorkersStrict && !!deps.listSessionsStrict) || isCooperativeEligible(res.record));
    const advanced = advanceFromEntry
      ? await advanceRotationLifecycle(res.record.rotationId, { entry: true })
      : null;
    const outcome = advanced ?? res;
    const latest = deps.rotationEngine.getRotation(rotationId) ?? res.record;

    // Waiting on a verified cooperative stop / drain is an accepted, still-running request.
    const cooperativeWaiting =
      latest !== null &&
      isCooperativeEligible(latest) &&
      (outcome.reason === 'retirement_stop_sent_awaiting_verification' || outcome.reason === 'drain_waiting');
    const ok = outcome.ok || cooperativeWaiting;
    if (!ok && latest && !res.ok && (req.switchTriggerKind !== undefined || req.requestedTarget != null)) {
      recordSwitchOutcome(latest, 'blocked', outcome.reason);
    }
    syncEngineToState();
    deps.getAudit().record({
      eventKind: ok ? 'reconcile' : 'conflict_guard',
      targetRef: `${projectId}:${runId}`,
      reasonCodes: [ok ? 'context_rotation_requested' : 'context_rotation_blocked', outcome.reason, reasonCode],
      outcome: `Rotation ${ok ? 'requested' : 'blocked'}: ${outcome.reason} (${reasonCode})`,
      dryRun: deps.getState().config.dryRun,
    });
    await deps.persistState(now);
    return {
      dashboard: deps.buildDashboard(now),
      rotation: latest,
      ok,
      reason: outcome.reason,
    };
  };

  const handleRequestRotation: ContextGuardRuntime['handleRequestRotation'] = async (input) => {
    const raw = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
    return requestRotationInternal({
      ...(raw['projectId'] !== undefined ? { projectId: raw['projectId'] } : {}),
      ...(raw['runId'] !== undefined ? { runId: raw['runId'] } : {}),
      ...(raw['reason'] !== undefined ? { reason: raw['reason'] } : {}),
      ...(raw['handoffPath'] !== undefined ? { handoffPath: raw['handoffPath'] } : {}),
      ...(raw['handoffHash'] !== undefined ? { handoffHash: raw['handoffHash'] } : {}),
    });
  };

  const handleSaveSwitchRule: ContextGuardRuntime['handleSaveSwitchRule'] = async (input) => {
    const now = nowFn();
    const raw = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
    const normalizedInput: Record<string, unknown> = { ...raw };
    if (normalizedInput['scope'] === 'project' && typeof normalizedInput['projectKey'] === 'string') {
      const pk = normalizedInput['projectKey'].trim();
      normalizedInput['projectKey'] = isAbsolute(pk)
        ? resolveCanonicalProjectKey({ projectRoot: pk }, deps.getAllowedWorkspaceRoots()) || pk
        : pk;
    }
    const rule = validateCoordinatorSwitchRule(normalizedInput);
    if (!rule) {
      return {
        dashboard: deps.buildDashboard(now),
        ok: false,
        rule: null,
        reason: 'invalid_switch_rule',
      };
    }

    const availableModels = deps.getAvailableModels?.() ?? {};
    const claudeRoutedToZai = deps.isClaudeRoutedToZai?.() ?? false;
    for (const candidate of rule.candidates) {
      const check = validateSwitchTargetProfile(candidate, availableModels, claudeRoutedToZai);
      if (!check.ok) {
        return {
          dashboard: deps.buildDashboard(now),
          ok: false,
          rule: null,
          reason: check.reason ?? 'invalid_switch_candidate',
        };
      }
    }

    const state = deps.getState();
    const current = getContextGuardConfig(state);
    let nextConfig: ContextGuardConfig;
    if (rule.scope === 'global') {
      const existing = current.switchRules ?? [];
      const nextRules = [...existing.filter((r) => r.id !== rule.id), rule];
      if (nextRules.length > MAX_GLOBAL_SWITCH_RULES) {
        return {
          dashboard: deps.buildDashboard(now),
          ok: false,
          rule: null,
          reason: 'max_switch_rules_exceeded',
        };
      }
      nextConfig = {
        ...current,
        switchRules: nextRules,
      };
    } else {
      const pk = rule.projectKey!;
      const prev = current.projectOverrides[pk];
      const existingProjRules = prev?.switchRules ?? [];
      const nextProjRules = [...existingProjRules.filter((r) => r.id !== rule.id), rule];
      if (nextProjRules.length > MAX_PROJECT_SWITCH_RULES) {
        return {
          dashboard: deps.buildDashboard(now),
          ok: false,
          rule: null,
          reason: 'max_switch_rules_exceeded',
        };
      }
      const nextOverride: ProjectContextGuardOverride = {
        mode: prev?.mode ?? current.defaultMode,
        approvedMigration: prev?.approvedMigration ?? false,
        allowAutoRotation: prev?.allowAutoRotation ?? false,
        ...(prev?.excludedPaths !== undefined ? { excludedPaths: prev.excludedPaths } : {}),
        ...(prev?.semanticClassifier !== undefined
          ? { semanticClassifier: prev.semanticClassifier }
          : {}),
        switchRules: nextProjRules,
      };
      nextConfig = {
        ...current,
        projectOverrides: {
          ...current.projectOverrides,
          [pk]: nextOverride,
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
      eventKind: 'system',
      targetRef: rule.scope === 'project' ? rule.projectKey! : 'contextGuard',
      reasonCodes: ['switch_rule_saved', rule.scope, rule.triggerKind],
      outcome: `Saved coordinator switch rule ${rule.id} (scope=${rule.scope}, enabled=${String(rule.enabled)})`,
      dryRun: state.config.dryRun,
    });
    await deps.persistState(now);
    return {
      dashboard: deps.buildDashboard(now),
      ok: true,
      rule,
      reason: 'saved',
    };
  };

  const handleDeleteSwitchRule: ContextGuardRuntime['handleDeleteSwitchRule'] = async (input) => {
    const now = nowFn();
    const req = (input && typeof input === 'object' ? input : {}) as {
      ruleId?: unknown;
      scope?: unknown;
      projectKey?: unknown;
    };
    const ruleId = typeof req.ruleId === 'string' ? req.ruleId.trim() : '';
    if (!ruleId) {
      return { dashboard: deps.buildDashboard(now), ok: false };
    }

    const state = deps.getState();
    const current = getContextGuardConfig(state);
    const scope = req.scope === 'global' || req.scope === 'project' ? req.scope : null;
    const rawPk = typeof req.projectKey === 'string' ? req.projectKey.trim() : '';
    const pk = rawPk
      ? isAbsolute(rawPk)
        ? resolveCanonicalProjectKey({ projectRoot: rawPk }, deps.getAllowedWorkspaceRoots()) || rawPk
        : rawPk
      : '';

    let changed = false;
    let nextGlobalRules = current.switchRules;
    const nextOverrides: Record<string, ProjectContextGuardOverride> = { ...current.projectOverrides };

    if (scope === 'global' || scope === null) {
      if (current.switchRules && current.switchRules.some((r) => r.id === ruleId)) {
        nextGlobalRules = current.switchRules.filter((r) => r.id !== ruleId);
        changed = true;
      }
    }

    if (scope === 'project' || scope === null) {
      const targetKeys = pk ? [pk] : Object.keys(nextOverrides);
      for (const key of targetKeys) {
        const ov = nextOverrides[key];
        if (!ov?.switchRules || !ov.switchRules.some((r) => r.id === ruleId)) continue;
        nextOverrides[key] = {
          ...ov,
          switchRules: ov.switchRules.filter((r) => r.id !== ruleId),
        };
        changed = true;
      }
    }

    if (changed) {
      deps.setState({
        ...state,
        config: {
          ...state.config,
          contextGuard: {
            ...current,
            projectOverrides: nextOverrides,
            ...(nextGlobalRules !== undefined ? { switchRules: nextGlobalRules } : {}),
          },
        },
      });
      deps.getAudit().record({
        eventKind: 'system',
        targetRef: pk || 'contextGuard',
        reasonCodes: ['switch_rule_deleted'],
        outcome: `Deleted coordinator switch rule ${ruleId}`,
        dryRun: state.config.dryRun,
      });
      await deps.persistState(now);
    }

    return { dashboard: deps.buildDashboard(now), ok: changed };
  };

  const handleRequestSwitch: ContextGuardRuntime['handleRequestSwitch'] = async (input) => {
    const now = nowFn();
    const req = (input && typeof input === 'object' ? input : {}) as {
      projectId?: unknown;
      runId?: unknown;
      target?: unknown;
    };
    const rawProjectId = typeof req.projectId === 'string' ? req.projectId.trim() : '';
    const runId = typeof req.runId === 'string' ? req.runId.trim() : '';
    if (!rawProjectId || !runId || !req.target || typeof req.target !== 'object') {
      return {
        dashboard: deps.buildDashboard(now),
        rotation: null,
        ok: false,
        reason: 'projectId_runId_and_target_required',
      };
    }

    const canonicalProjectId = isAbsolute(rawProjectId)
      ? resolveCanonicalProjectKey({ projectRoot: rawProjectId }, deps.getAllowedWorkspaceRoots()) || rawProjectId
      : rawProjectId;
    const binding =
      deps.rotationEngine.getCoordinatorBinding(rawProjectId, runId) ??
      deps.rotationEngine.getCoordinatorBinding(canonicalProjectId, runId);
    if (!binding) {
      return {
        dashboard: deps.buildDashboard(now),
        rotation: null,
        ok: false,
        reason: 'coordinator_binding_not_found',
      };
    }

    const tRaw = req.target as Record<string, unknown>;
    const candidate: SwitchTargetProfile = {
      harness: typeof tRaw['harness'] === 'string' ? tRaw['harness'].trim() : '',
      provider: typeof tRaw['provider'] === 'string' ? tRaw['provider'].trim() : '',
      accountFingerprint:
        typeof tRaw['accountFingerprint'] === 'string' && tRaw['accountFingerprint'].trim()
          ? tRaw['accountFingerprint'].trim()
          : null,
      model: typeof tRaw['model'] === 'string' ? tRaw['model'].trim() : '',
      effort:
        typeof tRaw['effort'] === 'string' && tRaw['effort'].trim()
          ? tRaw['effort'].trim()
          : null,
      minAvailableHeadroomPercent:
        typeof tRaw['minAvailableHeadroomPercent'] === 'number' &&
        Number.isFinite(tRaw['minAvailableHeadroomPercent'])
          ? tRaw['minAvailableHeadroomPercent']
          : 0,
      allowPayAsYouGo: tRaw['allowPayAsYouGo'] === true,
    };

    const availableModels = deps.getAvailableModels?.() ?? {};
    const claudeRoutedToZai = deps.isClaudeRoutedToZai?.() ?? false;
    const rejectSwitch = async (reason: string) => {
      deps.rotationEngine.recordSwitchHistory({
        at: now,
        projectId: binding.projectId,
        fromRunId: binding.runId,
        toRunId: null,
        triggerKind: 'manual',
        ruleId: null,
        fromTarget: {
          harness: binding.harness,
          provider: binding.provider,
          model: binding.model,
          effort: binding.effort,
          accountFingerprint: binding.accountFingerprint ?? '',
        },
        toTarget: {
          harness: candidate.harness,
          provider: candidate.provider,
          model: candidate.model || null,
          effort: candidate.effort,
          accountFingerprint: candidate.accountFingerprint ?? '',
        },
        outcome: 'blocked',
        reason,
      });
      syncEngineToState();
      deps.getAudit().record({
        eventKind: 'conflict_guard',
        targetRef: `${binding.projectId}:${binding.runId}`,
        reasonCodes: ['manual_switch_rejected', reason],
        outcome: `Manual coordinator switch rejected: ${reason}`,
        dryRun: deps.getState().config.dryRun,
      });
      await deps.persistState(now);
      return {
        dashboard: deps.buildDashboard(now),
        rotation: null,
        ok: false,
        reason,
      };
    };

    const targetModels =
      availableModels[candidate.harness] ?? (await getModelsForHarness(candidate.harness));
    const modelsForValidation: Readonly<Record<string, readonly AgentModelDescriptor[]>> =
      availableModels[candidate.harness] && availableModels[candidate.harness]!.length > 0
        ? availableModels
        : {
            ...availableModels,
            ...(targetModels ? { [candidate.harness]: targetModels } : {}),
          };

    const profileCheck = validateSwitchTargetProfile(
      candidate,
      modelsForValidation,
      claudeRoutedToZai,
    );
    if (!profileCheck.ok) {
      return rejectSwitch(profileCheck.reason ?? 'invalid_switch_target');
    }

    const usageWithFreshness = deps.getUsageWithFreshness?.();
    let resolvedAccount = candidate.accountFingerprint ?? 'default';
    if (usageWithFreshness) {
      const policies = buildProviderPoliciesLookup(binding, [], null, usageWithFreshness);
      const targetPol = deps.getProviderPolicy?.(candidate.provider);
      if (targetPol) {
        policies[candidate.provider] = {
          shouldStop: targetPol.shouldStop,
          reason: targetPol.activeStopReasons[0]
            ? `${targetPol.activeStopReasons[0].kind}:${targetPol.activeStopReasons[0].code}`
            : null,
        };
        policies[normalizeSwitchProviderId(candidate.provider)] = policies[candidate.provider]!;
      }
      const eligibility = isTargetEligibleForSwitch({
        current: {
          harness: binding.harness,
          provider: binding.provider,
          accountFingerprint: binding.accountFingerprint,
          model: binding.model,
          effort: binding.effort,
        },
        candidate,
        usageWithFreshness,
        providerPolicies: policies,
        availableModelsByHarness: modelsForValidation,
        claudeRoutedToZai,
      });
      if (!eligibility.eligible) {
        return rejectSwitch(eligibility.reason);
      }
      if (eligibility.resolvedAccountFingerprint) {
        resolvedAccount = candidate.accountFingerprint ?? eligibility.resolvedAccountFingerprint;
      }
    } else {
      const targetPol = deps.getProviderPolicy?.(candidate.provider);
      if (targetPol?.shouldStop) {
        return rejectSwitch('target_policy_stopped');
      }
    }

    const effortSupport = resolveEffortSupportFromModels(targetModels, candidate.model);
    const requestedTarget: RequestedSwitchTarget = {
      harness: candidate.harness,
      provider: candidate.provider,
      accountFingerprint: resolvedAccount,
      model: candidate.model,
      effort: effortSupport === 'unsupported_fixed' ? null : candidate.effort,
      effortSupport,
      minAvailableHeadroomPercent: candidate.minAvailableHeadroomPercent,
      allowPayAsYouGo: candidate.allowPayAsYouGo,
    };

    return requestRotationInternal({
      projectId: binding.projectId,
      runId: binding.runId,
      reason: 'manual_request',
      switchTriggerKind: 'manual',
      switchRuleId: null,
      requestedTarget,
    });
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
    // Confirmed exactly once → continue the lifecycle (successor launch when launch wiring exists).
    if (res.ok && res.record) {
      await advanceRotationLifecycle(res.record.rotationId);
    }
    const latest = deps.rotationEngine.getRotation(rotationId) ?? res.record;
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
      rotation: latest,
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

  const handleHideProject: ContextGuardRuntime['handleHideProject'] = async (input) => {
    const now = nowFn();
    const req = (input && typeof input === 'object' ? input : {}) as { projectId?: unknown };
    const rawId = typeof req.projectId === 'string' ? req.projectId.trim() : '';
    if (!rawId) {
      throw new Error('projectId is required');
    }
    const stripped = (extractWorkspacePathFromWorktreeId(rawId) ?? rawId).replace(/\/+$/, '');
    let canonical = stripped;
    try {
      if (isAbsolute(stripped)) canonical = realpathSync(stripped).replace(/\/+$/, '');
    } catch {
      // Path may already be deleted from disk — keep normalized raw path
    }
    const targetPaths = new Set<string>([rawId, stripped, canonical].filter(Boolean));

    const state = deps.getState();
    const current = getContextGuardConfig(state);
    const nextHidden = Array.from(
      new Set([...(current.hiddenProjects ?? []), canonical]),
    ).slice(-200);
    const nextManual = (current.manualProjects ?? []).filter(
      (p) => !targetPaths.has(p.trim().replace(/\/+$/, '')),
    );
    const nextCg: ContextGuardConfig = {
      ...current,
      hiddenProjects: nextHidden,
      manualProjects: nextManual,
    };

    // Prune stale non-active bindings for this project (never deletes retiredRunIds/retiredSessionIds or backup files)
    deps.rotationEngine.removeCoordinatorBindingsForWorkspace(targetPaths);
    for (const key of Array.from(advisoryRecommendations.keys())) {
      if (key.startsWith(`${canonical}::`) || key.startsWith(`${stripped}::`)) {
        advisoryRecommendations.delete(key);
        lastAdvisoryActionByKey.delete(key);
      }
    }

    const exported = deps.rotationEngine.exportState();
    deps.setState({
      ...state,
      config: {
        ...state.config,
        contextGuard: nextCg,
      },
      coordinatorGenerations: exported.coordinatorGenerations,
      activeRotations: exported.activeRotations,
      retiredRunIds: [...(exported.retiredRunIds ?? [])],
      retiredSessionIds: [...(exported.retiredSessionIds ?? [])],
    });
    deps.getAudit().record({
      eventKind: 'reconcile',
      targetRef: basename(canonical) || canonical,
      reasonCodes: ['context_project_hidden'],
      outcome: `Removed project from Context list: ${basename(canonical) || canonical}`,
      dryRun: state.config.dryRun,
    });
    await deps.persistState(now);
    return deps.buildDashboard(now);
  };

  const handleAddProject: ContextGuardRuntime['handleAddProject'] = async (input) => {
    const now = nowFn();
    const req = (input && typeof input === 'object' ? input : {}) as { projectRoot?: unknown };
    const rawRoot = typeof req.projectRoot === 'string' ? req.projectRoot.trim() : '';
    if (!rawRoot) {
      throw new Error('projectRoot is required');
    }
    const stripped = (extractWorkspacePathFromWorktreeId(rawRoot) ?? rawRoot).replace(/\/+$/, '');
    if (!isAbsolute(stripped)) {
      throw new Error('Project path must be an absolute local directory path');
    }
    let realPath: string;
    try {
      const ls = lstatSync(stripped);
      if (ls.isSymbolicLink()) {
        throw new Error('Symlink project paths are not allowed');
      }
      if (!ls.isDirectory()) {
        throw new Error('Project path is not a directory');
      }
      realPath = realpathSync(stripped).replace(/\/+$/, '');
    } catch (err) {
      throw new Error(
        `Invalid project directory: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const baseName = basename(realPath);
    if (!baseName || isSecretFilename(baseName)) {
      throw new Error('Refusing secret or invalid directory');
    }

    const matchSet = new Set<string>([rawRoot, stripped, realPath]);
    const state = deps.getState();
    const current = getContextGuardConfig(state);
    const nextHidden = (current.hiddenProjects ?? []).filter(
      (p) => !matchSet.has(p.trim().replace(/\/+$/, '')),
    );
    const nextManual = Array.from(
      new Set([...(current.manualProjects ?? []), realPath]),
    ).slice(-200);
    const nextCg: ContextGuardConfig = {
      ...current,
      hiddenProjects: nextHidden,
      manualProjects: nextManual,
    };
    deps.setState({
      ...state,
      config: {
        ...state.config,
        contextGuard: nextCg,
      },
    });
    deps.getAudit().record({
      eventKind: 'reconcile',
      targetRef: baseName,
      reasonCodes: ['context_project_added'],
      outcome: `Added project to Context list: ${baseName}`,
      dryRun: state.config.dryRun,
    });
    await deps.persistState(now);
    return deps.buildDashboard(now);
  };

  const handleDismissHealthAlert: ContextGuardRuntime['handleDismissHealthAlert'] = async (
    input,
  ) => {
    const now = nowFn();
    const alertId =
      typeof input === 'string'
        ? input.trim()
        : input && typeof input === 'object' && typeof (input as { alertId?: unknown }).alertId === 'string'
          ? (input as { alertId: string }).alertId.trim()
          : '';
    if (alertId && selfMonitor.dismissAlert(alertId)) {
      deps.getAudit().record({
        eventKind: 'reconcile',
        targetRef: alertId,
        reasonCodes: ['context_health_alert_dismissed'],
        outcome: `Dismissed self-monitor alert: ${alertId}`,
        dryRun: deps.getState().config.dryRun,
      });
      await deps.persistState(now);
    }
    return deps.buildDashboard(now);
  };

  return {
    collectObservations,
    getObservations: () => latestObservations,
    buildSummary,
    reconcileProjectHandoffs,
    reconcileRotations,
    handleSetConfig,
    handleHideProject,
    handleAddProject,
    handleDismissHealthAlert,
    handleRunMigrationDryRun,
    handleApplyMigration,
    handleRollbackMigration,
    handleRequestRotation,
    handleConfirmOldFence,
    handleCancelRotation,
    handleSaveSwitchRule,
    handleDeleteSwitchRule,
    handleRequestSwitch,
  };
}

export default async function activate(orca: MinimalOrcaWorkerApi): Promise<void> {
  const store = new PersistentGuardStore(orca.storage);
  const transactions = new ControlTransactionRegistry();
  const orcaUsage = new OrcaCliUsageAdapter();
  const agyUsage = new AntigravityStandaloneAdapter();
  const orchBridge = new OrcaOrchestrationCliBridge();
  const rateLimitRecovery = new TransientRateLimitRecoveryTracker();
  const rateLimitedProviders = new Set<string>();
  const rotationEngine = new GenerationRotationEngine();

  const loadedStore = await store.loadWithStatus();
  let state: PersistedGuardState = loadedStore.state;
  rotationEngine.hydrateState({
    coordinatorGenerations: state.coordinatorGenerations ?? {},
    activeRotations: state.activeRotations ?? {},
    retiredRunIds: state.retiredRunIds ?? [],
    retiredSessionIds: state.retiredSessionIds ?? [],
    switchOrigins: state.switchOrigins ?? {},
    switchHistory: state.switchHistory ?? [],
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
  const coordinatorSessionByRun = new Map<string, string>();
  /**
   * Why a coordinator wake for `runId` must be refused by a rotation / retirement fence, or null.
   * Besides the Run itself, the Run's known coordinator session is checked: an old chat tab that
   * is retired or fenced stays inert even when it is still open.
   */
  const blockedCoordinatorWakeReason = (runId: string, worktreeId: string | null): string | null => {
    const fence = rotationEngine.checkDispatchFence({ runId, workspaceId: worktreeId });
    if (fence?.fenced) return fence.reason;
    const coordinatorSession = coordinatorSessionByRun.get(runId) ?? null;
    if (coordinatorSession && collectFencedOrRetiredSessionIds(rotationEngine).has(coordinatorSession)) {
      return `fenced_coordinator_session:${coordinatorSession}`;
    }
    return null;
  };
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
      const blockedReason = blockedCoordinatorWakeReason(runId, worktreeId ?? null);
      if (blockedReason !== null) {
        audit.record({
          eventKind: 'conflict_guard',
          targetRef: runId,
          reasonCodes: ['rotation_fence_blocked_wake', blockedReason],
          outcome: `Blocked coordinator wake on fenced run ${runId}: ${blockedReason}`,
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
      // A retired or rotation-fenced Run never gets a fresh auto-resume caller.
      if (rotationEngine.isRunRetired(runId) || rotationEngine.checkDispatchFence({ runId })?.fenced) {
        return null;
      }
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
  const runObjectiveCache = new Map<string, string>();
  const availableModelsCache: Record<string, readonly AgentModelDescriptor[]> = {};
  const sessionShowCache = new Map<string, { fetchedAt: number; info: AgentSessionShowInfo }>();
  let lastModelDiscoveryAt = 0;
  let claudeRoutedToZai = false;

  // Remote Control Mode state (for client machines such as MacBook Pro paired to Mac mini)
  const remoteProxy =
    orca._remoteProxyClient ?? new OrcaRemoteProxyClient({ orcaBin: DEFAULT_ORCA_BIN });
  let latestRemoteEnvironments: readonly DiscoveredRemoteEnvironment[] = [];
  let lastRemoteEnvDiscoverAt = 0;
  let latestRemoteDashboard: DashboardSnapshot | null = null;
  let lastRemoteSyncAt: number | null = null;
  let remoteConnected = false;
  let remotePluginKeyResolved: string | null = null;
  let remotePluginStatus: string | null = null;
  let remoteLastError: string | null = null;
  let lastSeenSettingsOperatingMode: string | undefined;
  let lastSeenSettingsRemoteEnv: string | undefined;

  function getRemoteControlConfig(): Required<RemoteControlConfig> {
    const raw = state.config.remoteControl;
    const envCheck = validateRemoteEnvironmentSelector(raw?.environment);
    const keyCheck = validateRemotePluginKey(raw?.remotePluginKey);
    return {
      mode: raw?.mode === 'remote' ? 'remote' : 'local',
      environment: envCheck.ok ? envCheck.selector : null,
      remotePluginKey: keyCheck.ok ? keyCheck.pluginKey : null,
      pollIntervalSeconds: clampRemotePollIntervalSeconds(
        raw?.pollIntervalSeconds ?? DEFAULT_REMOTE_POLL_INTERVAL_SECONDS,
      ),
    };
  }

  function isRemoteControlMode(): boolean {
    return getRemoteControlConfig().mode === 'remote';
  }

  function resolveRemoteDisplayName(envSelector: string | null): string | null {
    if (!envSelector) return null;
    const lower = envSelector.trim().toLowerCase();
    const matched = latestRemoteEnvironments.find(
      (e) =>
        e.selector.toLowerCase() === lower ||
        e.id.toLowerCase() === lower ||
        e.name.toLowerCase() === lower,
    );
    return matched?.name ?? envSelector;
  }

  function buildRemoteStatusView(): RemoteControlStatusView {
    const cfg = getRemoteControlConfig();
    return {
      mode: cfg.mode,
      environment: cfg.environment,
      remotePluginKey: cfg.remotePluginKey ?? remotePluginKeyResolved,
      pollIntervalSeconds: cfg.pollIntervalSeconds,
      connected: cfg.mode === 'remote' ? remoteConnected : false,
      remoteMachineName: resolveRemoteDisplayName(cfg.environment),
      remotePluginStatus: cfg.mode === 'remote' ? remotePluginStatus : null,
      lastSyncedAt: cfg.mode === 'remote' ? lastRemoteSyncAt : null,
      lastError: cfg.mode === 'remote' ? remoteLastError : null,
      availableEnvironments: latestRemoteEnvironments,
    };
  }

  function attachRemoteStatus(snapshot: DashboardSnapshot): DashboardSnapshot {
    return compactDashboardForPanel({
      ...snapshot,
      remoteControl: buildRemoteStatusView(),
    });
  }

  function buildRemoteFallbackDashboard(now: number): DashboardSnapshot {
    const remoteView = buildRemoteStatusView();
    if (latestRemoteDashboard) {
      return attachRemoteStatus(latestRemoteDashboard);
    }
    return compactDashboardForPanel({
      generatedAt: now,
      statusKind: remoteView.lastError ? 'error' : 'normal',
      health: {
        healthy: false,
        storageHealthy,
        startedAt: workerStartedAt,
        lastTickAt: lastRemoteSyncAt,
        lastUsageReadAt: null,
        lastResetCheckAt: null,
        lastResetCheckStatus: null,
        lastResetCheckSummary: null,
        nextResetCheckAt: null,
        nextResetCheckProvider: null,
        scheduledResetChecks: [],
      },
      config: state.config,
      legacyConflict: {
        active: false,
        legacyStopActive: false,
        legacyResumeActive: false,
        launchAgentLoaded: false,
        heartbeatAgeMs: null,
        pendingLegacyHolds: [],
        reason: 'remote_control_mode',
      },
      usage: [],
      latches: [],
      workers: [],
      coordinators: [],
      standaloneChats: [],
      overrides: [],
      manualPausedTargets: [],
      nextTransitionAt: null,
      supportMatrix: AGENT_CAPABILITY_MATRIX,
      auditEntries: [],
      lastError: null,
      remoteControl: remoteView,
    });
  }

  async function refreshRemoteEnvironments(force = false, now = Date.now()): Promise<void> {
    if (!force && now - lastRemoteEnvDiscoverAt < 5 * 60_000 && latestRemoteEnvironments.length > 0) {
      return;
    }
    try {
      const found = await remoteProxy.discoverEnvironments();
      latestRemoteEnvironments = found;
      lastRemoteEnvDiscoverAt = now;
    } catch {
      // Fail-soft: preserve previous list
    }
  }

  async function updateRemoteStatusBar(dash: DashboardSnapshot | null, now: number): Promise<void> {
    const remoteView = buildRemoteStatusView();
    const targetLabel = remoteView.remoteMachineName ?? remoteView.environment ?? 'Remote';
    const locale = resolveLocale(dash?.config.locale ?? state.config.locale, orca.locale);

    if (!remoteView.environment || !remoteView.connected || !dash) {
      const statusPayload = buildStatusBarPayload({
        locale,
        displayMode: state.config.statusBarMode,
        stateKind: remoteView.lastError ? 'error' : 'unsupported',
        dryRun: false,
        legacySkillActive: false,
        hasStaleCache: false,
        activeStopCodes: [],
        usageSummary: null,
        errorDetail:
          remoteView.lastError ??
          (locale === 'ja' ? '接続先のペアリング環境を選択してください' : 'Select a paired Orca host'),
        remoteTargetLabel: targetLabel,
      });
      await orca.host.call('statusBar.update', statusPayload).catch(() => {});
      return;
    }

    const allStopCodes = Array.from(new Set(dash.workers.flatMap((w) => w.stopReasons)));
    const remoteSnapshots = dash.usage.map((u) => u.snapshot);
    const earliestReset =
      remoteSnapshots
        .flatMap((s) => s.windows.map((w) => w.resetsAt))
        .filter((t): t is number => t !== null && t > now)
        .sort((a, b) => a - b)[0] ?? null;
    const stoppedWorkerCount = dash.workers.filter((w) => w.stopConfirmed).length;

    const statusPayload = buildStatusBarPayload({
      locale,
      displayMode: dash.config.statusBarMode ?? state.config.statusBarMode,
      stateKind: dash.statusKind,
      dryRun: dash.config.dryRun,
      legacySkillActive: dash.legacyConflict.active,
      hasStaleCache: dash.usage.some(
        (u) => u.snapshot.status === 'ok' && u.freshness.state === 'stale',
      ),
      activeStopCodes: allStopCodes,
      stoppedWorkerCount,
      usageSummary: summarizeSnapshots(remoteSnapshots),
      nextResetLabel: formatShortTime(earliestReset, 'Asia/Tokyo'),
      nextTransitionLabel: formatShortTime(dash.nextTransitionAt, 'Asia/Tokyo'),
      errorDetail: dash.lastError,
      remoteTargetLabel: targetLabel,
    });
    await orca.host.call('statusBar.update', statusPayload).catch(() => {});
  }

  function isDashboardSnapshotPayload(val: unknown): val is DashboardSnapshot {
    return (
      typeof val === 'object' &&
      val !== null &&
      typeof (val as Record<string, unknown>)['generatedAt'] === 'number' &&
      typeof (val as Record<string, unknown>)['statusKind'] === 'string' &&
      Array.isArray((val as Record<string, unknown>)['usage'])
    );
  }

  async function forwardRemoteRpc(
    method: string,
    input: unknown,
    now = Date.now(),
  ): Promise<{ readonly ok: true; readonly data: unknown } | { readonly ok: false; readonly error: string }> {
    const cfg = getRemoteControlConfig();
    if (!cfg.environment) {
      remoteConnected = false;
      remoteLastError = 'Remote paired environment is not configured.';
      return { ok: false, error: remoteLastError };
    }

    const res = await remoteProxy.request<unknown>({
      environment: cfg.environment,
      preferredPluginKey: cfg.remotePluginKey,
      method,
      ...(input !== undefined ? { input } : {}),
      timeoutMs: method === 'guard.forceRestartAndResume' || method.startsWith('context.run') ? 45_000 : 25_000,
    });

    if (!res.ok) {
      remoteConnected = false;
      remoteLastError = res.errorMessage ?? res.errorCode ?? 'remote_request_failed';
      await updateRemoteStatusBar(null, now);
      return { ok: false, error: remoteLastError };
    }

    remoteConnected = true;
    remoteLastError = null;
    if (res.pluginKey) remotePluginKeyResolved = res.pluginKey;
    remotePluginStatus = 'running';
    lastRemoteSyncAt = now;

    const payload = res.result;
    if (isDashboardSnapshotPayload(payload)) {
      latestRemoteDashboard = payload;
      const stamped = attachRemoteStatus(payload);
      await updateRemoteStatusBar(payload, now);
      orca.panels?.post('dashboard.updated', stamped);
      return { ok: true, data: stamped };
    }
    if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
      const obj = payload as Record<string, unknown>;
      if (isDashboardSnapshotPayload(obj['dashboard'])) {
        latestRemoteDashboard = obj['dashboard'];
        const stamped = attachRemoteStatus(obj['dashboard']);
        await updateRemoteStatusBar(obj['dashboard'], now);
        orca.panels?.post('dashboard.updated', stamped);
        return { ok: true, data: { ...obj, dashboard: stamped } };
      }
    }
    return { ok: true, data: payload };
  }

  async function runRemoteTick(nowWall: number, forceRefresh: boolean, wokeFromSleep: boolean): Promise<void> {
    const cfg = getRemoteControlConfig();
    if (forceRefresh || latestRemoteEnvironments.length === 0 || nowWall - lastRemoteEnvDiscoverAt >= 5 * 60_000) {
      await refreshRemoteEnvironments(forceRefresh, nowWall);
    }
    if (!cfg.environment) {
      remoteConnected = false;
      remoteLastError = null;
      latestRemoteDashboard = null;
      const fallback = buildRemoteFallbackDashboard(nowWall);
      await updateRemoteStatusBar(null, nowWall);
      orca.panels?.post('dashboard.updated', fallback);
      return;
    }

    const pollMs = cfg.pollIntervalSeconds * 1000;
    if (!forceRefresh && !wokeFromSleep && lastRemoteSyncAt !== null && nowWall - lastRemoteSyncAt < pollMs) {
      return;
    }

    const fwd = await forwardRemoteRpc('dashboard.get', undefined, nowWall);
    if (!fwd.ok) {
      const fallback = buildRemoteFallbackDashboard(nowWall);
      orca.panels?.post('dashboard.updated', fallback);
    }
  }

  async function openRemoteWorkspaceLocally(input: unknown): Promise<{ readonly opened: boolean; readonly error?: string }> {
    const req = (input && typeof input === 'object' ? input : {}) as {
      worktreeId?: string | null;
      projectName?: string | null;
      workspaceName?: string | null;
    };
    const rawWorktreeId = typeof req.worktreeId === 'string' ? req.worktreeId.trim() : '';
    const targetPath = extractWorkspacePathFromWorktreeId(rawWorktreeId) ?? (rawWorktreeId.startsWith('/') ? rawWorktreeId : null);
    const normTargetPath = targetPath ? targetPath.replace(/\/+$/, '') : null;

    try {
      const wsRes = (await orca.host.call('workspace.list', { includeStatus: false })) as {
        workspaces?: Array<{
          id?: unknown;
          name?: unknown;
          project?: unknown;
          path?: unknown;
          hostId?: unknown;
        }>;
      } | null;
      const rows = Array.isArray(wsRes?.workspaces) ? wsRes.workspaces : [];
      const nonLocalRows = rows.filter((r) => typeof r.hostId === 'string' && r.hostId !== 'local');

      const findMatch = (pool: typeof rows) =>
        pool.find((r) => typeof r.id === 'string' && rawWorktreeId && r.id === rawWorktreeId) ??
        pool.find(
          (r) =>
            normTargetPath &&
            typeof r.path === 'string' &&
            r.path.trim().replace(/\/+$/, '') === normTargetPath,
        ) ??
        pool.find(
          (r) =>
            typeof req.projectName === 'string' &&
            req.projectName.trim() &&
            r.project === req.projectName.trim() &&
            (!req.workspaceName || r.name === req.workspaceName),
        );

      const matched = findMatch(nonLocalRows) ?? findMatch(rows);
      if (matched && typeof matched.id === 'string' && matched.id) {
        await orca.host.call('workspace.open', { workspaceId: matched.id });
        return { opened: true };
      }
      return {
        opened: false,
        error: 'Matching workspace was not found on this client Orca window.',
      };
    } catch (err) {
      return {
        opened: false,
        error: redactSensitiveText(err instanceof Error ? err.message : 'workspace_open_failed'),
      };
    }
  }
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

  function isRelevantWorker(w: OrchestrationWorkerSnapshot): boolean {
    return (
      w.liveness === 'live' ||
      w.outcome === 'in_progress' ||
      state.trackedOrchestration[w.dispatchId] !== undefined
    );
  }

  function buildDashboard(now: number): DashboardSnapshot {
    const usageWithFreshness: UsageWithFreshness[] = latestSnapshots.map((snapshot) => ({
      snapshot,
      freshness: evaluateFreshness(snapshot, now, state.config.freshness),
    }));

    // Show active/live workers and any worker tracked by Usage Guard (avoid flooding UI with hundreds of historical exited rows)
    const relevantWorkers = latestWorkers.filter(isRelevantWorker);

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
    const activeScheduleRuleIds = state.config.scheduleRules
      .filter((r) => r.enabled && validateScheduleRule(r).valid && isScheduleRuleActive(r, now))
      .map((r) => r.id);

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

    return compactDashboardForPanel({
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
      ...(activeScheduleRuleIds.length > 0 ? { activeScheduleRuleIds } : {}),
      supportMatrix: AGENT_CAPABILITY_MATRIX,
      auditEntries: audit.list().slice(-PANEL_DASHBOARD_MAX_AUDIT_ENTRIES),
      lastError: effectiveError,
      contextGuard: contextGuardRuntime.buildSummary(),
      remoteControl: buildRemoteStatusView(),
    });
  }

  interface OrcaWorkspaceRow {
    readonly id: string;
    readonly name: string;
    readonly project: string | null;
    readonly path: string;
    readonly hostId: string | null;
  }
  interface OrcaProjectRow {
    readonly id: string;
    readonly name: string;
    readonly path: string;
    readonly hostId: string | null;
    readonly hidden?: boolean;
  }
  let latestOrcaWorkspaces: readonly OrcaWorkspaceRow[] = [];
  let orcaWorkspaceListComplete = false;
  let latestOrcaProjects: readonly OrcaProjectRow[] = [];

  function canonicalizeLocalPathSafe(raw: string): string {
    const trimmed = raw.trim().replace(/\/+$/, '');
    if (!trimmed) return '';
    try {
      if (isAbsolute(trimmed)) return realpathSync(trimmed).replace(/\/+$/, '');
    } catch {
      // Path may no longer exist on disk
    }
    return trimmed;
  }

  function buildHiddenPathSet(): ReadonlySet<string> {
    const hidden = state.config.contextGuard?.hiddenProjects ?? [];
    const set = new Set<string>();
    for (const h of hidden) {
      const trimmed = h.trim().replace(/\/+$/, '');
      if (!trimmed) continue;
      set.add(trimmed);
      set.add(canonicalizeLocalPathSafe(trimmed));
    }
    return set;
  }

  function buildManualPinnedPathSet(): ReadonlySet<string> {
    const manual = state.config.contextGuard?.manualProjects ?? [];
    const hiddenSet = buildHiddenPathSet();
    const set = new Set<string>();
    for (const m of manual) {
      const trimmed = m.trim().replace(/\/+$/, '');
      if (!trimmed || !isAbsolute(trimmed)) continue;
      try {
        const ls = lstatSync(trimmed);
        if (ls.isSymbolicLink() || !ls.isDirectory()) continue;
        const real = realpathSync(trimmed).replace(/\/+$/, '');
        if (hiddenSet.has(trimmed) || hiddenSet.has(real)) continue;
        set.add(trimmed);
        set.add(real);
      } catch {
        // Directory deleted from disk — do not treat as pinned
      }
    }
    return set;
  }

  function buildOpenLocalWorkspacePathSet(): ReadonlySet<string> {
    const set = new Set<string>();
    for (const ws of latestOrcaWorkspaces) {
      if (ws.hostId && ws.hostId !== 'local') continue;
      const trimmed = ws.path.trim().replace(/\/+$/, '');
      if (!trimmed || !isAbsolute(trimmed)) continue;
      if (!existsSync(trimmed)) continue;
      set.add(trimmed);
      set.add(canonicalizeLocalPathSafe(trimmed));
    }
    return set;
  }

  async function refreshOrcaWorkspacesAndProjects(): Promise<void> {
    try {
      const wsRes = (await orca.host.call('workspace.list', { includeStatus: false })) as {
        workspaces?: Array<{
          id?: unknown;
          name?: unknown;
          project?: unknown;
          path?: unknown;
          hostId?: unknown;
        }>;
        truncated?: unknown;
      } | null;
      if (wsRes && Array.isArray(wsRes.workspaces)) {
        const parsed: OrcaWorkspaceRow[] = [];
        for (const row of wsRes.workspaces) {
          if (typeof row?.path !== 'string' || !row.path.trim()) continue;
          parsed.push({
            id: typeof row.id === 'string' ? row.id : row.path,
            name: typeof row.name === 'string' ? row.name : basename(row.path),
            project: typeof row.project === 'string' ? row.project : null,
            path: row.path.trim().replace(/\/+$/, ''),
            hostId: typeof row.hostId === 'string' ? row.hostId : null,
          });
        }
        latestOrcaWorkspaces = parsed;
        orcaWorkspaceListComplete = wsRes.truncated !== true;
      }
    } catch {
      // Fail-soft: preserve previous list and do not mark complete if unavailable
    }

    try {
      const projRes = (await orca.host.call('project.list')) as {
        projects?: Array<{
          id?: unknown;
          name?: unknown;
          path?: unknown;
          hostId?: unknown;
          hidden?: unknown;
        }>;
      } | null;
      if (projRes && Array.isArray(projRes.projects)) {
        const parsed: OrcaProjectRow[] = [];
        for (const row of projRes.projects) {
          if (typeof row?.path !== 'string' || !row.path.trim()) continue;
          parsed.push({
            id: typeof row.id === 'string' ? row.id : row.path,
            name: typeof row.name === 'string' ? row.name : basename(row.path),
            path: row.path.trim().replace(/\/+$/, ''),
            hostId: typeof row.hostId === 'string' ? row.hostId : null,
            hidden: row.hidden === true,
          });
        }
        latestOrcaProjects = parsed;
      }
    } catch {
      // Fail-soft
    }
  }

  function getKnownWorkspaceRoots(): readonly string[] {
    // Prioritize active coordinators, non-retired bindings, and standalone chats BEFORE
    // worker worktrees and general Orca projects so active coordinators are never starved
    // by per-tick incremental telemetry caps.
    const roots = new Set<string>();
    for (const c of latestCoordinators) {
      const p = extractWorkspacePathFromWorktreeId(c.worktreeId);
      if (p) roots.add(p);
    }
    for (const b of rotationEngine.listCoordinatorBindings()) {
      if (b.status === 'retired') continue;
      const p = extractWorkspacePathFromWorktreeId(b.worktreeId);
      if (p) roots.add(p);
    }
    for (const s of latestStandaloneChats) {
      const p = extractWorkspacePathFromWorktreeId(s.worktreeId);
      if (p) roots.add(p);
    }
    for (const p of buildManualPinnedPathSet()) {
      roots.add(p);
    }
    // Main workspaces next (non-worker-worktrees)
    for (const ws of latestOrcaWorkspaces) {
      if (ws.hostId && ws.hostId !== 'local') continue;
      if (ws.path && !ws.path.includes('/worktree/')) roots.add(ws.path);
    }
    for (const proj of latestOrcaProjects) {
      if (proj.hostId && proj.hostId !== 'local') continue;
      if (proj.path && !proj.path.includes('/worktree/')) roots.add(proj.path);
    }
    // Active workers and worker worktrees last
    for (const w of latestWorkers) {
      if (!isRelevantWorker(w)) continue;
      const p = extractWorkspacePathFromWorktreeId(w.worktreeId);
      if (p) roots.add(p);
    }
    for (const ws of latestOrcaWorkspaces) {
      if (ws.hostId && ws.hostId !== 'local') continue;
      if (ws.path) roots.add(ws.path);
    }
    for (const proj of latestOrcaProjects) {
      if (proj.hostId && proj.hostId !== 'local') continue;
      if (proj.path) roots.add(proj.path);
    }
    // NEVER seed allowed roots from unverified projectOverrides or projectMigrations keys!
    return [...roots];
  }

  function buildDiscoveredProjects(): readonly DiscoveredProjectView[] {
    const byKey = new Map<string, DiscoveredProjectView>();
    const allowedRoots = getKnownWorkspaceRoots();
    const hiddenSet = buildHiddenPathSet();
    const openWsSet = orcaWorkspaceListComplete ? buildOpenLocalWorkspacePathSet() : null;
    const manualSet = buildManualPinnedPathSet();

    const upsert = (input: {
      worktreeId: string | null;
      projectName: string | null;
      workspaceName: string | null;
      fallbackId: string | null;
      isManual?: boolean;
      hasLiveSession?: boolean;
    }): void => {
      const key = resolveCanonicalProjectKey(
        { worktreeId: input.worktreeId, projectId: input.fallbackId ?? input.projectName },
        allowedRoots,
      );
      if (!key) return;
      // Never surface bare Orca run IDs (e.g. run_91e2a188f49e) as projects in the UI
      if (!isAbsolute(key) && /^run_[a-f0-9]+$/i.test(key.trim())) return;
      const canonKey = canonicalizeLocalPathSafe(key);
      if (hiddenSet.has(key) || hiddenSet.has(canonKey)) return;
      if (
        !input.isManual &&
        !input.hasLiveSession &&
        openWsSet !== null &&
        !openWsSet.has(key) &&
        !openWsSet.has(canonKey) &&
        !manualSet.has(key) &&
        !manualSet.has(canonKey)
      ) {
        return;
      }
      const existing = byKey.get(key);
      const displayName =
        input.projectName?.trim() ||
        existing?.displayName ||
        (isAbsolute(key) ? basename(key) : key);
      const workspaceName = input.workspaceName?.trim() || existing?.workspaceName || null;
      const worktreeId = input.worktreeId?.trim() || existing?.worktreeId || null;
      byKey.set(key, {
        projectKey: key,
        displayName,
        workspaceName,
        worktreeId,
      });
    };

    for (const m of state.config.contextGuard?.manualProjects ?? []) {
      const trimmed = m.trim().replace(/\/+$/, '');
      if (!trimmed || !isAbsolute(trimmed) || !existsSync(trimmed)) continue;
      const wsMatch = latestOrcaWorkspaces.find(
        (w) => canonicalizeLocalPathSafe(w.path) === canonicalizeLocalPathSafe(trimmed),
      );
      const projMatch = latestOrcaProjects.find(
        (p) => canonicalizeLocalPathSafe(p.path) === canonicalizeLocalPathSafe(trimmed),
      );
      upsert({
        worktreeId: wsMatch?.id ?? null,
        projectName: wsMatch?.project ?? projMatch?.name ?? basename(trimmed),
        workspaceName: wsMatch?.name ?? null,
        fallbackId: trimmed,
        isManual: true,
      });
    }
    for (const c of latestCoordinators) {
      upsert({
        worktreeId: c.worktreeId,
        projectName: c.projectName,
        workspaceName: c.workspaceName,
        fallbackId: null,
        hasLiveSession: c.state === 'working' || c.activeWorkerCount > 0,
      });
    }
    for (const s of latestStandaloneChats) {
      upsert({
        worktreeId: s.worktreeId,
        projectName: s.projectName,
        workspaceName: s.workspaceName,
        fallbackId: null,
        hasLiveSession: s.state === 'working' || s.trackedByGuard,
      });
    }
    for (const b of rotationEngine.listCoordinatorBindings()) {
      if (b.status === 'retired') continue;
      upsert({
        worktreeId: b.worktreeId || null,
        projectName: b.projectName ?? (isAbsolute(b.projectId) ? basename(b.projectId) : b.projectId),
        workspaceName: b.workspaceName ?? null,
        fallbackId: b.projectId,
      });
    }
    for (const w of latestWorkers) {
      if (!isRelevantWorker(w)) continue;
      upsert({
        worktreeId: w.worktreeId,
        projectName: w.projectName ?? null,
        workspaceName: w.workspaceName ?? null,
        fallbackId: null,
        hasLiveSession: w.liveness === 'live' || w.outcome === 'in_progress',
      });
    }
    return Array.from(byKey.values()).sort((a, b) => a.projectKey.localeCompare(b.projectKey));
  }

  function buildAvailableOrcaProjects(): readonly DiscoveredProjectView[] {
    const shownKeys = new Set(
      buildDiscoveredProjects().map((p) => canonicalizeLocalPathSafe(p.projectKey)),
    );
    const byCanon = new Map<string, DiscoveredProjectView>();
    const addCandidate = (
      rawPath: string,
      displayName: string | null,
      workspaceName: string | null,
      worktreeId: string | null,
    ): void => {
      const trimmed = rawPath.trim().replace(/\/+$/, '');
      if (!trimmed || !isAbsolute(trimmed) || !existsSync(trimmed)) return;
      const canon = canonicalizeLocalPathSafe(trimmed);
      if (shownKeys.has(canon) || byCanon.has(canon)) return;
      byCanon.set(canon, {
        projectKey: canon,
        displayName: displayName?.trim() || basename(canon),
        workspaceName: workspaceName?.trim() || null,
        worktreeId,
      });
    };

    for (const proj of latestOrcaProjects) {
      if (proj.hostId && proj.hostId !== 'local') continue;
      if (proj.hidden) continue;
      addCandidate(proj.path, proj.name, 'main', null);
    }
    for (const ws of latestOrcaWorkspaces) {
      if (ws.hostId && ws.hostId !== 'local') continue;
      addCandidate(ws.path, ws.project ?? basename(ws.path), ws.name, ws.id);
    }
    // Also surface any hidden local projects that still exist on disk so the user can re-add them in 1 click
    for (const h of state.config.contextGuard?.hiddenProjects ?? []) {
      addCandidate(h, basename(h), null, null);
    }

    return Array.from(byCanon.values())
      .sort((a, b) => {
        const aWt = a.projectKey.includes('/worktree/') ? 1 : 0;
        const bWt = b.projectKey.includes('/worktree/') ? 1 : 0;
        if (aWt !== bWt) return aWt - bWt;
        return a.displayName.localeCompare(b.displayName);
      })
      .slice(0, 60);
  }

  function getSafetyFlagsForProject(projectId: string | null, runId: string | null) {
    const now = Date.now();
    const binding =
      (projectId && runId ? rotationEngine.getCoordinatorBinding(projectId, runId) : null) ??
      (runId
        ? rotationEngine
            .listCoordinatorBindings()
            .find((b) => b.runId === runId && b.status !== 'retired') ?? null
        : null);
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
    pilotMetricsDir: DEFAULT_PILOT_METRICS_DIR,
    getState: () => state,
    setState: (next) => {
      state = next;
    },
    persistState,
    getAudit: () => audit,
    rotationEngine,
    getAllowedWorkspaceRoots: getKnownWorkspaceRoots,
    getSafetyFlagsForProject,
    isClaudeRoutedToZai: () => claudeRoutedToZai,
    getLatestUsageSnapshots: () => latestSnapshots,
    getProviderPolicy: (provider) => {
      const normalized = normalizeQuotaProviderId(provider);
      const swNorm = normalizeSwitchProviderId(provider);
      const pol =
        providerPolicyCache.get(provider) ??
        providerPolicyCache.get(normalized) ??
        providerPolicyCache.get(swNorm) ??
        null;
      if (!pol) return null;
      return {
        shouldStop: pol.shouldStop,
        activeStopReasons: pol.activeStopReasons.map((r) => ({ kind: r.kind, code: r.code })),
        quotaLatched: pol.activeStopReasons.some((r) => r.kind === 'quota'),
        scheduleStopped: pol.activeStopReasons.some((r) => r.kind === 'schedule'),
      };
    },
    getUsageWithFreshness: () => {
      const now = Date.now();
      return latestSnapshots.map((snapshot) => ({
        snapshot,
        freshness: evaluateFreshness(snapshot, now, state.config.freshness),
      }));
    },
    isProviderRateLimited: (provider) => rateLimitedProviders.has(normalizeSwitchProviderId(provider)),
    notifyOperator: async (title, body) => {
      await orca.host.call('notifications.show', { title, body }).catch(() => {});
    },
    getProviderQuotaStatus: (provider) => {
      const normalized = normalizeQuotaProviderId(provider);
      const pol = providerPolicyCache.get(normalized) ?? providerPolicyCache.get(provider);
      if (!pol) {
        return { blocked: true, reason: `provider_policy_unknown:${normalized}` };
      }
      if (pol.shouldStop) {
        const first = pol.activeStopReasons[0];
        return { blocked: true, reason: first ? `${first.kind}:${first.code}` : 'provider_policy_stopped' };
      }
      const matchingSnaps = latestSnapshots.filter(
        (s) => normalizeQuotaProviderId(s.provider) === normalized,
      );
      if (matchingSnaps.length === 0) {
        return { blocked: true, reason: `provider_usage_unknown:${normalized}` };
      }
      const now = Date.now();
      const hasStaleOrBad = matchingSnaps.some((s) => {
        if (s.status !== 'ok') return true;
        const fresh = evaluateFreshness(s, now, state.config.freshness).state;
        return fresh === 'stale' || fresh === 'unknown';
      });
      if (hasStaleOrBad) {
        return { blocked: true, reason: `provider_usage_stale_or_unknown:${normalized}` };
      }
      return { blocked: false, reason: null };
    },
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
          worktreeId: s.worktreeId,
          paneKey: s.paneKey ?? null,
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
    listAgentModels: async (agent) => {
      const res = await orchBridge.listAgentModels(agent);
      if (res.ok) {
        availableModelsCache[agent.trim().toLowerCase()] = res.models;
        return { ok: true, items: res.models };
      }
      return res;
    },
    listManagedAccounts: (agent) => orchBridge.listManagedAccounts(agent),
    showAgentSession: async (sessionId) => {
      const res = await orchBridge.showAgentSession(sessionId);
      if (res.ok) {
        sessionShowCache.set(sessionId, { fetchedAt: Date.now(), info: res.session });
      }
      return res;
    },
    readSessionMetadataForSessionId,
    snapshotHarnessTelemetryFiles,
    findBootstrappedSessionMetadata,
    waitAgentTurn: async (requestId, timeoutSeconds) => {
      try {
        return await orchBridge.waitAgentTurn(requestId, timeoutSeconds);
      } catch (err) {
        return {
          ok: false,
          status: null,
          outcome: null,
          error: redactSensitiveText(err instanceof Error ? err.message : 'agent_wait_failed'),
        };
      }
    },
    getAvailableModels: () => ({ ...availableModelsCache }),
    getDiscoveredProjects: () => buildDiscoveredProjects(),
    getAvailableOrcaProjects: () => buildAvailableOrcaProjects(),
    getRunObjective: (runId) => orchBridge.getRunObjective(runId),
    // Option B runtime hooks (real Orca CLI bridge). A thrown error is definitive ONLY when Orca
    // answered with a JSON error; timeouts / transport errors stay ambiguous and are never retried.
    sendAgentMessage: async (sessionId, text, options) => {
      try {
        return await orchBridge.sendAgentMessage(sessionId, text, options);
      } catch (err) {
        return {
          ok: false,
          error: redactSensitiveText(err instanceof Error ? err.message : 'agent_send_failed'),
        };
      }
    },
    launchFreshAgent: async (params) => {
      try {
        const receipt = await orchBridge.launchFreshAgent({
          agent: params.agent,
          worktreeId: params.worktreeId,
          surface: params.surface,
          provider: params.provider ?? null,
          account: params.account ?? null,
          model: params.model,
          effort: params.effort,
          prompt: params.prompt,
        });
        const kind = (receipt.kind ?? '').trim().toLowerCase();
        const sessionId = (receipt.orcaSessionId ?? '').trim();
        const terminalHandle = (receipt.terminalHandle ?? '').trim();
        if (sessionId || terminalHandle) {
          // A verifiable target (chat session, or the handle of a terminal fallback) was started.
          return {
            ok: true,
            sessionId,
            kind: receipt.kind,
            terminalHandle,
            model: receipt.model ?? null,
            ...(receipt.modelSource !== undefined ? { modelSource: receipt.modelSource } : {}),
            effort: receipt.effort ?? null,
            ...(receipt.effortSource !== undefined ? { effortSource: receipt.effortSource } : {}),
            worktreeId: receipt.worktreeId ?? null,
            agent: receipt.agent ?? null,
            provider: receipt.provider ?? null,
            ...(receipt.providerSource !== undefined
              ? { providerSource: receipt.providerSource }
              : {}),
            accountFingerprint: receipt.accountFingerprint ?? null,
            ...(receipt.accountSource !== undefined
              ? { accountSource: receipt.accountSource }
              : {}),
            ...(receipt.detail ? { error: receipt.detail } : {}),
          };
        }
        // No target: only an explicit failure outcome is definitive. Everything else (pending,
        // unknown outcome kind, no outcome at all) may still have started an agent → ambiguous.
        const definitiveFailure = /fail|error|denied|reject|invalid|not_found|notfound/.test(kind);
        return {
          ok: false,
          sessionId: null,
          kind: receipt.kind,
          uncertain: !definitiveFailure,
          error: receipt.detail ?? (kind || 'launch_outcome_unresolved'),
        };
      } catch (err) {
        const definitive = err instanceof OrchestrationMutationError && !err.isTimeout;
        return {
          ok: false,
          sessionId: null,
          kind: null,
          uncertain: !definitive,
          error: redactSensitiveText(err instanceof Error ? err.message : 'launch_outcome_unresolved'),
        };
      }
    },
    createRun: async (objective) => {
      try {
        const receipt = await orchBridge.createRun(objective);
        const runId = (receipt.runId ?? '').trim();
        return runId ? { ok: true, runId } : { ok: false, runId: null, error: 'empty_run_id' };
      } catch (err) {
        return {
          ok: false,
          runId: null,
          error: redactSensitiveText(err instanceof Error ? err.message : 'run_create_failed'),
        };
      }
    },
    registerControlTransaction: (input) => {
      const id = transactions.register(input);
      return () => transactions.release(id);
    },
    onGenerationActivated: (record) => {
      // Seed the successor Run ↔ session mapping so wake / standalone logic sees the new coordinator.
      if (record.newRunId && record.newSessionId) {
        coordinatorSessionByRun.set(record.newRunId, record.newSessionId);
      }
    },
    buildDashboard,
  });

  // Restore latestCoordinators view from persistent bindings immediately on activate (Gap #1)
  latestCoordinators = rotationEngine
    .listCoordinatorBindings()
    .filter((b) => b.status !== 'retired')
    .map((b) => ({
      runId: b.runId,
      projectName: b.projectName ?? (isAbsolute(b.projectId) ? basename(b.projectId) : b.projectId),
      workspaceName: b.workspaceName ?? null,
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

    // Sync Remote Control Mode from Orca Plugin Settings only when those settings explicitly changed
    // (so panel-driven `remote.setConfig` edits are never clobbered back to default 'local').
    const rawOpMode =
      raw['operatingMode'] === 'remote' || raw['operatingMode'] === 'local'
        ? raw['operatingMode']
        : undefined;
    const rawRemEnv = typeof raw['remoteEnvironment'] === 'string' ? raw['remoteEnvironment'].trim() : undefined;
    const opModeChanged = rawOpMode !== undefined && rawOpMode !== lastSeenSettingsOperatingMode;
    const remEnvChanged = rawRemEnv !== undefined && rawRemEnv !== lastSeenSettingsRemoteEnv;
    if (opModeChanged || remEnvChanged) {
      const currentRc = getRemoteControlConfig();
      const envCheck = rawRemEnv ? validateRemoteEnvironmentSelector(rawRemEnv) : null;
      const shouldApplySettings =
        lastSeenSettingsOperatingMode !== undefined ||
        rawOpMode === 'remote' ||
        Boolean(envCheck?.ok);
      if (shouldApplySettings) {
        const nextMode: GuardOperatingMode = opModeChanged && rawOpMode ? rawOpMode : currentRc.mode;
        const nextEnv = remEnvChanged
          ? envCheck?.ok
            ? envCheck.selector
            : null
          : currentRc.environment;
        if (nextMode !== currentRc.mode || nextEnv !== currentRc.environment) {
          latestRemoteDashboard = null;
          lastRemoteSyncAt = null;
          remoteConnected = false;
          remotePluginKeyResolved = null;
          remotePluginStatus = null;
          remoteLastError = null;
          remoteProxy.clearCachedPluginKey();
        }
        state = {
          ...state,
          config: {
            ...nextCfg,
            remoteControl: {
              ...currentRc,
              mode: nextMode,
              environment: nextEnv,
            },
          },
        };
      } else {
        state = { ...state, config: nextCfg };
      }
      lastSeenSettingsOperatingMode = rawOpMode;
      lastSeenSettingsRemoteEnv = rawRemEnv;
    } else {
      state = { ...state, config: nextCfg };
    }
    orchAdapter.updateOptions({
      dryRun: state.config.dryRun,
      autoResume: state.config.autoResume,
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

  // Register synchronous preventive hooks (100% pass-through in Remote Control Mode: zero local control)
  disposables.push(
    orca.hooks.on('agent.launch.before', (event, next) => {
      if (isRemoteControlMode()) return next(event);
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
      if (isRemoteControlMode()) return next(event);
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
      if (isRemoteControlMode()) return next(event);
      const decision = hookGuard.onAgentPromptBefore({
        terminalId: String(event['terminalId'] ?? ''),
        prompt: String(event['prompt'] ?? ''),
      });
      return decision.action === 'deny' ? { deny: decision.deny } : next(event);
    }),
  );

  disposables.push(
    orca.hooks.on('agent.tool.before', (event, next) => {
      if (isRemoteControlMode()) return next(event);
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
            retiredSessionIds: state.retiredSessionIds ?? [],
            switchOrigins: state.switchOrigins ?? {},
            switchHistory: state.switchHistory ?? [],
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

      // In Remote Control Mode: perform ZERO local polling/control/telemetry/migrations;
      // purely synchronize with the paired Orca host's running Usage Guard worker.
      if (isRemoteControlMode()) {
        await runRemoteTick(nowWall, forceUsageRefresh, wokeFromSleep);
        return;
      }

      // Lazily discover paired environments in local mode so client machines (e.g. MacBook Pro)
      // can offer 1-click Remote Control Mode setup.
      if (forceUsageRefresh || nowWall - lastRemoteEnvDiscoverAt >= 5 * 60_000) {
        void refreshRemoteEnvironments(false, nowWall);
      }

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

            // Retired / fenced old coordinator sessions never take part in coordinator matching,
            // so an old chat tab that stays open is never re-bound or treated as a coordinator.
            const fencedSessions = collectFencedOrRetiredSessionIds(rotationEngine);
            for (const [runId, sessionId] of coordinatorSessionByRun) {
              if (fencedSessions.has(sessionId)) coordinatorSessionByRun.delete(runId);
            }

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
              // A retired Run keeps its (retired) binding as is: never re-match another chat to it.
              if (rotationEngine.isRunRetired(runId)) continue;
              const projectName = runWorkers.find((w) => w.projectName)?.projectName ?? null;
              let sessionId = coordinatorSessionByRun.get(runId) ?? null;
              let matched = sessionId ? sessions.get(sessionId) ?? null : null;
              if (matched && projectName && matched.repo && matched.repo !== projectName) {
                matched = null;
                sessionId = null;
              }

              if (!matched) {
                for (const w of runWorkers.slice(0, 2)) {
                  const candidates = (
                    await orchBridge.findCoordinatorSessionIdsForDispatch(w.dispatchId)
                  ).filter((id) => sessions.has(id) && !fencedSessions.has(id));
                  const sameProject = candidates.find((id) => {
                    const meta = sessions.get(id);
                    return meta && (!projectName || !meta.repo || meta.repo === projectName);
                  });
                  const picked = sameProject ?? candidates[0] ?? null;
                  if (picked) {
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
                      !fencedSessions.has(s.orcaSessionId) &&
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

              // Persist CoordinatorGenerationBinding with canonical workspace root identity (Item 1 & Item 2)
              const existingBindingForRun =
                rotationEngine
                  .listCoordinatorBindings()
                  .find(
                    (b) =>
                      b.runId === runId &&
                      b.status !== 'retired' &&
                      b.projectId !== runId &&
                      (b.worktreeId === (view.worktreeId ?? '') || Boolean(b.worktreeId)),
                  ) ?? null;
              const resolvedCandidateKey = resolveCanonicalProjectKey(
                {
                  worktreeId: view.worktreeId ?? existingBindingForRun?.worktreeId ?? null,
                  projectId: view.projectName ?? existingBindingForRun?.projectId ?? null,
                },
                getKnownWorkspaceRoots(),
              );
              const bindingProjectId =
                resolvedCandidateKey ||
                view.projectName ||
                existingBindingForRun?.projectId ||
                null;
              // Skip registering a ghost binding when neither workspace nor project name is known yet
              if (
                !bindingProjectId ||
                bindingProjectId === runId ||
                (!isAbsolute(bindingProjectId) && /^run_[a-f0-9]+$/i.test(bindingProjectId.trim()))
              ) {
                continue;
              }
              const existingBinding =
                rotationEngine.getCoordinatorBinding(bindingProjectId, runId) ??
                existingBindingForRun ??
                null;
              const liveObs = view.sessionId
                ? contextGuardRuntime
                    .getObservations()
                    .find((o) => o.correlation.sessionId === view.sessionId) ?? null
                : null;
              const observedIdentity =
                (view.sessionId ? state.observedIdentities[view.sessionId] : undefined) ??
                (existingBinding?.coordinatorHandle
                  ? state.observedIdentities[existingBinding.coordinatorHandle]
                  : undefined) ??
                null;

              let resolvedModel =
                liveObs?.correlation.model ??
                observedIdentity?.model ??
                existingBinding?.model ??
                null;
              let resolvedEffort =
                liveObs?.correlation.effort ?? existingBinding?.effort ?? null;

              if ((!resolvedModel || !resolvedEffort) && view.sessionId) {
                const cachedShow = sessionShowCache.get(view.sessionId);
                const showFresh = cachedShow && nowWall - cachedShow.fetchedAt < 5 * 60_000;
                const info = showFresh
                  ? cachedShow.info
                  : await (async () => {
                      const shown = await orchBridge.showAgentSession(view.sessionId!);
                      if (shown.ok) {
                        sessionShowCache.set(view.sessionId!, {
                          fetchedAt: nowWall,
                          info: shown.session,
                        });
                        return shown.session;
                      }
                      return null;
                    })();
                if (info) {
                  resolvedModel = info.model ?? resolvedModel;
                  resolvedEffort = info.effort ?? resolvedEffort;
                }
              }

              const coordIdentity = inferOrchestrationWorkerIdentity(
                view.agent,
                resolvedModel,
                claudeRoutedToZai,
              );
              const resolvedHarness =
                (coordIdentity.harness && coordIdentity.harness !== 'unknown'
                  ? coordIdentity.harness
                  : '') ||
                existingBinding?.harness ||
                'unknown';
              const resolvedProvider =
                (coordIdentity.provider && coordIdentity.provider !== 'unknown'
                  ? coordIdentity.provider
                  : '') ||
                (liveObs?.correlation.provider && liveObs.correlation.provider !== 'unknown'
                  ? liveObs.correlation.provider
                  : '') ||
                existingBinding?.provider ||
                'unknown';
              const resolvedAccountFingerprint =
                liveObs?.correlation.accountFingerprint ??
                observedIdentity?.accountFingerprint ??
                (resolvedProvider !== 'unknown'
                  ? inferAccountFingerprintFromUsage(resolvedProvider, latestSnapshots)
                  : null) ??
                existingBinding?.accountFingerprint ??
                null;
              const computedEffortSupport = resolveEffortSupportForModel(
                availableModelsCache[resolvedHarness.toLowerCase()],
                resolvedModel,
              );
              const resolvedEffortSupport: EffortSupportKind =
                computedEffortSupport !== 'unknown'
                  ? computedEffortSupport
                  : existingBinding?.model === resolvedModel && existingBinding?.effortSupport
                    ? existingBinding.effortSupport
                    : 'unknown';

              const binding: CoordinatorGenerationBinding = {
                projectId: bindingProjectId,
                projectName: view.projectName,
                workspaceName: view.workspaceName,
                worktreeId: view.worktreeId ?? existingBinding?.worktreeId ?? '',
                runId,
                coordinatorSessionId: view.sessionId ?? existingBinding?.coordinatorSessionId ?? null,
                coordinatorHandle: existingBinding?.coordinatorHandle ?? null,
                harness: resolvedHarness,
                provider: resolvedProvider,
                accountFingerprint: resolvedAccountFingerprint,
                model: resolvedModel,
                effort: resolvedEffortSupport === 'unsupported_fixed' ? null : resolvedEffort,
                effortSupport: resolvedEffortSupport,
                surface: existingBinding?.surface ?? 'chat',
                generation: existingBinding?.generation ?? 1,
                status: existingBinding?.status ?? 'active',
                updatedAt: nowWall,
              };
              rotationEngine.registerCoordinatorBinding(binding);
            }

            // Refresh open Orca workspaces/projects and auto-prune bindings for closed/deleted workspaces
            await refreshOrcaWorkspacesAndProjects();
            if (orcaWorkspaceListComplete) {
              const openWsSet = buildOpenLocalWorkspacePathSet();
              const manualPinnedSet = buildManualPinnedPathSet();
              const activeSessionIds = new Set<string>(sessions.keys());
              rotationEngine.pruneClosedWorkspaceBindings(
                openWsSet,
                activeSessionIds,
                manualPinnedSet,
              );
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
                projectName:
                  liveSession?.repo ??
                  prev?.projectName ??
                  binding.projectName ??
                  (isAbsolute(binding.projectId) ? basename(binding.projectId) : binding.projectId),
                workspaceName: liveSession?.workspace ?? prev?.workspaceName ?? binding.workspaceName ?? null,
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
              retiredSessionIds: [...(exportedEngine.retiredSessionIds ?? [])],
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
          // Retired / fenced coordinator sessions are never standalone-resumed (anti
          // dual-execution): drop them from tracking so no resume prompt ever reaches an old
          // chat tab, even when that tab is still open.
          const fencedSessionIds = collectFencedOrRetiredSessionIds(rotationEngine);
          for (const sid of fencedSessionIds) excludedSessionIds.add(sid);
          const standaloneTrackedMap = new Map<string, TrackedStandaloneChat>(
            Object.entries(state.trackedStandaloneChats ?? {}).filter(
              ([, rec]) => !fencedSessionIds.has(rec.sessionId),
            ),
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
            sendMessage: async (sid, text, opts) => {
              // Last-line guard: a session retired / fenced meanwhile is never messaged.
              if (collectFencedOrRetiredSessionIds(rotationEngine).has(sid)) {
                return { ok: false, error: 'session_retired_or_fenced' };
              }
              return orchBridge.sendAgentMessage(sid, text, opts);
            },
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
        const fencedStandaloneIds = collectFencedOrRetiredSessionIds(rotationEngine);
        for (const sid of fencedStandaloneIds) {
          excluded.add(sid);
        }
        const trackedStandalone = state.trackedStandaloneChats ?? {};
        const views: PanelStandaloneChatView[] = [];
        for (const s of latestAgentSessions.values()) {
          if (fencedStandaloneIds.has(s.orcaSessionId)) continue;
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
          // A retired / rotation-fenced Run (or one whose coordinator session is retired) is never
          // re-woken: resuming belongs to the successor generation, not to the old chat.
          const wakeFenceReason = blockedCoordinatorWakeReason(req.runId, req.worktreeId);
          if (wakeFenceReason !== null) {
            audit.record({
              eventKind: 'conflict_guard',
              targetRef: req.runId,
              reasonCodes: ['rotation_fence_blocked_wake', wakeFenceReason],
              outcome: `Skipped post-reset coordinator wake on fenced run ${req.runId}: ${wakeFenceReason}`,
              dryRun: state.config.dryRun,
            });
            continue;
          }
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
        // Retired / fenced coordinator sessions never get a 429/1302 auto-retry (anti dual-execution).
        const fencedRetrySessionIds = collectFencedOrRetiredSessionIds(rotationEngine);
        const candidates = Array.from(latestAgentSessions.values())
          .filter((s) => !fencedRetrySessionIds.has(s.orcaSessionId))
          .map((s) => {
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
        rateLimitedProviders.clear();
        if (recovery.retryTarget) {
          rateLimitedProviders.add(normalizeSwitchProviderId(recovery.retryTarget.session.provider));
        }
        for (const alert of recovery.exhaustedAlerts) {
          rateLimitedProviders.add(normalizeSwitchProviderId(alert.provider));
        }
        if (recovery.retryTarget && recovery.retryTarget.session.updatedAt !== null) {
          const { session, attemptNumber } = recovery.retryTarget;
          const errorUpdatedAt = recovery.retryTarget.session.updatedAt;
          const label = session.repo
            ? `${session.repo}${session.workspace ? `/${session.workspace}` : ''}`
            : session.orcaSessionId;
          rateLimitRecovery.markRetrySent(session.orcaSessionId, errorUpdatedAt, nowWall);
          // Last-line guard: skip when the target was retired / fenced while this tick ran.
          const retryTargetFenced = collectFencedOrRetiredSessionIds(rotationEngine).has(
            session.orcaSessionId,
          );
          const sent = retryTargetFenced
            ? { ok: false, error: 'session_retired_or_fenced' }
            : await orchBridge.sendAgentMessage(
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

      // 4d-0. Soft dynamic model discovery for UI & effortSupport enrichment (cached 10m, non-fatal)
      if (
        forceUsageRefresh ||
        lastModelDiscoveryAt === 0 ||
        nowWall - lastModelDiscoveryAt >= 10 * 60_000
      ) {
        lastModelDiscoveryAt = nowWall;
        const harnesses: readonly SemanticClassifierHarness[] = ['claude', 'antigravity', 'codex'];
        void Promise.allSettled(
          harnesses.map(async (h) => {
            const res = await orchBridge.listAgentModels(h);
            if (res.ok) {
              availableModelsCache[h] = res.models;
            }
          }),
        );
      }

      // 4d. Zero-inference Context Observation & Rotation Safety Gate Reconciliation (NO extra timer, NO AI calls)
      try {
        const knownSessionIds = new Set<string>();
        const sessionWorkspacePaths = new Map<string, string>();
        for (const c of latestCoordinators) {
          if (c.sessionId) {
            knownSessionIds.add(c.sessionId);
            const ws = extractWorkspacePathFromWorktreeId(c.worktreeId);
            if (ws) sessionWorkspacePaths.set(c.sessionId, ws);
          }
        }
        for (const w of latestWorkers) {
          if (w.sessionId) {
            knownSessionIds.add(w.sessionId);
            const ws = extractWorkspacePathFromWorktreeId(w.worktreeId);
            if (ws && !sessionWorkspacePaths.has(w.sessionId)) {
              sessionWorkspacePaths.set(w.sessionId, ws);
            }
          }
        }
        for (const [sid, meta] of latestAgentSessions.entries()) {
          knownSessionIds.add(sid);
          const ws = extractWorkspacePathFromWorktreeId(meta.worktreeId);
          if (ws && !sessionWorkspacePaths.has(sid)) {
            sessionWorkspacePaths.set(sid, ws);
          }
        }
        contextGuardRuntime.collectObservations({
          knownSessionIds,
          knownWorkspacePaths: getKnownWorkspaceRoots(),
          sessionWorkspacePaths,
          claudeRoutedToZai,
          now: nowWall,
        });
      } catch {
        // Context observation is strictly best-effort and never blocks Usage Guard ticks
      }
      // 4d. Continuous automatic handoff sync & unattended first-time migration for opted-in projects (NO extra timer, NO AI calls)
      try {
        await contextGuardRuntime.reconcileProjectHandoffs(nowWall);
      } catch (err) {
        lastError = redactSensitiveText(err instanceof Error ? err.message : 'handoff_reconcile_failed');
      }
      // 4e. Drive autonomous rotation evaluation & lifecycle (Option B cooperative retirement / successor launch, safety
      // holds and resumes). Overlapping ticks are serialized per rotation inside the runtime.
      try {
        await contextGuardRuntime.reconcileRotations(nowWall, {
          tickDurationMs: Math.round((performance.now() - nowMono) * 100) / 100,
        });
      } catch (err) {
        lastError = redactSensitiveText(err instanceof Error ? err.message : 'rotation_reconcile_failed');
      }

      const exportedAfterReconcile = rotationEngine.exportState();
      state = {
        ...state,
        coordinatorGenerations: exportedAfterReconcile.coordinatorGenerations,
        activeRotations: exportedAfterReconcile.activeRotations,
        retiredRunIds: [...(exportedAfterReconcile.retiredRunIds ?? [])],
        retiredSessionIds: [...(exportedAfterReconcile.retiredSessionIds ?? [])],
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
    const panelsApi = orca.panels;
    const handleRemoteAware = (
      name: string,
      localHandler: (input: unknown) => unknown | Promise<unknown>,
    ) =>
      panelsApi.handle(name, async (input) => {
        if (isRemoteControlMode()) {
          const now = Date.now();
          if (name === 'dashboard.get') {
            if (latestRemoteDashboard && lastRemoteSyncAt !== null && now - lastRemoteSyncAt < 5_000) {
              return attachRemoteStatus(latestRemoteDashboard);
            }
            const fwd = await forwardRemoteRpc('dashboard.get', undefined, now);
            return fwd.ok ? fwd.data : buildRemoteFallbackDashboard(now);
          }
          const fwd = await forwardRemoteRpc(name, input, now);
          if (!fwd.ok) {
            throw new Error(fwd.error);
          }
          return fwd.data;
        }
        return localHandler(input);
      });

    disposables.push(
      // Local-only Remote Control Mode management RPCs (NEVER forwarded to remote host)
      panelsApi.handle('remote.getStatus', async (input) => {
        const req = (input && typeof input === 'object' ? input : {}) as { refresh?: boolean };
        await refreshRemoteEnvironments(req.refresh === true, Date.now());
        const now = Date.now();
        const dash = isRemoteControlMode()
          ? buildRemoteFallbackDashboard(now)
          : buildDashboard(now);
        return { remoteControl: buildRemoteStatusView(), dashboard: dash };
      }),
      panelsApi.handle('remote.discoverEnvironments', async () => {
        const now = Date.now();
        await refreshRemoteEnvironments(true, now);
        return isRemoteControlMode() ? buildRemoteFallbackDashboard(now) : buildDashboard(now);
      }),
      panelsApi.handle('remote.setConfig', async (input) => {
        const now = Date.now();
        const req = (input && typeof input === 'object' ? input : {}) as {
          mode?: unknown;
          environment?: unknown;
          remotePluginKey?: unknown;
          pollIntervalSeconds?: unknown;
        };
        const current = getRemoteControlConfig();
        const nextMode: GuardOperatingMode =
          req.mode === 'remote' ? 'remote' : req.mode === 'local' ? 'local' : current.mode;

        let nextEnv: string | null = current.environment;
        if ('environment' in req) {
          if (req.environment === null || req.environment === '') {
            nextEnv = null;
          } else {
            const check = validateRemoteEnvironmentSelector(req.environment);
            if (!check.ok) {
              throw new Error(`Invalid paired environment: ${check.reason}`);
            }
            nextEnv = check.selector;
          }
        }

        let nextPluginKey: string | null = current.remotePluginKey;
        if ('remotePluginKey' in req) {
          if (req.remotePluginKey === null || req.remotePluginKey === '') {
            nextPluginKey = null;
          } else {
            const keyCheck = validateRemotePluginKey(req.remotePluginKey);
            if (!keyCheck.ok) {
              throw new Error(`Invalid remote plugin key: ${keyCheck.reason}`);
            }
            nextPluginKey = keyCheck.pluginKey;
          }
        }

        const nextPoll =
          req.pollIntervalSeconds !== undefined
            ? clampRemotePollIntervalSeconds(req.pollIntervalSeconds)
            : current.pollIntervalSeconds;

        state = {
          ...state,
          config: {
            ...state.config,
            remoteControl: {
              mode: nextMode,
              environment: nextEnv,
              remotePluginKey: nextPluginKey,
              pollIntervalSeconds: nextPoll,
            },
          },
        };

        lastSeenSettingsOperatingMode = nextMode;
        lastSeenSettingsRemoteEnv = nextEnv ?? '';
        if (orca.settings.set) {
          await orca.settings.set('operatingMode', nextMode).catch(() => {});
          await orca.settings.set('remoteEnvironment', nextEnv ?? '').catch(() => {});
        }

        latestRemoteDashboard = null;
        lastRemoteSyncAt = null;
        remoteConnected = false;
        remotePluginKeyResolved = null;
        remotePluginStatus = null;
        remoteLastError = null;
        remoteProxy.clearCachedPluginKey();

        await persistState(now);
        await runTick(true);
        return isRemoteControlMode() ? buildRemoteFallbackDashboard(Date.now()) : buildDashboard(Date.now());
      }),
      handleRemoteAware('dashboard.get', async () => buildDashboard(Date.now())),
      panelsApi.handle('worker.open', async (input) => {
        if (isRemoteControlMode()) {
          const localOpen = await openRemoteWorkspaceLocally(input);
          if (!localOpen.opened) {
            throw new Error(localOpen.error ?? 'Failed to open workspace on this Orca window');
          }
          return buildRemoteFallbackDashboard(Date.now());
        }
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
      handleRemoteAware('worker.dismiss', async (input) => {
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
      handleRemoteAware('coordinator.stopNow', async (input) => {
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
      handleRemoteAware('standalone.stopNow', async (input) => {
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
        if (res.ok) {
          const now = Date.now();
          const meta = latestStandaloneChats.find((c) => c.sessionId === sessionId);
          const prev = (state.trackedStandaloneChats ?? {})[sessionId];
          state = {
            ...state,
            trackedStandaloneChats: {
              ...(state.trackedStandaloneChats ?? {}),
              [sessionId]: {
                sessionId,
                repo: meta?.projectName ?? prev?.repo ?? (typeof req.projectName === 'string' ? req.projectName : null),
                workspace: meta?.workspaceName ?? prev?.workspace ?? null,
                worktreeId: meta?.worktreeId ?? prev?.worktreeId ?? null,
                title: meta?.threadTitle ?? prev?.title ?? null,
                agent: meta?.agent ?? prev?.agent ?? null,
                stopSentAt: prev?.stopSentAt ?? now,
                stopConfirmedAt: meta?.state === 'done' ? now : null,
                stopAttempts: (prev?.stopAttempts ?? 0) + 1,
                lastStopAttemptAt: now,
                resumeAttempts: prev?.resumeAttempts ?? 0,
                lastResumeAttemptAt: prev?.lastResumeAttemptAt ?? null,
                holdReason: 'manual_standalone_stop_now',
                lastError: null,
              },
            },
          };
        }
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
      handleRemoteAware('standalone.dismiss', async (input) => {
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
      handleRemoteAware('refresh.now', async () => {
        await runTick(true);
        return buildDashboard(Date.now());
      }),
      handleRemoteAware('guard.forceRestartAndResume', async () => {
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

        // 1b. Lift any active manual pause targets so Force Restart & Resume truly resumes stopped projects
        if (state.manualPausedTargets.length > 0) {
          state = { ...state, manualPausedTargets: [] };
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
        // Retired / rotation-fenced Runs and Runs whose coordinator session is retired are skipped:
        // a force restart must never revive an old generation (anti dual-execution).
        const isWakeFenced = (runId: string, worktreeId: string | null): boolean =>
          blockedCoordinatorWakeReason(runId, worktreeId) !== null;
        for (const w of latestWorkers) {
          if (w.role !== 'worker') continue;
          if (w.outcome !== 'in_progress' || w.activity !== 'done') continue;
          if (allowlist.length > 0 && !allowlist.includes(w.runId)) continue;
          if (isWakeFenced(w.runId, w.worktreeId)) continue;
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
          if (isWakeFenced(rec.runId, rec.worktreeId)) continue;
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

        // 3b. Also resume any tracked standalone chats still in standby AND any recently updated
        //     `done` non-retired chat explicitly waiting for Usage Guard's resume prompt.
        const fencedOrRetiredSessions = collectFencedOrRetiredSessionIds(rotationEngine);
        const liveSessionsRes = await orchBridge.listAgentSessionMetadataStrict().catch(() => null);
        const liveSessionsMap = liveSessionsRes?.ok ? liveSessionsRes.sessions : new Map();
        const standaloneResumeTargets = new Map<
          string,
          { label: string; worktreeId: string | null; agent: string | null }
        >();
        const nextStandaloneAfterResume: Record<string, TrackedStandaloneChat> = {
          ...(state.trackedStandaloneChats ?? {}),
        };
        for (const [sid, rec] of Object.entries(nextStandaloneAfterResume)) {
          if (fencedOrRetiredSessions.has(sid)) continue;
          const live = liveSessionsMap.get(sid);
          if (live && live.state !== 'done' && live.state !== 'idle') continue;
          standaloneResumeTargets.set(sid, {
            label: rec.repo ?? sid,
            worktreeId: rec.worktreeId,
            agent: rec.agent,
          });
        }
        const ORPHAN_LOOKBACK_MS = 48 * 60 * 60_000;
        for (const meta of liveSessionsMap.values()) {
          const sid = meta.orcaSessionId;
          if (standaloneResumeTargets.has(sid)) continue;
          if (fencedOrRetiredSessions.has(sid)) continue;
          if (meta.kind !== 'chat') continue;
          if (meta.state !== 'done' && meta.state !== 'idle') continue;
          if (meta.repo && meta.repo.toLowerCase() === 'usage-guard') continue;
          if (meta.updatedAt !== null && now - meta.updatedAt > ORPHAN_LOOKBACK_MS) continue;
          if (!isWaitingForUsageGuardResume(meta.lastAssistantMessage)) continue;
          standaloneResumeTargets.set(sid, {
            label: meta.repo ?? sid,
            worktreeId: meta.worktreeId,
            agent: meta.agent,
          });
        }

        let resumedStandalone = 0;
        const failedStandalone: string[] = [];
        for (const [sid, target] of standaloneResumeTargets) {
          const identity = inferOrchestrationWorkerIdentity(target.agent, null, claudeRoutedToZai);
          const policy = evaluateProviderPolicy(identity.provider, identity.harness, sid, identity, now);
          if (policy.shouldStop) {
            failedStandalone.push(`${target.label}(policy_stopped)`);
            continue;
          }
          if (collectFencedOrRetiredSessionIds(rotationEngine).has(sid)) {
            continue;
          }
          const sent = await orchBridge.sendAgentMessage(sid, STANDALONE_RESUME_PROMPT, {
            now: false,
          });
          if (sent.ok) {
            resumedStandalone += 1;
            delete nextStandaloneAfterResume[sid];
            audit.record({
              eventKind: 'orchestration_resume',
              targetRef: sid,
              reasonCodes: ['force_restart_standalone_resumed'],
              outcome: `Resumed waiting standalone chat ${target.label} via Force Restart & Resume`,
              dryRun: state.config.dryRun,
            });
          } else {
            failedStandalone.push(target.label);
          }
        }
        state = { ...state, trackedStandaloneChats: nextStandaloneAfterResume };

        audit.record({
          eventKind: 'system',
          targetRef: 'worker',
          reasonCodes: ['manual_force_restart_and_resume'],
          outcome: `Manual force restart triggered (wokeRuns=${wokeRuns}/${wakeByRun.size}, resumedStandalone=${resumedStandalone}/${standaloneResumeTargets.size}${failedRuns.length > 0 ? `, failedRuns=${failedRuns.join(',')}` : ''}${failedStandalone.length > 0 ? `, failedStandalone=${failedStandalone.join(',')}` : ''}); reloading plugin`,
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
      handleRemoteAware('config.patch', async (input) => {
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
      handleRemoteAware('schedule.upsert', async (input) => {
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
      handleRemoteAware('schedule.delete', async (input) => {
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
      handleRemoteAware('quota.upsert', async (input) => {
        const rawRule = input as Partial<QuotaRule> | null;
        if (!rawRule || typeof rawRule.id !== 'string' || !rawRule.id.trim() || typeof rawRule.quotaKey !== 'string' || !rawRule.quotaKey.trim()) {
          throw new Error('Invalid quota rule: id and quotaKey are required');
        }
        const pct = Number(rawRule.stopThresholdPercent);
        const boundedPct = Number.isFinite(pct) ? Math.max(10, Math.min(100, Math.round(pct))) : 90;
        const rule: QuotaRule = {
          id: rawRule.id.trim(),
          enabled: rawRule.enabled !== false,
          quotaKey: rawRule.quotaKey.trim(),
          stopThresholdPercent: boundedPct,
        };
        const filtered = state.config.quotaRules.filter((r) => r.id !== rule.id);
        state = {
          ...state,
          config: { ...state.config, quotaRules: [...filtered, rule] },
        };
        await persistState(Date.now());
        await runTick(false);
        return buildDashboard(Date.now());
      }),
      handleRemoteAware('quota.delete', async (input) => {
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
      handleRemoteAware('override.create', async (input) => {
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
      handleRemoteAware('override.revoke', async (input) => {
        const id = typeof input === 'string' ? input : String((input as { id?: string })?.id ?? '');
        state = { ...state, overrides: state.overrides.filter((o) => o.id !== id) };
        await persistState(Date.now());
        await runTick(false);
        return buildDashboard(Date.now());
      }),
      handleRemoteAware('manual.togglePause', async (input) => {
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
      handleRemoteAware('audit.clear', async () => {
        audit.clear();
        await persistState(Date.now());
        return buildDashboard(Date.now());
      }),
      handleRemoteAware('tracked.dismiss', async (input) => {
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
      handleRemoteAware('latch.reset', async (input) => {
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
      handleRemoteAware('run.bindAuthority', async (input) => {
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
      handleRemoteAware('run.unbindAuthority', async (input) => {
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
      handleRemoteAware('context.setConfig', (input) =>
        contextGuardRuntime.handleSetConfig(input),
      ),
      handleRemoteAware('context.hideProject', (input) =>
        contextGuardRuntime.handleHideProject(input),
      ),
      handleRemoteAware('context.addProject', (input) =>
        contextGuardRuntime.handleAddProject(input),
      ),
      handleRemoteAware('context.dismissHealthAlert', (input) =>
        contextGuardRuntime.handleDismissHealthAlert(input),
      ),
      handleRemoteAware('context.runMigrationDryRun', (input) =>
        contextGuardRuntime.handleRunMigrationDryRun(input),
      ),
      handleRemoteAware('context.applyMigration', (input) =>
        contextGuardRuntime.handleApplyMigration(input),
      ),
      handleRemoteAware('context.rollbackMigration', (input) =>
        contextGuardRuntime.handleRollbackMigration(input),
      ),
      handleRemoteAware('context.requestRotation', (input) =>
        contextGuardRuntime.handleRequestRotation(input),
      ),
      handleRemoteAware('context.confirmOldFence', (input) =>
        contextGuardRuntime.handleConfirmOldFence(input),
      ),
      handleRemoteAware('context.cancelRotation', (input) =>
        contextGuardRuntime.handleCancelRotation(input),
      ),
      handleRemoteAware('context.saveSwitchRule', (input) =>
        contextGuardRuntime.handleSaveSwitchRule(input),
      ),
      handleRemoteAware('context.deleteSwitchRule', (input) =>
        contextGuardRuntime.handleDeleteSwitchRule(input),
      ),
      handleRemoteAware('context.requestSwitch', (input) =>
        contextGuardRuntime.handleRequestSwitch(input),
      ),
    );
  }

  // React immediately when a workspace is closed/deleted or created in Orca
  disposables.push(
    orca.events.on('workspace.removed', (ev) => {
      if (isRemoteControlMode()) return;
      const removedPath = typeof ev?.['path'] === 'string' ? ev['path'].trim().replace(/\/+$/, '') : '';
      if (!removedPath) return;
      const canonRemoved = canonicalizeLocalPathSafe(removedPath);
      const removedSet = new Set<string>([removedPath, canonRemoved].filter(Boolean));
      latestOrcaWorkspaces = latestOrcaWorkspaces.filter((w) => {
        const wc = canonicalizeLocalPathSafe(w.path);
        return !removedSet.has(w.path) && !removedSet.has(wc);
      });
      const pruned = rotationEngine.removeCoordinatorBindingsForWorkspace(removedSet);
      latestCoordinators = latestCoordinators.filter((c) => {
        const p = extractWorkspacePathFromWorktreeId(c.worktreeId);
        if (!p) return true;
        return !removedSet.has(p) && !removedSet.has(canonicalizeLocalPathSafe(p));
      });
      if (pruned > 0) {
        const exported = rotationEngine.exportState();
        state = {
          ...state,
          coordinatorGenerations: exported.coordinatorGenerations,
          activeRotations: exported.activeRotations,
          retiredRunIds: [...(exported.retiredRunIds ?? [])],
          retiredSessionIds: [...(exported.retiredSessionIds ?? [])],
        };
        void persistState(Date.now()).catch(() => {});
      }
      if (orca.panels) {
        orca.panels.post('dashboard.updated', buildDashboard(Date.now()));
      }
    }),
    orca.events.on('workspace.created', () => {
      if (isRemoteControlMode()) return;
      void refreshOrcaWorkspacesAndProjects()
        .then(() => {
          if (orca.panels) {
            orca.panels.post('dashboard.updated', buildDashboard(Date.now()));
          }
        })
        .catch(() => {});
    }),
  );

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
