#!/usr/bin/env node
/**
 * Zero-dependency streaming before/after pilot metrics report & baseline generator.
 *
 * Streams Claude Code JSONL line-by-line (safe on >2 GB transcripts, zero ERR_STRING_TOO_LONG),
 * computing identical interval-based metrics for pre-adoption and post-adoption windows,
 * overlaid with git commit counts and optional Usage Guard NDJSON ledger metrics.
 *
 * Usage:
 *   node scripts/pilot-metrics-report.mjs \
 *     --project /path/to/repo \
 *     --jsonl /path/to/session.jsonl \
 *     --adoption-iso 2026-12-26T17:36:38+09:00 \
 *     [--window-hours 24] \
 *     [--ledger /path/to/ledger.ndjson] \
 *     [--write-baseline /path/to/baseline.json] \
 *     [--now-iso 2026-12-27T17:36:38+09:00] \
 *     [--json]
 */

import { execFileSync } from 'node:child_process';
import { createReadStream, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline';

const MAX_PENDING_MD_READ_IDS = 256;
const MAX_SEEN_USAGE_KEYS = 4096;
const DOC_FILE_RE = /\.(md|mdx|txt|rst)$/i;

const METHODOLOGICAL_CAVEATS = [
  'Do not conflate documentation read reduction (mdReadApproxTokens) with total session token savings; code, tool output, and prompts drive total consumption.',
  'Pre- and post-adoption windows may differ in sample size, active hours, and task mix; treat small windows as directional only.',
  'mdReadApproxTokens is a Math.ceil(chars / 4) estimate and varies by tokenizer and language (e.g., CJK vs ASCII).',
  'intervalCacheHitRatio measures prefix cache reuse within each window, not absolute billed cost or quota burn.',
  'Do not draw development policy or feature decisions from naive comparisons across differing measurement conditions (day-of-week, time-of-day, model/effort, quota/schedule/rate limits, or work context).',
];

function parseArgs(argv) {
  const opts = {
    project: null,
    jsonl: null,
    adoptionIso: null,
    windowHours: 24,
    ledger: null,
    writeBaseline: null,
    nowIso: null,
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--project' && argv[i + 1]) {
      opts.project = argv[++i];
    } else if (arg === '--jsonl' && argv[i + 1]) {
      opts.jsonl = argv[++i];
    } else if (arg === '--adoption-iso' && argv[i + 1]) {
      opts.adoptionIso = argv[++i];
    } else if (arg === '--window-hours' && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (!Number.isFinite(n) || n <= 0) {
        throw new Error(`Invalid --window-hours value`);
      }
      opts.windowHours = n;
    } else if (arg === '--ledger' && argv[i + 1]) {
      opts.ledger = argv[++i];
    } else if (arg === '--write-baseline' && argv[i + 1]) {
      opts.writeBaseline = argv[++i];
    } else if (arg === '--now-iso' && argv[i + 1]) {
      opts.nowIso = argv[++i];
    } else if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        'Usage: node scripts/pilot-metrics-report.mjs --project <repo> --jsonl <file> --adoption-iso <iso> [--window-hours 24] [--ledger <ndjson>] [--write-baseline <file>] [--json]\n',
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }
  if (!opts.project || !opts.jsonl || !opts.adoptionIso) {
    throw new Error('Required flags: --project, --jsonl, --adoption-iso');
  }
  return opts;
}

function isRecord(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function toNonNegNum(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
}

function toTimestampMs(v) {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v;
  if (typeof v === 'string' && v.trim()) {
    const parsed = Date.parse(v);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

function isMarkdownReadInput(input) {
  if (!isRecord(input)) return false;
  const rawPath =
    typeof input.file_path === 'string'
      ? input.file_path
      : typeof input.path === 'string'
        ? input.path
        : '';
  return rawPath.trim().toLowerCase().endsWith('.md');
}

function measureToolResultContentLength(content) {
  if (typeof content === 'string') return content.length;
  if (Array.isArray(content)) {
    let total = 0;
    for (const block of content) {
      if (typeof block === 'string') {
        total += block.length;
      } else if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') {
        total += block.text.length;
      }
    }
    return total;
  }
  return 0;
}

function nearestRankP95(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1));
  return sorted[idx] ?? null;
}

function meanOrNull(values) {
  if (values.length === 0) return null;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

function createWindowAcc(startMs, endMs) {
  return {
    startMs,
    endMs,
    turns: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total: 0,
    occupancies: [],
    compactions: 0,
    mdReadCalls: 0,
    mdReadChars: 0,
    mdReadApproxTokens: 0,
  };
}

function finalizeWindow(acc, commits) {
  const durationHours = Math.max(0, (acc.endMs - acc.startMs) / 3_600_000);
  const denom = acc.input + acc.cacheRead + acc.cacheWrite;
  const peak =
    acc.occupancies.length > 0
      ? acc.occupancies.reduce((m, v) => (v > m ? v : m), acc.occupancies[0])
      : null;

  return {
    windowStartIso: new Date(acc.startMs).toISOString(),
    windowEndIso: new Date(acc.endMs).toISOString(),
    durationHours: Number(durationHours.toFixed(4)),
    turns: acc.turns,
    intervalInputTokens: acc.input,
    intervalOutputTokens: acc.output,
    intervalCacheReadTokens: acc.cacheRead,
    intervalCacheWriteTokens: acc.cacheWrite,
    intervalTotalTokens: acc.total,
    intervalCacheHitRatio: denom > 0 ? Number((acc.cacheRead / denom).toFixed(6)) : null,
    avgOccupancyTokens: meanOrNull(acc.occupancies) !== null ? Math.round(meanOrNull(acc.occupancies)) : null,
    p95OccupancyTokens: nearestRankP95(acc.occupancies),
    peakOccupancyTokens: peak,
    compactionsCount: acc.compactions,
    compactionsPer100Turns:
      acc.turns > 0 ? Number(((acc.compactions / acc.turns) * 100).toFixed(2)) : null,
    mdReadCalls: acc.mdReadCalls,
    mdReadChars: acc.mdReadChars,
    mdReadApproxTokens: acc.mdReadApproxTokens,
    commitsCount: commits.commitsCount,
    docOnlyCommitsCount: commits.docOnlyCommitsCount,
    codeCommitsCount: commits.codeCommitsCount,
  };
}

function inspectGitCommits(projectDir, startMs, endMs) {
  if (!existsSync(projectDir) || endMs < startMs) {
    return { commitsCount: null, docOnlyCommitsCount: null, codeCommitsCount: null };
  }
  try {
    const out = execFileSync(
      'git',
      [
        '-C',
        projectDir,
        'log',
        `--since=${new Date(startMs).toISOString()}`,
        `--until=${new Date(endMs - 1).toISOString()}`,
        '--name-only',
        '--pretty=format:__COMMIT__%H',
      ],
      { encoding: 'utf8', timeout: 15_000, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    let commitsCount = 0;
    let docOnlyCommitsCount = 0;
    let codeCommitsCount = 0;
    let currentFiles = null;

    const flush = () => {
      if (currentFiles === null) return;
      commitsCount += 1;
      if (currentFiles.length > 0 && currentFiles.every((f) => DOC_FILE_RE.test(f))) {
        docOnlyCommitsCount += 1;
      } else {
        codeCommitsCount += 1;
      }
      currentFiles = null;
    };

    for (const rawLine of out.split('\n')) {
      const line = rawLine.trim();
      if (!line) continue;
      if (line.startsWith('__COMMIT__')) {
        flush();
        currentFiles = [];
      } else if (currentFiles !== null) {
        currentFiles.push(line);
      }
    }
    flush();

    return { commitsCount, docOnlyCommitsCount, codeCommitsCount };
  } catch {
    return { commitsCount: null, docOnlyCommitsCount: null, codeCommitsCount: null };
  }
}

async function scanJsonlWindows(jsonlPath, preStartMs, adoptionMs, nowMs) {
  const pre = createWindowAcc(preStartMs, adoptionMs);
  const post = createWindowAcc(adoptionMs, nowMs);

  const pickWindow = (ts) => {
    if (ts === null) return null;
    if (ts >= preStartMs && ts < adoptionMs) return pre;
    if (ts >= adoptionMs && ts <= nowMs) return post;
    return null;
  };

  const pendingMdReads = new Map(); // id -> ts
  const seenKeysQueue = [];
  const seenKeysSet = new Set();

  const recordSeenKey = (key) => {
    if (!key) return true;
    if (seenKeysSet.has(key)) return false;
    if (seenKeysQueue.length >= MAX_SEEN_USAGE_KEYS) {
      const evicted = seenKeysQueue.shift();
      if (evicted !== undefined) seenKeysSet.delete(evicted);
    }
    seenKeysQueue.push(key);
    seenKeysSet.add(key);
    return true;
  };

  const rl = createInterface({
    input: createReadStream(jsonlPath, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });

  for await (const rawLine of rl) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let entry;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isRecord(entry)) continue;

    const ts = toTimestampMs(entry.timestamp);
    const type = typeof entry.type === 'string' ? entry.type : null;

    if (type === 'system') {
      const subtype = typeof entry.subtype === 'string' ? entry.subtype : '';
      if (subtype === 'compact_boundary' || subtype === 'microcompact_boundary') {
        const win = pickWindow(ts);
        if (!win) continue;
        const key =
          typeof entry.uuid === 'string' && entry.uuid.trim()
            ? `sys:${subtype}:${entry.uuid.trim()}`
            : ts !== null
              ? `sys:${subtype}:${ts}`
              : null;
        if (!recordSeenKey(key)) continue;
        win.compactions += 1;
      }
      continue;
    }

    if (type === 'user' && isRecord(entry.message) && Array.isArray(entry.message.content)) {
      if (pendingMdReads.size === 0) continue;
      for (const block of entry.message.content) {
        if (!isRecord(block) || block.type !== 'tool_result') continue;
        const toolUseId = typeof block.tool_use_id === 'string' ? block.tool_use_id.trim() : '';
        if (!toolUseId || !pendingMdReads.has(toolUseId)) continue;
        const useTs = pendingMdReads.get(toolUseId);
        pendingMdReads.delete(toolUseId);
        const win = pickWindow(ts ?? useTs);
        if (!win) continue;
        const len = measureToolResultContentLength(block.content);
        win.mdReadCalls += 1;
        win.mdReadChars += len;
        win.mdReadApproxTokens += Math.ceil(len / 4);
      }
      continue;
    }

    if (type === 'assistant' && isRecord(entry.message)) {
      const msg = entry.message;

      // Capture tool_use blocks before usage dedup (streaming chunks share message.id)
      if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (!isRecord(block) || block.type !== 'tool_use') continue;
          const name = typeof block.name === 'string' ? block.name.trim().toLowerCase() : '';
          if (name !== 'read') continue;
          const id = typeof block.id === 'string' ? block.id.trim() : '';
          if (!id || pendingMdReads.has(id)) continue;
          if (!isMarkdownReadInput(block.input)) continue;
          if (pendingMdReads.size >= MAX_PENDING_MD_READ_IDS) {
            const firstKey = pendingMdReads.keys().next().value;
            if (firstKey !== undefined) pendingMdReads.delete(firstKey);
          }
          pendingMdReads.set(id, ts);
        }
      }

      const usage = isRecord(msg.usage) ? msg.usage : null;
      if (!usage) continue;
      const win = pickWindow(ts);
      if (!win) continue;

      const msgId = typeof msg.id === 'string' && msg.id.trim() ? msg.id.trim() : null;
      const reqId = typeof entry.requestId === 'string' && entry.requestId.trim() ? entry.requestId.trim() : null;
      const uuid = typeof entry.uuid === 'string' && entry.uuid.trim() ? entry.uuid.trim() : null;
      const dedupKey = msgId
        ? `asst:msg:${msgId}`
        : reqId
          ? `asst:req:${reqId}`
          : uuid
            ? `asst:uuid:${uuid}`
            : null;
      if (!recordSeenKey(dedupKey)) continue;

      const inp = toNonNegNum(usage.input_tokens) ?? 0;
      const out = toNonNegNum(usage.output_tokens) ?? 0;
      const cRead = toNonNegNum(usage.cache_read_input_tokens) ?? 0;
      const cWrite = toNonNegNum(usage.cache_creation_input_tokens) ?? 0;
      const reasoning = toNonNegNum(usage.reasoning_tokens) ?? 0;
      const occupancy = inp + cRead + cWrite;

      win.turns += 1;
      win.input += inp;
      win.output += out;
      win.cacheRead += cRead;
      win.cacheWrite += cWrite;
      win.total += inp + out + cRead + cWrite + reasoning;
      if (occupancy > 0) win.occupancies.push(occupancy);
    }
  }

  return { pre, post };
}

async function scanLedgerOverlay(ledgerPath, adoptionMs, nowMs) {
  if (!ledgerPath || !existsSync(ledgerPath)) return null;

  let samplesCount = 0;
  let ambiguousAttributionCount = 0;
  let tasksCompletedDelta = 0;
  let tasksFailedDelta = 0;
  let zeroChangeSkipsDelta = 0;
  let docOrgAiCalls = 0;
  let monitoringAiCalls = 0;
  const tickOverheads = [];
  const handoffOverheads = [];
  const attributionBreakdown = {
    exact_session: 0,
    scratch_key: 0,
    unique_workspace: 0,
    ambiguous_multi_session: 0,
    unobserved: 0,
  };
  const byDayOfWeek = {};
  const byTimeBucket = {};
  const byModelEffort = {};
  const byProjectMode = {};
  const distinctBuckets = new Set();
  let quotaLimitedSamples = 0;
  let scheduleStoppedSamples = 0;
  let rateLimitedSamples = 0;
  let latestAdvisory = null;
  let latestProviderUsage = [];

  const rl = createInterface({
    input: createReadStream(ledgerPath, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });

  for await (const rawLine of rl) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let s;
    try {
      s = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isRecord(s) || s.schemaVersion !== 1) continue;
    if (typeof s.timestamp !== 'number' || s.timestamp < adoptionMs || s.timestamp > nowMs) continue;

    samplesCount += 1;
    const attr = typeof s.attribution === 'string' ? s.attribution : 'unobserved';
    if (Object.prototype.hasOwnProperty.call(attributionBreakdown, attr)) {
      attributionBreakdown[attr] += 1;
    }
    if (attr === 'ambiguous_multi_session') ambiguousAttributionCount += 1;

    const c = isRecord(s.conditions) ? s.conditions : null;
    const dayKey = c && typeof c.dayOfWeek === 'string' && c.dayOfWeek ? c.dayOfWeek : 'unknown';
    const bucketKey = c && typeof c.timeBucket === 'string' && c.timeBucket ? c.timeBucket : 'unknown';
    const modelKey =
      c && typeof c.model === 'string' && c.model
        ? c.model
        : typeof s.model === 'string' && s.model
          ? s.model
          : 'unknown';
    const effortKey =
      c && typeof c.effort === 'string' && c.effort
        ? c.effort
        : typeof s.effort === 'string' && s.effort
          ? s.effort
          : 'null';
    const modelEffortKey = `${modelKey}/${effortKey}`;
    const modeKey =
      c && typeof c.projectMode === 'string' && c.projectMode ? c.projectMode : 'unknown';

    byDayOfWeek[dayKey] = (byDayOfWeek[dayKey] ?? 0) + 1;
    byTimeBucket[bucketKey] = (byTimeBucket[bucketKey] ?? 0) + 1;
    byModelEffort[modelEffortKey] = (byModelEffort[modelEffortKey] ?? 0) + 1;
    byProjectMode[modeKey] = (byProjectMode[modeKey] ?? 0) + 1;
    distinctBuckets.add(`${dayKey}|${bucketKey}|${modelEffortKey}|${modeKey}`);

    if (c && isRecord(c.usageLimits)) {
      if (c.usageLimits.quotaLatched === true) quotaLimitedSamples += 1;
      if (c.usageLimits.scheduleStopped === true) scheduleStoppedSamples += 1;
      if (c.usageLimits.rateLimited === true) rateLimitedSamples += 1;
    }

    if (isRecord(s.tasks)) {
      const cd = toNonNegNum(s.tasks.completedDelta);
      const fd = toNonNegNum(s.tasks.failedDelta);
      if (cd !== null) tasksCompletedDelta += cd;
      if (fd !== null) tasksFailedDelta += fd;
    }
    if (isRecord(s.overhead)) {
      const td = toNonNegNum(s.overhead.tickDurationMs);
      const hd = toNonNegNum(s.overhead.handoffSyncDurationMs);
      const zd = toNonNegNum(s.overhead.zeroChangeSkipsDelta);
      const ai = toNonNegNum(s.overhead.aiCallsMade);
      const mon = toNonNegNum(s.overhead.monitoringAiCalls);
      if (td !== null) tickOverheads.push(td);
      if (hd !== null) handoffOverheads.push(hd);
      if (zd !== null) zeroChangeSkipsDelta += zd;
      if (ai !== null && ai > docOrgAiCalls) docOrgAiCalls = ai;
      if (mon !== null) monitoringAiCalls += mon;
    }
    if (isRecord(s.advisory)) {
      latestAdvisory = s.advisory;
    }
    if (Array.isArray(s.providerUsage) && s.providerUsage.length > 0) {
      latestProviderUsage = s.providerUsage;
    }
  }

  return {
    samplesCount,
    ambiguousAttributionCount,
    tasksCompletedDelta,
    tasksFailedDelta,
    avgTickOverheadMs: meanOrNull(tickOverheads) !== null ? Number(meanOrNull(tickOverheads).toFixed(2)) : null,
    avgHandoffSyncMs: meanOrNull(handoffOverheads) !== null ? Number(meanOrNull(handoffOverheads).toFixed(2)) : null,
    zeroChangeSkipsDelta,
    docOrgAiCalls,
    monitoringAiCalls,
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
    latestAdvisory,
    latestProviderUsage,
  };
}

function fmtNum(v) {
  if (v === null || v === undefined) return 'n/a';
  return Number(v).toLocaleString('en-US');
}

function fmtPct(v) {
  if (v === null || v === undefined) return 'n/a';
  return `${(v * 100).toFixed(1)}%`;
}

function renderTextReport(report) {
  const pre = report.preAdoption;
  const post = report.postAdoption;
  const lines = [
    `Pilot Metrics Report`,
    `  Project:  ${report.project}`,
    `  JSONL:    ${report.jsonl}`,
    `  Adoption: ${report.adoptionIso}`,
    `  Window:   ${report.windowHours}h pre-adoption vs post-adoption`,
    '',
    'Metric                          | Pre-Adoption         | Post-Adoption',
    '--------------------------------+----------------------+----------------------',
    `Window duration (h)             | ${String(pre.durationHours).padEnd(20)} | ${post.durationHours}`,
    `Turns                           | ${fmtNum(pre.turns).padEnd(20)} | ${fmtNum(post.turns)}`,
    `Interval input tokens           | ${fmtNum(pre.intervalInputTokens).padEnd(20)} | ${fmtNum(post.intervalInputTokens)}`,
    `Interval output tokens          | ${fmtNum(pre.intervalOutputTokens).padEnd(20)} | ${fmtNum(post.intervalOutputTokens)}`,
    `Interval cache read tokens      | ${fmtNum(pre.intervalCacheReadTokens).padEnd(20)} | ${fmtNum(post.intervalCacheReadTokens)}`,
    `Interval cache write tokens     | ${fmtNum(pre.intervalCacheWriteTokens).padEnd(20)} | ${fmtNum(post.intervalCacheWriteTokens)}`,
    `Interval total tokens           | ${fmtNum(pre.intervalTotalTokens).padEnd(20)} | ${fmtNum(post.intervalTotalTokens)}`,
    `Interval cache hit ratio        | ${fmtPct(pre.intervalCacheHitRatio).padEnd(20)} | ${fmtPct(post.intervalCacheHitRatio)}`,
    `Avg occupancy tokens            | ${fmtNum(pre.avgOccupancyTokens).padEnd(20)} | ${fmtNum(post.avgOccupancyTokens)}`,
    `P95 occupancy tokens            | ${fmtNum(pre.p95OccupancyTokens).padEnd(20)} | ${fmtNum(post.p95OccupancyTokens)}`,
    `Peak occupancy tokens           | ${fmtNum(pre.peakOccupancyTokens).padEnd(20)} | ${fmtNum(post.peakOccupancyTokens)}`,
    `Compactions                     | ${fmtNum(pre.compactionsCount).padEnd(20)} | ${fmtNum(post.compactionsCount)}`,
    `Compactions / 100 turns         | ${fmtNum(pre.compactionsPer100Turns).padEnd(20)} | ${fmtNum(post.compactionsPer100Turns)}`,
    `Markdown Read calls             | ${fmtNum(pre.mdReadCalls).padEnd(20)} | ${fmtNum(post.mdReadCalls)}`,
    `Markdown Read chars             | ${fmtNum(pre.mdReadChars).padEnd(20)} | ${fmtNum(post.mdReadChars)}`,
    `Markdown Read approx tokens     | ${fmtNum(pre.mdReadApproxTokens).padEnd(20)} | ${fmtNum(post.mdReadApproxTokens)}`,
    `Git commits (total)             | ${fmtNum(pre.commitsCount).padEnd(20)} | ${fmtNum(post.commitsCount)}`,
    `Git commits (doc-only)          | ${fmtNum(pre.docOnlyCommitsCount).padEnd(20)} | ${fmtNum(post.docOnlyCommitsCount)}`,
    `Git commits (code)              | ${fmtNum(pre.codeCommitsCount).padEnd(20)} | ${fmtNum(post.codeCommitsCount)}`,
  ];

  if (report.ledgerOverlay) {
    const l = report.ledgerOverlay;
    lines.push(
      '',
      'Ledger Overlay (post-adoption)',
      `  Samples:                      ${fmtNum(l.samplesCount)}`,
      `  Ambiguous attributions:       ${fmtNum(l.ambiguousAttributionCount)}`,
      `  Tasks completed delta:        ${fmtNum(l.tasksCompletedDelta)}`,
      `  Tasks failed delta:           ${fmtNum(l.tasksFailedDelta)}`,
      `  Avg tick overhead (ms):       ${fmtNum(l.avgTickOverheadMs)}`,
      `  Avg handoff sync (ms):        ${fmtNum(l.avgHandoffSyncMs)}`,
      `  Zero-change skips delta:      ${fmtNum(l.zeroChangeSkipsDelta)}`,
      `  Doc-org AI calls:             ${fmtNum(l.docOrgAiCalls)}`,
      `  Monitoring AI calls:          ${fmtNum(l.monitoringAiCalls)}`,
    );
    if (isRecord(l.conditionsBreakdown)) {
      const cb = l.conditionsBreakdown;
      lines.push(
        '',
        'Conditions Breakdown (do not compare across mismatched buckets)',
        `  Distinct condition buckets:   ${fmtNum(cb.distinctConditionBuckets)}`,
        `  By day of week:               ${JSON.stringify(cb.byDayOfWeek)}`,
        `  By time bucket:               ${JSON.stringify(cb.byTimeBucket)}`,
        `  By model/effort:              ${JSON.stringify(cb.byModelEffort)}`,
        `  By project mode:              ${JSON.stringify(cb.byProjectMode)}`,
        `  Quota-limited samples:        ${fmtNum(cb.quotaLimitedSamples)}`,
        `  Schedule-stopped samples:     ${fmtNum(cb.scheduleStoppedSamples)}`,
        `  Rate-limited samples:         ${fmtNum(cb.rateLimitedSamples)}`,
      );
    }
  }

  lines.push('', 'Methodological Caveats');
  for (const c of report.caveats) {
    lines.push(`  - ${c}`);
  }

  return `${lines.join('\n')}\n`;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const projectDir = resolve(opts.project);
  const jsonlPath = resolve(opts.jsonl);
  if (!existsSync(jsonlPath)) {
    throw new Error(`JSONL file not found: ${jsonlPath}`);
  }
  const adoptionMs = Date.parse(opts.adoptionIso);
  if (!Number.isFinite(adoptionMs)) {
    throw new Error(`Invalid --adoption-iso timestamp: ${opts.adoptionIso}`);
  }
  const nowMs = opts.nowIso ? Date.parse(opts.nowIso) : Date.now();
  if (!Number.isFinite(nowMs)) {
    throw new Error(`Invalid --now-iso timestamp: ${opts.nowIso}`);
  }
  const windowMs = opts.windowHours * 3_600_000;
  const preStartMs = adoptionMs - windowMs;

  const { pre, post } = await scanJsonlWindows(jsonlPath, preStartMs, adoptionMs, nowMs);
  const preCommits = inspectGitCommits(projectDir, preStartMs, adoptionMs);
  const postCommits = inspectGitCommits(projectDir, adoptionMs, nowMs);
  const ledgerOverlay = opts.ledger ? await scanLedgerOverlay(resolve(opts.ledger), adoptionMs, nowMs) : null;

  const report = {
    schemaVersion: 1,
    generatedAtIso: new Date(nowMs).toISOString(),
    project: projectDir,
    jsonl: jsonlPath,
    adoptionIso: new Date(adoptionMs).toISOString(),
    windowHours: opts.windowHours,
    preAdoption: finalizeWindow(pre, preCommits),
    postAdoption: finalizeWindow(post, postCommits),
    ledgerOverlay,
    caveats: METHODOLOGICAL_CAVEATS,
  };

  if (opts.writeBaseline) {
    const outPath = resolve(opts.writeBaseline);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  }

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(renderTextReport(report));
  }
}

main().catch((err) => {
  process.stderr.write(`pilot-metrics-report error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
