/**
 * Zero-dependency continuous self-monitoring & anomaly detector for Context Guard.
 *
 * Pure deterministic state machine (zero AI calls, zero side effects):
 * - Detects post-sync Git tracked-file dirtying (critical, paired with automatic demotion to observe_only)
 * - Detects prolonged project stalls (unfinished work or dirty tree with 0 workers while NOT paused by Usage Guard)
 * - Detects prolonged telemetry blindness / multi-session ambiguity on actively working coordinators
 * - Detects pilot-metrics ledger disk bloat
 *
 * All transient alerts auto-clear immediately upon recovery; critical post-sync dirty alerts
 * remain surfaced until explicitly dismissed by the operator.
 */

import type { CoordinatorAttribution } from './pilot-telemetry.ts';

export type ContextHealthSeverity = 'warning' | 'critical';

export type ContextHealthAlertCode =
  | 'git_tracked_dirty_after_sync'
  | 'project_stalled'
  | 'telemetry_unobserved_active'
  | 'telemetry_ambiguous_active'
  | 'pilot_ledger_bloated';

export interface ContextHealthAlert {
  readonly id: string;
  readonly severity: ContextHealthSeverity;
  readonly code: ContextHealthAlertCode;
  readonly projectId: string;
  readonly projectName: string;
  readonly detectedAt: number;
  readonly lastObservedAt: number;
  readonly autoDemoted: boolean;
  readonly summary: string;
  readonly detail: string;
}

export interface ContextSelfMonitorSummary {
  readonly healthy: boolean;
  readonly checkedAt: number | null;
  readonly activeAlerts: readonly ContextHealthAlert[];
  readonly totalLedgerBytes: number;
  readonly projectCount: number;
}

export interface ContextSelfMonitorOptions {
  /** Minimum continuous idle duration with unfinished work before raising project_stalled (default: 2h). */
  readonly stallThresholdMs?: number;
  /** Minimum continuous unobserved/ambiguous duration on an active coordinator (default: 10m). */
  readonly telemetryBlindThresholdMs?: number;
  /** Maximum total pilot-metrics directory size in bytes before warning (default: 32 MiB). */
  readonly maxTotalLedgerBytes?: number;
}

export interface ProjectHealthEvaluationInput {
  readonly projectId: string;
  readonly projectName: string;
  readonly projectMode: 'observe_only' | 'dry_run' | 'active';
  readonly now: number;
  readonly coordinatorState: string | null;
  readonly activeWorkersCount: number | null;
  readonly completedCount: number | null;
  readonly inProgressCount: number | null;
  readonly pendingCount: number | null;
  readonly attribution: CoordinatorAttribution;
  readonly isPausedByGuard: boolean;
  readonly dirtyTrackedCount?: number | null;
}

export interface PostSyncGitDirtyInput {
  readonly projectId: string;
  readonly projectName: string;
  readonly newlyDirtiedPaths: readonly string[];
  readonly autoDemoted: boolean;
  readonly now: number;
}

interface ProjectTrackerState {
  lastCompletedCount: number | null;
  stallSinceAt: number | null;
  unobservedSinceAt: number | null;
  ambiguousSinceAt: number | null;
  lastCheckedAt: number;
}

export const DEFAULT_STALL_THRESHOLD_MS = 2 * 60 * 60 * 1000;
export const DEFAULT_TELEMETRY_BLIND_THRESHOLD_MS = 10 * 60 * 1000;
export const DEFAULT_MAX_TOTAL_LEDGER_BYTES = 32 * 1024 * 1024;
const MAX_ACTIVE_ALERTS = 20;

function formatDurationMinutes(ms: number): string {
  const mins = Math.max(1, Math.round(ms / 60_000));
  if (mins >= 60) {
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return m > 0 ? `${h}h ${m}m` : `${h}h`;
  }
  return `${mins}m`;
}

function formatMiB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

export class ContextSelfMonitor {
  private readonly stallThresholdMs: number;
  private readonly telemetryBlindThresholdMs: number;
  private readonly maxTotalLedgerBytes: number;
  private readonly trackers = new Map<string, ProjectTrackerState>();
  private readonly alerts = new Map<string, ContextHealthAlert>();
  private totalLedgerBytes = 0;
  private lastCheckedAt: number | null = null;

  constructor(options?: ContextSelfMonitorOptions) {
    this.stallThresholdMs = Math.max(
      60_000,
      options?.stallThresholdMs ?? DEFAULT_STALL_THRESHOLD_MS,
    );
    this.telemetryBlindThresholdMs = Math.max(
      60_000,
      options?.telemetryBlindThresholdMs ?? DEFAULT_TELEMETRY_BLIND_THRESHOLD_MS,
    );
    this.maxTotalLedgerBytes = Math.max(
      1024 * 1024,
      options?.maxTotalLedgerBytes ?? DEFAULT_MAX_TOTAL_LEDGER_BYTES,
    );
  }

  private upsertAlert(alert: ContextHealthAlert): ContextHealthAlert {
    const existing = this.alerts.get(alert.id);
    const merged: ContextHealthAlert = existing
      ? {
          ...alert,
          detectedAt: existing.detectedAt,
          autoDemoted: existing.autoDemoted || alert.autoDemoted,
        }
      : alert;
    this.alerts.set(merged.id, merged);
    return merged;
  }

  recordPostSyncGitDirty(input: PostSyncGitDirtyInput): ContextHealthAlert {
    this.lastCheckedAt = input.now;
    const pathsPreview = input.newlyDirtiedPaths.slice(0, 5).join(', ');
    const extraCount =
      input.newlyDirtiedPaths.length > 5 ? ` (+${input.newlyDirtiedPaths.length - 5} more)` : '';
    const alertId = `git_dirty:${input.projectId}`;
    return this.upsertAlert({
      id: alertId,
      severity: 'critical',
      code: 'git_tracked_dirty_after_sync',
      projectId: input.projectId,
      projectName: input.projectName,
      detectedAt: input.now,
      lastObservedAt: input.now,
      autoDemoted: input.autoDemoted,
      summary: input.autoDemoted
        ? `${input.projectName}: auto-demoted to observe_only after tracked files changed`
        : `${input.projectName}: tracked files changed after handoff sync`,
      detail: `Newly modified Git-tracked path(s): ${pathsPreview}${extraCount}`,
    });
  }

  evaluateProjectSample(input: ProjectHealthEvaluationInput): void {
    this.lastCheckedAt = input.now;
    const tracker: ProjectTrackerState = this.trackers.get(input.projectId) ?? {
      lastCompletedCount: input.completedCount,
      stallSinceAt: null,
      unobservedSinceAt: null,
      ambiguousSinceAt: null,
      lastCheckedAt: input.now,
    };
    tracker.lastCheckedAt = input.now;

    const normState = (input.coordinatorState ?? '').trim().toLowerCase();
    const isWorking = normState === 'working';
    const activeWorkers = input.activeWorkersCount ?? 0;
    const completedAdvanced =
      input.completedCount !== null &&
      tracker.lastCompletedCount !== null &&
      input.completedCount > tracker.lastCompletedCount;

    if (input.completedCount !== null) {
      tracker.lastCompletedCount = input.completedCount;
    }

    // 1. Stall detection (suppressed during intentional Usage Guard pauses or active execution)
    const stallAlertId = `stall:${input.projectId}`;
    const hasUnfinishedTasks =
      (input.inProgressCount ?? 0) > 0 || (input.pendingCount ?? 0) > 0;
    const hasActiveModeDirtyTree =
      input.projectMode === 'active' &&
      typeof input.dirtyTrackedCount === 'number' &&
      input.dirtyTrackedCount > 0;

    if (input.isPausedByGuard || isWorking || activeWorkers > 0 || completedAdvanced) {
      tracker.stallSinceAt = null;
      this.alerts.delete(stallAlertId);
    } else if (
      input.activeWorkersCount === 0 &&
      (hasUnfinishedTasks || hasActiveModeDirtyTree)
    ) {
      if (tracker.stallSinceAt === null) {
        tracker.stallSinceAt = input.now;
      }
      const stalledMs = input.now - tracker.stallSinceAt;
      if (stalledMs >= this.stallThresholdMs) {
        const parts: string[] = [];
        if ((input.inProgressCount ?? 0) > 0) parts.push(`in_progress=${input.inProgressCount}`);
        if ((input.pendingCount ?? 0) > 0) parts.push(`pending=${input.pendingCount}`);
        if (typeof input.dirtyTrackedCount === 'number' && input.dirtyTrackedCount > 0) {
          parts.push(`dirty_tracked=${input.dirtyTrackedCount}`);
        }
        this.upsertAlert({
          id: stallAlertId,
          severity: 'warning',
          code: 'project_stalled',
          projectId: input.projectId,
          projectName: input.projectName,
          detectedAt: tracker.stallSinceAt,
          lastObservedAt: input.now,
          autoDemoted: false,
          summary: `${input.projectName}: no progress for ${formatDurationMinutes(stalledMs)}`,
          detail: `0 active workers while not paused by Usage Guard (${parts.join(', ')})`,
        });
      }
    } else {
      tracker.stallSinceAt = null;
      this.alerts.delete(stallAlertId);
    }

    // 2. Telemetry blindness / ambiguity detection (ONLY when coordinator or workers are active)
    const unobservedAlertId = `unobserved:${input.projectId}`;
    const ambiguousAlertId = `ambiguous:${input.projectId}`;
    const isActiveExecution = isWorking || activeWorkers > 0;

    if (!isActiveExecution) {
      tracker.unobservedSinceAt = null;
      tracker.ambiguousSinceAt = null;
      this.alerts.delete(unobservedAlertId);
      this.alerts.delete(ambiguousAlertId);
    } else if (input.attribution === 'unobserved') {
      tracker.ambiguousSinceAt = null;
      this.alerts.delete(ambiguousAlertId);
      if (tracker.unobservedSinceAt === null) {
        tracker.unobservedSinceAt = input.now;
      }
      const blindMs = input.now - tracker.unobservedSinceAt;
      if (blindMs >= this.telemetryBlindThresholdMs) {
        this.upsertAlert({
          id: unobservedAlertId,
          severity: 'warning',
          code: 'telemetry_unobserved_active',
          projectId: input.projectId,
          projectName: input.projectName,
          detectedAt: tracker.unobservedSinceAt,
          lastObservedAt: input.now,
          autoDemoted: false,
          summary: `${input.projectName}: active coordinator unobserved for ${formatDurationMinutes(blindMs)}`,
          detail: `Coordinator state=${normState || 'unknown'}, activeWorkers=${activeWorkers}, attribution=unobserved`,
        });
      }
    } else if (input.attribution === 'ambiguous_multi_session') {
      tracker.unobservedSinceAt = null;
      this.alerts.delete(unobservedAlertId);
      if (tracker.ambiguousSinceAt === null) {
        tracker.ambiguousSinceAt = input.now;
      }
      const ambigMs = input.now - tracker.ambiguousSinceAt;
      if (ambigMs >= this.telemetryBlindThresholdMs) {
        this.upsertAlert({
          id: ambiguousAlertId,
          severity: 'warning',
          code: 'telemetry_ambiguous_active',
          projectId: input.projectId,
          projectName: input.projectName,
          detectedAt: tracker.ambiguousSinceAt,
          lastObservedAt: input.now,
          autoDemoted: false,
          summary: `${input.projectName}: ambiguous multi-session attribution for ${formatDurationMinutes(ambigMs)}`,
          detail: `Multiple candidate sessions share the workspace; attribution failed closed to avoid misattribution`,
        });
      }
    } else {
      tracker.unobservedSinceAt = null;
      tracker.ambiguousSinceAt = null;
      this.alerts.delete(unobservedAlertId);
      this.alerts.delete(ambiguousAlertId);
    }

    this.trackers.set(input.projectId, tracker);
  }

  evaluateLedgerDiskUsage(totalBytes: number, now: number): void {
    this.lastCheckedAt = now;
    this.totalLedgerBytes = Math.max(0, Number.isFinite(totalBytes) ? totalBytes : 0);
    const alertId = 'ledger_bloat:global';
    if (this.totalLedgerBytes > this.maxTotalLedgerBytes) {
      this.upsertAlert({
        id: alertId,
        severity: 'warning',
        code: 'pilot_ledger_bloated',
        projectId: '*',
        projectName: 'Pilot Metrics',
        detectedAt: now,
        lastObservedAt: now,
        autoDemoted: false,
        summary: `Pilot metrics storage is ${formatMiB(this.totalLedgerBytes)} (limit ${formatMiB(this.maxTotalLedgerBytes)})`,
        detail: `Check ~/.local/share/usage-guard/pilot-metrics/ rotation and compaction`,
      });
    } else {
      this.alerts.delete(alertId);
    }
  }

  pruneRemovedProjects(activeProjectIds: ReadonlySet<string>): void {
    for (const projectId of Array.from(this.trackers.keys())) {
      if (!activeProjectIds.has(projectId)) {
        this.trackers.delete(projectId);
      }
    }
    for (const [id, alert] of Array.from(this.alerts.entries())) {
      if (alert.projectId === '*') continue;
      if (alert.code === 'git_tracked_dirty_after_sync') continue;
      if (!activeProjectIds.has(alert.projectId)) {
        this.alerts.delete(id);
      }
    }
  }

  dismissAlert(alertId: string): boolean {
    const trimmed = typeof alertId === 'string' ? alertId.trim() : '';
    if (!trimmed) return false;
    return this.alerts.delete(trimmed);
  }

  getSummary(): ContextSelfMonitorSummary {
    const sorted = Array.from(this.alerts.values())
      .sort((a, b) => {
        if (a.severity !== b.severity) {
          return a.severity === 'critical' ? -1 : 1;
        }
        return b.lastObservedAt - a.lastObservedAt;
      })
      .slice(0, MAX_ACTIVE_ALERTS);

    return {
      healthy: sorted.length === 0,
      checkedAt: this.lastCheckedAt,
      activeAlerts: sorted,
      totalLedgerBytes: this.totalLedgerBytes,
      projectCount: this.trackers.size,
    };
  }
}
