import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import {
  normalizeAntigravitySnapshot,
  sanitizeAntigravityStatusLinePayload,
} from '../src/adapters/usage/antigravity.ts';
import { parseOrcaAccountListPayload } from '../src/adapters/usage/orca-cli.ts';

describe('OrcaCliUsageAdapter parser', () => {
  it('parses all supported Orca rate-limit providers and flags muse as estimatedOnly', () => {
    const readAt = 1_800_000_000_000;
    const updatedAt = readAt - 120_000;
    const payload = {
      result: {
        rateLimits: {
          codex: {
            status: 'ok',
            updatedAt,
            session: { usedPercent: 42, windowMinutes: 300, resetsAt: readAt + 3600_000 },
            weekly: { usedPercent: 18, windowMinutes: 10080, resetsAt: readAt + 86400_000 },
            usageMetadata: { readingAccount: { accountId: 'acc_codex_1' } },
          },
          zcode: {
            status: 'ok',
            updatedAt,
            session: { usedPercent: 81, windowMinutes: 300, resetsAt: readAt + 3600_000 },
            monthly: { usedPercent: 25, windowMinutes: 43200, resetsAt: readAt + 86400_000 },
          },
          claude: {
            status: 'unavailable',
            updatedAt: null,
            failureKind: 'missing-credentials',
          },
          muse: {
            status: 'ok',
            updatedAt,
            session: { usedPercent: 12, windowMinutes: 300, resetsAt: null },
          },
        },
      },
    };

    const snapshots = parseOrcaAccountListPayload(payload, readAt);
    assert.equal(snapshots.length, 4);

    const codex = snapshots.find((s) => s.provider === 'codex')!;
    assert.equal(codex.status, 'ok');
    assert.equal(codex.readAt, readAt);
    assert.equal(codex.sourceUpdatedAt, updatedAt);
    assert.equal(codex.accountFingerprint, 'acc_codex_1');
    assert.equal(codex.windows.length, 2);
    assert.equal(codex.windows[0]?.quotaKey, 'codex:acc_codex_1:session');

    const zai = snapshots.find((s) => s.provider === 'zai-glm')!;
    assert.equal(zai.windows[0]?.usedPercent, 81);

    const claude = snapshots.find((s) => s.provider === 'anthropic')!;
    assert.equal(claude.status, 'unavailable');
    assert.equal(claude.errorCode, 'missing-credentials');

    const muse = snapshots.find((s) => s.provider === 'muse')!;
    assert.equal(muse.windows[0]?.estimatedOnly, true);
  });
});

describe('AntigravityStandaloneAdapter', () => {
  it('strips email & transcript_path, normalizes remaining_fraction, and flags serverTimestampAvailable=false', () => {
    const receivedAt = 1_800_000_000_000;
    const raw = {
      email: 'user@example.com',
      transcript_path: '/Users/secret/path/transcript.jsonl',
      quota: {
        'gemini-5h': { remaining_fraction: 0.25, reset_in_seconds: 3600 },
        'gemini-weekly': { remaining_fraction: 0.8, reset_time: '2026-12-09T00:00:00Z' },
        'custom-credits': { remaining_amount: 500 },
        'disabled-bucket': { remaining_fraction: 0.1, disabled: true },
      },
    };

    const sanitized = sanitizeAntigravityStatusLinePayload(raw, receivedAt);
    assert.equal(sanitized.state, 'ok');
    assert.ok(sanitized.accountFingerprint?.startsWith('agy:'));
    assert.equal(JSON.stringify(sanitized).includes('user@example.com'), false);
    assert.equal(JSON.stringify(sanitized).includes('transcript.jsonl'), false);

    const snapshot = normalizeAntigravitySnapshot(sanitized, receivedAt + 500);
    assert.equal(snapshot.provider, 'antigravity');
    assert.equal(snapshot.source, 'antigravity-standalone');
    assert.equal(snapshot.serverTimestampAvailable, false);
    assert.equal(snapshot.sourceUpdatedAt, receivedAt);
    // disabled-bucket excluded -> 3 windows
    assert.equal(snapshot.windows.length, 3);

    const g5h = snapshot.windows.find((w) => w.quotaKey.endsWith(':gemini-5h'))!;
    assert.equal(g5h.usedPercent, 75);
    assert.equal(g5h.windowMinutes, 300);

    // Unknown remaining_amount unit -> null (NEVER coerced to 0%)
    const custom = snapshot.windows.find((w) => w.quotaKey.endsWith(':custom-credits'))!;
    assert.equal(custom.usedPercent, null);
  });

  it('standalone receiver writes 0600 snapshot atomically and chains existing statusLine command without conflict', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'usage-guard-agy-test-'));
    try {
      const receiverPath = resolve('bin/antigravity-statusline-receiver.mjs');
      const inputJson = JSON.stringify({
        email: 'private@example.com',
        transcript_path: '/tmp/private.jsonl',
        quota: {
          'gemini-5h': { remaining_fraction: 0.6, reset_in_seconds: 1800 },
        },
      });

      // Chain a simulated pre-existing statusLine command that echoes stdin length to stdout
      const chainedCmd = `node -e "let s='';process.stdin.on('data',c=>s+=c);process.stdin.on('end',()=>process.stdout.write('CHAINED:'+JSON.parse(s).quota['gemini-5h'].remaining_fraction))"`;
      const res = spawnSync(process.execPath, [receiverPath, chainedCmd], {
        input: inputJson,
        encoding: 'utf8',
        env: {
          ...process.env,
          USAGE_GUARD_AGY_REFRESH_DIR: tempDir,
        },
      });

      assert.equal(res.status, 0);
      assert.equal(res.stdout, 'CHAINED:0.6');

      const quotaFile = join(tempDir, 'quota.json');
      const mode = statSync(quotaFile).mode & 0o777;
      assert.equal(mode, 0o600);

      const saved = JSON.parse(readFileSync(quotaFile, 'utf8'));
      assert.equal(saved.state, 'ok');
      assert.equal(saved.buckets[0].remainingFraction, 0.6);
      assert.equal(JSON.stringify(saved).includes('private@example.com'), false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
