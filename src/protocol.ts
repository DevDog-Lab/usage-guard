/**
 * Shared Panel <-> Worker RPC protocol types for Usage Guard.
 * All payloads are plain JSON values (zero secrets).
 */
import type { AgentModelDescriptor } from './adapters/execution/orchestration-cli.ts';
import type { DiscoveredRemoteEnvironment } from './adapters/execution/remote-proxy.ts';
import type { AgentCapabilityMatrixEntry } from './adapters/usage/types.ts';
import type { AuditEntry } from './core/audit.ts';
import type {
  ContextHealthAlert,
  ContextSelfMonitorSummary,
} from './core/context-self-monitor.ts';
import type { ContextObservation } from './core/context-types.ts';
import type {
  CoordinatorSwitchRule,
  SwitchHistoryEntry,
  SwitchOriginRecord,
} from './core/coordinator-switch.ts';
import type {
  CoordinatorGenerationBinding,
  GenerationRotationRecord,
} from './core/generation-rotation.ts';
import type {
  ContextGuardConfig,
  GuardOperatingMode,
  PersistedUserConfig,
  ProjectMigrationStatus,
} from './core/store.ts';
import type {
  FreshnessAssessment,
  QuotaLatchState,
  TemporaryOverride,
  UsageSnapshot,
} from './core/types.ts';
import type { StatusBarStateKind } from './ui/status-bar.ts';

export interface PanelWorkerView {
  readonly dispatchId: string;
  readonly runId: string;
  readonly taskId: string | null;
  readonly worktreeId: string | null;
  readonly terminalHandle: string | null;
  readonly projectName: string | null;
  readonly workspaceName: string | null;
  readonly threadTitle: string | null;
  readonly agent: string | null;
  readonly model: string | null;
  readonly surfaceClass:
    | 'orchestration_chat_worker'
    | 'orchestration_terminal_worker'
    | 'coordinator_chat'
    | 'standalone_chat'
    | 'standalone_terminal';
  readonly state: string;
  readonly controllable: boolean;
  readonly trackedByGuard: boolean;
  readonly stopConfirmed: boolean;
  readonly replacementDispatchId: string | null;
  readonly resumeUncertain: boolean;
  readonly holdReason: string | null;
  readonly stopReasons: readonly string[];
  readonly lastError: string | null;
}

export interface LegacyComparisonSummary {
  readonly active: boolean;
  readonly legacyStopActive: boolean;
  readonly legacyResumeActive: boolean;
  readonly launchAgentLoaded: boolean;
  readonly heartbeatAgeMs: number | null;
  readonly pendingLegacyHolds: readonly string[];
  readonly reason: string;
}

export interface UsageWithFreshness {
  readonly snapshot: UsageSnapshot;
  readonly freshness: FreshnessAssessment;
}

export interface ScheduledResetCheckView {
  readonly provider: string;
  readonly quotaKey: string;
  readonly windowKind: 'session' | 'daily' | 'weekly' | 'monthly' | 'other';
  readonly nextCheckAt: number | null;
  readonly lastCheckedAt: number | null;
}

export interface GuardHealthSummary {
  readonly healthy: boolean;
  readonly storageHealthy: boolean;
  readonly startedAt: number;
  readonly lastTickAt: number | null;
  readonly lastUsageReadAt: number | null;
  readonly lastResetCheckAt: number | null;
  readonly lastResetCheckStatus: 'ok' | 'warning' | 'error' | null;
  readonly lastResetCheckSummary: string | null;
  readonly nextResetCheckAt: number | null;
  readonly nextResetCheckProvider: string | null;
  readonly scheduledResetChecks: readonly ScheduledResetCheckView[];
}

export interface PanelCoordinatorView {
  readonly runId: string;
  readonly projectName: string | null;
  readonly workspaceName: string | null;
  readonly worktreeId: string | null;
  readonly sessionId: string | null;
  readonly agent: string | null;
  readonly state: string | null;
  readonly threadTitle: string | null;
  readonly activeWorkerCount: number;
}

export interface PanelStandaloneChatView {
  readonly sessionId: string;
  readonly projectName: string | null;
  readonly workspaceName: string | null;
  readonly worktreeId: string | null;
  readonly agent: string | null;
  readonly state: string | null;
  readonly threadTitle: string | null;
  readonly trackedByGuard: boolean;
  readonly stopConfirmed: boolean;
  readonly holdReason: string | null;
}

export interface ProjectMigrationSummaryView {
  readonly projectRoot: string;
  readonly status: ProjectMigrationStatus;
  readonly lastDryRunAt: number | null;
  readonly lastAppliedAt: number | null;
  readonly backupManifestPath: string | null;
  readonly estimatedTokenSavings: number | null;
  readonly lastError: string | null;
  readonly conflictsCount: number;
}

export interface ContextGuardEfficacyView {
  readonly zeroChangeSkips: number;
  readonly archivedTasksCount: number;
  readonly estimatedMigrationSavingsTokens: number;
  readonly monitoringAiCalls: 0;
}

export interface DiscoveredProjectView {
  readonly projectKey: string;
  readonly displayName: string;
  readonly workspaceName: string | null;
  readonly worktreeId: string | null;
}

export interface HarnessUpstreamCapabilityView {
  readonly harness: string;
  readonly isolatedTelemetryVerified: boolean;
  readonly nativeChatPreBlockAvailable: boolean;
  readonly launchAccountFlagSupported: boolean;
  readonly runtimeAccountObservable: boolean;
  readonly productionAutoSwitchStatus: 'ready' | 'blocked_upstream';
  readonly reason: string;
}

export interface RotationAdvisoryView {
  readonly projectId: string;
  readonly runId: string;
  readonly sessionId: string | null;
  readonly harness: string;
  readonly evaluatedAt: number;
  readonly action: string;
  readonly reason: string;
  readonly contextTokens: number | null;
  readonly compactionCount: number | null;
  readonly cacheHitRatio: number | null;
  readonly autoRotationDisabled: boolean;
}

export interface ContextGuardDashboardSummary {
  readonly config: ContextGuardConfig;
  readonly coordinatorBindings: readonly CoordinatorGenerationBinding[];
  readonly observations: readonly ContextObservation[];
  readonly rotations: readonly GenerationRotationRecord[];
  readonly migrations: readonly ProjectMigrationSummaryView[];
  readonly efficacy: ContextGuardEfficacyView;
  readonly availableModels?: Record<string, readonly AgentModelDescriptor[]>;
  readonly discoveredProjects?: readonly DiscoveredProjectView[];
  readonly availableOrcaProjects?: readonly DiscoveredProjectView[];
  readonly switchRules?: readonly CoordinatorSwitchRule[];
  readonly switchOrigins?: readonly SwitchOriginRecord[];
  readonly switchHistory?: readonly SwitchHistoryEntry[];
  readonly upstreamCapabilities?: readonly HarnessUpstreamCapabilityView[];
  readonly advisoryRecommendations?: readonly RotationAdvisoryView[];
  readonly selfMonitor?: ContextSelfMonitorSummary;
}

export type { ContextHealthAlert, ContextSelfMonitorSummary };

export interface RemoteControlStatusView {
  readonly mode: GuardOperatingMode;
  readonly environment: string | null;
  readonly remotePluginKey: string | null;
  readonly pollIntervalSeconds: number;
  readonly connected: boolean;
  readonly remoteMachineName: string | null;
  readonly remotePluginStatus: string | null;
  readonly lastSyncedAt: number | null;
  readonly lastError: string | null;
  readonly availableEnvironments: readonly DiscoveredRemoteEnvironment[];
}

export interface DashboardSnapshot {
  readonly generatedAt: number;
  readonly statusKind: StatusBarStateKind;
  readonly health: GuardHealthSummary;
  readonly config: PersistedUserConfig;
  readonly legacyConflict: LegacyComparisonSummary;
  readonly usage: readonly UsageWithFreshness[];
  readonly latches: readonly QuotaLatchState[];
  readonly workers: readonly PanelWorkerView[];
  readonly coordinators: readonly PanelCoordinatorView[];
  readonly standaloneChats?: readonly PanelStandaloneChatView[];
  readonly overrides: readonly TemporaryOverride[];
  readonly manualPausedTargets: readonly string[];
  readonly nextTransitionAt: number | null;
  readonly activeScheduleRuleIds?: readonly string[];
  readonly supportMatrix: readonly AgentCapabilityMatrixEntry[];
  readonly auditEntries: readonly AuditEntry[];
  readonly lastError: string | null;
  readonly contextGuard?: ContextGuardDashboardSummary;
  /** Local client's Remote Control Mode state (always stamped locally, never overwritten by remote snapshots). */
  readonly remoteControl?: RemoteControlStatusView;
}
