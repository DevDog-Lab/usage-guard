#!/usr/bin/env node
/**
 * Standalone Antigravity CLI Official Status Line Receiver for Usage Guard.
 *
 * - Zero dependency on DevDog-Lab/ANTIGRAVITY_USAGE_PLUGIN.
 * - Writes sanitized snapshots atomically (0700 dir / 0600 file) to
 *   ~/.local/share/usage-guard/antigravity/quota.json (or USAGE_GUARD_AGY_REFRESH_DIR).
 * - Strips email (keeps only non-reversible SHA-256 prefix) and transcript_path.
 * - Chains any pre-existing statusLine.command passed as argv[2], forwarding stdin
 *   verbatim and preserving stdout, stderr, and exit status so existing plugins
 *   (including ANTIGRAVITY_USAGE_PLUGIN) continue working without conflict.
 */
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmod, mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const DEFAULT_DIR = join(homedir(), '.local/share/usage-guard/antigravity');
const FILENAME = 'quota.json';

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonNegativeFinite(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function parseIsoTimestamp(value) {
  if (typeof value !== 'string' || !/(?:Z|[+-]\d\d:\d\d)$/.test(value)) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function sanitizePayload(input, receivedAt) {
  if (!isRecord(input)) {
    return { receivedAt, accountFingerprint: null, state: 'invalid', buckets: [] };
  }
  const rawEmail = input.email;
  if (input.agent_state === 'authenticating' || rawEmail === null || rawEmail === '') {
    return { receivedAt, accountFingerprint: null, state: 'unauthenticated', buckets: [] };
  }
  const accountFingerprint =
    typeof rawEmail === 'string' && rawEmail.trim()
      ? `agy:${createHash('sha256').update(rawEmail.trim().toLowerCase()).digest('hex').slice(0, 16)}`
      : null;

  if (!isRecord(input.quota)) {
    return { receivedAt, accountFingerprint, state: 'invalid', buckets: [] };
  }
  const entries = Object.entries(input.quota);
  if (entries.length === 0) {
    return { receivedAt, accountFingerprint, state: 'empty', buckets: [] };
  }

  const buckets = entries.map(([id, rawBucket]) => {
    if (!isRecord(rawBucket)) {
      return {
        id,
        remainingFraction: null,
        remainingAmountUnknownUnit: false,
        resetAt: null,
        disabled: false,
        invalid: true,
      };
    }
    const rawFraction = rawBucket.remaining_fraction;
    const rawAmount = rawBucket.remaining_amount;
    const validFraction = isNonNegativeFinite(rawFraction) && rawFraction <= 1 ? rawFraction : null;
    const validAmount = isNonNegativeFinite(rawAmount) ? rawAmount : null;
    const invalid =
      (rawFraction != null && validFraction === null) ||
      (rawAmount != null && validAmount === null);

    const absoluteReset = parseIsoTimestamp(rawBucket.reset_time);
    const rawResetIn = rawBucket.reset_in_seconds;
    const relativeReset =
      isNonNegativeFinite(rawResetIn) && rawResetIn > 0
        ? receivedAt + rawResetIn * 1000
        : null;
    const resetAt =
      absoluteReset !== null
        ? absoluteReset
        : relativeReset !== null && relativeReset <= 8.64e15
          ? relativeReset
          : null;

    return {
      id,
      remainingFraction: validFraction,
      remainingAmountUnknownUnit: validFraction === null && validAmount !== null,
      resetAt,
      disabled: rawBucket.disabled === true,
      invalid,
    };
  });

  return { receivedAt, accountFingerprint, state: 'ok', buckets };
}

async function saveAtomic(snapshot, targetDir, filename = FILENAME) {
  await mkdir(targetDir, { recursive: true, mode: 0o700 });
  await chmod(targetDir, 0o700);
  const tempPath = join(targetDir, `.incoming-${randomUUID()}`);
  try {
    await writeFile(tempPath, JSON.stringify(snapshot), { mode: 0o600, flag: 'wx' });
    await rename(tempPath, join(targetDir, filename));
  } finally {
    await unlink(tempPath).catch(() => {});
  }
}

function toFraction(value, isPercentage = false) {
  if (!isNonNegativeFinite(value)) return null;
  if (isPercentage) {
    return value <= 100 ? value / 100 : null;
  }
  return value <= 1 ? value : null;
}

function extractModelId(rawModel) {
  if (typeof rawModel === 'string' && rawModel.trim()) {
    return rawModel.trim();
  }
  if (isRecord(rawModel)) {
    if (typeof rawModel.id === 'string' && rawModel.id.trim()) {
      return rawModel.id.trim();
    }
    if (typeof rawModel.display_name === 'string' && rawModel.display_name.trim()) {
      return rawModel.display_name.trim();
    }
  }
  return null;
}

function sanitizeSessionContextPayload(input, receivedAt, accountFingerprint) {
  if (!isRecord(input)) return null;
  const rawSessionId =
    typeof input.session_id === 'string' && input.session_id.trim()
      ? input.session_id.trim()
      : null;
  const model = extractModelId(input.model);
  const rawCw = isRecord(input.context_window) ? input.context_window : null;

  if (rawSessionId === null && model === null && rawCw === null) {
    return null;
  }

  const usedTokens = rawCw
    ? isNonNegativeFinite(rawCw.used_tokens)
      ? rawCw.used_tokens
      : isNonNegativeFinite(rawCw.current_input_tokens)
        ? rawCw.current_input_tokens
        : null
    : null;
  const totalTokens = rawCw
    ? isNonNegativeFinite(rawCw.total_tokens) && rawCw.total_tokens > 0
      ? rawCw.total_tokens
      : isNonNegativeFinite(rawCw.context_window_size) && rawCw.context_window_size > 0
        ? rawCw.context_window_size
        : null
    : null;
  const remainingFraction = rawCw
    ? toFraction(rawCw.remaining_fraction) ?? toFraction(rawCw.remaining_percentage, true)
    : null;
  const usedFraction = rawCw
    ? toFraction(rawCw.used_fraction) ??
      toFraction(rawCw.used_percentage, true) ??
      (remainingFraction !== null ? 1 - remainingFraction : null)
    : null;

  const sessionKey = rawSessionId ?? `anon:${model ?? 'unknown'}:${accountFingerprint ?? 'unknown'}`;
  const sessionHash = createHash('sha256').update(sessionKey).digest('hex').slice(0, 16);
  // Strip any path separators or control chars from sessionIdRef; never retain email or transcript_path.
  const sessionIdRef = rawSessionId
    ? rawSessionId.replace(/[^A-Za-z0-9._:-]/g, '_').slice(0, 128)
    : null;

  return {
    receivedAt,
    sessionHash,
    sessionIdRef,
    model,
    contextWindow: {
      usedTokens,
      totalTokens,
      remainingFraction,
      usedFraction,
    },
    accountFingerprint: accountFingerprint ?? null,
  };
}

const receivedAt = Date.now();
const chainedCommand = process.argv[2];
const child = chainedCommand
  ? spawn('/bin/sh', ['-c', chainedCommand], { stdio: ['pipe', 'inherit', 'inherit'] })
  : null;
const childOutcome = child ? once(child, 'close').catch(() => [1, null]) : Promise.resolve([0, null]);
child?.stdin?.on('error', () => {});

let chunks = [];
let totalLength = 0;
for await (const chunk of process.stdin) {
  if (child && child.stdin && !child.stdin.destroyed) {
    child.stdin.write(chunk);
  }
  totalLength += chunk.length;
  if (totalLength <= 1024 * 1024) {
    chunks.push(chunk);
  } else {
    chunks = [];
  }
}
child?.stdin?.end();

let snapshot;
let sessionContext = null;
try {
  const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  snapshot = sanitizePayload(parsed, receivedAt);
  sessionContext = sanitizeSessionContextPayload(parsed, receivedAt, snapshot.accountFingerprint);
} catch {
  snapshot = { receivedAt, accountFingerprint: null, state: 'invalid', buckets: [] };
}

const targetDir = process.env.USAGE_GUARD_AGY_REFRESH_DIR || DEFAULT_DIR;
try {
  await saveAtomic(snapshot, targetDir);
} catch {
  if (!child) process.exitCode = 1;
}

if (sessionContext) {
  try {
    await saveAtomic(sessionContext, join(targetDir, 'sessions'), `${sessionContext.sessionHash}.json`);
  } catch {
    // Fail softly so quota.json and chained command are never disrupted.
  }
}

const [code, signal] = await childOutcome;
if (signal) {
  process.kill(process.pid, signal);
} else if (child) {
  process.exitCode = code ?? 1;
}
