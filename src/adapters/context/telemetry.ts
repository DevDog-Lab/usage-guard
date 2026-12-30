/**
 * REQ-01: Zero-inference Context Observation parsers and incremental file readers.
 *
 * Supported sources:
 * - Claude Code JSONL (`~/.claude/projects/*\/*.jsonl`)
 * - Codex JSONL (`~/.codex/sessions/*\/*\/*\/*.jsonl`)
 * - Antigravity sanitized per-session statusline JSON
 *   (`~/.local/share/usage-guard/antigravity/sessions/*.json` or
 *   `$USAGE_GUARD_AGY_REFRESH_DIR/sessions/*.json`)
 *
 * Safety invariants:
 * - Missing numeric values ALWAYS remain `null` (never coerced to `0`).
 * - Current context window occupancy is strictly separated from cumulative session totals.
 * - Never retains raw prompts, message content, auth tokens, or email addresses.
 * - Never infers Anthropic provider solely from harness `'claude'`.
 * - Handles duplicate events, compact-post nulls, counter resets, session_id rollover,
 *   and log rotation/truncation (via inode + byte offset check).
 */

import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type {
  CompactionEvent,
  CompactionTrigger,
  ContextObservation,
  CumulativeSessionTokens,
  ObservationConfidence,
  SessionCorrelationKey,
} from '../../core/context-types.ts';

const MAX_SEEN_EVENT_KEYS = 2048;
const DEFAULT_MAX_BYTES_PER_READ = 4 * 1024 * 1024;
const DEFAULT_MAX_INITIAL_TAIL_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_LINE_BYTES = 2 * 1024 * 1024;
const DEFAULT_CHUNK_BYTES = 256 * 1024;
const HEAD_FINGERPRINT_BYTES = 512;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function toNonNegativeFiniteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

function toPositiveFiniteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : null;
}

function toTimestampMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value;
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

function toNonEmptyStringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function sumNullable(values: readonly (number | null)[]): number | null {
  let seen = false;
  let sum = 0;
  for (const v of values) {
    if (v !== null) {
      seen = true;
      sum += v;
    }
  }
  return seen ? sum : null;
}

function addNullable(a: number | null, b: number | null): number | null {
  if (a === null && b === null) return null;
  return (a ?? 0) + (b ?? 0);
}

function computeRatio(numerator: number | null, denominator: number | null): number | null {
  if (numerator === null || denominator === null || denominator <= 0) return null;
  return numerator / denominator;
}

function computeCacheHitRatio(
  cacheRead: number | null,
  totalInput: number | null,
): number | null {
  if (cacheRead === null || totalInput === null || totalInput <= 0) return null;
  return Math.min(1, Math.max(0, cacheRead / totalInput));
}

function buildCorrelationKey(
  provider: string,
  partial?: Partial<SessionCorrelationKey>,
  overrides?: {
    sessionId?: string | null;
    accountFingerprint?: string | null;
    model?: string | null;
    effort?: string | null;
  },
): SessionCorrelationKey {
  return {
    projectId: partial?.projectId ?? null,
    hostId: partial?.hostId ?? null,
    worktreeId: partial?.worktreeId ?? null,
    sessionId: overrides?.sessionId ?? partial?.sessionId ?? null,
    provider: provider || partial?.provider || 'unknown',
    accountFingerprint: overrides?.accountFingerprint ?? partial?.accountFingerprint ?? null,
    model: overrides?.model ?? partial?.model ?? null,
    effort: overrides?.effort ?? partial?.effort ?? null,
    role: partial?.role ?? 'unknown',
    runId: partial?.runId ?? null,
    taskId: partial?.taskId ?? null,
    dispatchId: partial?.dispatchId ?? null,
    generation: partial?.generation ?? null,
  };
}

function appendBoundedKey(keys: string[], key: string): void {
  keys.push(key);
  if (keys.length > MAX_SEEN_EVENT_KEYS) {
    keys.splice(0, keys.length - MAX_SEEN_EVENT_KEYS);
  }
}

// ============================================================================
// Incremental JSONL Cursor & Reader
// ============================================================================

export interface IncrementalJsonlCursor {
  readonly path: string;
  readonly inode: number | null;
  readonly offset: number;
  readonly lastSize: number;
  readonly partialLine: string;
  readonly resetCount: number;
  readonly headFingerprint?: string | null;
  readonly headFingerprintBytes?: number;
  readonly tailedFromOffset?: boolean;
  readonly droppingOversizedLine?: boolean;
}

export function createIncrementalJsonlCursor(filePath: string): IncrementalJsonlCursor {
  return {
    path: filePath,
    inode: null,
    offset: 0,
    lastSize: 0,
    partialLine: '',
    resetCount: 0,
    headFingerprint: null,
    headFingerprintBytes: 0,
    tailedFromOffset: false,
    droppingOversizedLine: false,
  };
}

export interface ReadIncrementalJsonlOptions {
  readonly maxBytesPerRead?: number;
  readonly maxInitialTailBytes?: number;
  readonly maxLineBytes?: number;
  readonly chunkBytes?: number;
}

export interface IncrementalJsonlReadResult {
  readonly lines: readonly string[];
  readonly cursor: IncrementalJsonlCursor;
  readonly rotated: boolean;
  readonly truncated: boolean;
  readonly rewritten?: boolean;
  readonly tailedFromOffset?: boolean;
  readonly missing: boolean;
}

function computeHeadFingerprint(
  fd: number,
  fileSize: number,
  lengthCap: number = HEAD_FINGERPRINT_BYTES,
): { readonly hash: string | null; readonly bytes: number } {
  const len = Math.min(lengthCap, fileSize);
  if (len <= 0) return { hash: null, bytes: 0 };
  const buf = Buffer.allocUnsafe(len);
  const read = readSync(fd, buf, 0, len, 0);
  if (read <= 0) return { hash: null, bytes: 0 };
  return {
    hash: createHash('sha256').update(buf.subarray(0, read)).digest('hex'),
    bytes: read,
  };
}

/**
 * Reads newly appended complete JSONL lines using bounded chunked streaming,
 * inode + byte offset + head-fingerprint tracking.
 *
 * Safety invariants:
 * - Never allocates a buffer sized to the whole file (safe on >512 MiB logs).
 * - On initial open (`offset === 0`) when file exceeds `maxInitialTailBytes`, seeks to tail
 *   and discards the first partial line up to `\n`.
 * - Detects log rotation (inode change), truncation (size < offset), AND same-inode rewrite
 *   (first-512-byte SHA-256 `headFingerprint` mismatch).
 * - Enforces a per-line byte cap (`maxLineBytes`) so gigantic base64/tool lines are skipped without OOM.
 */
export function readIncrementalJsonlLines(
  filePath: string,
  priorCursor?: IncrementalJsonlCursor,
  options?: ReadIncrementalJsonlOptions,
): IncrementalJsonlReadResult {
  const base = priorCursor ?? createIncrementalJsonlCursor(filePath);
  if (!existsSync(filePath)) {
    return {
      lines: [],
      cursor: { ...base, path: filePath },
      rotated: false,
      truncated: false,
      rewritten: false,
      tailedFromOffset: base.tailedFromOffset ?? false,
      missing: true,
    };
  }

  const maxBytesPerRead = Math.max(1024, options?.maxBytesPerRead ?? DEFAULT_MAX_BYTES_PER_READ);
  const maxInitialTailBytes = Math.max(1024, options?.maxInitialTailBytes ?? DEFAULT_MAX_INITIAL_TAIL_BYTES);
  const maxLineBytes = Math.max(1024, options?.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES);
  const chunkBytes = Math.max(1024, Math.min(maxBytesPerRead, options?.chunkBytes ?? DEFAULT_CHUNK_BYTES));

  const stat = statSync(filePath);
  const currentInode = stat.ino;
  const currentSize = stat.size;

  const fd = openSync(filePath, 'r');
  try {
    const headFp = computeHeadFingerprint(fd, currentSize, HEAD_FINGERPRINT_BYTES);
    const rotated = base.inode !== null && base.inode !== currentInode;
    let rewritten = false;
    if (
      !rotated &&
      base.headFingerprint !== null &&
      base.headFingerprint !== undefined &&
      headFp.hash !== null
    ) {
      const priorLen = base.headFingerprintBytes ?? HEAD_FINGERPRINT_BYTES;
      if (priorLen > 0 && priorLen < HEAD_FINGERPRINT_BYTES && currentSize >= priorLen) {
        // File grew across the 512-byte boundary: compare the previously hashed prefix only.
        const prefixCheck = computeHeadFingerprint(fd, currentSize, priorLen);
        rewritten = prefixCheck.hash !== null && prefixCheck.hash !== base.headFingerprint;
      } else if (priorLen === headFp.bytes) {
        rewritten = headFp.hash !== base.headFingerprint;
      }
    }
    const truncated = !rotated && (rewritten || currentSize < base.offset);

    let startOffset = rotated || truncated ? 0 : base.offset;
    let priorPartial = rotated || truncated ? '' : base.partialLine;
    let droppingOversized = rotated || truncated ? false : (base.droppingOversizedLine ?? false);
    let tailedFromOffset = rotated || truncated ? false : (base.tailedFromOffset ?? false);
    let skipFirstPartialLine = false;
    const resetCount = base.resetCount + (rotated || truncated ? 1 : 0);

    // On initial read of a very large file, seek straight to the tail window.
    if (startOffset === 0 && currentSize > maxInitialTailBytes) {
      startOffset = currentSize - maxInitialTailBytes;
      priorPartial = '';
      droppingOversized = false;
      tailedFromOffset = true;
      skipFirstPartialLine = true;
    }

    if (currentSize === startOffset) {
      return {
        lines: [],
        cursor: {
          path: filePath,
          inode: currentInode,
          offset: startOffset,
          lastSize: currentSize,
          partialLine: priorPartial,
          resetCount,
          headFingerprint: headFp.hash,
          headFingerprintBytes: headFp.bytes,
          tailedFromOffset,
          droppingOversizedLine: droppingOversized,
        },
        rotated,
        truncated,
        rewritten,
        tailedFromOffset,
        missing: false,
      };
    }

    const totalBudget = Math.min(currentSize - startOffset, maxBytesPerRead);
    const chunkBuf = Buffer.allocUnsafe(Math.min(chunkBytes, totalBudget));
    const decoder = new StringDecoder('utf8');
    const completeLines: string[] = [];

    let position = startOffset;
    let totalRead = 0;
    let currentLineBytes = Buffer.byteLength(priorPartial, 'utf8');
    let currentParts: string[] = priorPartial.length > 0 ? [priorPartial] : [];

    while (totalRead < totalBudget) {
      const remaining = totalBudget - totalRead;
      const toRead = Math.min(chunkBuf.length, remaining);
      const bytesRead = readSync(fd, chunkBuf, 0, toRead, position);
      if (bytesRead <= 0) break;
      position += bytesRead;
      totalRead += bytesRead;

      const text = decoder.write(chunkBuf.subarray(0, bytesRead));
      let scanStart = 0;
      while (scanStart < text.length) {
        const nlIdx = text.indexOf('\n', scanStart);
        if (nlIdx === -1) {
          const tailSeg = text.slice(scanStart);
          if (!droppingOversized && !skipFirstPartialLine) {
            const segBytes = Buffer.byteLength(tailSeg, 'utf8');
            if (currentLineBytes + segBytes > maxLineBytes) {
              droppingOversized = true;
              currentParts = [];
              currentLineBytes = 0;
            } else {
              currentParts.push(tailSeg);
              currentLineBytes += segBytes;
            }
          }
          break;
        }

        const seg = text.slice(scanStart, nlIdx);
        scanStart = nlIdx + 1;

        if (skipFirstPartialLine) {
          skipFirstPartialLine = false;
          droppingOversized = false;
          currentParts = [];
          currentLineBytes = 0;
          continue;
        }

        if (droppingOversized) {
          droppingOversized = false;
          currentParts = [];
          currentLineBytes = 0;
          continue;
        }

        const segBytes = Buffer.byteLength(seg, 'utf8');
        if (currentLineBytes + segBytes > maxLineBytes) {
          currentParts = [];
          currentLineBytes = 0;
          continue;
        }

        currentParts.push(seg);
        let fullLine = currentParts.join('');
        currentParts = [];
        currentLineBytes = 0;
        if (fullLine.endsWith('\r')) {
          fullLine = fullLine.slice(0, -1);
        }
        if (fullLine.length > 0) {
          completeLines.push(fullLine);
        }
      }
    }

    const flushed = decoder.end();
    if (flushed.length > 0 && !droppingOversized && !skipFirstPartialLine) {
      const flushedBytes = Buffer.byteLength(flushed, 'utf8');
      if (currentLineBytes + flushedBytes > maxLineBytes) {
        droppingOversized = true;
        currentParts = [];
        currentLineBytes = 0;
      } else {
        currentParts.push(flushed);
      }
    }

    const nextPartial = droppingOversized || skipFirstPartialLine ? '' : currentParts.join('');

    return {
      lines: completeLines,
      cursor: {
        path: filePath,
        inode: currentInode,
        offset: position,
        lastSize: currentSize,
        partialLine: nextPartial,
        resetCount,
        headFingerprint: headFp.hash,
        headFingerprintBytes: headFp.bytes,
        tailedFromOffset,
        droppingOversizedLine: droppingOversized,
      },
      rotated,
      truncated,
      rewritten,
      tailedFromOffset,
      missing: false,
    };
  } finally {
    closeSync(fd);
  }
}

// ============================================================================
// Claude Code JSONL Parser & Reader
// ============================================================================

export interface ClaudeParseOptions {
  /**
   * Actual billing/quota provider (e.g., 'zai-glm', 'anthropic', 'unknown').
   * Caller MUST resolve this from launch provenance — NEVER assume Anthropic for harness 'claude'.
   */
  readonly provider: string;
  readonly accountFingerprint?: string | null;
  readonly modelContextWindow?: number | null;
  readonly autoCompactThresholdRatio?: number | null;
  readonly correlation?: Partial<SessionCorrelationKey>;
  readonly observedAt?: number;
}

const MAX_PENDING_MD_READ_IDS = 256;
const CHAT_SCRATCH_KEY_RE = /chat-scratch\/([0-9a-f]{32})(?:\/|$)/i;

function extractScratchKeyFromCwd(cwd: string | null): string | null {
  if (!cwd) return null;
  const match = CHAT_SCRATCH_KEY_RE.exec(cwd);
  return match?.[1] ? match[1].toLowerCase() : null;
}

function isMarkdownReadInput(input: unknown): boolean {
  if (!isRecord(input)) return false;
  const rawPath =
    typeof input['file_path'] === 'string'
      ? input['file_path']
      : typeof input['path'] === 'string'
        ? input['path']
        : '';
  return rawPath.trim().toLowerCase().endsWith('.md');
}

function measureToolResultContentLength(content: unknown): number {
  if (typeof content === 'string') return content.length;
  if (Array.isArray(content)) {
    let total = 0;
    for (const block of content) {
      if (typeof block === 'string') {
        total += block.length;
      } else if (isRecord(block) && block['type'] === 'text' && typeof block['text'] === 'string') {
        total += block['text'].length;
      }
    }
    return total;
  }
  return 0;
}

export interface ClaudeSessionAccumulator {
  readonly sessionId: string | null;
  readonly model: string | null;
  readonly effort: string | null;
  readonly routeProvider: string | null;
  readonly cwd: string | null;
  readonly cliVersion: string | null;
  readonly currentContextTokens: number | null;
  readonly lastCacheReadTokens: number | null;
  readonly lastCacheWriteTokens: number | null;
  readonly lastUncachedInputTokens: number | null;
  readonly lastTtlSeconds: number | null;
  readonly cumulative: CumulativeSessionTokens;
  readonly compactionCount: number;
  readonly lastCompaction: CompactionEvent | null;
  readonly invalidationReasons: readonly string[];
  readonly lastObservedAt: number;
  readonly lastEventTimestampMs?: number | null;
  readonly processedByteOffset?: number;
  readonly hasUsageObservation: boolean;
  readonly seenEventKeys: readonly string[];
  readonly observedScratchKey?: string | null;
  readonly mdReadCalls?: number;
  readonly mdReadChars?: number;
  readonly mdReadApproxTokens?: number;
  readonly pendingMdReadIds?: readonly string[];
}

export function createClaudeSessionAccumulator(observedAt = 0): ClaudeSessionAccumulator {
  return {
    sessionId: null,
    model: null,
    effort: null,
    routeProvider: null,
    cwd: null,
    cliVersion: null,
    currentContextTokens: null,
    lastCacheReadTokens: null,
    lastCacheWriteTokens: null,
    lastUncachedInputTokens: null,
    lastTtlSeconds: null,
    cumulative: {
      input: null,
      output: null,
      reasoning: null,
      cacheRead: null,
      cacheWrite: null,
      total: null,
    },
    compactionCount: 0,
    lastCompaction: null,
    invalidationReasons: [],
    lastObservedAt: observedAt,
    lastEventTimestampMs: null,
    processedByteOffset: 0,
    hasUsageObservation: false,
    seenEventKeys: [],
    observedScratchKey: null,
    mdReadCalls: 0,
    mdReadChars: 0,
    mdReadApproxTokens: 0,
    pendingMdReadIds: [],
  };
}

function buildClaudeObservation(
  acc: ClaudeSessionAccumulator,
  options: ClaudeParseOptions,
): ContextObservation {
  const modelContextWindow = toPositiveFiniteOrNull(options.modelContextWindow ?? null);
  const autoCompactThresholdRatio =
    typeof options.autoCompactThresholdRatio === 'number' &&
    Number.isFinite(options.autoCompactThresholdRatio) &&
    options.autoCompactThresholdRatio > 0 &&
    options.autoCompactThresholdRatio <= 1
      ? options.autoCompactThresholdRatio
      : null;

  const cacheHitRatio = computeCacheHitRatio(
    acc.lastCacheReadTokens,
    acc.currentContextTokens,
  );
  const hasCacheTokens =
    acc.lastCacheReadTokens !== null || acc.lastCacheWriteTokens !== null;
  const cacheConfidence: ObservationConfidence = hasCacheTokens ? 'measured' : 'unknown';

  const observedAt =
    options.observedAt ?? (acc.lastObservedAt > 0 ? acc.lastObservedAt : Date.now());

  const provenanceBase = {
    source: 'claude-jsonl',
    observedAt,
    unit: 'tokens',
    scope: 'session' as const,
    confidence: (acc.hasUsageObservation ? 'measured' : 'unknown') as ObservationConfidence,
  };
  const provenance = acc.cliVersion
    ? { ...provenanceBase, cliVersion: acc.cliVersion }
    : provenanceBase;

  return {
    currentContextTokens: acc.currentContextTokens,
    modelContextWindow,
    occupancyRatio: computeRatio(acc.currentContextTokens, modelContextWindow),
    autoCompactThresholdRatio,
    cumulativeSessionTokens: acc.cumulative,
    compactionCount: acc.compactionCount,
    lastCompaction: acc.lastCompaction,
    cache: {
      cacheReadTokens: acc.lastCacheReadTokens,
      cacheWriteTokens: acc.lastCacheWriteTokens,
      uncachedInputTokens: acc.lastUncachedInputTokens,
      cacheHitRatio,
      ...(acc.lastTtlSeconds !== null ? { ttlSeconds: acc.lastTtlSeconds } : {}),
      invalidationReasons: acc.invalidationReasons,
      confidence: cacheConfidence,
    },
    provenance,
    correlation: buildCorrelationKey(options.provider, options.correlation, {
      sessionId: acc.sessionId,
      accountFingerprint: options.accountFingerprint ?? options.correlation?.accountFingerprint ?? null,
      model: acc.model,
      effort: acc.effort,
    }),
    docReads: {
      mdReadCalls: acc.mdReadCalls ?? 0,
      mdReadChars: acc.mdReadChars ?? 0,
      mdReadApproxTokens: acc.mdReadApproxTokens ?? 0,
    },
    observedScratchKey: acc.observedScratchKey ?? null,
  };
}

/**
 * Parses Claude Code JSONL lines into a ContextObservation.
 * Strictly strips message content, prompts, tool payloads, and emails.
 */
export function parseClaudeJsonlLines(
  lines: readonly string[],
  options: ClaudeParseOptions,
  priorState?: ClaudeSessionAccumulator,
): { readonly observation: ContextObservation; readonly state: ClaudeSessionAccumulator } {
  const base = priorState ?? createClaudeSessionAccumulator(options.observedAt ?? 0);
  let sessionId = base.sessionId;
  let model = base.model;
  let effort = base.effort;
  let routeProvider = base.routeProvider;
  let cwd = base.cwd;
  let cliVersion = base.cliVersion;
  let currentContextTokens = base.currentContextTokens;
  let lastCacheReadTokens = base.lastCacheReadTokens;
  let lastCacheWriteTokens = base.lastCacheWriteTokens;
  let lastUncachedInputTokens = base.lastUncachedInputTokens;
  let lastTtlSeconds = base.lastTtlSeconds;
  let cumulativeInput = base.cumulative.input;
  let cumulativeOutput = base.cumulative.output;
  let cumulativeReasoning = base.cumulative.reasoning;
  let cumulativeCacheRead = base.cumulative.cacheRead;
  let cumulativeCacheWrite = base.cumulative.cacheWrite;
  let cumulativeTotal = base.cumulative.total;
  let compactionCount = base.compactionCount;
  let lastCompaction = base.lastCompaction;
  let lastObservedAt = base.lastObservedAt;
  let lastEventTimestampMs = base.lastEventTimestampMs ?? null;
  let processedByteOffset = base.processedByteOffset ?? 0;
  let hasUsageObservation = base.hasUsageObservation;

  const invalidationSet = new Set<string>(base.invalidationReasons);
  const seenKeys = [...base.seenEventKeys];
  const seenSet = new Set<string>(seenKeys);
  let observedScratchKey = base.observedScratchKey ?? null;
  let mdReadCalls = base.mdReadCalls ?? 0;
  let mdReadChars = base.mdReadChars ?? 0;
  let mdReadApproxTokens = base.mdReadApproxTokens ?? 0;
  const pendingMdReadIds = [...(base.pendingMdReadIds ?? [])];
  const pendingMdReadSet = new Set<string>(pendingMdReadIds);

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    let entry: unknown;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isRecord(entry)) continue;

    const entryTimestamp = toTimestampMs(entry['timestamp']);
    if (entryTimestamp !== null && entryTimestamp > lastObservedAt) {
      lastObservedAt = entryTimestamp;
    }

    const entryVersion = toNonEmptyStringOrNull(entry['version']);
    if (entryVersion !== null) {
      cliVersion = entryVersion;
    }

    const entrySessionId =
      toNonEmptyStringOrNull(entry['sessionId']) ??
      toNonEmptyStringOrNull(entry['session_id']);
    if (entrySessionId !== null) {
      if (sessionId !== null && sessionId !== entrySessionId) {
        // Session ID rollover: reset current occupancy & cumulative counters safely.
        sessionId = entrySessionId;
        effort = null;
        routeProvider = null;
        currentContextTokens = null;
        lastCacheReadTokens = null;
        lastCacheWriteTokens = null;
        lastUncachedInputTokens = null;
        lastTtlSeconds = null;
        cumulativeInput = null;
        cumulativeOutput = null;
        cumulativeReasoning = null;
        cumulativeCacheRead = null;
        cumulativeCacheWrite = null;
        cumulativeTotal = null;
        compactionCount = 0;
        lastCompaction = null;
        lastEventTimestampMs = entryTimestamp;
        hasUsageObservation = false;
        seenKeys.length = 0;
        seenSet.clear();
        observedScratchKey = null;
        mdReadCalls = 0;
        mdReadChars = 0;
        mdReadApproxTokens = 0;
        pendingMdReadIds.length = 0;
        pendingMdReadSet.clear();
        invalidationSet.add('session_id_rollover');
      } else {
        sessionId = entrySessionId;
      }
    }

    const entryCwd = toNonEmptyStringOrNull(entry['cwd']);
    if (entryCwd !== null) {
      if (cwd !== null && cwd !== entryCwd) {
        invalidationSet.add('cwd_changed');
      }
      cwd = entryCwd;
      const scratchKey = extractScratchKeyFromCwd(entryCwd);
      if (scratchKey !== null) {
        observedScratchKey = scratchKey;
      }
    }

    const entryEffort = toNonEmptyStringOrNull(entry['effort']);
    if (entryEffort !== null) {
      effort = entryEffort;
    }

    const entryType = toNonEmptyStringOrNull(entry['type']);

    if (entryType === 'api-request-route') {
      const entryRouteProvider = toNonEmptyStringOrNull(entry['provider']);
      if (entryRouteProvider !== null) {
        routeProvider = entryRouteProvider;
      }
      continue;
    }

    if (entryType === 'system') {
      const subtype = toNonEmptyStringOrNull(entry['subtype']);
      if (subtype === 'compact_boundary' || subtype === 'microcompact_boundary') {
        if (
          entryTimestamp !== null &&
          lastEventTimestampMs !== null &&
          entryTimestamp < lastEventTimestampMs
        ) {
          continue;
        }
        const uuid = toNonEmptyStringOrNull(entry['uuid']);
        const eventKey = uuid
          ? `sys:${subtype}:${uuid}`
          : entryTimestamp !== null
            ? `sys:${subtype}:${entryTimestamp}`
            : null;
        if (eventKey !== null && seenSet.has(eventKey)) continue;
        if (eventKey !== null) {
          seenSet.add(eventKey);
          appendBoundedKey(seenKeys, eventKey);
        }
        if (
          entryTimestamp !== null &&
          (lastEventTimestampMs === null || entryTimestamp > lastEventTimestampMs)
        ) {
          lastEventTimestampMs = entryTimestamp;
        }

        const meta = isRecord(entry['compactMetadata'])
          ? entry['compactMetadata']
          : isRecord(entry['microcompactMetadata'])
            ? entry['microcompactMetadata']
            : null;

        const preCompactTokens = meta
          ? toNonNegativeFiniteOrNull(meta['preTokens'] ?? meta['pre_tokens'])
          : null;
        const postCompactTokens = meta
          ? toNonNegativeFiniteOrNull(meta['postTokens'] ?? meta['post_tokens'])
          : null;

        let trigger: CompactionTrigger = 'unknown';
        if (subtype === 'microcompact_boundary') {
          trigger = 'microcompact';
        } else if (meta) {
          const rawTrigger = toNonEmptyStringOrNull(meta['trigger']);
          if (rawTrigger === 'auto' || rawTrigger === 'manual' || rawTrigger === 'microcompact') {
            trigger = rawTrigger;
          }
        }

        compactionCount += 1;
        lastCompaction = {
          observedAt: entryTimestamp ?? lastObservedAt,
          preCompactTokens,
          postCompactTokens,
          trigger,
        };
        // Post-compact occupancy is null if not explicitly measured — NEVER 0!
        currentContextTokens = postCompactTokens;
        lastCacheReadTokens = null;
        lastCacheWriteTokens = null;
        lastUncachedInputTokens = null;
        invalidationSet.add(subtype);
      }
      continue;
    }

    if (entryType === 'user' && isRecord(entry['message'])) {
      const content = entry['message']['content'];
      if (Array.isArray(content) && pendingMdReadSet.size > 0) {
        for (const block of content) {
          if (!isRecord(block) || block['type'] !== 'tool_result') continue;
          const toolUseId = toNonEmptyStringOrNull(block['tool_use_id']);
          if (!toolUseId || !pendingMdReadSet.has(toolUseId)) continue;
          pendingMdReadSet.delete(toolUseId);
          const idx = pendingMdReadIds.indexOf(toolUseId);
          if (idx >= 0) pendingMdReadIds.splice(idx, 1);
          const len = measureToolResultContentLength(block['content']);
          mdReadCalls += 1;
          mdReadChars += len;
          mdReadApproxTokens += Math.ceil(len / 4);
        }
      }
      continue;
    }

    if (entryType === 'assistant' && isRecord(entry['message'])) {
      const message = entry['message'];
      const msgModel = toNonEmptyStringOrNull(message['model']);
      // Claude Code emits local synthetic error/notice placeholders with model="<synthetic>"
      // and zeroed usage; never let them overwrite real model/occupancy or trigger model_changed.
      if (msgModel !== null && msgModel.toLowerCase() === '<synthetic>') {
        continue;
      }
      if (msgModel !== null) {
        if (model !== null && model !== msgModel) {
          invalidationSet.add('model_changed');
        }
        model = msgModel;
      }

      // Inspect tool_use blocks before usage dedup/guard because streaming Claude JSONL lines
      // may carry tool_use with or without usage on separate lines sharing message.id.
      if (Array.isArray(message['content'])) {
        for (const block of message['content']) {
          if (!isRecord(block) || block['type'] !== 'tool_use') continue;
          const toolName = toNonEmptyStringOrNull(block['name']);
          if (!toolName || toolName.toLowerCase() !== 'read') continue;
          const toolUseId = toNonEmptyStringOrNull(block['id']);
          if (!toolUseId || pendingMdReadSet.has(toolUseId)) continue;
          if (!isMarkdownReadInput(block['input'])) continue;
          if (pendingMdReadIds.length >= MAX_PENDING_MD_READ_IDS) {
            const evicted = pendingMdReadIds.shift();
            if (evicted !== undefined) pendingMdReadSet.delete(evicted);
          }
          pendingMdReadIds.push(toolUseId);
          pendingMdReadSet.add(toolUseId);
        }
      }

      const usage = isRecord(message['usage']) ? message['usage'] : null;
      if (!usage) continue;

      // Monotonic timestamp high-water mark prevents double-counting replayed old lines
      // even after their dedup key was evicted from the bounded 2,048-entry ring.
      if (
        entryTimestamp !== null &&
        lastEventTimestampMs !== null &&
        entryTimestamp < lastEventTimestampMs
      ) {
        continue;
      }

      const msgId = toNonEmptyStringOrNull(message['id']);
      const reqId = toNonEmptyStringOrNull(entry['requestId']);
      const uuid = toNonEmptyStringOrNull(entry['uuid']);
      const dedupKey = msgId
        ? `asst:msg:${msgId}`
        : reqId
          ? `asst:req:${reqId}`
          : uuid
            ? `asst:uuid:${uuid}`
            : null;
      if (dedupKey !== null && seenSet.has(dedupKey)) continue;
      if (dedupKey !== null) {
        seenSet.add(dedupKey);
        appendBoundedKey(seenKeys, dedupKey);
      }
      if (
        entryTimestamp !== null &&
        (lastEventTimestampMs === null || entryTimestamp > lastEventTimestampMs)
      ) {
        lastEventTimestampMs = entryTimestamp;
      }

      const inputTokens = toNonNegativeFiniteOrNull(usage['input_tokens']);
      const outputTokens = toNonNegativeFiniteOrNull(usage['output_tokens']);
      const cacheReadTokens = toNonNegativeFiniteOrNull(usage['cache_read_input_tokens']);
      const cacheWriteTokens = toNonNegativeFiniteOrNull(usage['cache_creation_input_tokens']);
      const reasoningTokens = toNonNegativeFiniteOrNull(usage['reasoning_tokens']);

      // Extract TTL only if explicitly present in cache_creation sub-fields (never guessed).
      if (isRecord(usage['cache_creation'])) {
        const eph1h = toNonNegativeFiniteOrNull(usage['cache_creation']['ephemeral_1h_input_tokens']);
        const eph5m = toNonNegativeFiniteOrNull(usage['cache_creation']['ephemeral_5m_input_tokens']);
        if (eph1h !== null && eph1h > 0) {
          lastTtlSeconds = 3600;
        } else if (eph5m !== null && eph5m > 0) {
          lastTtlSeconds = 300;
        }
      }

      const turnContextOccupancy = sumNullable([
        inputTokens,
        cacheReadTokens,
        cacheWriteTokens,
      ]);
      // Partial usage with only `{ input_tokens: 0 }` (missing cache fields and zero total)
      // must report null rather than fabricating 0 occupancy.
      const hasCompleteOccupancy =
        turnContextOccupancy !== null &&
        (turnContextOccupancy > 0 || (cacheReadTokens !== null && cacheWriteTokens !== null));
      const resolvedTurnOccupancy = hasCompleteOccupancy ? turnContextOccupancy : null;

      const turnTotal = sumNullable([
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        reasoningTokens,
      ]);

      hasUsageObservation =
        hasUsageObservation ||
        resolvedTurnOccupancy !== null ||
        outputTokens !== null;

      currentContextTokens = resolvedTurnOccupancy;
      lastUncachedInputTokens = inputTokens;
      lastCacheReadTokens = cacheReadTokens;
      lastCacheWriteTokens = cacheWriteTokens;

      cumulativeInput = inputTokens !== null ? addNullable(cumulativeInput, inputTokens) : cumulativeInput;
      cumulativeOutput = outputTokens !== null ? addNullable(cumulativeOutput, outputTokens) : cumulativeOutput;
      cumulativeReasoning =
        reasoningTokens !== null ? addNullable(cumulativeReasoning, reasoningTokens) : cumulativeReasoning;
      cumulativeCacheRead =
        cacheReadTokens !== null ? addNullable(cumulativeCacheRead, cacheReadTokens) : cumulativeCacheRead;
      cumulativeCacheWrite =
        cacheWriteTokens !== null ? addNullable(cumulativeCacheWrite, cacheWriteTokens) : cumulativeCacheWrite;
      cumulativeTotal = turnTotal !== null ? addNullable(cumulativeTotal, turnTotal) : cumulativeTotal;
    }
  }

  const state: ClaudeSessionAccumulator = {
    sessionId,
    model,
    effort,
    routeProvider,
    cwd,
    cliVersion,
    currentContextTokens,
    lastCacheReadTokens,
    lastCacheWriteTokens,
    lastUncachedInputTokens,
    lastTtlSeconds,
    cumulative: {
      input: cumulativeInput,
      output: cumulativeOutput,
      reasoning: cumulativeReasoning,
      cacheRead: cumulativeCacheRead,
      cacheWrite: cumulativeCacheWrite,
      total: cumulativeTotal,
    },
    compactionCount,
    lastCompaction,
    invalidationReasons: [...invalidationSet],
    lastObservedAt,
    lastEventTimestampMs,
    processedByteOffset,
    hasUsageObservation,
    seenEventKeys: seenKeys,
    observedScratchKey,
    mdReadCalls,
    mdReadChars,
    mdReadApproxTokens,
    pendingMdReadIds,
  };

  return {
    observation: buildClaudeObservation(state, options),
    state,
  };
}

export function readClaudeSessionContext(
  filePath: string,
  options: ClaudeParseOptions,
  cursor?: IncrementalJsonlCursor,
  priorState?: ClaudeSessionAccumulator,
  readOptions?: ReadIncrementalJsonlOptions,
): {
  readonly observation: ContextObservation;
  readonly state: ClaudeSessionAccumulator;
  readonly cursor: IncrementalJsonlCursor;
  readonly rotated: boolean;
  readonly truncated: boolean;
  readonly rewritten?: boolean;
  readonly tailedFromOffset?: boolean;
  readonly missing: boolean;
} {
  const read = readIncrementalJsonlLines(filePath, cursor, readOptions);
  const reset = read.rotated || read.truncated;
  const startingState = reset ? createClaudeSessionAccumulator(options.observedAt ?? 0) : priorState;
  const parsed = parseClaudeJsonlLines(read.lines, options, startingState);
  const stateWithOffset: ClaudeSessionAccumulator = {
    ...parsed.state,
    processedByteOffset: read.cursor.offset,
  };

  if (!reset) {
    return {
      observation: buildClaudeObservation(stateWithOffset, options),
      state: stateWithOffset,
      cursor: read.cursor,
      rotated: false,
      truncated: false,
      rewritten: false,
      tailedFromOffset: read.tailedFromOffset ?? false,
      missing: read.missing,
    };
  }

  const extraReason = read.rotated ? 'log_rotated' : 'log_truncated';
  const invalidationReasons = [...new Set([...stateWithOffset.invalidationReasons, extraReason])];
  const nextState: ClaudeSessionAccumulator = {
    ...stateWithOffset,
    invalidationReasons,
  };
  return {
    observation: buildClaudeObservation(nextState, options),
    state: nextState,
    cursor: read.cursor,
    rotated: read.rotated,
    truncated: read.truncated,
    rewritten: read.rewritten ?? false,
    tailedFromOffset: read.tailedFromOffset ?? false,
    missing: read.missing,
  };
}

// ============================================================================
// Codex JSONL Parser & Reader
// ============================================================================

export interface CodexParseOptions {
  readonly provider?: string;
  readonly accountFingerprint?: string | null;
  readonly autoCompactThresholdRatio?: number | null;
  readonly correlation?: Partial<SessionCorrelationKey>;
  readonly observedAt?: number;
}

export interface CodexSessionAccumulator {
  readonly sessionId: string | null;
  readonly model: string | null;
  readonly effort: string | null;
  readonly modelProvider: string | null;
  readonly cwd: string | null;
  readonly cliVersion: string | null;
  readonly currentContextTokens: number | null;
  readonly modelContextWindow: number | null;
  readonly lastCacheReadTokens: number | null;
  readonly lastCacheWriteTokens: number | null;
  readonly lastUncachedInputTokens: number | null;
  readonly lastUsageIncludesReasoning: boolean | null;
  readonly cumulative: CumulativeSessionTokens;
  readonly compactionCount: number;
  readonly lastCompaction: CompactionEvent | null;
  readonly invalidationReasons: readonly string[];
  readonly lastObservedAt: number;
  readonly lastEventTimestampMs?: number | null;
  readonly processedByteOffset?: number;
  readonly hasUsageObservation: boolean;
  readonly seenEventKeys: readonly string[];
}

export function createCodexSessionAccumulator(observedAt = 0): CodexSessionAccumulator {
  return {
    sessionId: null,
    model: null,
    effort: null,
    modelProvider: null,
    cwd: null,
    cliVersion: null,
    currentContextTokens: null,
    modelContextWindow: null,
    lastCacheReadTokens: null,
    lastCacheWriteTokens: null,
    lastUncachedInputTokens: null,
    lastUsageIncludesReasoning: null,
    cumulative: {
      input: null,
      output: null,
      reasoning: null,
      cacheRead: null,
      cacheWrite: null,
      total: null,
    },
    compactionCount: 0,
    lastCompaction: null,
    invalidationReasons: [],
    lastObservedAt: observedAt,
    lastEventTimestampMs: null,
    processedByteOffset: 0,
    hasUsageObservation: false,
    seenEventKeys: [],
  };
}

function buildCodexObservation(
  acc: CodexSessionAccumulator,
  options: CodexParseOptions,
): ContextObservation {
  const provider = options.provider ?? options.correlation?.provider ?? 'openai-codex';
  const autoCompactThresholdRatio =
    typeof options.autoCompactThresholdRatio === 'number' &&
    Number.isFinite(options.autoCompactThresholdRatio) &&
    options.autoCompactThresholdRatio > 0 &&
    options.autoCompactThresholdRatio <= 1
      ? options.autoCompactThresholdRatio
      : null;

  const cacheHitRatio = computeCacheHitRatio(
    acc.lastCacheReadTokens,
    acc.currentContextTokens,
  );
  const hasCacheTokens =
    acc.lastCacheReadTokens !== null || acc.lastCacheWriteTokens !== null;
  const cacheConfidence: ObservationConfidence = hasCacheTokens ? 'measured' : 'unknown';

  const observedAt =
    options.observedAt ?? (acc.lastObservedAt > 0 ? acc.lastObservedAt : Date.now());

  const provenanceBase = {
    source: 'codex-jsonl',
    observedAt,
    unit: 'tokens',
    scope: 'session' as const,
    confidence: (acc.hasUsageObservation ? 'measured' : 'unknown') as ObservationConfidence,
  };
  const provenance = acc.cliVersion
    ? { ...provenanceBase, cliVersion: acc.cliVersion }
    : provenanceBase;

  return {
    currentContextTokens: acc.currentContextTokens,
    modelContextWindow: acc.modelContextWindow,
    occupancyRatio: computeRatio(acc.currentContextTokens, acc.modelContextWindow),
    autoCompactThresholdRatio,
    cumulativeSessionTokens: acc.cumulative,
    compactionCount: acc.compactionCount,
    lastCompaction: acc.lastCompaction,
    cache: {
      cacheReadTokens: acc.lastCacheReadTokens,
      cacheWriteTokens: acc.lastCacheWriteTokens,
      uncachedInputTokens: acc.lastUncachedInputTokens,
      cacheHitRatio,
      invalidationReasons: acc.invalidationReasons,
      confidence: cacheConfidence,
    },
    provenance,
    correlation: buildCorrelationKey(provider, options.correlation, {
      sessionId: acc.sessionId,
      accountFingerprint: options.accountFingerprint ?? options.correlation?.accountFingerprint ?? null,
      model: acc.model,
      effort: acc.effort,
    }),
  };
}

const COMPACTION_DROP_MIN_PREV_TOKENS = 10_000;
const COMPACTION_DROP_RATIO = 0.5;

/**
 * Parses Codex JSONL lines (`session_meta`, `turn_context`, `event_msg` `token_count`).
 * Strictly strips message content, prompts, tool payloads, and emails.
 */
export function parseCodexJsonlLines(
  lines: readonly string[],
  options: CodexParseOptions = {},
  priorState?: CodexSessionAccumulator,
): { readonly observation: ContextObservation; readonly state: CodexSessionAccumulator } {
  const base = priorState ?? createCodexSessionAccumulator(options.observedAt ?? 0);
  let sessionId = base.sessionId;
  let model = base.model;
  let effort = base.effort;
  let modelProvider = base.modelProvider;
  let cwd = base.cwd;
  let cliVersion = base.cliVersion;
  let currentContextTokens = base.currentContextTokens;
  let modelContextWindow = base.modelContextWindow;
  let lastCacheReadTokens = base.lastCacheReadTokens;
  let lastCacheWriteTokens = base.lastCacheWriteTokens;
  let lastUncachedInputTokens = base.lastUncachedInputTokens;
  let lastUsageIncludesReasoning = base.lastUsageIncludesReasoning;
  let cumulative = base.cumulative;
  let compactionCount = base.compactionCount;
  let lastCompaction = base.lastCompaction;
  let lastObservedAt = base.lastObservedAt;
  let lastEventTimestampMs = base.lastEventTimestampMs ?? null;
  let processedByteOffset = base.processedByteOffset ?? 0;
  let hasUsageObservation = base.hasUsageObservation;

  const invalidationSet = new Set<string>(base.invalidationReasons);
  const seenKeys = [...base.seenEventKeys];
  const seenSet = new Set<string>(seenKeys);

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    let entry: unknown;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isRecord(entry)) continue;

    const entryTimestamp = toTimestampMs(entry['timestamp']);
    if (entryTimestamp !== null && entryTimestamp > lastObservedAt) {
      lastObservedAt = entryTimestamp;
    }

    const entryType = toNonEmptyStringOrNull(entry['type']);
    const payload = isRecord(entry['payload']) ? entry['payload'] : null;
    if (!payload) continue;

    if (entryType === 'session_meta') {
      const metaSessionId = toNonEmptyStringOrNull(payload['id']);
      if (metaSessionId !== null) {
        if (sessionId !== null && sessionId !== metaSessionId) {
          sessionId = metaSessionId;
          currentContextTokens = null;
          lastCacheReadTokens = null;
          lastCacheWriteTokens = null;
          lastUncachedInputTokens = null;
          cumulative = {
            input: null,
            output: null,
            reasoning: null,
            cacheRead: null,
            cacheWrite: null,
            total: null,
          };
          compactionCount = 0;
          lastCompaction = null;
          lastEventTimestampMs = entryTimestamp;
          hasUsageObservation = false;
          seenKeys.length = 0;
          seenSet.clear();
          invalidationSet.add('session_id_rollover');
        } else {
          sessionId = metaSessionId;
        }
      }
      const metaVersion = toNonEmptyStringOrNull(payload['cli_version'] ?? payload['version']);
      if (metaVersion !== null) cliVersion = metaVersion;
      const metaProvider = toNonEmptyStringOrNull(payload['model_provider']);
      if (metaProvider !== null) modelProvider = metaProvider;
      const metaCwd = toNonEmptyStringOrNull(payload['cwd']);
      if (metaCwd !== null) {
        if (cwd !== null && cwd !== metaCwd) invalidationSet.add('cwd_changed');
        cwd = metaCwd;
      }
      continue;
    }

    if (entryType === 'turn_context') {
      const ctxModel = toNonEmptyStringOrNull(payload['model']);
      if (ctxModel !== null) {
        if (model !== null && model !== ctxModel) invalidationSet.add('model_changed');
        model = ctxModel;
      }
      const ctxEffort = toNonEmptyStringOrNull(payload['effort'] ?? payload['reasoning_effort']);
      if (ctxEffort !== null) effort = ctxEffort;
      const ctxCwd = toNonEmptyStringOrNull(payload['cwd']);
      if (ctxCwd !== null) {
        if (cwd !== null && cwd !== ctxCwd) invalidationSet.add('cwd_changed');
        cwd = ctxCwd;
      }
      continue;
    }

    if (entryType === 'event_msg') {
      const payloadType = toNonEmptyStringOrNull(payload['type']);

      if (payloadType === 'thread_settings_applied') {
        const ts = isRecord(payload['thread_settings']) ? payload['thread_settings'] : null;
        if (ts) {
          const tsModel = toNonEmptyStringOrNull(ts['model']);
          if (tsModel !== null) {
            if (model !== null && model !== tsModel) invalidationSet.add('model_changed');
            model = tsModel;
          }
          const tsEffort = toNonEmptyStringOrNull(ts['reasoning_effort'] ?? ts['effort']);
          if (tsEffort !== null) effort = tsEffort;
          const tsProvider = toNonEmptyStringOrNull(
            ts['model_provider_id'] ?? ts['model_provider'],
          );
          if (tsProvider !== null) modelProvider = tsProvider;
          const tsCwd = toNonEmptyStringOrNull(ts['cwd']);
          if (tsCwd !== null) {
            if (cwd !== null && cwd !== tsCwd) invalidationSet.add('cwd_changed');
            cwd = tsCwd;
          }
        }
        continue;
      }

      if (payloadType === 'context_compacted') {
        if (
          entryTimestamp !== null &&
          lastEventTimestampMs !== null &&
          entryTimestamp < lastEventTimestampMs
        ) {
          continue;
        }
        const eventKey = entryTimestamp !== null ? `codex:compact:${entryTimestamp}` : null;
        if (eventKey !== null && seenSet.has(eventKey)) continue;
        if (eventKey !== null) {
          seenSet.add(eventKey);
          appendBoundedKey(seenKeys, eventKey);
        }
        if (
          entryTimestamp !== null &&
          (lastEventTimestampMs === null || entryTimestamp > lastEventTimestampMs)
        ) {
          lastEventTimestampMs = entryTimestamp;
        }
        compactionCount += 1;
        lastCompaction = {
          observedAt: entryTimestamp ?? lastObservedAt,
          preCompactTokens: currentContextTokens,
          postCompactTokens: null,
          trigger: 'auto',
        };
        currentContextTokens = null;
        lastCacheReadTokens = null;
        lastCacheWriteTokens = null;
        lastUncachedInputTokens = null;
        invalidationSet.add('context_compacted');
        continue;
      }

      if (payloadType !== 'token_count') continue;
      const info = isRecord(payload['info']) ? payload['info'] : null;
      if (!info) continue;

      const windowVal = toPositiveFiniteOrNull(info['model_context_window']);
      if (windowVal !== null) {
        modelContextWindow = windowVal;
      }

      if (typeof info['last_usage_includes_reasoning'] === 'boolean') {
        lastUsageIncludesReasoning = info['last_usage_includes_reasoning'];
      }

      const lastUsage = isRecord(info['last_token_usage']) ? info['last_token_usage'] : null;
      const totalUsage = isRecord(info['total_token_usage']) ? info['total_token_usage'] : null;

      // Monotonic timestamp high-water mark prevents double-counting/overwriting from replayed old lines.
      if (
        entryTimestamp !== null &&
        lastEventTimestampMs !== null &&
        entryTimestamp < lastEventTimestampMs
      ) {
        continue;
      }

      // Deduplicate repeated token_count snapshots with identical counters and timestamp.
      const dedupKey = `codex:tc:${entryTimestamp ?? ''}:${JSON.stringify(lastUsage ?? null)}:${JSON.stringify(totalUsage ?? null)}`;
      if (seenSet.has(dedupKey)) continue;
      seenSet.add(dedupKey);
      appendBoundedKey(seenKeys, dedupKey);
      if (
        entryTimestamp !== null &&
        (lastEventTimestampMs === null || entryTimestamp > lastEventTimestampMs)
      ) {
        lastEventTimestampMs = entryTimestamp;
      }

      if (lastUsage) {
        const inputTokens = toNonNegativeFiniteOrNull(lastUsage['input_tokens']);
        const cachedInputTokens = toNonNegativeFiniteOrNull(lastUsage['cached_input_tokens']);
        const cacheWriteTokens = toNonNegativeFiniteOrNull(lastUsage['cache_write_input_tokens']);

        const uncachedInputTokens =
          inputTokens !== null && cachedInputTokens !== null
            ? Math.max(0, inputTokens - cachedInputTokens)
            : null;

        // Detect sharp occupancy drop as inferred compaction/reset.
        if (
          currentContextTokens !== null &&
          inputTokens !== null &&
          currentContextTokens >= COMPACTION_DROP_MIN_PREV_TOKENS &&
          inputTokens < currentContextTokens * COMPACTION_DROP_RATIO
        ) {
          compactionCount += 1;
          lastCompaction = {
            observedAt: entryTimestamp ?? lastObservedAt,
            preCompactTokens: currentContextTokens,
            postCompactTokens: inputTokens,
            trigger: 'unknown',
          };
          invalidationSet.add('compaction_drop');
        }

        // Never retain stale occupancy or fabricate 0 when input_tokens is missing or partial 0.
        if (inputTokens === null) {
          currentContextTokens = null;
        } else if (
          inputTokens === 0 &&
          cachedInputTokens === null &&
          cacheWriteTokens === null
        ) {
          currentContextTokens = null;
        } else {
          currentContextTokens = inputTokens;
          hasUsageObservation = true;
        }
        lastCacheReadTokens = cachedInputTokens;
        lastCacheWriteTokens = cacheWriteTokens;
        lastUncachedInputTokens = uncachedInputTokens;
      } else {
        // Newer token_count missing last_token_usage entirely: do not retain stale occupancy.
        currentContextTokens = null;
        lastCacheReadTokens = null;
        lastCacheWriteTokens = null;
        lastUncachedInputTokens = null;
      }

      if (totalUsage) {
        const nextTotal: CumulativeSessionTokens = {
          input: toNonNegativeFiniteOrNull(totalUsage['input_tokens']),
          output: toNonNegativeFiniteOrNull(totalUsage['output_tokens']),
          reasoning: toNonNegativeFiniteOrNull(totalUsage['reasoning_output_tokens']),
          cacheRead: toNonNegativeFiniteOrNull(totalUsage['cached_input_tokens']),
          cacheWrite: toNonNegativeFiniteOrNull(totalUsage['cache_write_input_tokens']),
          total: toNonNegativeFiniteOrNull(totalUsage['total_tokens']),
        };

        if (
          cumulative.total !== null &&
          nextTotal.total !== null &&
          nextTotal.total < cumulative.total
        ) {
          invalidationSet.add('counter_reset');
        }
        cumulative = nextTotal;
        hasUsageObservation = hasUsageObservation || nextTotal.total !== null;
      }
    }
  }

  const state: CodexSessionAccumulator = {
    sessionId,
    model,
    effort,
    modelProvider,
    cwd,
    cliVersion,
    currentContextTokens,
    modelContextWindow,
    lastCacheReadTokens,
    lastCacheWriteTokens,
    lastUncachedInputTokens,
    lastUsageIncludesReasoning,
    cumulative,
    compactionCount,
    lastCompaction,
    invalidationReasons: [...invalidationSet],
    lastObservedAt,
    lastEventTimestampMs,
    processedByteOffset,
    hasUsageObservation,
    seenEventKeys: seenKeys,
  };

  return {
    observation: buildCodexObservation(state, options),
    state,
  };
}

export function readCodexSessionContext(
  filePath: string,
  options: CodexParseOptions = {},
  cursor?: IncrementalJsonlCursor,
  priorState?: CodexSessionAccumulator,
  readOptions?: ReadIncrementalJsonlOptions,
): {
  readonly observation: ContextObservation;
  readonly state: CodexSessionAccumulator;
  readonly cursor: IncrementalJsonlCursor;
  readonly rotated: boolean;
  readonly truncated: boolean;
  readonly rewritten?: boolean;
  readonly tailedFromOffset?: boolean;
  readonly missing: boolean;
} {
  const read = readIncrementalJsonlLines(filePath, cursor, readOptions);
  const reset = read.rotated || read.truncated;
  const startingState = reset ? createCodexSessionAccumulator(options.observedAt ?? 0) : priorState;
  const parsed = parseCodexJsonlLines(read.lines, options, startingState);
  const stateWithOffset: CodexSessionAccumulator = {
    ...parsed.state,
    processedByteOffset: read.cursor.offset,
  };

  if (!reset) {
    return {
      observation: buildCodexObservation(stateWithOffset, options),
      state: stateWithOffset,
      cursor: read.cursor,
      rotated: false,
      truncated: false,
      rewritten: false,
      tailedFromOffset: read.tailedFromOffset ?? false,
      missing: read.missing,
    };
  }

  const extraReason = read.rotated ? 'log_rotated' : 'log_truncated';
  const invalidationReasons = [...new Set([...stateWithOffset.invalidationReasons, extraReason])];
  const nextState: CodexSessionAccumulator = {
    ...stateWithOffset,
    invalidationReasons,
  };
  return {
    observation: buildCodexObservation(nextState, options),
    state: nextState,
    cursor: read.cursor,
    rotated: read.rotated,
    truncated: read.truncated,
    rewritten: read.rewritten ?? false,
    tailedFromOffset: read.tailedFromOffset ?? false,
    missing: read.missing,
  };
}

// ============================================================================
// Antigravity Per-Session Statusline Context Reader
// ============================================================================

export function getDefaultAntigravitySessionsDir(): string {
  const baseDir =
    process.env['USAGE_GUARD_AGY_REFRESH_DIR'] ||
    join(homedir(), '.local/share/usage-guard/antigravity');
  return join(baseDir, 'sessions');
}

/**
 * Converts a sanitized Antigravity per-session context JSON payload into a
 * ContextObservation. Never reads or retains email or transcript_path.
 */
export function parseAntigravitySessionContext(
  raw: unknown,
  fallbackObservedAt = Date.now(),
): ContextObservation | null {
  if (!isRecord(raw)) return null;

  const receivedAt = toTimestampMs(raw['receivedAt']) ?? fallbackObservedAt;
  const sessionIdRef =
    toNonEmptyStringOrNull(raw['sessionIdRef']) ??
    toNonEmptyStringOrNull(raw['sessionHash']);
  const accountFingerprint = toNonEmptyStringOrNull(raw['accountFingerprint']);
  const model = toNonEmptyStringOrNull(raw['model']);

  const cw = isRecord(raw['contextWindow']) ? raw['contextWindow'] : null;
  const usedTokens = cw ? toNonNegativeFiniteOrNull(cw['usedTokens']) : null;
  const totalTokens = cw ? toPositiveFiniteOrNull(cw['totalTokens']) : null;
  const rawUsedFraction = cw ? toNonNegativeFiniteOrNull(cw['usedFraction']) : null;
  const rawRemainingFraction = cw ? toNonNegativeFiniteOrNull(cw['remainingFraction']) : null;

  const usedFraction =
    rawUsedFraction !== null && rawUsedFraction <= 1
      ? rawUsedFraction
      : rawRemainingFraction !== null && rawRemainingFraction <= 1
        ? 1 - rawRemainingFraction
        : null;

  const occupancyRatio =
    usedFraction !== null ? usedFraction : computeRatio(usedTokens, totalTokens);

  const confidence: ObservationConfidence =
    usedTokens !== null || occupancyRatio !== null ? 'measured' : 'unknown';

  return {
    currentContextTokens: usedTokens,
    modelContextWindow: totalTokens,
    occupancyRatio,
    autoCompactThresholdRatio: null,
    // Official statusline does not report cumulative session tokens.
    cumulativeSessionTokens: {
      input: null,
      output: null,
      reasoning: null,
      cacheRead: null,
      cacheWrite: null,
      total: null,
    },
    // Official statusline does not expose compaction count — unknown, never 0!
    compactionCount: null,
    lastCompaction: null,
    // Official statusline does not expose prompt cache hit/read/write counts.
    cache: {
      cacheReadTokens: null,
      cacheWriteTokens: null,
      uncachedInputTokens: null,
      cacheHitRatio: null,
      invalidationReasons: [],
      confidence: 'unknown',
    },
    provenance: {
      source: 'antigravity-statusline',
      observedAt: receivedAt,
      unit: usedTokens !== null ? 'tokens' : 'fraction',
      scope: 'session',
      confidence,
    },
    correlation: buildCorrelationKey('antigravity-gemini', undefined, {
      sessionId: sessionIdRef,
      accountFingerprint,
      model,
    }),
  };
}

export function readAntigravitySessionContext(filePath: string): ContextObservation | null {
  try {
    const content = readFileSync(filePath, 'utf8');
    const parsed: unknown = JSON.parse(content);
    return parseAntigravitySessionContext(parsed);
  } catch {
    return null;
  }
}

export function listAntigravitySessionContexts(
  sessionsDir: string = getDefaultAntigravitySessionsDir(),
): readonly ContextObservation[] {
  let entries: string[];
  try {
    entries = readdirSync(sessionsDir);
  } catch {
    return [];
  }

  const results: ContextObservation[] = [];
  for (const name of entries) {
    if (!name.endsWith('.json') || name.startsWith('.')) continue;
    const obs = readAntigravitySessionContext(join(sessionsDir, name));
    if (obs !== null) {
      results.push(obs);
    }
  }
  return results;
}

// ============================================================================
// Targeted Single-Session Runtime Metadata Lookup (Zero-Inference)
// ============================================================================

export interface SessionMetadataLookupParams {
  readonly harness: string;
  readonly worktreePath: string | null;
  readonly sessionId: string;
  readonly claudeProjectsDir?: string;
  readonly codexSessionsDir?: string;
  readonly antigravitySessionsDir?: string;
}

export interface SessionMetadataLookupResult {
  readonly found: boolean;
  readonly model: string | null;
  readonly effort: string | null;
  readonly providerHint: string | null;
  readonly accountFingerprint: string | null;
  readonly source: 'runtime_telemetry' | 'none';
}

const EMPTY_SESSION_METADATA: SessionMetadataLookupResult = {
  found: false,
  model: null,
  effort: null,
  providerHint: null,
  accountFingerprint: null,
  source: 'none',
};

const MAX_CODEX_SCAN_DEPTH = 4;
const MAX_CODEX_SCAN_FILES = 200;
const MAX_CODEX_HEAD_BYTES = 16 * 1024;

function isSafeLookupSessionId(sessionId: string): boolean {
  const trimmed = sessionId.trim();
  return (
    trimmed.length > 0 &&
    !trimmed.includes('/') &&
    !trimmed.includes('\\') &&
    !trimmed.includes('..') &&
    !trimmed.includes('\0')
  );
}

function encodeClaudeProjectDir(workspacePath: string): string {
  return workspacePath.replace(/[^a-zA-Z0-9]/g, '-');
}

function sha256Prefix16(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

function readCodexSessionMetaHead(filePath: string): {
  readonly sessionId: string | null;
  readonly modelProvider: string | null;
} {
  let fd: number | null = null;
  try {
    fd = openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(MAX_CODEX_HEAD_BYTES);
    const bytesRead = readSync(fd, buf, 0, MAX_CODEX_HEAD_BYTES, 0);
    if (bytesRead <= 0) return { sessionId: null, modelProvider: null };
    const text = buf.subarray(0, bytesRead).toString('utf8');
    const lines = text.split('\n');
    for (const line of lines.slice(0, 5)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!isRecord(parsed)) continue;
      if (parsed['type'] !== 'session_meta') continue;
      const payload = isRecord(parsed['payload']) ? parsed['payload'] : null;
      if (!payload) continue;
      return {
        sessionId: toNonEmptyStringOrNull(payload['id']),
        modelProvider: toNonEmptyStringOrNull(payload['model_provider']),
      };
    }
  } catch {
    // Ignore unreadable head
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors
      }
    }
  }
  return { sessionId: null, modelProvider: null };
}

function findNewestMatchingCodexSessionFile(
  codexRoot: string,
  targetSessionId: string,
): { readonly path: string; readonly headModelProvider: string | null } | null {
  if (!existsSync(codexRoot)) return null;

  let inspectedFiles = 0;
  let bestPath: string | null = null;
  let bestMtimeMs = -Infinity;
  let bestHeadModelProvider: string | null = null;

  const visitDir = (dirPath: string, depth: number): void => {
    if (depth > MAX_CODEX_SCAN_DEPTH || inspectedFiles >= MAX_CODEX_SCAN_FILES) return;
    let names: string[];
    try {
      names = readdirSync(dirPath).sort().reverse();
    } catch {
      return;
    }

    const subdirs: string[] = [];
    for (const name of names) {
      if (inspectedFiles >= MAX_CODEX_SCAN_FILES) break;
      if (name.startsWith('.')) continue;
      const fullPath = join(dirPath, name);
      let stat: ReturnType<typeof statSync>;
      try {
        stat = statSync(fullPath);
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        if (depth < MAX_CODEX_SCAN_DEPTH) subdirs.push(fullPath);
        continue;
      }
      if (!stat.isFile() || !name.endsWith('.jsonl')) continue;
      inspectedFiles += 1;

      const nameMatches = name.includes(targetSessionId);
      const head = readCodexSessionMetaHead(fullPath);
      const metaIdMatches = head.sessionId === targetSessionId;
      if (!metaIdMatches && !(nameMatches && head.sessionId === null)) {
        continue;
      }

      if (bestPath === null || stat.mtimeMs > bestMtimeMs) {
        bestPath = fullPath;
        bestMtimeMs = stat.mtimeMs;
        bestHeadModelProvider = head.modelProvider;
      }
    }

    for (const sub of subdirs) {
      if (inspectedFiles >= MAX_CODEX_SCAN_FILES) break;
      visitDir(sub, depth + 1);
    }
  };

  visitDir(codexRoot, 0);
  return bestPath !== null ? { path: bestPath, headModelProvider: bestHeadModelProvider } : null;
}

/**
 * Bounded, zero-inference metadata lookup for a single sessionId from sanctioned harness
 * telemetry files. Never scans unrelated workspaces, never fabricates missing fields, never throws.
 */
export function readSessionMetadataForSessionId(
  params: SessionMetadataLookupParams,
): SessionMetadataLookupResult {
  const sessionId = typeof params.sessionId === 'string' ? params.sessionId.trim() : '';
  const harness = typeof params.harness === 'string' ? params.harness.trim().toLowerCase() : '';
  if (!harness || !isSafeLookupSessionId(sessionId)) {
    return EMPTY_SESSION_METADATA;
  }

  try {
    if (harness === 'claude') {
      const worktreePath =
        typeof params.worktreePath === 'string' ? params.worktreePath.trim() : '';
      if (!worktreePath) return EMPTY_SESSION_METADATA;
      const claudeRoot = params.claudeProjectsDir ?? join(homedir(), '.claude', 'projects');
      const filePath = join(claudeRoot, encodeClaudeProjectDir(worktreePath), `${sessionId}.jsonl`);
      if (!existsSync(filePath)) return EMPTY_SESSION_METADATA;
      const res = readClaudeSessionContext(filePath, { provider: 'unknown' });
      const model = res.state.model;
      const effort = res.state.effort;
      const providerHint = res.state.routeProvider;
      const hasAny = model !== null || effort !== null || providerHint !== null;
      return {
        found: true,
        model,
        effort,
        providerHint,
        accountFingerprint: null,
        source: hasAny ? 'runtime_telemetry' : 'none',
      };
    }

    if (harness === 'codex') {
      const codexRoot = params.codexSessionsDir ?? join(homedir(), '.codex', 'sessions');
      const matched = findNewestMatchingCodexSessionFile(codexRoot, sessionId);
      if (!matched) return EMPTY_SESSION_METADATA;
      const res = readCodexSessionContext(matched.path, {});
      const model = res.state.model;
      const effort = res.state.effort;
      const providerHint = res.state.modelProvider ?? matched.headModelProvider;
      const hasAny = model !== null || effort !== null || providerHint !== null;
      return {
        found: true,
        model,
        effort,
        providerHint,
        accountFingerprint: null,
        source: hasAny ? 'runtime_telemetry' : 'none',
      };
    }

    if (harness === 'antigravity') {
      const agyRoot = params.antigravitySessionsDir ?? getDefaultAntigravitySessionsDir();
      const filePath = join(agyRoot, `${sha256Prefix16(sessionId)}.json`);
      if (!existsSync(filePath)) return EMPTY_SESSION_METADATA;
      const content = readFileSync(filePath, 'utf8');
      const parsed: unknown = JSON.parse(content);
      if (!isRecord(parsed)) return EMPTY_SESSION_METADATA;
      const model = toNonEmptyStringOrNull(parsed['model']);
      const effort = toNonEmptyStringOrNull(parsed['effort']);
      const providerHint = toNonEmptyStringOrNull(parsed['provider']);
      const accountFingerprint = toNonEmptyStringOrNull(parsed['accountFingerprint']);
      const hasAny =
        model !== null ||
        effort !== null ||
        providerHint !== null ||
        accountFingerprint !== null;
      return {
        found: true,
        model,
        effort,
        providerHint,
        accountFingerprint,
        source: hasAny ? 'runtime_telemetry' : 'none',
      };
    }
  } catch {
    return EMPTY_SESSION_METADATA;
  }

  return EMPTY_SESSION_METADATA;
}

// ============================================================================
// Single-Shot Bootstrap Verification Telemetry Snapshot & Lookup
// ============================================================================

export interface SnapshotHarnessTelemetryFilesParams {
  readonly harness: string;
  readonly worktreePath: string | null;
  readonly claudeProjectsDir?: string;
  readonly codexSessionsDir?: string;
  readonly antigravityOrcaSessionsDir?: string;
}

export interface BootstrappedSessionMetadataParams {
  readonly harness: string;
  readonly worktreePath: string | null;
  readonly sessionId: string;
  readonly nonce: string;
  readonly preExistingFiles: ReadonlySet<string>;
  readonly startedAtMs: number;
  readonly claudeProjectsDir?: string;
  readonly codexSessionsDir?: string;
  readonly antigravitySessionsDir?: string;
  readonly antigravityOrcaSessionsDir?: string;
}

export interface BootstrappedSessionMetadataResult {
  readonly found: boolean;
  readonly providerSessionId: string | null;
  readonly model: string | null;
  readonly effort: string | null;
  readonly providerHint: string | null;
  readonly accountFingerprint: string | null;
  readonly hasToolUse: boolean;
  readonly source: 'runtime_telemetry' | 'none';
}

const EMPTY_BOOTSTRAPPED_METADATA: BootstrappedSessionMetadataResult = {
  found: false,
  providerSessionId: null,
  model: null,
  effort: null,
  providerHint: null,
  accountFingerprint: null,
  hasToolUse: false,
  source: 'none',
};

const BOOTSTRAP_MTIME_SKEW_MS = 2_000;
const ANTIGRAVITY_BOOTSTRAP_MTIME_SKEW_MS = 10_000;
const MAX_ANTIGRAVITY_SESSION_DIRS = 200;
const MAX_ANTIGRAVITY_BRAIN_DIRS_PER_SESSION = 50;
const CLAUDE_TOOL_USE_TYPES: ReadonlySet<string> = new Set([
  'tool_use',
  'server_tool_use',
  'mcp_tool_use',
]);
const CODEX_TOOL_CALL_TYPES: ReadonlySet<string> = new Set([
  'custom_tool_call',
  'function_call',
  'local_shell_call',
]);
const ANTIGRAVITY_TOOL_TYPES: ReadonlySet<string> = new Set([
  'TOOL_CALL',
  'TOOL_EXECUTION',
  'COMMAND_EXECUTION',
  'tool_use',
  'function_call',
  'custom_tool_call',
]);
const ANTIGRAVITY_EFFORT_SUFFIXES: readonly string[] = [
  'persistent',
  'minimal',
  'medium',
  'xhigh',
  'ultra',
  'high',
  'none',
  'low',
  'max',
];

export function getDefaultAntigravityOrcaSessionsDir(): string {
  return join(homedir(), 'Library', 'Application Support', 'orca', 'agy-sessions');
}

/**
 * Splits an explicit Antigravity model+effort string (e.g. "gemini-helium-low",
 * "gemini-4-neon-high") into separate base model and effort values.
 * Never guesses effort when no known trailing effort suffix is present.
 */
export function splitAntigravityModelAndEffort(rawModel: string): {
  readonly model: string | null;
  readonly effort: string | null;
} {
  const trimmed = typeof rawModel === 'string' ? rawModel.trim() : '';
  if (!trimmed) return { model: null, effort: null };
  const lower = trimmed.toLowerCase();
  for (const suffix of ANTIGRAVITY_EFFORT_SUFFIXES) {
    const token = `-${suffix}`;
    if (lower.endsWith(token) && trimmed.length > token.length) {
      return {
        model: trimmed.slice(0, trimmed.length - token.length),
        effort: suffix,
      };
    }
  }
  return { model: trimmed, effort: null };
}

function collectAntigravityTranscriptFiles(
  orcaSessionsDir: string,
): readonly { readonly path: string; readonly convId: string }[] {
  if (!existsSync(orcaSessionsDir)) return [];
  const results: Array<{ path: string; convId: string }> = [];
  let sessionDirs: string[];
  try {
    sessionDirs = readdirSync(orcaSessionsDir).sort().reverse();
  } catch {
    return results;
  }

  let visitedSessionDirs = 0;
  for (const sessionName of sessionDirs) {
    if (visitedSessionDirs >= MAX_ANTIGRAVITY_SESSION_DIRS) break;
    if (sessionName.startsWith('.')) continue;
    const sessionPath = join(orcaSessionsDir, sessionName);
    let sessionStat: ReturnType<typeof lstatSync>;
    try {
      sessionStat = lstatSync(sessionPath);
    } catch {
      continue;
    }
    if (sessionStat.isSymbolicLink() || !sessionStat.isDirectory()) continue;
    visitedSessionDirs += 1;

    const brainDir = join(sessionPath, 'brain');
    let brainNames: string[];
    try {
      brainNames = readdirSync(brainDir).sort().reverse();
    } catch {
      continue;
    }

    let visitedBrainDirs = 0;
    for (const convId of brainNames) {
      if (visitedBrainDirs >= MAX_ANTIGRAVITY_BRAIN_DIRS_PER_SESSION) break;
      if (convId.startsWith('.')) continue;
      const convPath = join(brainDir, convId);
      let convStat: ReturnType<typeof lstatSync>;
      try {
        convStat = lstatSync(convPath);
      } catch {
        continue;
      }
      if (convStat.isSymbolicLink() || !convStat.isDirectory()) continue;
      visitedBrainDirs += 1;

      const transcriptPath = join(convPath, '.system_generated', 'logs', 'transcript.jsonl');
      let fileStat: ReturnType<typeof lstatSync>;
      try {
        fileStat = lstatSync(transcriptPath);
      } catch {
        continue;
      }
      if (fileStat.isSymbolicLink() || !fileStat.isFile()) continue;
      results.push({ path: transcriptPath, convId });
    }
  }
  return results;
}

function extractUserInputText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (typeof block === 'string') {
        parts.push(block);
      } else if (isRecord(block) && typeof block['text'] === 'string') {
        parts.push(block['text']);
      }
    }
    return parts.join('\n');
  }
  return '';
}

function parseAntigravityTranscriptLines(
  lines: readonly string[],
  nonce: string,
): {
  readonly nonceMatched: boolean;
  readonly model: string | null;
  readonly effort: string | null;
  readonly hasToolUse: boolean;
} {
  let nonceMatched = false;
  let model: string | null = null;
  let effort: string | null = null;
  let hasToolUse = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isRecord(entry)) continue;

    const entryType = toNonEmptyStringOrNull(entry['type']);
    if (entryType === 'USER_INPUT' || entryType === 'user') {
      const contentText = extractUserInputText(entry['content']);
      if (contentText.includes(nonce)) {
        nonceMatched = true;
      }
    }

    if (entryType && ANTIGRAVITY_TOOL_TYPES.has(entryType)) {
      hasToolUse = true;
    }
    const toolCalls = entry['tool_calls'];
    if (Array.isArray(toolCalls) && toolCalls.length > 0) {
      hasToolUse = true;
    }

    if (entryType === 'PLANNER_RESPONSE') {
      const rawModel = toNonEmptyStringOrNull(entry['model']);
      if (rawModel !== null) {
        const split = splitAntigravityModelAndEffort(rawModel);
        if (split.model !== null) model = split.model;
        if (split.effort !== null) effort = split.effort;
      }
    }
  }

  return { nonceMatched, model, effort, hasToolUse };
}

function normalizeCwdForMatch(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  try {
    return realpathSync(resolve(trimmed));
  } catch {
    return resolve(trimmed);
  }
}

function getCandidateClaudeProjectDirs(claudeRoot: string, worktreePath: string): readonly string[] {
  const dirs = new Set<string>();
  const trimmed = worktreePath.trim();
  if (!trimmed) return [];
  dirs.add(join(claudeRoot, encodeClaudeProjectDir(trimmed)));
  const normalized = normalizeCwdForMatch(trimmed);
  if (normalized && normalized !== trimmed) {
    dirs.add(join(claudeRoot, encodeClaudeProjectDir(normalized)));
  }
  return [...dirs];
}

function readAllBoundedJsonlLines(filePath: string): readonly string[] {
  const res = readIncrementalJsonlLines(filePath, undefined, {
    maxBytesPerRead: DEFAULT_MAX_BYTES_PER_READ,
    maxInitialTailBytes: DEFAULT_MAX_INITIAL_TAIL_BYTES,
    maxLineBytes: DEFAULT_MAX_LINE_BYTES,
  });
  const partial = res.cursor.partialLine.trim();
  return partial ? [...res.lines, partial] : res.lines;
}

function detectClaudeToolUse(lines: readonly string[]): boolean {
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isRecord(entry)) continue;
    const entryType = toNonEmptyStringOrNull(entry['type']);
    if (entryType && CLAUDE_TOOL_USE_TYPES.has(entryType)) return true;
    if (entryType === 'assistant' && isRecord(entry['message'])) {
      const content = entry['message']['content'];
      if (Array.isArray(content)) {
        for (const block of content) {
          if (!isRecord(block)) continue;
          const blockType = toNonEmptyStringOrNull(block['type']);
          if (blockType && CLAUDE_TOOL_USE_TYPES.has(blockType)) return true;
        }
      }
    }
  }
  return false;
}

function detectCodexToolUse(lines: readonly string[]): boolean {
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isRecord(entry)) continue;
    const entryType = toNonEmptyStringOrNull(entry['type']);
    if (entryType && CODEX_TOOL_CALL_TYPES.has(entryType)) return true;
    if (entryType === 'response_item' && isRecord(entry['payload'])) {
      const payloadType = toNonEmptyStringOrNull(entry['payload']['type']);
      if (payloadType && CODEX_TOOL_CALL_TYPES.has(payloadType)) return true;
    }
  }
  return false;
}

/**
 * Captures existing JSONL telemetry file paths for the given harness/worktree BEFORE sending a
 * single-shot verification bootstrap prompt so only newly created files are eligible candidates.
 */
export function snapshotHarnessTelemetryFiles(
  params: SnapshotHarnessTelemetryFilesParams,
): ReadonlySet<string> {
  const harness = typeof params.harness === 'string' ? params.harness.trim().toLowerCase() : '';
  const files = new Set<string>();
  try {
    if (harness === 'claude') {
      const worktreePath =
        typeof params.worktreePath === 'string' ? params.worktreePath.trim() : '';
      if (!worktreePath) return files;
      const claudeRoot = params.claudeProjectsDir ?? join(homedir(), '.claude', 'projects');
      for (const projectDir of getCandidateClaudeProjectDirs(claudeRoot, worktreePath)) {
        if (!existsSync(projectDir)) continue;
        let names: string[];
        try {
          names = readdirSync(projectDir);
        } catch {
          continue;
        }
        for (const name of names) {
          if (name.startsWith('.') || !name.endsWith('.jsonl')) continue;
          files.add(join(projectDir, name));
        }
      }
      return files;
    }

    if (harness === 'codex') {
      const codexRoot = params.codexSessionsDir ?? join(homedir(), '.codex', 'sessions');
      if (!existsSync(codexRoot)) return files;
      let inspectedFiles = 0;
      const visit = (dirPath: string, depth: number): void => {
        if (depth > MAX_CODEX_SCAN_DEPTH || inspectedFiles >= MAX_CODEX_SCAN_FILES) return;
        let names: string[];
        try {
          names = readdirSync(dirPath).sort().reverse();
        } catch {
          return;
        }
        const subdirs: string[] = [];
        for (const name of names) {
          if (inspectedFiles >= MAX_CODEX_SCAN_FILES) break;
          if (name.startsWith('.')) continue;
          const fullPath = join(dirPath, name);
          let st: ReturnType<typeof statSync>;
          try {
            st = statSync(fullPath);
          } catch {
            continue;
          }
          if (st.isDirectory()) {
            if (depth < MAX_CODEX_SCAN_DEPTH) subdirs.push(fullPath);
            continue;
          }
          if (!st.isFile() || !name.endsWith('.jsonl')) continue;
          inspectedFiles += 1;
          files.add(fullPath);
        }
        for (const sub of subdirs) {
          if (inspectedFiles >= MAX_CODEX_SCAN_FILES) break;
          visit(sub, depth + 1);
        }
      };
      visit(codexRoot, 0);
      return files;
    }

    if (harness === 'antigravity') {
      const orcaRoot = params.antigravityOrcaSessionsDir ?? getDefaultAntigravityOrcaSessionsDir();
      for (const item of collectAntigravityTranscriptFiles(orcaRoot)) {
        files.add(item.path);
      }
      return files;
    }
  } catch {
    return files;
  }
  return files;
}

/**
 * Deterministically correlates the newly created runtime telemetry file produced by a single-shot
 * verification bootstrap turn using:
 *   1. NOT present in `preExistingFiles`
 *   2. `mtimeMs >= startedAtMs - 2000`
 *   3. Exact correlation `nonce` match inside the JSONL lines
 *   4. Normalized `cwd === worktreePath` match
 * Also scans for any tool invocation (`tool_use` / `custom_tool_call` / `function_call`) so
 * callers can fail closed on unexpected activity. Never trusts model self-reports or fabricates fields.
 */
export function findBootstrappedSessionMetadata(
  params: BootstrappedSessionMetadataParams,
): BootstrappedSessionMetadataResult {
  const harness = typeof params.harness === 'string' ? params.harness.trim().toLowerCase() : '';
  const nonce = typeof params.nonce === 'string' ? params.nonce.trim() : '';
  if (!harness) return EMPTY_BOOTSTRAPPED_METADATA;

  if (harness === 'antigravity') {
    if (nonce && !/[\u0000-\u001f\u007f]/.test(nonce)) {
      try {
        const orcaRoot = params.antigravityOrcaSessionsDir ?? getDefaultAntigravityOrcaSessionsDir();
        const minAgyMtimeMs = params.startedAtMs > 0
          ? params.startedAtMs - ANTIGRAVITY_BOOTSTRAP_MTIME_SKEW_MS
          : -Infinity;
        let bestMtimeMs = -Infinity;
        let bestResult: BootstrappedSessionMetadataResult | null = null;

        for (const candidate of collectAntigravityTranscriptFiles(orcaRoot)) {
          if (params.preExistingFiles.has(candidate.path)) continue;
          let st: ReturnType<typeof lstatSync>;
          try {
            st = lstatSync(candidate.path);
          } catch {
            continue;
          }
          if (st.isSymbolicLink() || !st.isFile() || st.mtimeMs < minAgyMtimeMs) continue;

          const lines = readAllBoundedJsonlLines(candidate.path);
          const parsed = parseAntigravityTranscriptLines(lines, nonce);
          if (!parsed.nonceMatched) continue;

          const hasAny = parsed.model !== null || parsed.effort !== null || parsed.hasToolUse;
          if (st.mtimeMs > bestMtimeMs) {
            bestMtimeMs = st.mtimeMs;
            bestResult = {
              found: true,
              providerSessionId: candidate.convId || params.sessionId,
              model: parsed.model,
              effort: parsed.effort,
              providerHint: 'antigravity',
              accountFingerprint: null,
              hasToolUse: parsed.hasToolUse,
              source: hasAny ? 'runtime_telemetry' : 'none',
            };
          }
        }
        if (bestResult !== null) return bestResult;
      } catch {
        // Fall through to statusline JSON lookup below.
      }
    }

    const res = readSessionMetadataForSessionId({
      harness,
      worktreePath: params.worktreePath,
      sessionId: params.sessionId,
      ...(params.antigravitySessionsDir
        ? { antigravitySessionsDir: params.antigravitySessionsDir }
        : {}),
    });
    return {
      found: res.found,
      providerSessionId: res.found ? params.sessionId : null,
      model: res.model,
      effort: res.effort,
      providerHint: res.providerHint,
      accountFingerprint: res.accountFingerprint,
      hasToolUse: false,
      source: res.source,
    };
  }

  if (!nonce || /[\u0000-\u001f\u007f]/.test(nonce)) {
    return EMPTY_BOOTSTRAPPED_METADATA;
  }
  const worktreePath =
    typeof params.worktreePath === 'string' ? params.worktreePath.trim() : '';
  if (!worktreePath) return EMPTY_BOOTSTRAPPED_METADATA;
  const realWorktreePath = normalizeCwdForMatch(worktreePath);
  if (!realWorktreePath) return EMPTY_BOOTSTRAPPED_METADATA;
  const minMtimeMs = params.startedAtMs - BOOTSTRAP_MTIME_SKEW_MS;

  try {
    if (harness === 'claude') {
      const claudeRoot = params.claudeProjectsDir ?? join(homedir(), '.claude', 'projects');
      let bestMtimeMs = -Infinity;
      let bestResult: BootstrappedSessionMetadataResult | null = null;
      const seenPaths = new Set<string>();

      for (const projectDir of getCandidateClaudeProjectDirs(claudeRoot, worktreePath)) {
        if (!existsSync(projectDir)) continue;
        let names: string[];
        try {
          names = readdirSync(projectDir);
        } catch {
          continue;
        }
        for (const name of names) {
          if (name.startsWith('.') || !name.endsWith('.jsonl')) continue;
          const filePath = join(projectDir, name);
          if (seenPaths.has(filePath)) continue;
          seenPaths.add(filePath);
          if (params.preExistingFiles.has(filePath)) continue;
          let st: ReturnType<typeof statSync>;
          try {
            st = statSync(filePath);
          } catch {
            continue;
          }
          if (!st.isFile() || st.mtimeMs < minMtimeMs) continue;

          const lines = readAllBoundedJsonlLines(filePath);
          if (!lines.some((line) => line.includes(nonce))) continue;
          const parsed = parseClaudeJsonlLines(lines, { provider: 'unknown' });
          const fileCwd = parsed.state.cwd ? normalizeCwdForMatch(parsed.state.cwd) : '';
          if (!fileCwd || fileCwd !== realWorktreePath) continue;

          const hasToolUse = detectClaudeToolUse(lines);
          const model = parsed.state.model;
          const effort = parsed.state.effort;
          const providerHint = parsed.state.routeProvider;
          const hasAny =
            model !== null || effort !== null || providerHint !== null || hasToolUse;

          if (st.mtimeMs > bestMtimeMs) {
            bestMtimeMs = st.mtimeMs;
            bestResult = {
              found: true,
              providerSessionId: parsed.state.sessionId,
              model,
              effort,
              providerHint,
              accountFingerprint: null,
              hasToolUse,
              source: hasAny ? 'runtime_telemetry' : 'none',
            };
          }
        }
      }
      return bestResult ?? EMPTY_BOOTSTRAPPED_METADATA;
    }

    if (harness === 'codex') {
      const codexRoot = params.codexSessionsDir ?? join(homedir(), '.codex', 'sessions');
      if (!existsSync(codexRoot)) return EMPTY_BOOTSTRAPPED_METADATA;
      let inspectedFiles = 0;
      let bestMtimeMs = -Infinity;
      let bestResult: BootstrappedSessionMetadataResult | null = null;

      const visit = (dirPath: string, depth: number): void => {
        if (depth > MAX_CODEX_SCAN_DEPTH || inspectedFiles >= MAX_CODEX_SCAN_FILES) return;
        let names: string[];
        try {
          names = readdirSync(dirPath).sort().reverse();
        } catch {
          return;
        }
        const subdirs: string[] = [];
        for (const name of names) {
          if (inspectedFiles >= MAX_CODEX_SCAN_FILES) break;
          if (name.startsWith('.')) continue;
          const fullPath = join(dirPath, name);
          let st: ReturnType<typeof statSync>;
          try {
            st = statSync(fullPath);
          } catch {
            continue;
          }
          if (st.isDirectory()) {
            if (depth < MAX_CODEX_SCAN_DEPTH) subdirs.push(fullPath);
            continue;
          }
          if (!st.isFile() || !name.endsWith('.jsonl')) continue;
          inspectedFiles += 1;
          if (params.preExistingFiles.has(fullPath)) continue;
          if (st.mtimeMs < minMtimeMs) continue;

          const lines = readAllBoundedJsonlLines(fullPath);
          if (!lines.some((line) => line.includes(nonce))) continue;
          const parsed = parseCodexJsonlLines(lines, {});
          const fileCwd = parsed.state.cwd ? normalizeCwdForMatch(parsed.state.cwd) : '';
          if (!fileCwd || fileCwd !== realWorktreePath) continue;

          const hasToolUse = detectCodexToolUse(lines);
          const model = parsed.state.model;
          const effort = parsed.state.effort;
          const providerHint = parsed.state.modelProvider;
          const hasAny =
            model !== null || effort !== null || providerHint !== null || hasToolUse;

          if (st.mtimeMs > bestMtimeMs) {
            bestMtimeMs = st.mtimeMs;
            bestResult = {
              found: true,
              providerSessionId: parsed.state.sessionId,
              model,
              effort,
              providerHint,
              accountFingerprint: null,
              hasToolUse,
              source: hasAny ? 'runtime_telemetry' : 'none',
            };
          }
        }
        for (const sub of subdirs) {
          if (inspectedFiles >= MAX_CODEX_SCAN_FILES) break;
          visit(sub, depth + 1);
        }
      };

      visit(codexRoot, 0);
      return bestResult ?? EMPTY_BOOTSTRAPPED_METADATA;
    }
  } catch {
    return EMPTY_BOOTSTRAPPED_METADATA;
  }

  return EMPTY_BOOTSTRAPPED_METADATA;
}

// ============================================================================
// Incremental Orca Antigravity Native Transcript Reader (Passive Observation)
// ============================================================================

export interface AntigravityTranscriptParseOptions {
  readonly orcaSessionId: string;
  readonly scratchKey?: string | null;
  readonly worktreeId?: string | null;
  readonly projectId?: string | null;
  readonly modelContextWindow?: number | null;
  readonly observedAt?: number;
}

export interface AntigravityTranscriptAccumulator {
  readonly orcaSessionId: string;
  readonly scratchKey: string | null;
  readonly model: string | null;
  readonly effort: string | null;
  readonly currentContextTokens: number | null;
  readonly lastCacheReadTokens: number | null;
  readonly lastUncachedInputTokens: number | null;
  readonly cumulative: CumulativeSessionTokens;
  readonly compactionCount: number;
  readonly lastCompaction: CompactionEvent | null;
  readonly lastObservedAt: number;
  readonly hasUsageObservation: boolean;
  readonly seenStepKeys: readonly string[];
  readonly mdReadCalls: number;
}

export function computeAntigravityOrcaSessionHash(orcaSessionId: string): string | null {
  const trimmed = typeof orcaSessionId === 'string' ? orcaSessionId.trim() : '';
  if (!trimmed || !isSafeLookupSessionId(trimmed)) return null;
  return createHash('sha256').update(trimmed).digest('hex').slice(0, 32);
}

/**
 * Deterministic O(1) lookup for an Orca Native Chat Antigravity session's newest
 * `transcript.jsonl` file (`agy-sessions/<sha256(orcaSessionId).slice(0,32)>/brain/<convId>/.system_generated/logs/transcript.jsonl`).
 * Rejects symlinks and path escapes. Never scans unrelated sessions.
 */
export function findNewestAntigravityTranscriptForOrcaSession(
  orcaSessionId: string,
  orcaSessionsDir: string = getDefaultAntigravityOrcaSessionsDir(),
): { readonly path: string; readonly convId: string; readonly scratchKey: string; readonly mtimeMs: number } | null {
  const hash32 = computeAntigravityOrcaSessionHash(orcaSessionId);
  if (!hash32 || !existsSync(orcaSessionsDir)) return null;
  let rootReal: string;
  try {
    rootReal = realpathSync(orcaSessionsDir);
  } catch {
    return null;
  }

  const sessionDir = join(orcaSessionsDir, hash32);
  let sessionStat: ReturnType<typeof lstatSync>;
  try {
    sessionStat = lstatSync(sessionDir);
  } catch {
    return null;
  }
  if (sessionStat.isSymbolicLink() || !sessionStat.isDirectory()) return null;

  const brainDir = join(sessionDir, 'brain');
  let brainStat: ReturnType<typeof lstatSync>;
  try {
    brainStat = lstatSync(brainDir);
  } catch {
    return null;
  }
  if (brainStat.isSymbolicLink() || !brainStat.isDirectory()) return null;

  let convNames: string[];
  try {
    convNames = readdirSync(brainDir);
  } catch {
    return null;
  }

  let best: { path: string; convId: string; scratchKey: string; mtimeMs: number } | null = null;
  let visited = 0;
  for (const convId of convNames) {
    if (visited >= MAX_ANTIGRAVITY_BRAIN_DIRS_PER_SESSION) break;
    if (!convId || convId.startsWith('.')) continue;
    const convPath = join(brainDir, convId);
    let convStat: ReturnType<typeof lstatSync>;
    try {
      convStat = lstatSync(convPath);
    } catch {
      continue;
    }
    if (convStat.isSymbolicLink() || !convStat.isDirectory()) continue;
    visited += 1;

    const transcriptPath = join(convPath, '.system_generated', 'logs', 'transcript.jsonl');
    let fileStat: ReturnType<typeof lstatSync>;
    try {
      fileStat = lstatSync(transcriptPath);
    } catch {
      continue;
    }
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) continue;
    try {
      const fileReal = realpathSync(transcriptPath);
      if (!fileReal.startsWith(`${rootReal}/`) && fileReal !== rootReal) continue;
    } catch {
      continue;
    }
    if (best === null || fileStat.mtimeMs > best.mtimeMs) {
      best = { path: transcriptPath, convId, scratchKey: hash32, mtimeMs: fileStat.mtimeMs };
    }
  }
  return best;
}

export function createAntigravityTranscriptAccumulator(
  orcaSessionId: string,
  scratchKey: string | null = null,
  observedAt = 0,
): AntigravityTranscriptAccumulator {
  return {
    orcaSessionId,
    scratchKey,
    model: null,
    effort: null,
    currentContextTokens: null,
    lastCacheReadTokens: null,
    lastUncachedInputTokens: null,
    cumulative: {
      input: null,
      output: null,
      reasoning: null,
      cacheRead: null,
      cacheWrite: null,
      total: null,
    },
    compactionCount: 0,
    lastCompaction: null,
    lastObservedAt: observedAt,
    hasUsageObservation: false,
    seenStepKeys: [],
    mdReadCalls: 0,
  };
}

function isAntigravityMdReadToolCall(call: unknown): boolean {
  if (!isRecord(call)) return false;
  const name = toNonEmptyStringOrNull(call['name'])?.toLowerCase();
  if (name !== 'read_file' && name !== 'read') return false;
  const args = isRecord(call['args']) ? call['args'] : isRecord(call['arguments']) ? call['arguments'] : null;
  if (!args) return false;
  const rawPath =
    typeof args['Path'] === 'string'
      ? args['Path']
      : typeof args['path'] === 'string'
        ? args['path']
        : typeof args['file_path'] === 'string'
          ? args['file_path']
          : '';
  return rawPath.trim().toLowerCase().endsWith('.md');
}

function buildAntigravityTranscriptObservation(
  acc: AntigravityTranscriptAccumulator,
  options: AntigravityTranscriptParseOptions,
): ContextObservation {
  const modelContextWindow = toPositiveFiniteOrNull(options.modelContextWindow ?? null);
  const cacheHitRatio = computeCacheHitRatio(
    acc.lastCacheReadTokens,
    acc.currentContextTokens,
  );
  const hasCacheTokens = acc.lastCacheReadTokens !== null;
  const observedAt =
    options.observedAt ?? (acc.lastObservedAt > 0 ? acc.lastObservedAt : Date.now());

  return {
    currentContextTokens: acc.currentContextTokens,
    modelContextWindow,
    occupancyRatio: computeRatio(acc.currentContextTokens, modelContextWindow),
    autoCompactThresholdRatio: null,
    cumulativeSessionTokens: acc.cumulative,
    compactionCount: acc.compactionCount,
    lastCompaction: acc.lastCompaction,
    cache: {
      cacheReadTokens: acc.lastCacheReadTokens,
      cacheWriteTokens: null,
      uncachedInputTokens: acc.lastUncachedInputTokens,
      cacheHitRatio,
      invalidationReasons: [],
      confidence: hasCacheTokens ? 'measured' : 'unknown',
    },
    provenance: {
      source: 'antigravity-orca-transcript',
      observedAt,
      unit: 'tokens',
      scope: 'session',
      confidence: acc.hasUsageObservation ? 'measured' : 'unknown',
    },
    correlation: buildCorrelationKey(
      'antigravity',
      {
        worktreeId: options.worktreeId ?? null,
        projectId: options.projectId ?? null,
      },
      {
        sessionId: acc.orcaSessionId,
        model: acc.model,
        effort: acc.effort,
      },
    ),
    docReads: {
      mdReadCalls: acc.mdReadCalls,
      mdReadChars: 0,
      mdReadApproxTokens: 0,
    },
    observedScratchKey: acc.scratchKey ?? options.scratchKey ?? null,
  };
}

/**
 * Incrementally parses Orca Antigravity `transcript.jsonl` lines without retaining
 * prompts, thinking, content, file paths, or tool arguments.
 */
export function parseAntigravityTranscriptContextLines(
  lines: readonly string[],
  options: AntigravityTranscriptParseOptions,
  priorState?: AntigravityTranscriptAccumulator,
): {
  readonly observation: ContextObservation;
  readonly state: AntigravityTranscriptAccumulator;
} {
  const base =
    priorState ??
    createAntigravityTranscriptAccumulator(
      options.orcaSessionId,
      options.scratchKey ?? computeAntigravityOrcaSessionHash(options.orcaSessionId),
      options.observedAt ?? 0,
    );

  let model = base.model;
  let effort = base.effort;
  let currentContextTokens = base.currentContextTokens;
  let lastCacheReadTokens = base.lastCacheReadTokens;
  let lastUncachedInputTokens = base.lastUncachedInputTokens;
  let cumulativeInput = base.cumulative.input;
  let cumulativeOutput = base.cumulative.output;
  let cumulativeCacheRead = base.cumulative.cacheRead;
  let cumulativeTotal = base.cumulative.total;
  let compactionCount = base.compactionCount;
  let lastCompaction = base.lastCompaction;
  let lastObservedAt = base.lastObservedAt;
  let hasUsageObservation = base.hasUsageObservation;
  let mdReadCalls = base.mdReadCalls;
  const seenKeys = [...base.seenStepKeys];
  const seenSet = new Set<string>(seenKeys);

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isRecord(entry)) continue;

    const ts = toTimestampMs(entry['created_at'] ?? entry['timestamp']);
    if (ts !== null && ts > lastObservedAt) {
      lastObservedAt = ts;
    }

    const entryType = toNonEmptyStringOrNull(entry['type']);
    const stepIndex = toNonNegativeFiniteOrNull(entry['step_index']);

    if (entryType === 'CHECKPOINT') {
      const ckKey =
        stepIndex !== null ? `ckpt:${stepIndex}` : ts !== null ? `ckpt:ts:${ts}` : null;
      if (ckKey && seenSet.has(ckKey)) continue;
      if (ckKey) {
        seenSet.add(ckKey);
        appendBoundedKey(seenKeys, ckKey);
      }
      compactionCount += 1;
      lastCompaction = {
        observedAt: ts ?? lastObservedAt,
        preCompactTokens: currentContextTokens,
        postCompactTokens: null,
        trigger: 'auto',
      };
      continue;
    }

    if (entryType !== 'PLANNER_RESPONSE') continue;

    const status = toNonEmptyStringOrNull(entry['status']);
    if (status && status.toUpperCase() !== 'DONE') continue;

    const stepKey =
      stepIndex !== null ? `plan:${stepIndex}` : ts !== null ? `plan:ts:${ts}` : null;
    if (stepKey && seenSet.has(stepKey)) continue;
    if (stepKey) {
      seenSet.add(stepKey);
      appendBoundedKey(seenKeys, stepKey);
    }

    const rawModel = toNonEmptyStringOrNull(entry['model']);
    if (rawModel !== null) {
      const split = splitAntigravityModelAndEffort(rawModel);
      if (split.model !== null) model = split.model;
      if (split.effort !== null) effort = split.effort;
    }

    const inputTokens = toNonNegativeFiniteOrNull(entry['input_tokens']);
    const cacheReadTokens = toNonNegativeFiniteOrNull(entry['cache_read_tokens']);
    const outputTokens = toNonNegativeFiniteOrNull(entry['output_tokens']);

    const turnCtx = sumNullable([inputTokens, cacheReadTokens]);
    if (turnCtx !== null) {
      currentContextTokens = turnCtx;
      lastUncachedInputTokens = inputTokens;
      lastCacheReadTokens = cacheReadTokens;
      hasUsageObservation = true;
    }

    const turnTotal = sumNullable([inputTokens, cacheReadTokens, outputTokens]);
    if (inputTokens !== null) cumulativeInput = addNullable(cumulativeInput, inputTokens);
    if (outputTokens !== null) cumulativeOutput = addNullable(cumulativeOutput, outputTokens);
    if (cacheReadTokens !== null) {
      cumulativeCacheRead = addNullable(cumulativeCacheRead, cacheReadTokens);
    }
    if (turnTotal !== null) {
      cumulativeTotal = addNullable(cumulativeTotal, turnTotal);
      hasUsageObservation = true;
    }

    const toolCalls = entry['tool_calls'];
    if (Array.isArray(toolCalls)) {
      for (const tc of toolCalls) {
        if (isAntigravityMdReadToolCall(tc)) {
          mdReadCalls += 1;
        }
      }
    }
  }

  const nextState: AntigravityTranscriptAccumulator = {
    orcaSessionId: base.orcaSessionId,
    scratchKey: base.scratchKey,
    model,
    effort,
    currentContextTokens,
    lastCacheReadTokens,
    lastUncachedInputTokens,
    cumulative: {
      input: cumulativeInput,
      output: cumulativeOutput,
      reasoning: null,
      cacheRead: cumulativeCacheRead,
      cacheWrite: null,
      total: cumulativeTotal,
    },
    compactionCount,
    lastCompaction,
    lastObservedAt,
    hasUsageObservation,
    seenStepKeys: seenKeys,
    mdReadCalls,
  };

  return {
    observation: buildAntigravityTranscriptObservation(nextState, options),
    state: nextState,
  };
}

export function readAntigravityOrcaSessionContext(
  filePath: string,
  options: AntigravityTranscriptParseOptions,
  priorCursor?: IncrementalJsonlCursor,
  priorState?: AntigravityTranscriptAccumulator,
  readOptions?: ReadIncrementalJsonlOptions,
): {
  readonly observation: ContextObservation;
  readonly cursor: IncrementalJsonlCursor;
  readonly state: AntigravityTranscriptAccumulator;
  readonly rotated: boolean;
  readonly truncated: boolean;
  readonly rewritten: boolean;
  readonly tailedFromOffset: boolean;
  readonly missing: boolean;
} {
  const read = readIncrementalJsonlLines(filePath, priorCursor, readOptions);
  const effectivePrior = read.rotated || read.truncated ? undefined : priorState;
  const parsed = parseAntigravityTranscriptContextLines(read.lines, options, effectivePrior);
  return {
    observation: parsed.observation,
    cursor: read.cursor,
    state: parsed.state,
    rotated: read.rotated,
    truncated: read.truncated,
    rewritten: read.rewritten ?? false,
    tailedFromOffset: read.tailedFromOffset ?? false,
    missing: read.missing,
  };
}
