/**
 * Post-reset automatic health monitor (zero-token, persistent, plugin-native).
 *
 * Tracks each 5-hour / session quota window's `resetsAt` timestamp and triggers
 * an automatic health verification `RESET_CHECK_DELAY_MS` (1 minute) after the
 * window resets. Anomalies emit desktop notifications; healthy checks are logged
 * silently to the in-plugin audit log and reflected in the UI health badge.
 */
import type { FreshnessAssessment, UsageSnapshot } from './types.ts';

export const RESET_CHECK_DELAY_MS = 60_000;

export type HealthCheckSeverity = 'ok' | 'warning' | 'error';

export interface ResetCheckTarget {
  readonly quotaKey: string;
  readonly provider: string;
  readonly resetsAt: number;
  readonly peakUsedPercent: number;
  readonly checkedAt: number | null;
}

export interface UntrackedIdleWorkerView {
  readonly dispatchId: string;
  readonly runId: string;
  readonly worktreeId: string | null;
  readonly taskId: string | null;
  readonly provider: string;
}

export interface CoordinatorWakeRequest {
  readonly runId: string;
  readonly worktreeId: string | null;
  readonly provider: string;
  readonly quotaKey: string;
  readonly peakUsedPercent: number;
  readonly dispatchIds: readonly string[];
}

export interface PersistedHealthMonitorState {
  readonly resetTargets: Record<string, ResetCheckTarget>;
  readonly lastResetCheckAt: number | null;
  readonly lastResetCheckStatus: HealthCheckSeverity | null;
  readonly lastResetCheckSummary: string | null;
}

export interface TrackedWorkerHealthView {
  readonly dispatchId: string;
  readonly provider: string;
  readonly stopConfirmedAt: number | null;
  readonly replacementDispatchId: string | null;
  readonly resumeUncertain: boolean;
  readonly resumeError: string | null;
}

export interface PostResetHealthCheckEvent {
  readonly quotaKey: string;
  readonly provider: string;
  readonly resetsAt: number;
  readonly severity: HealthCheckSeverity;
  readonly reasonCodes: readonly string[];
  readonly outcome: string;
  readonly shouldNotify: boolean;
}

export interface EvaluatePostResetHealthInput {
  readonly prevState: PersistedHealthMonitorState;
  readonly snapshots: readonly UsageSnapshot[];
  readonly freshnessByProvider: ReadonlyMap<string, FreshnessAssessment>;
  readonly trackedWorkers: readonly TrackedWorkerHealthView[];
  readonly untrackedIdleWorkers?: readonly UntrackedIdleWorkerView[];
  readonly thresholdByQuotaKey?: ReadonlyMap<string, number>;
  readonly storageHealthy: boolean;
  readonly effectiveError: string | null;
  readonly configEnabled: boolean;
  readonly dryRun: boolean;
  readonly now: number;
}

export interface EvaluatePostResetHealthResult {
  readonly nextState: PersistedHealthMonitorState;
  readonly events: readonly PostResetHealthCheckEvent[];
  readonly coordinatorWakeRequests: readonly CoordinatorWakeRequest[];
}

export function createDefaultHealthMonitorState(): PersistedHealthMonitorState {
  return {
    resetTargets: {},
    lastResetCheckAt: null,
    lastResetCheckStatus: null,
    lastResetCheckSummary: null,
  };
}

export function hasDueResetHealthCheck(
  monitorState: PersistedHealthMonitorState,
  now: number,
): boolean {
  for (const target of Object.values(monitorState.resetTargets)) {
    if (target.checkedAt === null && now >= target.resetsAt + RESET_CHECK_DELAY_MS) {
      return true;
    }
  }
  return false;
}

export function getNextResetHealthCheckTarget(
  monitorState: PersistedHealthMonitorState,
  now: number,
): { readonly at: number; readonly provider: string; readonly quotaKey: string } | null {
  let earliest: { readonly at: number; readonly provider: string; readonly quotaKey: string } | null = null;
  for (const target of Object.values(monitorState.resetTargets)) {
    if (target.checkedAt !== null) continue;
    const dueAt = target.resetsAt + RESET_CHECK_DELAY_MS;
    if (dueAt >= now && (earliest === null || dueAt < earliest.at)) {
      earliest = { at: dueAt, provider: target.provider, quotaKey: target.quotaKey };
    }
  }
  return earliest;
}

export function getNextResetHealthCheckAt(
  monitorState: PersistedHealthMonitorState,
  now: number,
): number | null {
  return getNextResetHealthCheckTarget(monitorState, now)?.at ?? null;
}

export interface ScheduledResetCheckView {
  readonly provider: string;
  readonly quotaKey: string;
  readonly windowKind: 'session' | 'daily' | 'weekly' | 'monthly' | 'other';
  readonly nextCheckAt: number | null;
  readonly lastCheckedAt: number | null;
}

function inferWindowKindFromKey(
  quotaKey: string,
): 'session' | 'daily' | 'weekly' | 'monthly' | 'other' {
  const k = quotaKey.toLowerCase();
  if (k.includes('weekly') || k.endsWith(':week')) return 'weekly';
  if (k.includes('monthly') || k.endsWith(':month')) return 'monthly';
  if (k.includes('daily') || k.endsWith(':day')) return 'daily';
  if (k.includes('session') || k.includes('5h')) return 'session';
  return 'other';
}

/**
 * Returns the next scheduled post-reset health check for every enabled quota rule
 * (e.g. Codex, Antigravity Gemini/3P, Z.ai GLM), preserving providers even when their current
 * window is unused (`resetsAt: null`).
 */
export function getScheduledResetChecks(input: {
  readonly monitorState: PersistedHealthMonitorState;
  readonly snapshots: readonly UsageSnapshot[];
  readonly enabledQuotaKeys: readonly string[];
  readonly now: number;
}): readonly ScheduledResetCheckView[] {
  const { monitorState, snapshots, enabledQuotaKeys, now } = input;
  const seen = new Set<string>();
  const rows: ScheduledResetCheckView[] = [];

  for (const quotaKey of enabledQuotaKeys) {
    if (seen.has(quotaKey)) continue;
    seen.add(quotaKey);
    const provider = quotaKey.split(':')[0] ?? quotaKey;
    const target = monitorState.resetTargets[quotaKey];
    const snap = snapshots.find((s) => s.provider === provider && s.status === 'ok');
    const win = snap?.windows.find((w) => w.quotaKey === quotaKey);
    const windowKind = win?.windowKind ?? inferWindowKindFromKey(quotaKey);
    let nextCheckAt: number | null = null;
    if (target && target.checkedAt === null && target.resetsAt + RESET_CHECK_DELAY_MS >= now) {
      nextCheckAt = target.resetsAt + RESET_CHECK_DELAY_MS;
    } else if (win && win.resetsAt !== null && Number.isFinite(win.resetsAt) && win.resetsAt > now) {
      nextCheckAt = win.resetsAt + RESET_CHECK_DELAY_MS;
    }
    rows.push({
      provider,
      quotaKey,
      windowKind,
      nextCheckAt,
      lastCheckedAt: target?.checkedAt ?? null,
    });
  }

  return rows.sort((a, b) => {
    if (a.nextCheckAt !== null && b.nextCheckAt !== null) return a.nextCheckAt - b.nextCheckAt;
    if (a.nextCheckAt !== null) return -1;
    if (b.nextCheckAt !== null) return 1;
    return a.quotaKey.localeCompare(b.quotaKey);
  });
}

export function evaluatePostResetHealthChecks(
  input: EvaluatePostResetHealthInput,
): EvaluatePostResetHealthResult {
  const {
    prevState,
    snapshots,
    freshnessByProvider,
    trackedWorkers,
    untrackedIdleWorkers = [],
    thresholdByQuotaKey,
    storageHealthy,
    effectiveError,
    configEnabled,
    dryRun,
    now,
  } = input;

  const nextTargets: Record<string, ResetCheckTarget> = { ...prevState.resetTargets };
  const events: PostResetHealthCheckEvent[] = [];
  const coordinatorWakeRequests: CoordinatorWakeRequest[] = [];

  let lastResetCheckAt = prevState.lastResetCheckAt;
  let lastResetCheckStatus = prevState.lastResetCheckStatus;
  let lastResetCheckSummary = prevState.lastResetCheckSummary;

  // 1. Evaluate any targets whose `resetsAt + 1m` has been reached
  for (const [quotaKey, target] of Object.entries(nextTargets)) {
    if (target.checkedAt !== null) continue;
    if (now < target.resetsAt + RESET_CHECK_DELAY_MS) continue;

    const snap = snapshots.find((s) => s.provider === target.provider) ?? null;
    const freshness = freshnessByProvider.get(target.provider) ?? null;
    const win = snap?.windows.find((w) => w.quotaKey === quotaKey) ?? null;

    const failedResumes = trackedWorkers.filter(
      (w) =>
        w.provider === target.provider &&
        w.stopConfirmedAt !== null &&
        (w.resumeUncertain || w.resumeError !== null),
    );

    const reasonCodes: string[] = [];
    let severity: HealthCheckSeverity = 'ok';

    if (!storageHealthy) {
      reasonCodes.push('storage_unhealthy');
      severity = 'error';
    }
    if (effectiveError !== null) {
      reasonCodes.push('worker_error');
      severity = 'error';
    }
    if (!snap || snap.status !== 'ok') {
      reasonCodes.push('usage_unavailable');
      severity = 'error';
    }
    if (failedResumes.length > 0) {
      reasonCodes.push('resume_failed_or_uncertain');
      severity = 'error';
    }
    if (freshness && (freshness.state === 'stale' || freshness.state === 'unknown')) {
      reasonCodes.push(`freshness_${freshness.state}`);
      if (severity === 'ok') severity = 'warning';
    }

    if (reasonCodes.length === 0) {
      reasonCodes.push('post_reset_ok');
      if (!configEnabled) reasonCodes.push('guard_disabled');
      if (dryRun) reasonCodes.push('dry_run');
    }

    const pctText =
      win && win.usedPercent !== null ? `${Math.round(win.usedPercent)}%` : 'n/a';
    const freshText = freshness?.state ?? 'unknown';
    const outcome =
      severity === 'ok'
        ? `Post-reset check OK (${target.provider}: ${pctText}, ${freshText}, dryRun=${String(dryRun)})`
        : `Post-reset anomaly (${target.provider}: ${reasonCodes.join(', ')}; usage=${pctText}, ${freshText})`;

    events.push({
      quotaKey,
      provider: target.provider,
      resetsAt: target.resetsAt,
      severity,
      reasonCodes,
      outcome,
      shouldNotify: severity !== 'ok',
    });

    nextTargets[quotaKey] = {
      ...target,
      checkedAt: now,
    };

    lastResetCheckAt = now;
    lastResetCheckStatus = severity;
    lastResetCheckSummary = outcome;

    // If this window reached its threshold (or 100%) and there are untracked idle workers
    // (e.g. stopped by 429 before Usage Guard tracked them), request a coordinator wake per Run
    // so the coordinator can safely resume 429-interrupted workers without overriding intentional pauses.
    const threshold = thresholdByQuotaKey?.get(quotaKey) ?? 85;
    if (
      severity === 'ok' &&
      configEnabled &&
      !dryRun &&
      target.peakUsedPercent >= threshold
    ) {
      const byRun = new Map<string, { worktreeId: string | null; dispatchIds: string[] }>();
      for (const w of untrackedIdleWorkers) {
        if (w.provider !== target.provider) continue;
        const entry = byRun.get(w.runId) ?? { worktreeId: w.worktreeId, dispatchIds: [] };
        if (!entry.worktreeId && w.worktreeId) entry.worktreeId = w.worktreeId;
        entry.dispatchIds.push(w.dispatchId);
        byRun.set(w.runId, entry);
      }
      for (const [runId, info] of byRun) {
        coordinatorWakeRequests.push({
          runId,
          worktreeId: info.worktreeId,
          provider: target.provider,
          quotaKey,
          peakUsedPercent: target.peakUsedPercent,
          dispatchIds: info.dispatchIds,
        });
      }
    }
  }

  // 2. Register or refresh upcoming 5-hour / session reset targets from current snapshots
  for (const snap of snapshots) {
    if (snap.status !== 'ok') continue;
    for (const win of snap.windows) {
      const isSessionOr5h = win.windowKind === 'session' || win.windowMinutes === 300;
      if (!isSessionOr5h) continue;
      if (win.resetsAt === null || !Number.isFinite(win.resetsAt)) continue;
      if (win.resetsAt <= now) continue;

      const observedPct =
        win.usedPercent !== null && Number.isFinite(win.usedPercent) ? win.usedPercent : 0;
      const existing = nextTargets[win.quotaKey];
      if (!existing || existing.resetsAt !== win.resetsAt) {
        nextTargets[win.quotaKey] = {
          quotaKey: win.quotaKey,
          provider: snap.provider,
          resetsAt: win.resetsAt,
          peakUsedPercent: observedPct,
          checkedAt: null,
        };
      } else if (observedPct > existing.peakUsedPercent) {
        nextTargets[win.quotaKey] = {
          ...existing,
          peakUsedPercent: observedPct,
        };
      }
    }
  }

  return {
    nextState: {
      resetTargets: nextTargets,
      lastResetCheckAt,
      lastResetCheckStatus,
      lastResetCheckSummary,
    },
    events,
    coordinatorWakeRequests,
  };
}
