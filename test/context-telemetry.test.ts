import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import {
  computeAntigravityOrcaSessionHash,
  findBootstrappedSessionMetadata,
  findNewestAntigravityTranscriptForOrcaSession,
  listAntigravitySessionContexts,
  parseAntigravitySessionContext,
  parseAntigravityTranscriptContextLines,
  parseClaudeJsonlLines,
  parseCodexJsonlLines,
  readAntigravityOrcaSessionContext,
  readClaudeSessionContext,
  readCodexSessionContext,
  readSessionMetadataForSessionId,
  snapshotHarnessTelemetryFiles,
  splitAntigravityModelAndEffort,
} from '../src/adapters/context/telemetry.ts';
import { AGENT_CAPABILITY_MATRIX } from '../src/adapters/usage/types.ts';
import {
  detectPrefixInvalidationFactors,
  evaluateRotationEconomics,
  resolveProviderCacheProfile,
} from '../src/core/cache-policy.ts';

describe('Claude Code JSONL context parser & incremental reader', () => {
  it('separates current turn occupancy from cumulative totals, handles cache tokens, dedup, and redacts content', () => {
    const lines = [
      JSON.stringify({
        type: 'assistant',
        sessionId: 'sess-claude-1',
        cwd: '/repo/app',
        version: '2.1.0',
        timestamp: '2026-12-25T07:00:00Z',
        requestId: 'req-1',
        message: {
          id: 'msg-1',
          model: 'glm-5',
          content: [{ type: 'text', text: 'TOP_SECRET_PROMPT_OUTPUT' }],
          usage: {
            input_tokens: 1000,
            output_tokens: 200,
            cache_read_input_tokens: 9000,
            cache_creation_input_tokens: 500,
            cache_creation: { ephemeral_5m_input_tokens: 500 },
          },
        },
      }),
      // Duplicate of msg-1 must be ignored
      JSON.stringify({
        type: 'assistant',
        sessionId: 'sess-claude-1',
        timestamp: '2026-12-25T07:00:01Z',
        requestId: 'req-1',
        message: {
          id: 'msg-1',
          model: 'glm-5',
          usage: {
            input_tokens: 1000,
            output_tokens: 200,
            cache_read_input_tokens: 9000,
            cache_creation_input_tokens: 500,
          },
        },
      }),
      JSON.stringify({
        type: 'assistant',
        sessionId: 'sess-claude-1',
        cwd: '/repo/app',
        timestamp: '2026-12-25T07:01:00Z',
        requestId: 'req-2',
        message: {
          id: 'msg-2',
          model: 'glm-5',
          usage: {
            input_tokens: 2000,
            output_tokens: 300,
            cache_read_input_tokens: 10000,
            cache_creation_input_tokens: 0,
          },
        },
      }),
    ];

    const { observation } = parseClaudeJsonlLines(lines, {
      provider: 'zai-glm',
      accountFingerprint: 'cfg:abc123',
      modelContextWindow: 200_000,
      autoCompactThresholdRatio: 0.85,
    });

    // Harness 'claude' with provider 'zai-glm' must NEVER assume 'anthropic'.
    assert.equal(observation.correlation.provider, 'zai-glm');
    assert.equal(observation.correlation.sessionId, 'sess-claude-1');
    assert.equal(observation.correlation.model, 'glm-5');
    assert.equal(observation.provenance.source, 'claude-jsonl');
    assert.equal(observation.provenance.confidence, 'measured');
    assert.equal(observation.provenance.cliVersion, '2.1.0');

    // Current turn occupancy = msg-2 input(2000) + cache_read(10000) + cache_write(0) = 12000
    assert.equal(observation.currentContextTokens, 12_000);
    assert.equal(observation.occupancyRatio, 12_000 / 200_000);

    // Cumulative totals strictly separated from current occupancy (msg-1 counted once!)
    assert.equal(observation.cumulativeSessionTokens.input, 3_000);
    assert.equal(observation.cumulativeSessionTokens.output, 500);
    assert.equal(observation.cumulativeSessionTokens.cacheRead, 19_000);
    assert.equal(observation.cumulativeSessionTokens.cacheWrite, 500);
    assert.equal(observation.cumulativeSessionTokens.reasoning, null);
    assert.equal(observation.cumulativeSessionTokens.total, 23_000);

    // Cache telemetry on latest turn
    assert.equal(observation.cache.cacheReadTokens, 10_000);
    assert.equal(observation.cache.cacheWriteTokens, 0);
    assert.equal(observation.cache.uncachedInputTokens, 2_000);
    assert.equal(observation.cache.cacheHitRatio, 10_000 / 12_000);
    assert.equal(observation.cache.ttlSeconds, 300);
    assert.equal(observation.cache.confidence, 'measured');

    // Ensure message content is never retained.
    assert.equal(JSON.stringify(observation).includes('TOP_SECRET_PROMPT_OUTPUT'), false);
  });

  it('ignores Claude <synthetic> placeholder assistant entries without clobbering real model or context occupancy', () => {
    const lines = [
      JSON.stringify({
        type: 'assistant',
        sessionId: 'sess-synth-1',
        cwd: '/repo/tokuzo',
        timestamp: '2026-12-30T06:00:00Z',
        message: {
          id: 'msg-real',
          model: 'glm-5.4',
          usage: {
            input_tokens: 1_500,
            output_tokens: 200,
            cache_read_input_tokens: 120_000,
            cache_creation_input_tokens: 500,
          },
        },
      }),
      JSON.stringify({
        type: 'assistant',
        sessionId: 'sess-synth-1',
        cwd: '/repo/tokuzo',
        timestamp: '2026-12-30T06:01:00Z',
        message: {
          id: 'msg-synth',
          model: '<synthetic>',
          usage: {
            input_tokens: 0,
            output_tokens: 0,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
        },
      }),
    ];
    const { observation } = parseClaudeJsonlLines(lines, { provider: 'zai-glm' });
    assert.equal(observation.correlation.model, 'glm-5.4');
    assert.equal(observation.currentContextTokens, 122_000);
    assert.equal(observation.cache.cacheReadTokens, 120_000);
    assert.equal(observation.cache.invalidationReasons.includes('model_changed'), false);
  });

  it('handles compact_boundary with null postCompactTokens (never coerced to 0) and microcompact_boundary', () => {
    const lines = [
      JSON.stringify({
        type: 'assistant',
        sessionId: 'sess-c2',
        timestamp: '2026-12-25T07:00:00Z',
        message: {
          id: 'm1',
          usage: {
            input_tokens: 5000,
            cache_read_input_tokens: 150_000,
            output_tokens: 100,
          },
        },
      }),
      JSON.stringify({
        type: 'system',
        subtype: 'compact_boundary',
        uuid: 'cb-1',
        sessionId: 'sess-c2',
        timestamp: '2026-12-25T07:02:00Z',
        compactMetadata: {
          trigger: 'auto',
          preTokens: 155_000,
        },
      }),
    ];

    const { observation } = parseClaudeJsonlLines(lines, {
      provider: 'anthropic',
      modelContextWindow: 200_000,
    });

    assert.equal(observation.compactionCount, 1);
    assert.equal(observation.lastCompaction?.trigger, 'auto');
    assert.equal(observation.lastCompaction?.preCompactTokens, 155_000);
    assert.equal(observation.lastCompaction?.postCompactTokens, null);
    // Post-compact current context MUST be null, NEVER 0.
    assert.equal(observation.currentContextTokens, null);
    assert.equal(observation.occupancyRatio, null);
    assert.ok(observation.cache.invalidationReasons.includes('compact_boundary'));
  });

  it('handles missing usage fields as null (never 0) and session_id rollover', () => {
    const lines = [
      JSON.stringify({
        type: 'assistant',
        sessionId: 'sess-a',
        timestamp: '2026-12-25T07:00:00Z',
        message: {
          id: 'm1',
          usage: { input_tokens: 1000 },
        },
      }),
      JSON.stringify({
        type: 'assistant',
        sessionId: 'sess-b',
        timestamp: '2026-12-25T07:05:00Z',
        message: {
          id: 'm2',
          usage: { input_tokens: 400 },
        },
      }),
    ];

    const { observation } = parseClaudeJsonlLines(lines, { provider: 'zai-glm' });
    assert.equal(observation.correlation.sessionId, 'sess-b');
    assert.equal(observation.currentContextTokens, 400);
    assert.equal(observation.cumulativeSessionTokens.input, 400);
    assert.equal(observation.cumulativeSessionTokens.cacheRead, null);
    assert.equal(observation.cumulativeSessionTokens.cacheWrite, null);
    assert.equal(observation.cache.confidence, 'unknown');
    assert.ok(observation.cache.invalidationReasons.includes('session_id_rollover'));
  });

  it('tails incrementally and detects truncation and inode rotation', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ug-claude-tail-'));
    const file = join(dir, 'session.jsonl');
    try {
      const l1 = JSON.stringify({
        type: 'assistant',
        sessionId: 's1',
        timestamp: '2026-12-25T07:00:00Z',
        message: { id: 'm1', usage: { input_tokens: 1000, output_tokens: 50 } },
      });
      const l2 = JSON.stringify({
        type: 'assistant',
        sessionId: 's1',
        timestamp: '2026-12-25T07:01:00Z',
        message: { id: 'm2', usage: { input_tokens: 2000, output_tokens: 75 } },
      });

      writeFileSync(file, `${l1}\n`, 'utf8');
      const r1 = readClaudeSessionContext(file, { provider: 'zai-glm' });
      assert.equal(r1.observation.currentContextTokens, 1000);
      assert.equal(r1.observation.cumulativeSessionTokens.input, 1000);
      assert.equal(r1.rotated, false);
      assert.equal(r1.truncated, false);

      appendFileSync(file, `${l2}\n`, 'utf8');
      const r2 = readClaudeSessionContext(file, { provider: 'zai-glm' }, r1.cursor, r1.state);
      assert.equal(r2.observation.currentContextTokens, 2000);
      assert.equal(r2.observation.cumulativeSessionTokens.input, 3000);
      assert.equal(r2.rotated, false);
      assert.equal(r2.truncated, false);

      // Truncate file to smaller size
      writeFileSync(file, `${l1}\n`, 'utf8');
      const r3 = readClaudeSessionContext(file, { provider: 'zai-glm' }, r2.cursor, r2.state);
      assert.equal(r3.truncated, true);
      assert.equal(r3.observation.cumulativeSessionTokens.input, 1000);
      assert.ok(r3.observation.cache.invalidationReasons.includes('log_truncated'));

      // Rotate file (new inode via rename)
      const rotatedSource = join(dir, 'new-session.jsonl');
      writeFileSync(rotatedSource, `${l2}\n`, 'utf8');
      unlinkSync(file);
      renameSync(rotatedSource, file);
      const r4 = readClaudeSessionContext(file, { provider: 'zai-glm' }, r3.cursor, r3.state);
      assert.equal(r4.rotated, true);
      assert.equal(r4.observation.currentContextTokens, 2000);
      assert.equal(r4.observation.cumulativeSessionTokens.input, 2000);
      assert.ok(r4.observation.cache.invalidationReasons.includes('log_rotated'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Codex JSONL context parser & reader', () => {
  it('parses session_meta, turn_context, token_count last vs total usage, and detects compaction drop', () => {
    const lines = [
      JSON.stringify({
        type: 'session_meta',
        timestamp: '2026-12-25T07:00:00Z',
        payload: { id: 'codex-sess-1', cwd: '/repo', cli_version: '0.45.0' },
      }),
      JSON.stringify({
        type: 'turn_context',
        timestamp: '2026-12-25T07:00:01Z',
        payload: { model: 'gpt-5-codex', effort: 'medium', cwd: '/repo' },
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-25T07:01:00Z',
        payload: {
          type: 'token_count',
          info: {
            model_context_window: 258_000,
            last_usage_includes_reasoning: true,
            last_token_usage: {
              input_tokens: 100_000,
              cached_input_tokens: 80_000,
              cache_write_input_tokens: 5_000,
              output_tokens: 1_000,
              reasoning_output_tokens: 400,
              total_tokens: 101_000,
            },
            total_token_usage: {
              input_tokens: 300_000,
              cached_input_tokens: 210_000,
              cache_write_input_tokens: 15_000,
              output_tokens: 4_500,
              reasoning_output_tokens: 1_200,
              total_tokens: 304_500,
            },
          },
        },
      }),
      // Exact duplicate event should be ignored
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-25T07:01:00Z',
        payload: {
          type: 'token_count',
          info: {
            model_context_window: 258_000,
            last_usage_includes_reasoning: true,
            last_token_usage: {
              input_tokens: 100_000,
              cached_input_tokens: 80_000,
              cache_write_input_tokens: 5_000,
              output_tokens: 1_000,
              reasoning_output_tokens: 400,
              total_tokens: 101_000,
            },
            total_token_usage: {
              input_tokens: 300_000,
              cached_input_tokens: 210_000,
              cache_write_input_tokens: 15_000,
              output_tokens: 4_500,
              reasoning_output_tokens: 1_200,
              total_tokens: 304_500,
            },
          },
        },
      }),
      // Compaction drop: 100_000 -> 20_000
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-25T07:05:00Z',
        payload: {
          type: 'token_count',
          info: {
            model_context_window: 258_000,
            last_token_usage: {
              input_tokens: 20_000,
              cached_input_tokens: 0,
              output_tokens: 500,
              reasoning_output_tokens: 100,
              total_tokens: 20_500,
            },
            total_token_usage: {
              input_tokens: 320_000,
              cached_input_tokens: 210_000,
              cache_write_input_tokens: 15_000,
              output_tokens: 5_000,
              reasoning_output_tokens: 1_300,
              total_tokens: 325_000,
            },
          },
        },
      }),
    ];

    const { observation, state } = parseCodexJsonlLines(lines);
    assert.equal(observation.correlation.provider, 'openai-codex');
    assert.equal(observation.correlation.sessionId, 'codex-sess-1');
    assert.equal(observation.correlation.model, 'gpt-5-codex');
    assert.equal(observation.correlation.effort, 'medium');
    assert.equal(observation.provenance.cliVersion, '0.45.0');
    assert.equal(observation.modelContextWindow, 258_000);
    assert.equal(observation.currentContextTokens, 20_000);
    assert.equal(observation.occupancyRatio, 20_000 / 258_000);
    assert.equal(state.lastUsageIncludesReasoning, true);

    // Cumulative strictly separated from current occupancy
    assert.equal(observation.cumulativeSessionTokens.input, 320_000);
    assert.equal(observation.cumulativeSessionTokens.reasoning, 1_300);
    assert.equal(observation.cumulativeSessionTokens.total, 325_000);

    // Compaction drop detected cleanly
    assert.equal(observation.compactionCount, 1);
    assert.equal(observation.lastCompaction?.preCompactTokens, 100_000);
    assert.equal(observation.lastCompaction?.postCompactTokens, 20_000);
    assert.ok(observation.cache.invalidationReasons.includes('compaction_drop'));
  });

  it('reads Codex JSONL incrementally from disk and detects counter resets', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ug-codex-tail-'));
    const file = join(dir, 'rollout.jsonl');
    try {
      const l1 = JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-25T07:00:00Z',
        payload: {
          type: 'token_count',
          info: {
            model_context_window: 200_000,
            last_token_usage: { input_tokens: 5000, cached_input_tokens: 4000 },
            total_token_usage: { total_tokens: 50_000 },
          },
        },
      });
      const l2 = JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-25T07:01:00Z',
        payload: {
          type: 'token_count',
          info: {
            model_context_window: 200_000,
            last_token_usage: { input_tokens: 6000, cached_input_tokens: 4500 },
            total_token_usage: { total_tokens: 10_000 },
          },
        },
      });

      writeFileSync(file, `${l1}\n`, 'utf8');
      const r1 = readCodexSessionContext(file);
      assert.equal(r1.observation.cache.cacheHitRatio, 0.8);

      appendFileSync(file, `${l2}\n`, 'utf8');
      const r2 = readCodexSessionContext(file, {}, r1.cursor, r1.state);
      assert.equal(r2.observation.cumulativeSessionTokens.total, 10_000);
      assert.ok(r2.observation.cache.invalidationReasons.includes('counter_reset'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Antigravity statusline receiver & per-session context reader', () => {
  it('keeps quota.json backward-compatible and writes redacted 0600 session context snapshot', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'usage-guard-agy-ctx-'));
    try {
      const receiverPath = resolve('bin/antigravity-statusline-receiver.mjs');
      const inputJson = JSON.stringify({
        email: 'secret-user@example.com',
        transcript_path: '/Users/secret/transcript.jsonl',
        session_id: 'agy-session-42',
        model: { id: 'gemini-2.5-pro', display_name: 'Gemini 2.5 Pro' },
        context_window: {
          used_tokens: 45_000,
          total_tokens: 1_000_000,
          remaining_fraction: 0.955,
        },
        quota: {
          'gemini-5h': { remaining_fraction: 0.8, reset_in_seconds: 1800 },
        },
        prompt: 'NEVER_STORE_THIS_PROMPT',
      });

      const res = spawnSync(process.execPath, [receiverPath], {
        input: inputJson,
        encoding: 'utf8',
        env: {
          ...process.env,
          USAGE_GUARD_AGY_REFRESH_DIR: tempDir,
        },
      });

      assert.equal(res.status, 0);

      // Backward-compatible quota.json unchanged
      const quotaPath = join(tempDir, 'quota.json');
      assert.equal(statSync(quotaPath).mode & 0o777, 0o600);
      const quota = JSON.parse(readFileSync(quotaPath, 'utf8'));
      assert.equal(quota.state, 'ok');
      assert.equal(quota.buckets[0].remainingFraction, 0.8);
      assert.equal(JSON.stringify(quota).includes('secret-user@example.com'), false);

      // Per-session snapshot created atomically with 0600 mode
      const sessionsDir = join(tempDir, 'sessions');
      const contexts = listAntigravitySessionContexts(sessionsDir);
      assert.equal(contexts.length, 1);

      const obs = contexts[0]!;
      assert.equal(obs.correlation.sessionId, 'agy-session-42');
      assert.equal(obs.correlation.model, 'gemini-2.5-pro');
      assert.equal(obs.currentContextTokens, 45_000);
      assert.equal(obs.modelContextWindow, 1_000_000);
      assert.ok(Math.abs((obs.occupancyRatio ?? 0) - 0.045) < 1e-6);
      assert.equal(obs.cache.confidence, 'unknown');
      assert.equal(obs.cumulativeSessionTokens.total, null);

      const rawSessionJson = JSON.stringify(obs);
      assert.equal(rawSessionJson.includes('secret-user@example.com'), false);
      assert.equal(rawSessionJson.includes('transcript.jsonl'), false);
      assert.equal(rawSessionJson.includes('NEVER_STORE_THIS_PROMPT'), false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('keeps missing Antigravity context values as null', () => {
    const obs = parseAntigravitySessionContext({
      receivedAt: 1_800_000_000_000,
      sessionHash: 'deadbeef',
      contextWindow: {},
    });
    assert.ok(obs !== null);
    assert.equal(obs.currentContextTokens, null);
    assert.equal(obs.modelContextWindow, null);
    assert.equal(obs.occupancyRatio, null);
    assert.equal(obs.provenance.confidence, 'unknown');
  });
});

describe('Cache-aware policy & rotation economics (REQ-05)', () => {
  function makeObs(overrides: {
    provider?: string;
    currentContextTokens?: number | null;
    modelContextWindow?: number | null;
    cacheReadTokens?: number | null;
    cacheHitRatio?: number | null;
    cacheConfidence?: 'measured' | 'estimated' | 'unknown';
    compactionCount?: number;
    autoCompactThresholdRatio?: number | null;
    invalidationReasons?: readonly string[];
  }) {
    const currentContextTokens = overrides.currentContextTokens ?? 120_000;
    const modelContextWindow = overrides.modelContextWindow ?? 200_000;
    return {
      currentContextTokens,
      modelContextWindow,
      occupancyRatio:
        currentContextTokens !== null && modelContextWindow !== null
          ? currentContextTokens / modelContextWindow
          : null,
      autoCompactThresholdRatio: overrides.autoCompactThresholdRatio ?? 0.85,
      cumulativeSessionTokens: {
        input: 200_000,
        output: 10_000,
        reasoning: null,
        cacheRead: 150_000,
        cacheWrite: 10_000,
        total: 370_000,
      },
      compactionCount: overrides.compactionCount ?? 0,
      lastCompaction: null,
      cache: {
        cacheReadTokens: overrides.cacheReadTokens ?? 96_000,
        cacheWriteTokens: 4_000,
        uncachedInputTokens: 20_000,
        cacheHitRatio: overrides.cacheHitRatio ?? 0.8,
        invalidationReasons: overrides.invalidationReasons ?? [],
        confidence: overrides.cacheConfidence ?? 'measured',
      },
      provenance: {
        source: 'claude-jsonl',
        observedAt: 1_800_000_000_000,
        unit: 'tokens',
        scope: 'session' as const,
        confidence: 'measured' as const,
      },
      correlation: {
        projectId: 'proj-1',
        hostId: 'host-1',
        worktreeId: 'wt-1',
        sessionId: 'sess-1',
        provider: overrides.provider ?? 'zai-glm',
        accountFingerprint: 'cfg:abc',
        model: 'glm-5',
        effort: null,
        role: 'worker' as const,
        runId: 'run-1',
        taskId: 'task-1',
        dispatchId: 'disp-1',
        generation: 1,
      },
    };
  }

  it('never applies Anthropic pricing/TTL multipliers to claude + zai-glm (V1/V2/unknown)', () => {
    for (const planTier of ['v1', 'v2', 'unknown'] as const) {
      const profile = resolveProviderCacheProfile({
        harness: 'claude',
        provider: 'zai-glm',
        planTier,
      });
      assert.equal(profile.provider, 'zai-glm');
      assert.notEqual(profile.id, 'anthropic');
      assert.equal(profile.pricingVerified, false);
      assert.equal(profile.cacheReadMultiplier, null);
      assert.equal(profile.cacheWriteMultiplier, null);
      assert.equal(profile.defaultTtlSeconds, null);
    }
  });

  it('computes net benefit equation and waits for task boundary before rotating', () => {
    const obs = makeObs({ currentContextTokens: 160_000, cacheReadTokens: 130_000 });
    const midTask = evaluateRotationEconomics({
      context: obs,
      harness: 'claude',
      provider: 'zai-glm',
      atTaskBoundary: false,
      taskRelatedness: 'independent_task',
      expectedContinueCost: 500,
      expectedFreshCost: 100,
      handoffCost: 50,
      launchCost: 30,
      reResearchCost: 40,
      cacheRebuildCost: 60,
      drainWaitPenalty: 20,
    });

    // (500 - 100) - (50 + 30 + 40 + 60 + 20) = 400 - 200 = 200
    assert.equal(midTask.estimatedNetBenefit, 200);
    assert.equal(midTask.recommendedAction, 'continue');
    assert.ok(midTask.reasons.includes('not_at_task_boundary_wait_to_rotate'));
    assert.ok(midTask.reasons.includes('cached_tokens_occupy_context_window'));
    assert.ok(
      midTask.reasons.includes('harness_claude_provider_zai_glm_no_anthropic_assumptions'),
    );

    const atBoundary = evaluateRotationEconomics({
      context: obs,
      harness: 'claude',
      provider: 'zai-glm',
      atTaskBoundary: true,
      taskRelatedness: 'independent_task',
      expectedContinueCost: 500,
      expectedFreshCost: 100,
      handoffCost: 50,
      launchCost: 30,
      reResearchCost: 40,
      cacheRebuildCost: 60,
      drainWaitPenalty: 20,
    });
    assert.equal(atBoundary.estimatedNetBenefit, 200);
    assert.equal(atBoundary.recommendedAction, 'rotate_at_boundary');
  });

  it('avoids premature rotation on same_task with high cache hit and intact prefix', () => {
    const obs = makeObs({ cacheHitRatio: 0.9, cacheReadTokens: 90_000 });
    const assessment = evaluateRotationEconomics({
      context: obs,
      atTaskBoundary: true,
      taskRelatedness: 'same_task',
      remainingWorkEstimate: 'low',
      expectedContinueCost: null,
      expectedFreshCost: null,
      handoffCost: null,
      launchCost: null,
      reResearchCost: null,
      cacheRebuildCost: null,
      drainWaitPenalty: null,
    });
    assert.equal(assessment.recommendedAction, 'continue');
    assert.ok(assessment.reasons.includes('same_task_high_cache_hit_intact_prefix_continue'));
  });

  it('falls back conservatively when cache telemetry is unknown', () => {
    const obs = makeObs({
      cacheConfidence: 'unknown',
      cacheReadTokens: null,
      cacheHitRatio: null,
      compactionCount: 2,
    });
    const assessment = evaluateRotationEconomics({
      context: obs,
      atTaskBoundary: true,
      taskRelatedness: 'independent_task',
      expectedContinueCost: null,
      expectedFreshCost: null,
      handoffCost: null,
      launchCost: null,
      reResearchCost: null,
      cacheRebuildCost: null,
      drainWaitPenalty: null,
    });
    assert.equal(assessment.usedCacheFallback, true);
    assert.equal(assessment.recommendedAction, 'rotate_at_boundary');
    assert.equal(assessment.confidence, 'estimated');
    assert.ok(
      assessment.reasons.includes('cache_telemetry_unavailable_conservative_fallback'),
    );
  });

  it('returns insufficient_data instead of rotating on fixed % threshold alone', () => {
    const obs = makeObs({ currentContextTokens: 190_000, modelContextWindow: 200_000 });
    const assessment = evaluateRotationEconomics({
      context: obs,
      atTaskBoundary: true,
      taskRelatedness: 'unknown',
      expectedContinueCost: null,
      expectedFreshCost: null,
      handoffCost: null,
      launchCost: null,
      reResearchCost: null,
      cacheRebuildCost: null,
      drainWaitPenalty: null,
    });
    assert.equal(assessment.recommendedAction, 'insufficient_data');
    assert.equal(assessment.confidence, 'unknown');
  });

  it('detects prefix invalidation factors structurally', () => {
    const factors = detectPrefixInvalidationFactors({
      previousModel: 'glm-4.7',
      currentModel: 'glm-5',
      previousCwd: '/a',
      currentCwd: '/b',
      previousToolSchemaHash: 'h1',
      currentToolSchemaHash: 'h2',
      previousSystemPromptHash: 's1',
      currentSystemPromptHash: 's2',
      compacted: true,
      rotated: true,
    });
    assert.deepEqual(
      new Set(factors),
      new Set([
        'model_changed',
        'cwd_changed',
        'tool_schema_changed',
        'system_prompt_changed',
        'compact_boundary',
        'session_rotated',
      ]),
    );
  });
});

describe('Capability matrix contextSupport extension', () => {
  it('documents honest Orca 1.4.321 capabilities for native-chat and key providers', () => {
    const nativeChat = AGENT_CAPABILITY_MATRIX.find((e) => e.id === 'native-chat');
    assert.ok(nativeChat?.contextSupport);
    assert.equal(nativeChat.contextSupport.freshSessionLaunch, 'supported');
    assert.equal(nativeChat.contextSupport.safeRetirementFence, 'partial');
    assert.equal(nativeChat.contextSupport.contextObservation, 'partial');
    assert.notEqual(nativeChat.contextSupport.tier, 'live-verified');

    const claudeZai = AGENT_CAPABILITY_MATRIX.find((e) => e.id === 'claude-zai-glm');
    assert.ok(claudeZai?.contextSupport);
    assert.notEqual(claudeZai.contextSupport.tier, 'live-verified');
    assert.equal(claudeZai.contextSupport.contextObservation, 'partial');

    const codex = AGENT_CAPABILITY_MATRIX.find((e) => e.id === 'codex');
    assert.ok(codex?.contextSupport);
    assert.equal(codex.contextSupport.contextObservation, 'partial');
    assert.equal(codex.contextSupport.cacheObservation, 'partial');
  });
});

describe('H1 Telemetry Hardening (P1-9, P2-4)', () => {
  it('reads multi-MB JSONL with bounded chunking, tail-seeking, and oversized line skipping', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ug-big-jsonl-'));
    const file = join(dir, 'huge.jsonl');
    try {
      const filler = JSON.stringify({
        type: 'user',
        sessionId: 'sess-big',
        text: 'X'.repeat(4000),
      });
      const hugeLine = JSON.stringify({
        type: 'user',
        sessionId: 'sess-big',
        blob: 'B'.repeat(2_200_000),
      });
      const finalLine = JSON.stringify({
        type: 'assistant',
        sessionId: 'sess-big',
        timestamp: '2026-12-25T10:00:00Z',
        message: {
          id: 'msg-final',
          usage: {
            input_tokens: 1500,
            cache_read_input_tokens: 8500,
            cache_creation_input_tokens: 0,
            output_tokens: 250,
          },
        },
      });
      const chunks: string[] = [];
      for (let i = 0; i < 800; i += 1) {
        chunks.push(filler);
      }
      chunks.push(hugeLine);
      chunks.push(finalLine);
      writeFileSync(file, chunks.join('\n') + '\n', 'utf8');

      const res = readClaudeSessionContext(file, { provider: 'zai-glm' });
      assert.equal(res.tailedFromOffset, true);
      assert.equal(res.cursor.tailedFromOffset, true);
      assert.equal(res.observation.currentContextTokens, 10_000);
      assert.equal(res.observation.cumulativeSessionTokens.output, 250);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('detects same-inode rewrite via headFingerprint even when size does not shrink', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ug-rewrite-'));
    const file = join(dir, 'same-inode.jsonl');
    try {
      const firstHeader = JSON.stringify({
        type: 'assistant',
        sessionId: 'sess-old',
        timestamp: '2026-12-25T07:00:00Z',
        message: {
          id: 'm-old-1',
          usage: { input_tokens: 1000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        },
        pad: 'A'.repeat(600),
      });
      const secondHeader = JSON.stringify({
        type: 'assistant',
        sessionId: 'sess-new',
        timestamp: '2026-12-25T08:00:00Z',
        message: {
          id: 'm-new-1',
          usage: { input_tokens: 2500, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        },
        pad: 'B'.repeat(700),
      });
      writeFileSync(file, firstHeader + '\n', 'utf8');
      const ino1 = statSync(file).ino;
      const r1 = readClaudeSessionContext(file, { provider: 'zai-glm' });
      assert.equal(r1.observation.currentContextTokens, 1000);

      // Overwrite SAME inode with equal/larger content having a different head prefix.
      writeFileSync(file, secondHeader + '\n', 'utf8');
      const ino2 = statSync(file).ino;
      assert.equal(ino1, ino2);

      const r2 = readClaudeSessionContext(file, { provider: 'zai-glm' }, r1.cursor, r1.state);
      assert.equal(r2.rotated, false);
      assert.equal(r2.rewritten, true);
      assert.equal(r2.truncated, true);
      assert.equal(r2.observation.correlation.sessionId, 'sess-new');
      assert.equal(r2.observation.currentContextTokens, 2500);
      assert.equal(r2.observation.cumulativeSessionTokens.input, 2500);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not recount replayed line #0 after >2,048 events (monotonic high-water mark)', () => {
    const baseMs = Date.parse('2026-12-25T07:00:00Z');
    const makeClaudeLine = (i: number) =>
      JSON.stringify({
        type: 'assistant',
        sessionId: 'sess-hwm',
        timestamp: new Date(baseMs + i * 1000).toISOString(),
        message: {
          id: `msg-${i}`,
          usage: { input_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        },
      });

    const lines = Array.from({ length: 2100 }, (_, i) => makeClaudeLine(i));
    const parsed = parseClaudeJsonlLines(lines, { provider: 'zai-glm' });
    assert.equal(parsed.observation.cumulativeSessionTokens.input, 210_000);

    // Replay line #0 whose key was evicted from the 2,048-entry seen ring
    const replayed = parseClaudeJsonlLines([lines[0]!], { provider: 'zai-glm' }, parsed.state);
    assert.equal(replayed.observation.cumulativeSessionTokens.input, 210_000);

    // Codex high-water mark check
    const makeCodexLine = (i: number) =>
      JSON.stringify({
        type: 'event_msg',
        timestamp: new Date(baseMs + i * 1000).toISOString(),
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: { input_tokens: 500 + i, cached_input_tokens: 0 },
            total_token_usage: { total_tokens: 500 + i },
          },
        },
      });
    const codexLines = Array.from({ length: 2100 }, (_, i) => makeCodexLine(i));
    const cParsed = parseCodexJsonlLines(codexLines);
    assert.equal(cParsed.observation.currentContextTokens, 2599);
    const cReplayed = parseCodexJsonlLines([codexLines[0]!], {}, cParsed.state);
    assert.equal(cReplayed.observation.currentContextTokens, 2599);
    assert.equal(cReplayed.observation.cumulativeSessionTokens.total, 2599);
  });

  it('sets currentContextTokens=null on partial/missing occupancy and sets Antigravity compactionCount=null', () => {
    // Claude partial { input_tokens: 0 } without cache fields must be null, never 0
    const claudeRes = parseClaudeJsonlLines(
      [
        JSON.stringify({
          type: 'assistant',
          sessionId: 'sess-partial',
          timestamp: '2026-12-25T07:00:00Z',
          message: { id: 'm1', usage: { input_tokens: 5000, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0 } },
        }),
        JSON.stringify({
          type: 'assistant',
          sessionId: 'sess-partial',
          timestamp: '2026-12-25T07:01:00Z',
          message: { id: 'm2', usage: { input_tokens: 0 } },
        }),
      ],
      { provider: 'zai-glm' },
    );
    assert.equal(claudeRes.observation.currentContextTokens, null);

    // Codex newer token_count omitting input_tokens must clear stale occupancy to null
    const codexRes = parseCodexJsonlLines([
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-25T07:00:00Z',
        payload: {
          type: 'token_count',
          info: { last_token_usage: { input_tokens: 8000, cached_input_tokens: 4000 } },
        },
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-25T07:01:00Z',
        payload: {
          type: 'token_count',
          info: { last_token_usage: { cached_input_tokens: 1000 } },
        },
      }),
    ]);
    assert.equal(codexRes.observation.currentContextTokens, null);

    // Antigravity compactionCount MUST be null (unknown), never 0
    const agyObs = parseAntigravitySessionContext({
      receivedAt: 1_800_000_000_000,
      sessionIdRef: 'agy-1',
      contextWindow: { usedTokens: 10_000, totalTokens: 100_000 },
    });
    assert.ok(agyObs);
    assert.equal(agyObs.compactionCount, null);
  });
});

describe('Task R1: Multi-source harness metadata extraction', () => {
  it('extracts Claude top-level effort & api-request-route provider and propagates effort into correlation', () => {
    const res = parseClaudeJsonlLines(
      [
        JSON.stringify({
          type: 'api-request-route',
          sessionId: 'sess-c-1',
          cwd: '/repo/alpha',
          provider: 'customEndpoint',
          timestamp: '2026-12-26T00:00:00Z',
        }),
        JSON.stringify({
          type: 'assistant',
          sessionId: 'sess-c-1',
          cwd: '/repo/alpha',
          effort: 'high',
          timestamp: '2026-12-26T00:00:01Z',
          message: {
            id: 'msg-c-1',
            model: 'glm-5.4',
            usage: { input_tokens: 1200, output_tokens: 100 },
          },
        }),
      ],
      { provider: 'unknown' },
    );

    assert.equal(res.state.model, 'glm-5.4');
    assert.equal(res.state.effort, 'high');
    assert.equal(res.state.routeProvider, 'customEndpoint');
    assert.equal(res.observation.correlation.effort, 'high');

    // Session ID rollover clears prior session effort & routeProvider unless present on the new line.
    const rolled = parseClaudeJsonlLines(
      [
        JSON.stringify({
          type: 'assistant',
          sessionId: 'sess-c-2',
          timestamp: '2026-12-26T00:01:00Z',
          message: { id: 'msg-c-2', model: 'glm-5.4', usage: { input_tokens: 500, output_tokens: 50 } },
        }),
      ],
      { provider: 'unknown' },
      res.state,
    );
    assert.equal(rolled.state.effort, null);
    assert.equal(rolled.state.routeProvider, null);
    assert.equal(rolled.observation.correlation.effort, null);
  });

  it('extracts Codex session_meta.model_provider and event_msg thread_settings_applied fields', () => {
    const res = parseCodexJsonlLines([
      JSON.stringify({
        type: 'session_meta',
        timestamp: '2026-12-26T00:00:00Z',
        payload: {
          id: 'codex-sess-1',
          cli_version: '0.45.0',
          cwd: '/repo/beta',
          model_provider: 'openai',
        },
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-26T00:00:02Z',
        payload: {
          type: 'thread_settings_applied',
          thread_settings: {
            model: 'gpt-5.3-codex',
            reasoning_effort: 'xhigh',
            model_provider_id: 'openai-codex',
            cwd: '/repo/beta-wt',
          },
        },
      }),
    ]);

    assert.equal(res.state.sessionId, 'codex-sess-1');
    assert.equal(res.state.model, 'gpt-5.3-codex');
    assert.equal(res.state.effort, 'xhigh');
    assert.equal(res.state.modelProvider, 'openai-codex');
    assert.equal(res.state.cwd, '/repo/beta-wt');
    assert.equal(res.observation.correlation.model, 'gpt-5.3-codex');
    assert.equal(res.observation.correlation.effort, 'xhigh');
  });

  it('readSessionMetadataForSessionId reads targeted Claude/Codex/Antigravity files without scanning unrelated dirs', () => {
    const root = mkdtempSync(join(tmpdir(), 'ug-r1-meta-'));
    try {
      // 1. Claude: ONLY <claudeProjectsDir>/<encoded-cwd>/<sessionId>.jsonl
      const worktreePath = '/Volumes/Dev/my-app';
      const encoded = worktreePath.replace(/[^a-zA-Z0-9]/g, '-');
      const claudeDir = join(root, 'claude-projects');
      const targetDir = join(claudeDir, encoded);
      const unrelatedDir = join(claudeDir, '-other-project');
      mkdirSync(targetDir, { recursive: true });
      mkdirSync(unrelatedDir, { recursive: true });
      writeFileSync(
        join(targetDir, 'sess-claude-target.jsonl'),
        [
          JSON.stringify({
            type: 'api-request-route',
            sessionId: 'sess-claude-target',
            cwd: worktreePath,
            provider: 'customEndpoint',
          }),
          JSON.stringify({
            type: 'assistant',
            sessionId: 'sess-claude-target',
            effort: 'medium',
            message: { id: 'm1', model: 'glm-5.3-flash', usage: { input_tokens: 100 } },
          }),
        ].join('\n') + '\n',
        'utf8',
      );
      // Put a decoy with same sessionId in an unrelated project directory.
      writeFileSync(
        join(unrelatedDir, 'sess-claude-other.jsonl'),
        JSON.stringify({
          type: 'assistant',
          sessionId: 'sess-claude-other',
          effort: 'low',
          message: { id: 'm2', model: 'wrong-model', usage: { input_tokens: 10 } },
        }) + '\n',
        'utf8',
      );

      const claudeHit = readSessionMetadataForSessionId({
        harness: 'claude',
        worktreePath,
        sessionId: 'sess-claude-target',
        claudeProjectsDir: claudeDir,
      });
      assert.deepEqual(claudeHit, {
        found: true,
        model: 'glm-5.3-flash',
        effort: 'medium',
        providerHint: 'customEndpoint',
        accountFingerprint: null,
        source: 'runtime_telemetry',
      });

      const claudeMiss = readSessionMetadataForSessionId({
        harness: 'claude',
        worktreePath,
        sessionId: 'sess-claude-other',
        claudeProjectsDir: claudeDir,
      });
      assert.equal(claudeMiss.found, false);
      assert.equal(claudeMiss.source, 'none');

      // 2. Codex: newest matching session JSONL by session_meta.id or filename
      const codexDir = join(root, 'codex-sessions');
      const dayOld = join(codexDir, '2026', '12', '25');
      const dayNew = join(codexDir, '2026', '12', '26');
      mkdirSync(dayOld, { recursive: true });
      mkdirSync(dayNew, { recursive: true });
      const oldFile = join(dayOld, 'rollout-old.jsonl');
      const newFile = join(dayNew, 'rollout-new.jsonl');
      writeFileSync(
        oldFile,
        [
          JSON.stringify({ type: 'session_meta', payload: { id: 'cx-match-1', model_provider: 'openai' } }),
          JSON.stringify({
            type: 'event_msg',
            payload: { type: 'thread_settings_applied', thread_settings: { model: 'old-model', reasoning_effort: 'low' } },
          }),
        ].join('\n') + '\n',
        'utf8',
      );
      writeFileSync(
        newFile,
        [
          JSON.stringify({ type: 'session_meta', payload: { id: 'cx-match-1', model_provider: 'openai' } }),
          JSON.stringify({
            type: 'event_msg',
            payload: {
              type: 'thread_settings_applied',
              thread_settings: {
                model: 'gpt-5.3-codex',
                reasoning_effort: 'high',
                model_provider_id: 'openai-codex',
              },
            },
          }),
        ].join('\n') + '\n',
        'utf8',
      );
      utimesSync(oldFile, new Date('2026-12-25T01:00:00Z'), new Date('2026-12-25T01:00:00Z'));
      utimesSync(newFile, new Date('2026-12-26T01:00:00Z'), new Date('2026-12-26T01:00:00Z'));

      const codexHit = readSessionMetadataForSessionId({
        harness: 'codex',
        worktreePath: null,
        sessionId: 'cx-match-1',
        codexSessionsDir: codexDir,
      });
      assert.deepEqual(codexHit, {
        found: true,
        model: 'gpt-5.3-codex',
        effort: 'high',
        providerHint: 'openai-codex',
        accountFingerprint: null,
        source: 'runtime_telemetry',
      });

      // 3. Antigravity: <antigravitySessionsDir>/<sha256Prefix16(sessionId)>.json
      const agyDir = join(root, 'agy-sessions');
      mkdirSync(agyDir, { recursive: true });
      const agySid = 'agy-session-uuid-123';
      const agyHash = createHash('sha256').update(agySid).digest('hex').slice(0, 16);
      writeFileSync(
        join(agyDir, `${agyHash}.json`),
        JSON.stringify({
          model: 'gemini-pro',
          effort: 'high',
          provider: 'antigravity',
          accountFingerprint: 'agy:acct1',
        }),
        'utf8',
      );
      const agyHit = readSessionMetadataForSessionId({
        harness: 'antigravity',
        worktreePath: null,
        sessionId: agySid,
        antigravitySessionsDir: agyDir,
      });
      assert.deepEqual(agyHit, {
        found: true,
        model: 'gemini-pro',
        effort: 'high',
        providerHint: 'antigravity',
        accountFingerprint: 'agy:acct1',
        source: 'runtime_telemetry',
      });

      // Unsafe path-traversal sessionId rejected cleanly without throwing.
      const unsafe = readSessionMetadataForSessionId({
        harness: 'claude',
        worktreePath,
        sessionId: '../secret',
        claudeProjectsDir: claudeDir,
      });
      assert.deepEqual(unsafe, {
        found: false,
        model: null,
        effort: null,
        providerHint: null,
        accountFingerprint: null,
        source: 'none',
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('snapshotHarnessTelemetryFiles + findBootstrappedSessionMetadata matches ONLY new cwd+nonce files and detects tool_use/custom_tool_call', () => {
    const root = mkdtempSync(join(tmpdir(), 'ug-b1-boot-'));
    try {
      const worktreePath = join(root, 'repo-main');
      mkdirSync(worktreePath, { recursive: true });
      const realWorktreePath = resolve(worktreePath);
      const startedAtMs = Date.now();
      const nonce = 'UG-VERIFY-deadbeef';

      // --- 1. Claude ---
      const claudeDir = join(root, 'claude-projects');
      const claudeProjDir = join(claudeDir, realWorktreePath.replace(/[^a-zA-Z0-9]/g, '-'));
      mkdirSync(claudeProjDir, { recursive: true });
      const preExistingClaude = join(claudeProjDir, 'pre-existing.jsonl');
      writeFileSync(
        preExistingClaude,
        JSON.stringify({
          type: 'assistant',
          sessionId: 'old-claude',
          cwd: realWorktreePath,
          effort: 'low',
          message: { id: 'm0', model: 'wrong-preexisting', content: [{ type: 'text', text: nonce }] },
        }) + '\n',
        'utf8',
      );
      const preSnapClaude = snapshotHarnessTelemetryFiles({
        harness: 'claude',
        worktreePath: realWorktreePath,
        claudeProjectsDir: claudeDir,
      });
      assert.equal(preSnapClaude.has(preExistingClaude), true);

      // New decoy file with wrong nonce (ignored)
      writeFileSync(
        join(claudeProjDir, 'wrong-nonce.jsonl'),
        JSON.stringify({
          type: 'assistant',
          sessionId: 'decoy-1',
          cwd: realWorktreePath,
          effort: 'low',
          message: { id: 'md', model: 'decoy-model', content: [{ type: 'text', text: 'UG-VERIFY-00000000' }] },
        }) + '\n',
        'utf8',
      );
      // New decoy file with wrong cwd (ignored)
      writeFileSync(
        join(claudeProjDir, 'wrong-cwd.jsonl'),
        JSON.stringify({
          type: 'assistant',
          sessionId: 'decoy-2',
          cwd: '/some/other/repo',
          effort: 'low',
          message: { id: 'mc', model: 'decoy-cwd', content: [{ type: 'text', text: nonce }] },
        }) + '\n',
        'utf8',
      );
      // Real bootstrapped Claude file with zero tool use
      const newClaudeClean = join(claudeProjDir, 'new-clean.jsonl');
      writeFileSync(
        newClaudeClean,
        [
          JSON.stringify({ type: 'user', sessionId: 'prov-cl-1', cwd: realWorktreePath, message: { content: nonce } }),
          JSON.stringify({ type: 'api-request-route', sessionId: 'prov-cl-1', cwd: realWorktreePath, provider: 'customEndpoint' }),
          JSON.stringify({
            type: 'assistant',
            sessionId: 'prov-cl-1',
            cwd: realWorktreePath,
            effort: 'high',
            message: { id: 'm1', model: 'glm-5.3-flash', content: [{ type: 'text', text: 'OK' }], usage: { input_tokens: 50 } },
          }),
        ].join('\n') + '\n',
        'utf8',
      );
      const claudeCleanHit = findBootstrappedSessionMetadata({
        harness: 'claude',
        worktreePath: realWorktreePath,
        sessionId: 'orca-cl-1',
        nonce,
        preExistingFiles: preSnapClaude,
        startedAtMs,
        claudeProjectsDir: claudeDir,
      });
      assert.deepEqual(claudeCleanHit, {
        found: true,
        providerSessionId: 'prov-cl-1',
        model: 'glm-5.3-flash',
        effort: 'high',
        providerHint: 'customEndpoint',
        accountFingerprint: null,
        hasToolUse: false,
        source: 'runtime_telemetry',
      });

      // Claude file with tool_use MUST report hasToolUse: true
      const newClaudeTool = join(claudeProjDir, 'new-tool.jsonl');
      writeFileSync(
        newClaudeTool,
        [
          JSON.stringify({ type: 'user', sessionId: 'prov-cl-2', cwd: realWorktreePath, message: { content: 'UG-VERIFY-toolcase' } }),
          JSON.stringify({
            type: 'assistant',
            sessionId: 'prov-cl-2',
            cwd: realWorktreePath,
            effort: 'high',
            message: {
              id: 'm2',
              model: 'glm-5.3-flash',
              content: [{ type: 'tool_use', id: 'tu_1', name: 'Bash', input: { command: 'ls' } }],
            },
          }),
        ].join('\n') + '\n',
        'utf8',
      );
      const claudeToolHit = findBootstrappedSessionMetadata({
        harness: 'claude',
        worktreePath: realWorktreePath,
        sessionId: 'orca-cl-2',
        nonce: 'UG-VERIFY-toolcase',
        preExistingFiles: preSnapClaude,
        startedAtMs,
        claudeProjectsDir: claudeDir,
      });
      assert.equal(claudeToolHit.found, true);
      assert.equal(claudeToolHit.hasToolUse, true);

      // --- 2. Codex ---
      const codexDir = join(root, 'codex-sessions');
      const codexDayDir = join(codexDir, '2026', '12', '26');
      mkdirSync(codexDayDir, { recursive: true });
      const preExistingCodex = join(codexDayDir, 'rollout-pre.jsonl');
      writeFileSync(
        preExistingCodex,
        JSON.stringify({ type: 'session_meta', payload: { id: 'old-cx', cwd: realWorktreePath, model_provider: 'openai' } }) +
          '\n' +
          JSON.stringify({ type: 'response_item', payload: { type: 'message', content: nonce } }) +
          '\n',
        'utf8',
      );
      const preSnapCodex = snapshotHarnessTelemetryFiles({
        harness: 'codex',
        worktreePath: realWorktreePath,
        codexSessionsDir: codexDir,
      });
      assert.equal(preSnapCodex.has(preExistingCodex), true);

      const newCodexClean = join(codexDayDir, 'rollout-new-clean.jsonl');
      writeFileSync(
        newCodexClean,
        [
          JSON.stringify({ type: 'session_meta', payload: { id: 'prov-cx-1', cwd: realWorktreePath, model_provider: 'openai' } }),
          JSON.stringify({ type: 'event_msg', payload: { type: 'thread_settings_applied', thread_settings: { model: 'gpt-5.3-codex', reasoning_effort: 'high' } } }),
          JSON.stringify({ type: 'response_item', payload: { type: 'message', content: nonce } }),
        ].join('\n') + '\n',
        'utf8',
      );
      const codexCleanHit = findBootstrappedSessionMetadata({
        harness: 'codex',
        worktreePath: realWorktreePath,
        sessionId: 'orca-cx-1',
        nonce,
        preExistingFiles: preSnapCodex,
        startedAtMs,
        codexSessionsDir: codexDir,
      });
      assert.deepEqual(codexCleanHit, {
        found: true,
        providerSessionId: 'prov-cx-1',
        model: 'gpt-5.3-codex',
        effort: 'high',
        providerHint: 'openai',
        accountFingerprint: null,
        hasToolUse: false,
        source: 'runtime_telemetry',
      });

      // Codex file with custom_tool_call MUST report hasToolUse: true
      const newCodexTool = join(codexDayDir, 'rollout-new-tool.jsonl');
      writeFileSync(
        newCodexTool,
        [
          JSON.stringify({ type: 'session_meta', payload: { id: 'prov-cx-2', cwd: realWorktreePath, model_provider: 'openai' } }),
          JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.3-codex', effort: 'high', cwd: realWorktreePath } }),
          JSON.stringify({ type: 'response_item', payload: { type: 'message', content: 'UG-VERIFY-cxtool' } }),
          JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec' } }),
        ].join('\n') + '\n',
        'utf8',
      );
      const codexToolHit = findBootstrappedSessionMetadata({
        harness: 'codex',
        worktreePath: realWorktreePath,
        sessionId: 'orca-cx-2',
        nonce: 'UG-VERIFY-cxtool',
        preExistingFiles: preSnapCodex,
        startedAtMs,
        codexSessionsDir: codexDir,
      });
      assert.equal(codexToolHit.found, true);
      assert.equal(codexToolHit.hasToolUse, true);

      // --- 3. Antigravity: falls back without fabricating effort ---
      const agyDir = join(root, 'agy-sessions');
      mkdirSync(agyDir, { recursive: true });
      const agySid = 'agy-no-effort';
      const agyHash = createHash('sha256').update(agySid).digest('hex').slice(0, 16);
      writeFileSync(
        join(agyDir, `${agyHash}.json`),
        JSON.stringify({ model: 'gemini-pro', provider: 'antigravity', accountFingerprint: 'agy:acct1' }),
        'utf8',
      );
      const agyHit = findBootstrappedSessionMetadata({
        harness: 'antigravity',
        worktreePath: realWorktreePath,
        sessionId: agySid,
        nonce,
        preExistingFiles: new Set(),
        startedAtMs,
        antigravitySessionsDir: agyDir,
      });
      assert.deepEqual(agyHit, {
        found: true,
        providerSessionId: agySid,
        model: 'gemini-pro',
        effort: null,
        providerHint: 'antigravity',
        accountFingerprint: 'agy:acct1',
        hasToolUse: false,
        source: 'runtime_telemetry',
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('Task B2: splits Antigravity model/effort suffixes without guessing and reads Orca transcript.jsonl telemetry', () => {
    assert.deepEqual(splitAntigravityModelAndEffort('gemini-helium-low'), {
      model: 'gemini-helium',
      effort: 'low',
    });
    assert.deepEqual(splitAntigravityModelAndEffort('gemini-4-neon-high'), {
      model: 'gemini-4-neon',
      effort: 'high',
    });
    assert.deepEqual(splitAntigravityModelAndEffort('gemini-4-hydrogen-medium'), {
      model: 'gemini-4-hydrogen',
      effort: 'medium',
    });
    assert.deepEqual(splitAntigravityModelAndEffort('gemini-4-neon-xhigh'), {
      model: 'gemini-4-neon',
      effort: 'xhigh',
    });
    assert.deepEqual(splitAntigravityModelAndEffort('gemini-pro-persistent'), {
      model: 'gemini-pro',
      effort: 'persistent',
    });
    assert.deepEqual(splitAntigravityModelAndEffort('gemini-pro'), {
      model: 'gemini-pro',
      effort: null,
    });
    assert.deepEqual(splitAntigravityModelAndEffort('-high'), {
      model: '-high',
      effort: null,
    });
    assert.deepEqual(splitAntigravityModelAndEffort('   '), {
      model: null,
      effort: null,
    });

    const root = mkdtempSync(join(tmpdir(), 'ug-b2-agy-'));
    try {
      const orcaSessionsDir = join(root, 'agy-sessions');
      const prePath = join(
        orcaSessionsDir,
        'sess-pre',
        'brain',
        'conv-pre',
        '.system_generated',
        'logs',
        'transcript.jsonl',
      );
      mkdirSync(join(prePath, '..'), { recursive: true });
      writeFileSync(
        prePath,
        [
          JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>\nUG-VERIFY-pre00001\n</USER_REQUEST>' }),
          JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-helium-low', input_tokens: 100, output_tokens: 5, content: 'OK' }),
        ].join('\n') + '\n',
        'utf8',
      );

      const startedAtMs = Date.now();
      const preSnap = snapshotHarnessTelemetryFiles({
        harness: 'antigravity',
        worktreePath: null,
        antigravityOrcaSessionsDir: orcaSessionsDir,
      });
      assert.equal(preSnap.has(prePath), true);

      // New clean transcript matching nonce with model+effort suffix
      const cleanPath = join(
        orcaSessionsDir,
        'sess-clean',
        'brain',
        'conv-clean-1',
        '.system_generated',
        'logs',
        'transcript.jsonl',
      );
      mkdirSync(join(cleanPath, '..'), { recursive: true });
      writeFileSync(
        cleanPath,
        [
          JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>\nUG-VERIFY-clean123\n</USER_REQUEST>' }),
          JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-helium-medium', input_tokens: 17378, output_tokens: 44, content: 'OK' }),
        ].join('\n') + '\n',
        'utf8',
      );

      const cleanHit = findBootstrappedSessionMetadata({
        harness: 'antigravity',
        worktreePath: null,
        sessionId: 'orca-agy-1',
        nonce: 'UG-VERIFY-clean123',
        preExistingFiles: preSnap,
        startedAtMs,
        antigravityOrcaSessionsDir: orcaSessionsDir,
      });
      assert.deepEqual(cleanHit, {
        found: true,
        providerSessionId: 'conv-clean-1',
        model: 'gemini-helium',
        effort: 'medium',
        providerHint: 'antigravity',
        accountFingerprint: null,
        hasToolUse: false,
        source: 'runtime_telemetry',
      });

      // Pre-existing file MUST be ignored even with exact nonce match
      const preIgnored = findBootstrappedSessionMetadata({
        harness: 'antigravity',
        worktreePath: null,
        sessionId: 'orca-agy-pre',
        nonce: 'UG-VERIFY-pre00001',
        preExistingFiles: preSnap,
        startedAtMs,
        antigravityOrcaSessionsDir: orcaSessionsDir,
      });
      assert.equal(preIgnored.found, false);

      // Model with NO effort suffix -> effort: null (never guessed)
      const noSuffixPath = join(
        orcaSessionsDir,
        'sess-nosuffix',
        'brain',
        'conv-nosuffix',
        '.system_generated',
        'logs',
        'transcript.jsonl',
      );
      mkdirSync(join(noSuffixPath, '..'), { recursive: true });
      writeFileSync(
        noSuffixPath,
        [
          JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>\nUG-VERIFY-nosuff1\n</USER_REQUEST>' }),
          JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-pro', input_tokens: 500, output_tokens: 10, content: 'OK' }),
        ].join('\n') + '\n',
        'utf8',
      );
      const noSuffixHit = findBootstrappedSessionMetadata({
        harness: 'antigravity',
        worktreePath: null,
        sessionId: 'orca-agy-nosuff',
        nonce: 'UG-VERIFY-nosuff1',
        preExistingFiles: preSnap,
        startedAtMs,
        antigravityOrcaSessionsDir: orcaSessionsDir,
      });
      assert.equal(noSuffixHit.found, true);
      assert.equal(noSuffixHit.model, 'gemini-pro');
      assert.equal(noSuffixHit.effort, null);
      assert.equal(noSuffixHit.hasToolUse, false);

      // Non-empty tool_calls array -> hasToolUse: true
      const toolCallsPath = join(
        orcaSessionsDir,
        'sess-tool',
        'brain',
        'conv-tool',
        '.system_generated',
        'logs',
        'transcript.jsonl',
      );
      mkdirSync(join(toolCallsPath, '..'), { recursive: true });
      writeFileSync(
        toolCallsPath,
        [
          JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>\nUG-VERIFY-tool123\n</USER_REQUEST>' }),
          JSON.stringify({
            type: 'PLANNER_RESPONSE',
            model: 'gemini-4-neon-high',
            tool_calls: [{ name: 'run_command', args: { CommandLine: 'ls' } }],
          }),
        ].join('\n') + '\n',
        'utf8',
      );
      const toolHit = findBootstrappedSessionMetadata({
        harness: 'antigravity',
        worktreePath: null,
        sessionId: 'orca-agy-tool',
        nonce: 'UG-VERIFY-tool123',
        preExistingFiles: preSnap,
        startedAtMs,
        antigravityOrcaSessionsDir: orcaSessionsDir,
      });
      assert.equal(toolHit.found, true);
      assert.equal(toolHit.model, 'gemini-4-neon');
      assert.equal(toolHit.effort, 'high');
      assert.equal(toolHit.hasToolUse, true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('reads Orca Antigravity transcript.jsonl incrementally by deterministic sha256(orcaSessionId) hash with exact token separation and zero content retention', () => {
    const root = mkdtempSync(join(tmpdir(), 'ug-agy-passive-'));
    try {
      const orcaSessionsDir = join(root, 'agy-sessions');
      const orcaSessionId = 'b8226746-b5b4-47e0-846f-cc2fac502093';
      const hash32 = computeAntigravityOrcaSessionHash(orcaSessionId);
      assert.equal(hash32, '38b36c469fe49e106213d1a65be1e21b');

      const transcriptPath = join(
        orcaSessionsDir,
        hash32!,
        'brain',
        'conv-1',
        '.system_generated',
        'logs',
        'transcript.jsonl',
      );
      mkdirSync(join(transcriptPath, '..'), { recursive: true });
      writeFileSync(
        transcriptPath,
        [
          JSON.stringify({
            step_index: 10,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: '2026-12-30T06:00:00Z',
            model: 'gemini-4-neon-xhigh',
            input_tokens: 10_000,
            cache_read_tokens: 40_000,
            output_tokens: 500,
            thinking: 'TOP_SECRET_THOUGHT',
            tool_calls: [
              { name: 'read_file', args: { Path: '/repo/docs/HANDOFF.md' } },
              { name: 'read_file', args: { Path: '/repo/src/index.ts' } },
            ],
          }),
          // Duplicate step_index 10 must NOT double count
          JSON.stringify({
            step_index: 10,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: '2026-12-30T06:00:01Z',
            model: 'gemini-4-neon-xhigh',
            input_tokens: 10_000,
            cache_read_tokens: 40_000,
            output_tokens: 500,
          }),
          JSON.stringify({
            step_index: 11,
            type: 'CHECKPOINT',
            created_at: '2026-12-30T06:05:00Z',
          }),
        ].join('\n') + '\n',
        'utf8',
      );

      const found = findNewestAntigravityTranscriptForOrcaSession(orcaSessionId, orcaSessionsDir);
      assert.ok(found);
      assert.equal(found.convId, 'conv-1');
      assert.equal(found.scratchKey, hash32);

      const r1 = readAntigravityOrcaSessionContext(found.path, {
        orcaSessionId,
        scratchKey: found.scratchKey,
        worktreeId: '/repo/usage-guard',
        projectId: '/repo/usage-guard',
      });
      assert.equal(r1.observation.provenance.source, 'antigravity-orca-transcript');
      assert.equal(r1.observation.provenance.confidence, 'measured');
      assert.equal(r1.observation.correlation.provider, 'antigravity');
      assert.equal(r1.observation.correlation.sessionId, orcaSessionId);
      assert.equal(r1.observation.correlation.model, 'gemini-4-neon');
      assert.equal(r1.observation.correlation.effort, 'xhigh');
      assert.equal(r1.observation.currentContextTokens, 50_000);
      assert.equal(r1.observation.cache.cacheReadTokens, 40_000);
      assert.equal(r1.observation.cache.uncachedInputTokens, 10_000);
      assert.equal(r1.observation.cache.cacheHitRatio, 0.8);
      assert.equal(r1.observation.cumulativeSessionTokens.total, 50_500);
      assert.equal(r1.observation.compactionCount, 1);
      assert.equal(r1.observation.docReads?.mdReadCalls, 1);
      assert.equal(r1.observation.observedScratchKey, hash32);
      // Zero secret/content/path leakage
      assert.equal(JSON.stringify(r1.observation).includes('TOP_SECRET_THOUGHT'), false);
      assert.equal(JSON.stringify(r1.observation).includes('HANDOFF.md'), false);

      // Incremental append
      appendFileSync(
        found.path,
        JSON.stringify({
          step_index: 12,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-30T06:10:00Z',
          model: 'gemini-4-neon-xhigh',
          input_tokens: 5_000,
          cache_read_tokens: 55_000,
          output_tokens: 800,
        }) + '\n',
        'utf8',
      );
      const r2 = readAntigravityOrcaSessionContext(
        found.path,
        {
          orcaSessionId,
          scratchKey: found.scratchKey,
          worktreeId: '/repo/usage-guard',
          projectId: '/repo/usage-guard',
        },
        r1.cursor,
        r1.state,
      );
      assert.equal(r2.observation.currentContextTokens, 60_000);
      assert.equal(r2.observation.cumulativeSessionTokens.input, 15_000);
      assert.equal(r2.observation.cumulativeSessionTokens.cacheRead, 95_000);
      assert.equal(r2.observation.cumulativeSessionTokens.output, 1_300);
      assert.equal(r2.observation.cumulativeSessionTokens.total, 111_300);
      assert.equal(r2.observation.compactionCount, 1);

      // Direct line parser also handles missing tokens as null (never 0)
      const emptyParse = parseAntigravityTranscriptContextLines(
        [JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-pro' })],
        { orcaSessionId },
      );
      assert.equal(emptyParse.observation.currentContextTokens, null);
      assert.equal(emptyParse.observation.cumulativeSessionTokens.total, null);
      assert.equal(emptyParse.observation.provenance.confidence, 'unknown');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
