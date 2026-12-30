/**
 * Zero-dependency continuous pilot telemetry ledger.
 *
 * Strictly separates cumulative session counters from interval consumption deltas.
 * Uses append-only per-project NDJSON files (mode 0600 inside mode 0700 directory)
 * with atomic size rotation (20 MiB) and last-line watermark rehydration on startup.
 */

import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { redactSensitiveText } from './audit.ts';

export const PILOT_TELEMETRY_SCHEMA_VERSION = 1 as const;
export const DEFAULT_PILOT_METRICS_DIR = join(
  homedir(),
  '.local',
  'share',
  'usage-guard',
  'pilot-metrics',
);
export const DEFAULT_PILOT_WRITE_INTERVAL_MS = 60_000;
export const DEFAULT_UNCHANGED_HEARTBEAT_INTERVAL_MS = 15 * 60_000;
export const MAX_PILOT_LEDGER_BYTES = 4 * 1024 * 1024;
export const DEFAULT_MAX_ROTATED_ARCHIVES = 2;
const REHYDRATE_TAIL_BYTES = 256 * 1024;

export type CoordinatorAttribution =
  | 'exact_session'
  | 'scratch_key'
  | 'unique_workspace'
  | 'ambiguous_multi_session'
  | 'unobserved';

export type LocalTimeBucket = '00-05' | '06-11' | '12-17' | '18-23';
export type DayOfWeekLabel = 'Sun' | 'Mon' | 'Tue' | 'Wed' | 'Thu' | 'Fri' | 'Sat';

export interface TemporalConditions {
  readonly localTimezone: string;
  readonly localDate: string; // YYYY-MM-DD in host local timezone
  readonly dayOfWeek: DayOfWeekLabel;
  readonly dayOfWeekIndex: number; // 0..6
  readonly isWeekend: boolean;
  readonly localHour: number; // 0..23
  readonly timeBucket: LocalTimeBucket;
}

export interface PilotTelemetryConditions extends TemporalConditions {
  readonly projectMode: 'observe_only' | 'dry_run' | 'active';
  readonly migrationStatus: string | null;
  readonly model: string | null;
  readonly effort: string | null;
  readonly usageLimits: {
    readonly providerStopped: boolean;
    readonly quotaLatched: boolean;
    readonly scheduleStopped: boolean;
    readonly rateLimited: boolean;
    readonly activeStopReasons: readonly string[];
  };
  readonly workContext: {
    readonly workspaceName: string | null;
    readonly runId: string | null;
    readonly activeTaskTitles: readonly string[]; // redacted, max 3 items, max 80 chars each
    readonly activeWorkersCount: number | null;
  };
}

export interface PilotTelemetryConditionsBreakdown {
  readonly byDayOfWeek: Readonly<Record<string, number>>;
  readonly byTimeBucket: Readonly<Record<string, number>>;
  readonly byModelEffort: Readonly<Record<string, number>>;
  readonly byProjectMode: Readonly<Record<string, number>>;
  readonly quotaLimitedSamples: number;
  readonly scheduleStoppedSamples: number;
  readonly rateLimitedSamples: number;
  readonly distinctConditionBuckets: number;
}

export interface PilotTelemetryOccupancy {
  readonly currentContextTokens: number | null;
  readonly modelContextWindow: number | null;
  readonly occupancyRatio: number | null;
}

export interface PilotTelemetryCumulative {
  readonly input: number | null;
  readonly output: number | null;
  readonly cacheRead: number | null;
  readonly cacheWrite: number | null;
  readonly total: number | null;
  readonly compactionCount: number | null;
  readonly mdReadCalls: number | null;
  readonly mdReadChars: number | null;
  readonly mdReadApproxTokens: number | null;
}

export interface PilotTelemetryInterval {
  readonly durationMs: number | null;
  readonly inputDelta: number | null;
  readonly outputDelta: number | null;
  readonly cacheReadDelta: number | null;
  readonly cacheWriteDelta: number | null;
  readonly totalDelta: number | null;
  readonly intervalCacheHitRatio: number | null;
  readonly compactionDelta: number | null;
  readonly mdReadCallsDelta: number | null;
  readonly mdReadCharsDelta: number | null;
  readonly mdReadApproxTokensDelta: number | null;
  readonly counterResetDetected: boolean;
}

export interface PilotTelemetryProviderWindow {
  readonly windowId: string;
  readonly usedPercent: number | null;
  readonly resetsAt: number | null;
}

export interface PilotTelemetryProviderUsage {
  readonly provider: string;
  readonly freshness: string;
  readonly windows: readonly PilotTelemetryProviderWindow[];
}

export interface PilotTelemetryTasks {
  readonly runId: string | null;
  readonly totalTasks: number | null;
  readonly completedCount: number | null;
  readonly completedDelta: number | null;
  readonly failedCount: number | null;
  readonly failedDelta: number | null;
  readonly inProgressCount: number | null;
  readonly pendingCount: number | null;
  readonly activeWorkersCount: number | null;
}

export interface PilotTelemetryAdvisory {
  readonly action: string;
  readonly reason: string;
  readonly autoRotationDisabled: boolean;
}

export interface PilotTelemetryOverhead {
  readonly tickDurationMs: number | null;
  readonly handoffSyncDurationMs: number | null;
  readonly zeroChangeSkips: number;
  readonly zeroChangeSkipsDelta: number | null;
  readonly aiCallsMade: number;
  readonly monitoringAiCalls: 0;
}

export interface PilotTelemetryOtherSession {
  readonly sessionId: string | null;
  readonly worktreeId: string | null;
  readonly model: string | null;
  readonly currentContextTokens: number | null;
}

export interface PilotTelemetryOtherWorkspaceSessions {
  readonly count: number;
  readonly sessions: readonly PilotTelemetryOtherSession[];
}

export interface PilotTelemetrySample {
  readonly schemaVersion: typeof PILOT_TELEMETRY_SCHEMA_VERSION;
  readonly timestamp: number;
  readonly isoTime: string;
  readonly projectId: string;
  readonly phase: 'post_adoption' | 'production';
  readonly attribution: CoordinatorAttribution;
  readonly sessionId: string | null;
  readonly harness: string | null;
  readonly provider: string | null;
  readonly model: string | null;
  readonly effort: string | null;
  readonly occupancy: PilotTelemetryOccupancy;
  readonly cumulative: PilotTelemetryCumulative;
  readonly interval: PilotTelemetryInterval;
  readonly providerUsage: readonly PilotTelemetryProviderUsage[];
  readonly tasks: PilotTelemetryTasks;
  readonly advisory: PilotTelemetryAdvisory | null;
  readonly overhead: PilotTelemetryOverhead;
  readonly otherWorkspaceSessions: PilotTelemetryOtherWorkspaceSessions;
  readonly conditions?: PilotTelemetryConditions;
}

export interface PilotTelemetryWatermark {
  readonly timestamp: number;
  readonly sessionId: string | null;
  readonly cumulative: PilotTelemetryCumulative;
  readonly completedCount: number | null;
  readonly failedCount: number | null;
  readonly zeroChangeSkips: number | null;
  readonly advisoryAction: string | null;
}

export interface PilotTelemetrySummary {
  readonly samplesCount: number;
  readonly totalIntervalDurationMs: number;
  readonly counterResetCount: number;
  readonly intervalInputTokens: number;
  readonly intervalOutputTokens: number;
  readonly intervalCacheReadTokens: number;
  readonly intervalCacheWriteTokens: number;
  readonly intervalTotalTokens: number;
  readonly intervalCacheHitRatio: number | null;
  readonly avgOccupancyTokens: number | null;
  readonly p95OccupancyTokens: number | null;
  readonly peakOccupancyTokens: number | null;
  readonly compactionDelta: number;
  readonly mdReadCallsDelta: number;
  readonly mdReadCharsDelta: number;
  readonly mdReadApproxTokensDelta: number;
  readonly tasksCompletedDelta: number;
  readonly tasksFailedDelta: number;
  readonly avgTickOverheadMs: number | null;
  readonly avgHandoffSyncMs: number | null;
  readonly zeroChangeSkipsDelta: number;
  readonly docOrgAiCalls: number;
  readonly monitoringAiCalls: number;
  readonly ambiguousAttributionCount: number;
  readonly attributionBreakdown: Readonly<Record<CoordinatorAttribution, number>>;
  readonly conditionsBreakdown: PilotTelemetryConditionsBreakdown;
}

export interface RecordPilotTelemetryInput {
  readonly timestamp: number;
  readonly projectId: string;
  readonly phase?: 'post_adoption' | 'production';
  readonly attribution: CoordinatorAttribution;
  readonly sessionId: string | null;
  readonly harness: string | null;
  readonly provider: string | null;
  readonly model: string | null;
  readonly effort: string | null;
  readonly occupancy: PilotTelemetryOccupancy;
  readonly cumulative: PilotTelemetryCumulative;
  readonly providerUsage: readonly PilotTelemetryProviderUsage[];
  readonly tasks: {
    readonly runId: string | null;
    readonly totalTasks: number | null;
    readonly completedCount: number | null;
    readonly failedCount: number | null;
    readonly inProgressCount: number | null;
    readonly pendingCount: number | null;
    readonly activeWorkersCount: number | null;
  };
  readonly advisory: PilotTelemetryAdvisory | null;
  readonly overhead: {
    readonly tickDurationMs: number | null;
    readonly handoffSyncDurationMs: number | null;
    readonly zeroChangeSkips: number;
    readonly aiCallsMade: number;
    readonly monitoringAiCalls?: 0;
  };
  readonly otherWorkspaceSessions: PilotTelemetryOtherWorkspaceSessions;
  readonly conditions?: PilotTelemetryConditions;
}

const DAY_OF_WEEK_LABELS: readonly DayOfWeekLabel[] = [
  'Sun',
  'Mon',
  'Tue',
  'Wed',
  'Thu',
  'Fri',
  'Sat',
];

function classifyTimeBucket(localHour: number): LocalTimeBucket {
  if (localHour < 6) return '00-05';
  if (localHour < 12) return '06-11';
  if (localHour < 18) return '12-17';
  return '18-23';
}

/**
 * Derives deterministic local calendar & time-bucket conditions from an epoch timestamp.
 * Falls back to UTC if the requested or host timezone is unavailable.
 */
export function buildTemporalConditions(
  timestampMs: number,
  timezone?: string,
): TemporalConditions {
  const candidateTz =
    (typeof timezone === 'string' && timezone.trim()) ||
    Intl.DateTimeFormat().resolvedOptions().timeZone ||
    'UTC';

  let resolvedTz = candidateTz;
  let dtf: Intl.DateTimeFormat;
  try {
    dtf = new Intl.DateTimeFormat('en-US', {
      timeZone: resolvedTz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      weekday: 'short',
      hour: '2-digit',
      hourCycle: 'h23',
    });
  } catch {
    resolvedTz = 'UTC';
    dtf = new Intl.DateTimeFormat('en-US', {
      timeZone: 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      weekday: 'short',
      hour: '2-digit',
      hourCycle: 'h23',
    });
  }

  const parts = dtf.formatToParts(new Date(timestampMs));
  const partMap = new Map<string, string>();
  for (const p of parts) {
    partMap.set(p.type, p.value);
  }

  const year = partMap.get('year') ?? '1970';
  const month = partMap.get('month') ?? '01';
  const day = partMap.get('day') ?? '01';
  const rawWeekday = partMap.get('weekday') ?? 'Thu';
  const dowIdx = DAY_OF_WEEK_LABELS.indexOf(rawWeekday as DayOfWeekLabel);
  const dayOfWeekIndex = dowIdx >= 0 ? dowIdx : 0;
  const dayOfWeek = DAY_OF_WEEK_LABELS[dayOfWeekIndex]!;
  const rawHour = Number(partMap.get('hour') ?? '0');
  const localHour = Number.isFinite(rawHour) ? ((Math.floor(rawHour) % 24) + 24) % 24 : 0;

  return {
    localTimezone: resolvedTz,
    localDate: `${year}-${month}-${day}`,
    dayOfWeek,
    dayOfWeekIndex,
    isWeekend: dayOfWeekIndex === 0 || dayOfWeekIndex === 6,
    localHour,
    timeBucket: classifyTimeBucket(localHour),
  };
}

/**
 * Redacts secrets/emails, strips control characters, truncates each title to 80 chars,
 * and caps the returned list to at most 3 items for telemetry hygiene.
 */
export function sanitizeActiveTaskTitles(titles: readonly string[]): readonly string[] {
  const out: string[] = [];
  for (const raw of titles) {
    if (out.length >= 3) break;
    if (typeof raw !== 'string') continue;
    const cleaned = redactSensitiveText(raw)
      .replace(/[\u0000-\u001f\u007f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80);
    if (cleaned) out.push(cleaned);
  }
  return out;
}

export function sanitizeProjectSlug(rawName: string): string {
  const cleaned = rawName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return cleaned || 'project';
}

export function buildPilotLedgerFileName(canonicalRoot: string): string {
  const slug = sanitizeProjectSlug(basename(canonicalRoot) || canonicalRoot);
  const hash = createHash('sha256').update(canonicalRoot).digest('hex').slice(0, 8);
  return `${slug}-${hash}.ndjson`;
}

function emptyInterval(counterResetDetected: boolean): PilotTelemetryInterval {
  return {
    durationMs: null,
    inputDelta: null,
    outputDelta: null,
    cacheReadDelta: null,
    cacheWriteDelta: null,
    totalDelta: null,
    intervalCacheHitRatio: null,
    compactionDelta: null,
    mdReadCallsDelta: null,
    mdReadCharsDelta: null,
    mdReadApproxTokensDelta: null,
    counterResetDetected,
  };
}

function isFiniteNonNeg(value: number | null | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function monotonicDelta(
  prev: number | null,
  curr: number | null,
): { readonly delta: number | null; readonly reset: boolean } {
  if (!isFiniteNonNeg(prev) || !isFiniteNonNeg(curr)) {
    return { delta: null, reset: false };
  }
  if (curr < prev) {
    return { delta: null, reset: true };
  }
  return { delta: curr - prev, reset: false };
}

/**
 * Computes interval deltas strictly between two observations of the SAME session
 * with monotonic non-decreasing cumulative counters.
 * Never emits negative deltas or bogus cumulative spikes on startup/reset/session switch.
 */
export function computeIntervalDelta(
  prevWatermark: PilotTelemetryWatermark | null,
  current: {
    readonly timestamp: number;
    readonly sessionId: string | null;
    readonly cumulative: PilotTelemetryCumulative;
  },
): PilotTelemetryInterval {
  if (prevWatermark === null) {
    return emptyInterval(false);
  }
  if (
    prevWatermark.sessionId !== current.sessionId ||
    current.sessionId === null ||
    prevWatermark.sessionId === null
  ) {
    const changed = prevWatermark.sessionId !== current.sessionId;
    return emptyInterval(changed);
  }
  if (current.timestamp < prevWatermark.timestamp) {
    return emptyInterval(true);
  }

  const input = monotonicDelta(prevWatermark.cumulative.input, current.cumulative.input);
  const output = monotonicDelta(prevWatermark.cumulative.output, current.cumulative.output);
  const cacheRead = monotonicDelta(prevWatermark.cumulative.cacheRead, current.cumulative.cacheRead);
  const cacheWrite = monotonicDelta(
    prevWatermark.cumulative.cacheWrite,
    current.cumulative.cacheWrite,
  );
  const total = monotonicDelta(prevWatermark.cumulative.total, current.cumulative.total);
  const compaction = monotonicDelta(
    prevWatermark.cumulative.compactionCount,
    current.cumulative.compactionCount,
  );
  const mdCalls = monotonicDelta(
    prevWatermark.cumulative.mdReadCalls,
    current.cumulative.mdReadCalls,
  );
  const mdChars = monotonicDelta(
    prevWatermark.cumulative.mdReadChars,
    current.cumulative.mdReadChars,
  );
  const mdTokens = monotonicDelta(
    prevWatermark.cumulative.mdReadApproxTokens,
    current.cumulative.mdReadApproxTokens,
  );

  if (
    input.reset ||
    output.reset ||
    cacheRead.reset ||
    cacheWrite.reset ||
    total.reset ||
    compaction.reset ||
    mdCalls.reset ||
    mdChars.reset ||
    mdTokens.reset
  ) {
    return emptyInterval(true);
  }

  let intervalCacheHitRatio: number | null = null;
  if (
    cacheRead.delta !== null &&
    (input.delta !== null || cacheWrite.delta !== null)
  ) {
    const denom = (input.delta ?? 0) + cacheRead.delta + (cacheWrite.delta ?? 0);
    if (denom > 0) {
      intervalCacheHitRatio = Math.min(1, Math.max(0, cacheRead.delta / denom));
    }
  }

  return {
    durationMs: current.timestamp - prevWatermark.timestamp,
    inputDelta: input.delta,
    outputDelta: output.delta,
    cacheReadDelta: cacheRead.delta,
    cacheWriteDelta: cacheWrite.delta,
    totalDelta: total.delta,
    intervalCacheHitRatio,
    compactionDelta: compaction.delta,
    mdReadCallsDelta: mdCalls.delta,
    mdReadCharsDelta: mdChars.delta,
    mdReadApproxTokensDelta: mdTokens.delta,
    counterResetDetected: false,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function numOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function watermarkFromSample(sample: PilotTelemetrySample): PilotTelemetryWatermark {
  return {
    timestamp: sample.timestamp,
    sessionId: sample.sessionId,
    cumulative: sample.cumulative,
    completedCount: sample.tasks.completedCount,
    failedCount: sample.tasks.failedCount,
    zeroChangeSkips: sample.overhead.zeroChangeSkips,
    advisoryAction: sample.advisory?.action ?? null,
  };
}

function parseSampleLine(line: string): PilotTelemetrySample | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    const raw: unknown = JSON.parse(trimmed);
    if (!isRecord(raw) || raw['schemaVersion'] !== PILOT_TELEMETRY_SCHEMA_VERSION) return null;
    if (typeof raw['timestamp'] !== 'number' || !Number.isFinite(raw['timestamp'])) return null;
    if (typeof raw['projectId'] !== 'string' || !raw['projectId']) return null;
    if (!isRecord(raw['cumulative']) || !isRecord(raw['tasks']) || !isRecord(raw['overhead'])) {
      return null;
    }
    const cum = raw['cumulative'];
    const tasks = raw['tasks'];
    const overhead = raw['overhead'];
    const adv = isRecord(raw['advisory']) ? raw['advisory'] : null;
    return {
      ...(raw as unknown as PilotTelemetrySample),
      cumulative: {
        input: numOrNull(cum['input']),
        output: numOrNull(cum['output']),
        cacheRead: numOrNull(cum['cacheRead']),
        cacheWrite: numOrNull(cum['cacheWrite']),
        total: numOrNull(cum['total']),
        compactionCount: numOrNull(cum['compactionCount']),
        mdReadCalls: numOrNull(cum['mdReadCalls']),
        mdReadChars: numOrNull(cum['mdReadChars']),
        mdReadApproxTokens: numOrNull(cum['mdReadApproxTokens']),
      },
      tasks: {
        ...(tasks as unknown as PilotTelemetryTasks),
        completedCount: numOrNull(tasks['completedCount']),
        failedCount: numOrNull(tasks['failedCount']),
      },
      overhead: {
        ...(overhead as unknown as PilotTelemetryOverhead),
        zeroChangeSkips: numOrNull(overhead['zeroChangeSkips']) ?? 0,
      },
      advisory: adv
        ? {
            action: typeof adv['action'] === 'string' ? adv['action'] : '',
            reason: typeof adv['reason'] === 'string' ? adv['reason'] : '',
            autoRotationDisabled: adv['autoRotationDisabled'] === true,
          }
        : null,
    };
  } catch {
    return null;
  }
}

/**
 * Rehydrates the last valid watermark from the tail of an NDJSON ledger file
 * using a bounded read so large files never blow memory.
 */
export function rehydrateLastWatermarkFromFile(filePath: string): PilotTelemetryWatermark | null {
  if (!existsSync(filePath)) return null;
  let fd: number | null = null;
  try {
    const stat = statSync(filePath);
    if (stat.size <= 0) return null;
    const readLen = Math.min(stat.size, REHYDRATE_TAIL_BYTES);
    const offset = stat.size - readLen;
    fd = openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(readLen);
    const bytesRead = readSync(fd, buf, 0, readLen, offset);
    if (bytesRead <= 0) return null;
    const text = buf.subarray(0, bytesRead).toString('utf8');
    const lines = text.split('\n');
    const startIdx = offset > 0 ? 1 : 0;
    for (let i = lines.length - 1; i >= startIdx; i -= 1) {
      const sample = parseSampleLine(lines[i] ?? '');
      if (sample) return watermarkFromSample(sample);
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
  }
}

function nearestRankP95(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1));
  return sorted[idx] ?? null;
}

function meanOrNull(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

/**
 * Aggregates ONLY non-null interval deltas across samples, plus occupancy distribution,
 * weighted interval cache hit ratio, tasks, overhead, and attribution breakdown.
 */
export function summarizePilotTelemetry(
  samples: readonly PilotTelemetrySample[],
): PilotTelemetrySummary {
  let totalIntervalDurationMs = 0;
  let counterResetCount = 0;
  let intervalInputTokens = 0;
  let intervalOutputTokens = 0;
  let intervalCacheReadTokens = 0;
  let intervalCacheWriteTokens = 0;
  let intervalTotalTokens = 0;
  let ratioCacheRead = 0;
  let ratioDenom = 0;
  let compactionDelta = 0;
  let mdReadCallsDelta = 0;
  let mdReadCharsDelta = 0;
  let mdReadApproxTokensDelta = 0;
  let tasksCompletedDelta = 0;
  let tasksFailedDelta = 0;
  let zeroChangeSkipsDelta = 0;
  let docOrgAiCalls = 0;
  const occupancyValues: number[] = [];
  const tickOverheads: number[] = [];
  const handoffOverheads: number[] = [];
  const attributionBreakdown: Record<CoordinatorAttribution, number> = {
    exact_session: 0,
    scratch_key: 0,
    unique_workspace: 0,
    ambiguous_multi_session: 0,
    unobserved: 0,
  };
  const byDayOfWeek: Record<string, number> = {};
  const byTimeBucket: Record<string, number> = {};
  const byModelEffort: Record<string, number> = {};
  const byProjectMode: Record<string, number> = {};
  const distinctBuckets = new Set<string>();
  let quotaLimitedSamples = 0;
  let scheduleStoppedSamples = 0;
  let rateLimitedSamples = 0;

  for (const s of samples) {
    attributionBreakdown[s.attribution] = (attributionBreakdown[s.attribution] ?? 0) + 1;

    const c = s.conditions;
    const dayKey = c?.dayOfWeek ?? 'unknown';
    const bucketKey = c?.timeBucket ?? 'unknown';
    const modelKey = c?.model ?? s.model ?? 'unknown';
    const effortKey = c?.effort ?? s.effort ?? 'null';
    const modelEffortKey = `${modelKey}/${effortKey}`;
    const modeKey = c?.projectMode ?? 'unknown';

    byDayOfWeek[dayKey] = (byDayOfWeek[dayKey] ?? 0) + 1;
    byTimeBucket[bucketKey] = (byTimeBucket[bucketKey] ?? 0) + 1;
    byModelEffort[modelEffortKey] = (byModelEffort[modelEffortKey] ?? 0) + 1;
    byProjectMode[modeKey] = (byProjectMode[modeKey] ?? 0) + 1;
    distinctBuckets.add(`${dayKey}|${bucketKey}|${modelEffortKey}|${modeKey}`);

    if (c?.usageLimits?.quotaLatched) quotaLimitedSamples += 1;
    if (c?.usageLimits?.scheduleStopped) scheduleStoppedSamples += 1;
    if (c?.usageLimits?.rateLimited) rateLimitedSamples += 1;

    if (isFiniteNonNeg(s.occupancy.currentContextTokens)) {
      occupancyValues.push(s.occupancy.currentContextTokens);
    }

    const iv = s.interval;
    if (iv.counterResetDetected) counterResetCount += 1;
    if (isFiniteNonNeg(iv.durationMs)) totalIntervalDurationMs += iv.durationMs;
    if (isFiniteNonNeg(iv.inputDelta)) intervalInputTokens += iv.inputDelta;
    if (isFiniteNonNeg(iv.outputDelta)) intervalOutputTokens += iv.outputDelta;
    if (isFiniteNonNeg(iv.cacheReadDelta)) intervalCacheReadTokens += iv.cacheReadDelta;
    if (isFiniteNonNeg(iv.cacheWriteDelta)) intervalCacheWriteTokens += iv.cacheWriteDelta;
    if (isFiniteNonNeg(iv.totalDelta)) intervalTotalTokens += iv.totalDelta;

    if (
      iv.intervalCacheHitRatio !== null &&
      isFiniteNonNeg(iv.cacheReadDelta) &&
      (isFiniteNonNeg(iv.inputDelta) || isFiniteNonNeg(iv.cacheWriteDelta))
    ) {
      const denom = (iv.inputDelta ?? 0) + iv.cacheReadDelta + (iv.cacheWriteDelta ?? 0);
      if (denom > 0) {
        ratioCacheRead += iv.cacheReadDelta;
        ratioDenom += denom;
      }
    }

    if (isFiniteNonNeg(iv.compactionDelta)) compactionDelta += iv.compactionDelta;
    if (isFiniteNonNeg(iv.mdReadCallsDelta)) mdReadCallsDelta += iv.mdReadCallsDelta;
    if (isFiniteNonNeg(iv.mdReadCharsDelta)) mdReadCharsDelta += iv.mdReadCharsDelta;
    if (isFiniteNonNeg(iv.mdReadApproxTokensDelta)) {
      mdReadApproxTokensDelta += iv.mdReadApproxTokensDelta;
    }

    if (isFiniteNonNeg(s.tasks.completedDelta)) tasksCompletedDelta += s.tasks.completedDelta;
    if (isFiniteNonNeg(s.tasks.failedDelta)) tasksFailedDelta += s.tasks.failedDelta;
    if (isFiniteNonNeg(s.overhead.tickDurationMs)) tickOverheads.push(s.overhead.tickDurationMs);
    if (isFiniteNonNeg(s.overhead.handoffSyncDurationMs)) {
      handoffOverheads.push(s.overhead.handoffSyncDurationMs);
    }
    if (isFiniteNonNeg(s.overhead.zeroChangeSkipsDelta)) {
      zeroChangeSkipsDelta += s.overhead.zeroChangeSkipsDelta;
    }
    if (isFiniteNonNeg(s.overhead.aiCallsMade) && s.overhead.aiCallsMade > docOrgAiCalls) {
      docOrgAiCalls = s.overhead.aiCallsMade;
    }
  }

  let peakOccupancyTokens: number | null = null;
  for (const v of occupancyValues) {
    if (peakOccupancyTokens === null || v > peakOccupancyTokens) peakOccupancyTokens = v;
  }

  return {
    samplesCount: samples.length,
    totalIntervalDurationMs,
    counterResetCount,
    intervalInputTokens,
    intervalOutputTokens,
    intervalCacheReadTokens,
    intervalCacheWriteTokens,
    intervalTotalTokens,
    intervalCacheHitRatio: ratioDenom > 0 ? Math.min(1, Math.max(0, ratioCacheRead / ratioDenom)) : null,
    avgOccupancyTokens: meanOrNull(occupancyValues),
    p95OccupancyTokens: nearestRankP95(occupancyValues),
    peakOccupancyTokens,
    compactionDelta,
    mdReadCallsDelta,
    mdReadCharsDelta,
    mdReadApproxTokensDelta,
    tasksCompletedDelta,
    tasksFailedDelta,
    avgTickOverheadMs: meanOrNull(tickOverheads),
    avgHandoffSyncMs: meanOrNull(handoffOverheads),
    zeroChangeSkipsDelta,
    docOrgAiCalls,
    monitoringAiCalls: 0,
    ambiguousAttributionCount: attributionBreakdown.ambiguous_multi_session,
    attributionBreakdown,
    conditionsBreakdown: {
      byDayOfWeek,
      byTimeBucket,
      byModelEffort,
      byProjectMode,
      quotaLimitedSamples,
      scheduleStoppedSamples,
      rateLimitedSamples,
      distinctConditionBuckets: distinctBuckets.size,
    },
  };
}

export interface PilotTelemetryRecorderOptions {
  readonly dir?: string;
  readonly minWriteIntervalMs?: number;
  readonly unchangedHeartbeatIntervalMs?: number;
  readonly maxFileBytes?: number;
  readonly compressRotated?: boolean;
  readonly maxRotatedArchives?: number;
  readonly deduplicateProviderUsage?: boolean;
}

export interface LedgerCompactionReport {
  readonly filePath: string;
  readonly beforeBytes: number;
  readonly afterBytes: number;
  readonly archivedBytes: number;
  readonly archivePath: string | null;
}

export interface PilotTelemetryRecordResult {
  readonly written: boolean;
  readonly rotated: boolean;
  readonly filePath: string;
  readonly sample: PilotTelemetrySample;
}

function hashJsonCompact(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);
}

function computeProviderUsageFingerprint(usage: readonly PilotTelemetryProviderUsage[]): string {
  return hashJsonCompact(usage);
}

function computeSampleStateFingerprint(input: RecordPilotTelemetryInput): string {
  return hashJsonCompact({
    attribution: input.attribution,
    sessionId: input.sessionId,
    harness: input.harness,
    provider: input.provider,
    model: input.model,
    effort: input.effort,
    ctx: input.occupancy.currentContextTokens,
    cum: input.cumulative,
    tasks: input.tasks,
    advisory: input.advisory?.action ?? null,
    mode: input.conditions?.projectMode ?? null,
    mig: input.conditions?.migrationStatus ?? null,
    limits: input.conditions?.usageLimits ?? null,
    otherCount: input.otherWorkspaceSessions.count,
    usage: input.providerUsage,
  });
}

export class PilotTelemetryRecorder {
  private readonly dir: string;
  private readonly minWriteIntervalMs: number;
  private readonly unchangedHeartbeatIntervalMs: number;
  private readonly maxFileBytes: number;
  private readonly compressRotated: boolean;
  private readonly maxRotatedArchives: number;
  private readonly deduplicateProviderUsage: boolean;
  private readonly watermarks = new Map<string, PilotTelemetryWatermark | null>();
  private readonly lastStateFingerprints = new Map<string, string>();
  private readonly lastUsageFingerprints = new Map<string, string>();
  private indexCache: Record<string, string> | null = null;

  constructor(options?: PilotTelemetryRecorderOptions) {
    this.dir = options?.dir ?? DEFAULT_PILOT_METRICS_DIR;
    this.minWriteIntervalMs = options?.minWriteIntervalMs ?? DEFAULT_PILOT_WRITE_INTERVAL_MS;
    this.unchangedHeartbeatIntervalMs = Math.max(
      this.minWriteIntervalMs,
      options?.unchangedHeartbeatIntervalMs ?? this.minWriteIntervalMs,
    );
    this.maxFileBytes = options?.maxFileBytes ?? MAX_PILOT_LEDGER_BYTES;
    this.compressRotated = options?.compressRotated === true;
    this.maxRotatedArchives = Math.max(
      1,
      Math.min(10, Math.floor(options?.maxRotatedArchives ?? DEFAULT_MAX_ROTATED_ARCHIVES)),
    );
    this.deduplicateProviderUsage = options?.deduplicateProviderUsage === true;
  }

  getDirectory(): string {
    return this.dir;
  }

  resolveProjectFile(canonicalRoot: string): {
    readonly fileName: string;
    readonly filePath: string;
  } {
    const fileName = buildPilotLedgerFileName(canonicalRoot);
    return {
      fileName,
      filePath: join(this.dir, fileName),
    };
  }

  getTotalLedgerBytes(): number {
    if (!existsSync(this.dir)) return 0;
    let total = 0;
    try {
      for (const name of readdirSync(this.dir)) {
        if (!name.endsWith('.ndjson') && !name.endsWith('.ndjson.gz')) continue;
        try {
          const st = statSync(join(this.dir, name));
          if (st.isFile()) total += st.size;
        } catch {
          // ignore transient file race
        }
      }
    } catch {
      return 0;
    }
    return total;
  }

  private shiftGzipArchives(filePath: string): string {
    const base = filePath.replace(/\.ndjson$/, '');
    for (let idx = this.maxRotatedArchives; idx >= 1; idx -= 1) {
      const slotPath = `${base}.${idx}.ndjson.gz`;
      if (idx === this.maxRotatedArchives) {
        if (existsSync(slotPath)) {
          try {
            unlinkSync(slotPath);
          } catch {
            // best effort prune
          }
        }
      } else if (existsSync(slotPath)) {
        const nextPath = `${base}.${idx + 1}.ndjson.gz`;
        try {
          renameSync(slotPath, nextPath);
        } catch {
          // best effort shift
        }
      }
    }
    // Clean up legacy uncompressed .1.ndjson if present when gzip rotation is active
    const legacyUncompressed = `${base}.1.ndjson`;
    if (existsSync(legacyUncompressed)) {
      try {
        unlinkSync(legacyUncompressed);
      } catch {
        // best effort cleanup
      }
    }
    return `${base}.1.ndjson.gz`;
  }

  private writeGzipArchiveAtomically(targetGzPath: string, rawBytes: Buffer): number {
    const compressed = gzipSync(rawBytes, { level: 6 });
    const tmpPath = `${targetGzPath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmpPath, compressed, { mode: 0o600 });
    renameSync(tmpPath, targetGzPath);
    return compressed.length;
  }

  private rotateActiveFile(filePath: string): boolean {
    if (!existsSync(filePath)) return false;
    try {
      const size = statSync(filePath).size;
      if (size < this.maxFileBytes) return false;
      if (!this.compressRotated) {
        const rotatedPath = filePath.replace(/\.ndjson$/, '.1.ndjson');
        renameSync(filePath, rotatedPath);
        return true;
      }
      const rawBytes = readFileSync(filePath);
      const archivePath = this.shiftGzipArchives(filePath);
      this.writeGzipArchiveAtomically(archivePath, rawBytes);
      unlinkSync(filePath);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Compacts existing oversized `.ndjson` ledger files while keeping the newest
   * `keepTailBytes` intact in the active `.ndjson` file (preserving watermark continuity)
   * and gzip-archiving older lines into `.1.ndjson.gz`.
   * Also compresses any legacy uncompressed `.1.ndjson` archive files.
   */
  compactOversizedLedgers(options?: {
    readonly keepTailBytes?: number;
  }): readonly LedgerCompactionReport[] {
    if (!existsSync(this.dir)) return [];
    const keepTailBytes = Math.max(
      32 * 1024,
      Math.min(Math.floor(this.maxFileBytes / 2), options?.keepTailBytes ?? 512 * 1024),
    );
    const reports: LedgerCompactionReport[] = [];
    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch {
      return reports;
    }

    for (const name of names) {
      if (name.startsWith('.')) continue;
      const fullPath = join(this.dir, name);

      // Compress legacy uncompressed `.1.ndjson` archives directly
      if (name.endsWith('.1.ndjson')) {
        try {
          const st = statSync(fullPath);
          if (!st.isFile()) continue;
          const rawBytes = readFileSync(fullPath);
          const gzPath = `${fullPath}.gz`;
          const archivedBytes = this.writeGzipArchiveAtomically(gzPath, rawBytes);
          unlinkSync(fullPath);
          reports.push({
            filePath: fullPath,
            beforeBytes: st.size,
            afterBytes: 0,
            archivedBytes,
            archivePath: gzPath,
          });
        } catch {
          // Skip transient errors
        }
        continue;
      }

      if (!name.endsWith('.ndjson')) continue;
      try {
        const st = statSync(fullPath);
        if (!st.isFile() || st.size <= this.maxFileBytes) continue;
        const rawBytes = readFileSync(fullPath);
        const targetSplit = Math.max(0, rawBytes.length - keepTailBytes);
        const nlIdx = rawBytes.indexOf(0x0a, targetSplit);
        const splitOffset = nlIdx >= 0 ? nlIdx + 1 : 0;

        let archivePath: string | null = null;
        let archivedBytes = 0;
        let tailBytes: Buffer;
        if (splitOffset > 0 && splitOffset < rawBytes.length) {
          const olderPrefix = rawBytes.subarray(0, splitOffset);
          tailBytes = rawBytes.subarray(splitOffset);
          archivePath = this.shiftGzipArchives(fullPath);
          archivedBytes = this.writeGzipArchiveAtomically(archivePath, olderPrefix);
        } else {
          // Single giant line or split at 0: archive whole file and start fresh
          archivePath = this.shiftGzipArchives(fullPath);
          archivedBytes = this.writeGzipArchiveAtomically(archivePath, rawBytes);
          tailBytes = Buffer.alloc(0);
        }

        const tmpTail = `${fullPath}.${process.pid}.${Date.now()}.tmp`;
        writeFileSync(tmpTail, tailBytes, { mode: 0o600 });
        renameSync(tmpTail, fullPath);
        reports.push({
          filePath: fullPath,
          beforeBytes: st.size,
          afterBytes: tailBytes.length,
          archivedBytes,
          archivePath,
        });
      } catch {
        // Never fail startup/tick on ledger compaction error
      }
    }
    return reports;
  }

  private ensureDir(): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
  }

  private loadIndex(): Record<string, string> {
    if (this.indexCache !== null) return this.indexCache;
    const indexPath = join(this.dir, 'index.json');
    try {
      if (existsSync(indexPath)) {
        const parsed: unknown = JSON.parse(readFileSync(indexPath, 'utf8'));
        if (isRecord(parsed)) {
          const clean: Record<string, string> = {};
          for (const [k, v] of Object.entries(parsed)) {
            if (typeof v === 'string' && v.trim()) clean[k] = v;
          }
          this.indexCache = clean;
          return clean;
        }
      }
    } catch {
      // Rebuild index softly
    }
    this.indexCache = {};
    return this.indexCache;
  }

  private updateIndex(canonicalRoot: string, fileName: string): void {
    const index = this.loadIndex();
    if (index[canonicalRoot] === fileName) return;
    index[canonicalRoot] = fileName;
    const indexPath = join(this.dir, 'index.json');
    const tmpPath = join(this.dir, `.index.${process.pid}.${Date.now()}.tmp`);
    writeFileSync(tmpPath, `${JSON.stringify(index, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmpPath, indexPath);
  }

  private getWatermark(canonicalRoot: string, filePath: string): PilotTelemetryWatermark | null {
    if (this.watermarks.has(canonicalRoot)) {
      return this.watermarks.get(canonicalRoot) ?? null;
    }
    const rehydrated = rehydrateLastWatermarkFromFile(filePath);
    this.watermarks.set(canonicalRoot, rehydrated);
    return rehydrated;
  }

  record(input: RecordPilotTelemetryInput): PilotTelemetryRecordResult {
    const { fileName, filePath } = this.resolveProjectFile(input.projectId);
    const prevWatermark = this.getWatermark(input.projectId, filePath);

    const interval = computeIntervalDelta(prevWatermark, {
      timestamp: input.timestamp,
      sessionId: input.sessionId,
      cumulative: input.cumulative,
    });

    const completedDelta =
      prevWatermark !== null
        ? monotonicDelta(prevWatermark.completedCount, input.tasks.completedCount).delta
        : null;
    const failedDelta =
      prevWatermark !== null
        ? monotonicDelta(prevWatermark.failedCount, input.tasks.failedCount).delta
        : null;
    const zeroChangeSkipsDelta =
      prevWatermark !== null
        ? monotonicDelta(prevWatermark.zeroChangeSkips, input.overhead.zeroChangeSkips).delta
        : null;

    const advisoryAction = input.advisory?.action ?? null;
    const advisoryChanged =
      prevWatermark !== null && prevWatermark.advisoryAction !== advisoryAction;
    const taskTransition =
      (completedDelta !== null && completedDelta > 0) ||
      (failedDelta !== null && failedDelta > 0);
    const elapsedMs = prevWatermark !== null ? input.timestamp - prevWatermark.timestamp : Infinity;
    const stateFingerprint = computeSampleStateFingerprint(input);
    const prevStateFingerprint = this.lastStateFingerprints.get(input.projectId);
    const stateChanged =
      prevStateFingerprint === undefined || prevStateFingerprint !== stateFingerprint;
    const isHeartbeatDue = elapsedMs >= this.unchangedHeartbeatIntervalMs;
    const shouldWrite =
      prevWatermark === null ||
      taskTransition ||
      advisoryChanged ||
      (stateChanged && elapsedMs >= this.minWriteIntervalMs) ||
      isHeartbeatDue;

    const usageFingerprint = computeProviderUsageFingerprint(input.providerUsage);
    const prevUsageFingerprint = this.lastUsageFingerprints.get(input.projectId);
    const shouldOmitUnchangedUsage =
      this.deduplicateProviderUsage &&
      prevWatermark !== null &&
      !isHeartbeatDue &&
      prevUsageFingerprint !== undefined &&
      prevUsageFingerprint === usageFingerprint;

    const sample: PilotTelemetrySample = {
      schemaVersion: PILOT_TELEMETRY_SCHEMA_VERSION,
      timestamp: input.timestamp,
      isoTime: new Date(input.timestamp).toISOString(),
      projectId: input.projectId,
      phase: input.phase ?? 'production',
      attribution: input.attribution,
      sessionId: input.sessionId,
      harness: input.harness,
      provider: input.provider,
      model: input.model,
      effort: input.effort,
      occupancy: input.occupancy,
      cumulative: input.cumulative,
      interval,
      providerUsage: shouldOmitUnchangedUsage ? [] : input.providerUsage,
      tasks: {
        runId: input.tasks.runId,
        totalTasks: input.tasks.totalTasks,
        completedCount: input.tasks.completedCount,
        completedDelta,
        failedCount: input.tasks.failedCount,
        failedDelta,
        inProgressCount: input.tasks.inProgressCount,
        pendingCount: input.tasks.pendingCount,
        activeWorkersCount: input.tasks.activeWorkersCount,
      },
      advisory: input.advisory,
      overhead: {
        tickDurationMs: input.overhead.tickDurationMs,
        handoffSyncDurationMs: input.overhead.handoffSyncDurationMs,
        zeroChangeSkips: input.overhead.zeroChangeSkips,
        zeroChangeSkipsDelta,
        aiCallsMade: input.overhead.aiCallsMade,
        monitoringAiCalls: 0,
      },
      otherWorkspaceSessions: input.otherWorkspaceSessions,
      ...(input.conditions ? { conditions: input.conditions } : {}),
    };

    if (!shouldWrite) {
      return { written: false, rotated: false, filePath, sample };
    }

    this.ensureDir();

    const rotated = this.rotateActiveFile(filePath);

    const line = `${JSON.stringify(sample)}\n`;
    const fd = openSync(filePath, 'a', 0o600);
    try {
      writeSync(fd, line, null, 'utf8');
    } finally {
      closeSync(fd);
    }

    this.updateIndex(input.projectId, fileName);
    this.watermarks.set(input.projectId, watermarkFromSample(sample));
    this.lastStateFingerprints.set(input.projectId, stateFingerprint);
    this.lastUsageFingerprints.set(input.projectId, usageFingerprint);

    return { written: true, rotated, filePath, sample };
  }
}
