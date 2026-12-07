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
  readonly checkedAt: number | null;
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
  readonly storageHealthy: boolean;
  readonly effectiveError: string | null;
  readonly configEnabled: boolean;
  readonly dryRun: boolean;
  readonly now: number;
}

export interface EvaluatePostResetHealthResult {
  readonly nextState: PersistedHealthMonitorState;
  readonly events: readonly PostResetHealthCheckEvent[];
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

export function evaluatePostResetHealthChecks(
  input: EvaluatePostResetHealthInput,
): EvaluatePostResetHealthResult {
  const {
    prevState,
    snapshots,
    freshnessByProvider,
    trackedWorkers,
    storageHealthy,
    effectiveError,
    configEnabled,
    dryRun,
    now,
  } = input;

  const nextTargets: Record<string, ResetCheckTarget> = { ...prevState.resetTargets };
  const events: PostResetHealthCheckEvent[] = [];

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
  }

  // 2. Register or refresh upcoming 5-hour / session reset targets from current snapshots
  for (const snap of snapshots) {
    if (snap.status !== 'ok') continue;
    for (const win of snap.windows) {
      const isSessionOr5h = win.windowKind === 'session' || win.windowMinutes === 300;
      if (!isSessionOr5h) continue;
      if (win.resetsAt === null || !Number.isFinite(win.resetsAt)) continue;
      if (win.resetsAt <= now) continue;

      const existing = nextTargets[win.quotaKey];
      if (!existing || existing.resetsAt !== win.resetsAt) {
        nextTargets[win.quotaKey] = {
          quotaKey: win.quotaKey,
          provider: snap.provider,
          resetsAt: win.resetsAt,
          checkedAt: null,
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
  };
}
