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

async function saveAtomic(snapshot, targetDir) {
  await mkdir(targetDir, { recursive: true, mode: 0o700 });
  await chmod(targetDir, 0o700);
  const tempPath = join(targetDir, `.incoming-${randomUUID()}`);
  try {
    await writeFile(tempPath, JSON.stringify(snapshot), { mode: 0o600, flag: 'wx' });
    await rename(tempPath, join(targetDir, FILENAME));
  } finally {
    await unlink(tempPath).catch(() => {});
  }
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
try {
  const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  snapshot = sanitizePayload(parsed, receivedAt);
} catch {
  snapshot = { receivedAt, accountFingerprint: null, state: 'invalid', buckets: [] };
}

try {
  const targetDir = process.env.USAGE_GUARD_AGY_REFRESH_DIR || DEFAULT_DIR;
  await saveAtomic(snapshot, targetDir);
} catch {
  if (!child) process.exitCode = 1;
}

const [code, signal] = await childOutcome;
if (signal) {
  process.kill(process.pid, signal);
} else if (child) {
  process.exitCode = code ?? 1;
}
