import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  parseClaudeJsonlLines,
  readClaudeSessionContext,
} from '../src/adapters/context/telemetry.ts';
import {
  extractScratchKeyFromPaneKey,
  parseAgentSessionMetadata,
} from '../src/adapters/execution/orchestration-cli.ts';
import {
  buildPilotLedgerFileName,
  buildTemporalConditions,
  computeIntervalDelta,
  PilotTelemetryRecorder,
  rehydrateLastWatermarkFromFile,
  sanitizeActiveTaskTitles,
  sanitizeProjectSlug,
  summarizePilotTelemetry,
  type PilotTelemetryConditions,
  type PilotTelemetryCumulative,
  type PilotTelemetrySample,
  type PilotTelemetryWatermark,
} from '../src/core/pilot-telemetry.ts';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function makeCumulative(overrides?: Partial<PilotTelemetryCumulative>): PilotTelemetryCumulative {
  return {
    input: 1000,
    output: 200,
    cacheRead: 4000,
    cacheWrite: 500,
    total: 5700,
    compactionCount: 1,
    mdReadCalls: 2,
    mdReadChars: 4000,
    mdReadApproxTokens: 1000,
    ...overrides,
  };
}

describe('Pilot telemetry & multi-session attribution primitives', () => {
  it('extractScratchKeyFromPaneKey parses valid structured-agent-session paneKeys only', () => {
    assert.equal(
      extractScratchKeyFromPaneKey(
        'structured-agent-session-abc123:01234567-89AB-CDEF-0123-456789ABCDEF',
      ),
      '0123456789abcdef0123456789abcdef',
    );
    assert.equal(
      extractScratchKeyFromPaneKey(
        'structured-agent-session-sess_1:fedcba9876543210fedcba9876543210',
      ),
      'fedcba9876543210fedcba9876543210',
    );
    assert.equal(extractScratchKeyFromPaneKey('terminal-1:01234567-89ab-cdef-0123-456789abcdef'), null);
    assert.equal(extractScratchKeyFromPaneKey('structured-agent-session-abc:not-a-uuid'), null);
    assert.equal(extractScratchKeyFromPaneKey('structured-agent-session-abc'), null);
    assert.equal(extractScratchKeyFromPaneKey(null), null);
    assert.equal(extractScratchKeyFromPaneKey(undefined), null);
  });

  it('parseAgentSessionMetadata preserves paneKey when present', () => {
    const sessions = parseAgentSessionMetadata({
      sessions: [
        {
          orcaSessionId: 's_1',
          paneKey: 'structured-agent-session-s_1:11112222-3333-4444-5555-666677778888',
          worktreeId: 'wt::/repo',
        },
        {
          orcaSessionId: 's_2',
          worktreeId: 'wt::/repo',
        },
      ],
    });
    assert.equal(
      sessions.get('s_1')?.paneKey,
      'structured-agent-session-s_1:11112222-3333-4444-5555-666677778888',
    );
    assert.equal(sessions.get('s_2')?.paneKey, null);
  });

  it('Claude JSONL tracks observedScratchKey and incremental .md reads without storing paths', () => {
    const scratchHex = '0A1B2C3D4E5F67890123456789ABCDEF';
    const lines = [
      JSON.stringify({
        type: 'assistant',
        sessionId: 'sess_md_1',
        cwd: `/Users/dev/Library/Application Support/orca/chat-scratch/${scratchHex}/sub`,
        timestamp: 1_800_000_000_000,
        message: {
          id: 'msg_1',
          model: 'glm-5.3',
          usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 400 },
          content: [{ type: 'text', text: 'Let me check docs.' }],
        },
      }),
      // Streaming chunk sharing same message.id with NO usage carrying tool_use for .md
      JSON.stringify({
        type: 'assistant',
        sessionId: 'sess_md_1',
        timestamp: 1_800_000_000_100,
        message: {
          id: 'msg_1',
          content: [
            { type: 'tool_use', id: 'tu_md_1', name: 'Read', input: { file_path: '/repo/docs/HANDOFF.md' } },
            { type: 'tool_use', id: 'tu_md_2', name: 'read', input: { path: '/repo/README.MD' } },
            { type: 'tool_use', id: 'tu_code_1', name: 'Read', input: { file_path: '/repo/src/index.ts' } },
            { type: 'tool_use', id: 'tu_bash_1', name: 'Bash', input: { file_path: '/repo/notes.md' } },
          ],
        },
      }),
      // User tool_results: string + text-block array + non-md
      JSON.stringify({
        type: 'user',
        sessionId: 'sess_md_1',
        timestamp: 1_800_000_000_200,
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 'tu_md_1', content: 'a'.repeat(1001) },
            {
              type: 'tool_result',
              tool_use_id: 'tu_md_2',
              content: [
                { type: 'text', text: 'b'.repeat(400) },
                { type: 'text', text: 'c'.repeat(200) },
              ],
            },
            { type: 'tool_result', tool_use_id: 'tu_code_1', content: 'z'.repeat(9999) },
            { type: 'tool_result', tool_use_id: 'tu_bash_1', content: 'y'.repeat(9999) },
          ],
        },
      }),
    ];

    const { observation, state } = parseClaudeJsonlLines(lines, { provider: 'zai-glm' });
    assert.equal(observation.observedScratchKey, scratchHex.toLowerCase());
    assert.deepEqual(observation.docReads, {
      mdReadCalls: 2,
      mdReadChars: 1601,
      mdReadApproxTokens: Math.ceil(1001 / 4) + Math.ceil(600 / 4),
    });
    assert.equal(state.pendingMdReadIds?.length, 0);
    // Secret/path hygiene: neither observation nor state retains file paths
    assert.equal(JSON.stringify(observation).includes('HANDOFF.md'), false);
    assert.equal(JSON.stringify(state).includes('HANDOFF.md'), false);

    // Session ID rollover MUST reset scratchKey, .md counters, and pending IDs
    const rolled = parseClaudeJsonlLines(
      [
        JSON.stringify({
          type: 'assistant',
          sessionId: 'sess_md_2',
          timestamp: 1_800_000_001_000,
          message: {
            id: 'msg_2',
            model: 'glm-5.3',
            content: [{ type: 'tool_use', id: 'tu_new', name: 'Read', input: { file_path: 'docs/a.md' } }],
          },
        }),
      ],
      { provider: 'zai-glm' },
      state,
    );
    assert.equal(rolled.observation.observedScratchKey, null);
    assert.deepEqual(rolled.observation.docReads, {
      mdReadCalls: 0,
      mdReadChars: 0,
      mdReadApproxTokens: 0,
    });
    assert.deepEqual(rolled.state.pendingMdReadIds, ['tu_new']);
  });

  it('Claude JSONL enforces FIFO eviction of pending .md read IDs at 256 entries and resets on truncation', () => {
    const dir = createTempDir('ug-md-fifo-');
    const file = join(dir, 'sess.jsonl');
    const useLines: string[] = [];
    for (let i = 0; i < 260; i += 1) {
      useLines.push(
        JSON.stringify({
          type: 'assistant',
          sessionId: 'sess_fifo',
          timestamp: 1_800_000_000_000 + i,
          message: {
            id: `m_${i}`,
            content: [{ type: 'tool_use', id: `tu_${i}`, name: 'Read', input: { file_path: 'x.md' } }],
          },
        }),
      );
    }
    // tu_0..tu_3 should be evicted; tu_4 and tu_259 should remain
    useLines.push(
      JSON.stringify({
        type: 'user',
        sessionId: 'sess_fifo',
        timestamp: 1_800_000_001_000,
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 'tu_0', content: 'evicted' },
            { type: 'tool_result', tool_use_id: 'tu_4', content: 'kept' },
            { type: 'tool_result', tool_use_id: 'tu_259', content: 'newest' },
          ],
        },
      }),
    );
    writeFileSync(file, `${useLines.join('\n')}\n`, 'utf8');
    const r1 = readClaudeSessionContext(file, { provider: 'zai-glm' });
    assert.equal(r1.observation.docReads?.mdReadCalls, 2);
    assert.equal(r1.observation.docReads?.mdReadChars, 'kept'.length + 'newest'.length);

    // Truncate/rewrite resets counters cleanly
    writeFileSync(
      file,
      `${JSON.stringify({
        type: 'assistant',
        sessionId: 'sess_fifo',
        timestamp: 1_800_000_010_000,
        message: { id: 'm_reset', content: [] },
      })}\n`,
      'utf8',
    );
    const r2 = readClaudeSessionContext(file, { provider: 'zai-glm' }, r1.cursor, r1.state);
    assert.equal(r2.truncated, true);
    assert.deepEqual(r2.observation.docReads, {
      mdReadCalls: 0,
      mdReadChars: 0,
      mdReadApproxTokens: 0,
    });
  });

  it('computeIntervalDelta strictly separates cumulative totals from interval consumption and rejects resets', () => {
    const prev: PilotTelemetryWatermark = {
      timestamp: 1_000_000,
      sessionId: 'sess_a',
      cumulative: makeCumulative(),
      completedCount: 1,
      failedCount: 0,
      zeroChangeSkips: 2,
      advisoryAction: 'continue',
    };

    // First sample (no prior watermark) -> null deltas, counterResetDetected: false
    const first = computeIntervalDelta(null, {
      timestamp: 1_000_000,
      sessionId: 'sess_a',
      cumulative: makeCumulative(),
    });
    assert.equal(first.inputDelta, null);
    assert.equal(first.totalDelta, null);
    assert.equal(first.counterResetDetected, false);

    // Monotonic same session -> exact deltas & interval cache hit ratio
    const mono = computeIntervalDelta(prev, {
      timestamp: 1_060_000,
      sessionId: 'sess_a',
      cumulative: makeCumulative({
        input: 1200,
        output: 300,
        cacheRead: 4600,
        cacheWrite: 700,
        total: 6800,
        compactionCount: 2,
        mdReadCalls: 3,
        mdReadChars: 4800,
        mdReadApproxTokens: 1200,
      }),
    });
    assert.equal(mono.counterResetDetected, false);
    assert.equal(mono.durationMs, 60_000);
    assert.equal(mono.inputDelta, 200);
    assert.equal(mono.outputDelta, 100);
    assert.equal(mono.cacheReadDelta, 600);
    assert.equal(mono.cacheWriteDelta, 200);
    assert.equal(mono.totalDelta, 1100);
    assert.equal(mono.intervalCacheHitRatio, 600 / (200 + 600 + 200));
    assert.equal(mono.compactionDelta, 1);
    assert.equal(mono.mdReadCallsDelta, 1);
    assert.equal(mono.mdReadCharsDelta, 800);
    assert.equal(mono.mdReadApproxTokensDelta, 200);

    // Session changed -> null deltas, counterResetDetected: true
    const switched = computeIntervalDelta(prev, {
      timestamp: 1_120_000,
      sessionId: 'sess_b',
      cumulative: makeCumulative({ input: 50, total: 50 }),
    });
    assert.equal(switched.counterResetDetected, true);
    assert.equal(switched.inputDelta, null);
    assert.equal(switched.totalDelta, null);

    // Counter decreased (cursor/tail-seek/inode reset) -> ALL deltas null, never negative
    const decreased = computeIntervalDelta(prev, {
      timestamp: 1_120_000,
      sessionId: 'sess_a',
      cumulative: makeCumulative({ input: 500 }),
    });
    assert.equal(decreased.counterResetDetected, true);
    assert.equal(decreased.inputDelta, null);
    assert.equal(decreased.outputDelta, null);
    assert.equal(decreased.totalDelta, null);
    assert.equal(decreased.mdReadCallsDelta, null);

    // Clock moved backwards -> reset
    const backClock = computeIntervalDelta(prev, {
      timestamp: 999_000,
      sessionId: 'sess_a',
      cumulative: makeCumulative({ input: 1100 }),
    });
    assert.equal(backClock.counterResetDetected, true);
    assert.equal(backClock.durationMs, null);

    // First appearance of previously null counter -> null delta (no bogus cumulative spike)
    const nullPrev: PilotTelemetryWatermark = {
      ...prev,
      cumulative: makeCumulative({ mdReadCalls: null, mdReadChars: null, mdReadApproxTokens: null }),
    };
    const appeared = computeIntervalDelta(nullPrev, {
      timestamp: 1_060_000,
      sessionId: 'sess_a',
      cumulative: makeCumulative({ mdReadCalls: 50, mdReadChars: 50000, mdReadApproxTokens: 12500 }),
    });
    assert.equal(appeared.counterResetDetected, false);
    assert.equal(appeared.mdReadCallsDelta, null);
    assert.equal(appeared.mdReadCharsDelta, null);
    assert.equal(appeared.mdReadApproxTokensDelta, null);
  });

  it('PilotTelemetryRecorder enforces permissions, throttling, forced transitions, rehydration, rotation, and collision-safe names', () => {
    const dir = createTempDir('ug-pilot-dir-');
    const metricsDir = join(dir, 'metrics');
    const rootA = '/Volumes/Dev/proj-a/app';
    const rootB = '/Volumes/Dev/proj-b/app';
    assert.equal(sanitizeProjectSlug('My Repo!'), 'my-repo');
    assert.notEqual(buildPilotLedgerFileName(rootA), buildPilotLedgerFileName(rootB));

    const recorder = new PilotTelemetryRecorder({
      dir: metricsDir,
      minWriteIntervalMs: 60_000,
      maxFileBytes: 1800,
    });

    const baseInput = (overrides?: Partial<Parameters<PilotTelemetryRecorder['record']>[0]>) => ({
      timestamp: 1_800_000_000_000,
      projectId: rootA,
      attribution: 'exact_session' as const,
      sessionId: 'sess_1',
      harness: 'claude',
      provider: 'zai-glm',
      model: 'glm-5.3',
      effort: null,
      occupancy: { currentContextTokens: 50_000, modelContextWindow: 200_000, occupancyRatio: 0.25 },
      cumulative: makeCumulative(),
      providerUsage: [{ provider: 'zai-glm', freshness: 'fresh', windows: [{ windowId: 'zai-glm:5h', usedPercent: 20, resetsAt: null }] }],
      tasks: {
        runId: 'run_1',
        totalTasks: 5,
        completedCount: 1,
        failedCount: 0,
        inProgressCount: 1,
        pendingCount: 3,
        activeWorkersCount: 1,
      },
      advisory: { action: 'continue', reason: 'ok', autoRotationDisabled: true },
      overhead: { tickDurationMs: 12.5, handoffSyncDurationMs: 4.2, zeroChangeSkips: 1, aiCallsMade: 0 },
      otherWorkspaceSessions: { count: 0, sessions: [] },
      ...overrides,
    });

    // 1. Initial write
    const r1 = recorder.record(baseInput());
    assert.equal(r1.written, true);
    assert.equal(r1.sample.interval.totalDelta, null);
    assert.equal(statSync(metricsDir).mode & 0o777, 0o700);
    assert.equal(statSync(r1.filePath).mode & 0o777, 0o600);
    assert.equal(statSync(join(metricsDir, 'index.json')).mode & 0o777, 0o600);

    // 2. Throttled write within 60s with no task/advisory change
    const r2 = recorder.record(
      baseInput({
        timestamp: 1_800_000_010_000,
        cumulative: makeCumulative({ input: 1100, total: 5800 }),
      }),
    );
    assert.equal(r2.written, false);

    // 3. Forced write on task completion delta
    const r3 = recorder.record(
      baseInput({
        timestamp: 1_800_000_015_000,
        cumulative: makeCumulative({ input: 1250, output: 250, cacheRead: 4200, cacheWrite: 600, total: 6300 }),
        tasks: {
          runId: 'run_1',
          totalTasks: 5,
          completedCount: 2,
          failedCount: 0,
          inProgressCount: 0,
          pendingCount: 3,
          activeWorkersCount: 0,
        },
      }),
    );
    assert.equal(r3.written, true);
    assert.equal(r3.sample.tasks.completedDelta, 1);
    assert.equal(r3.sample.interval.inputDelta, 250);
    assert.equal(r3.sample.interval.totalDelta, 600);

    // 4. Rehydration on fresh recorder instance (simulated plugin restart)
    const restarted = new PilotTelemetryRecorder({
      dir: metricsDir,
      minWriteIntervalMs: 60_000,
      maxFileBytes: 1800,
    });
    const rehydrated = rehydrateLastWatermarkFromFile(r1.filePath);
    assert.equal(rehydrated?.sessionId, 'sess_1');
    assert.equal(rehydrated?.cumulative.input, 1250);

    const r4 = restarted.record(
      baseInput({
        timestamp: 1_800_000_090_000,
        cumulative: makeCumulative({ input: 1450, output: 300, cacheRead: 5000, cacheWrite: 600, total: 7350 }),
        tasks: {
          runId: 'run_1',
          totalTasks: 5,
          completedCount: 2,
          failedCount: 0,
          inProgressCount: 0,
          pendingCount: 3,
          activeWorkersCount: 0,
        },
        advisory: { action: 'rotate_at_boundary', reason: 'high_ctx', autoRotationDisabled: true },
        overhead: { tickDurationMs: 15.5, handoffSyncDurationMs: 5.8, zeroChangeSkips: 4, aiCallsMade: 1 },
      }),
    );
    assert.equal(r4.written, true);
    assert.equal(r4.rotated, true);
    assert.equal(existsSync(r1.filePath.replace(/\.ndjson$/, '.1.ndjson')), true);
    assert.equal(r4.sample.interval.inputDelta, 200);
    assert.equal(r4.sample.interval.totalDelta, 1050);

    // 5. Summarize samples (aggregating ONLY non-null deltas)
    const lines = [
      ...readFileSync(r1.filePath.replace(/\.ndjson$/, '.1.ndjson'), 'utf8').trim().split('\n'),
      ...readFileSync(r1.filePath, 'utf8').trim().split('\n'),
    ].map((l) => JSON.parse(l) as PilotTelemetrySample);
    const summary = summarizePilotTelemetry(lines);
    assert.equal(summary.samplesCount, 3);
    assert.equal(summary.intervalInputTokens, 450);
    assert.equal(summary.intervalOutputTokens, 100);
    assert.equal(summary.intervalCacheReadTokens, 1000);
    assert.equal(summary.intervalCacheWriteTokens, 100);
    assert.equal(summary.intervalTotalTokens, 1650);
    assert.equal(summary.intervalCacheHitRatio, 1000 / (450 + 1000 + 100));
    assert.equal(summary.tasksCompletedDelta, 1);
    assert.equal(summary.zeroChangeSkipsDelta, 3);
    assert.equal(summary.docOrgAiCalls, 1);
    assert.equal(summary.monitoringAiCalls, 0);
    assert.equal(summary.ambiguousAttributionCount, 0);
    assert.equal(summary.attributionBreakdown.exact_session, 3);
  });

  it('scripts/pilot-metrics-report.mjs streams JSONL, overlays git & ledger, writes baseline, and prints caveats', () => {
    const root = createTempDir('ug-report-');
    const repo = join(root, 'repo');
    const jsonl = join(root, 'session.jsonl');
    const ledger = join(root, 'ledger.ndjson');
    const baseline = join(root, 'out', 'baseline.json');

    execFileSync('mkdir', ['-p', join(repo, 'docs'), join(repo, 'src')]);
    execFileSync('git', ['-C', repo, 'init', '-b', 'main'], { stdio: 'ignore' });
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com']);
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test']);

    // Pre-adoption doc-only commit
    writeFileSync(join(repo, 'docs', 'notes.md'), '# pre\n', 'utf8');
    execFileSync('git', ['-C', repo, 'add', '.']);
    execFileSync('git', ['-C', repo, 'commit', '-m', 'pre docs'], {
      env: { ...process.env, GIT_AUTHOR_DATE: '2026-12-26T10:00:00+09:00', GIT_COMMITTER_DATE: '2026-12-26T10:00:00+09:00' },
      stdio: 'ignore',
    });

    // Post-adoption code commit
    writeFileSync(join(repo, 'src', 'app.ts'), 'export const x = 1;\n', 'utf8');
    execFileSync('git', ['-C', repo, 'add', '.']);
    execFileSync('git', ['-C', repo, 'commit', '-m', 'post code'], {
      env: { ...process.env, GIT_AUTHOR_DATE: '2026-12-26T18:00:00+09:00', GIT_COMMITTER_DATE: '2026-12-26T18:00:00+09:00' },
      stdio: 'ignore',
    });

    const adoptionIso = '2026-12-26T17:36:38+09:00';
    const nowIso = '2026-12-26T19:00:00+09:00';
    const adoptionMs = Date.parse(adoptionIso);

    const jsonlLines = [
      // Pre-adoption turn + compaction + .md read
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-26T12:00:00+09:00',
        message: {
          id: 'pre_m1',
          usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 4000, cache_creation_input_tokens: 500 },
          content: [{ type: 'tool_use', id: 'pre_tu1', name: 'Read', input: { file_path: 'docs/big.md' } }],
        },
      }),
      // Duplicate chunk for same message.id should NOT double-count usage
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-26T12:00:01+09:00',
        message: {
          id: 'pre_m1',
          usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 4000, cache_creation_input_tokens: 500 },
        },
      }),
      JSON.stringify({
        type: 'user',
        timestamp: '2026-12-26T12:00:02+09:00',
        message: { content: [{ type: 'tool_result', tool_use_id: 'pre_tu1', content: 'x'.repeat(400) }] },
      }),
      JSON.stringify({
        type: 'system',
        subtype: 'compact_boundary',
        uuid: 'pre_c1',
        timestamp: '2026-12-26T13:00:00+09:00',
      }),
      // Post-adoption turn + .md read
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-26T18:10:00+09:00',
        message: {
          id: 'post_m1',
          usage: { input_tokens: 200, output_tokens: 100, cache_read_input_tokens: 1800, cache_creation_input_tokens: 0 },
          content: [{ type: 'tool_use', id: 'post_tu1', name: 'Read', input: { path: 'docs/HANDOFF.md' } }],
        },
      }),
      JSON.stringify({
        type: 'user',
        timestamp: '2026-12-26T18:10:01+09:00',
        message: { content: [{ type: 'tool_result', tool_use_id: 'post_tu1', content: 'y'.repeat(120) }] },
      }),
    ];
    writeFileSync(jsonl, `${jsonlLines.join('\n')}\n`, 'utf8');

    const ledgerSamples = [
      {
        schemaVersion: 1,
        timestamp: adoptionMs + 60_000,
        attribution: 'ambiguous_multi_session',
        tasks: { completedDelta: 0, failedDelta: 0 },
        overhead: { tickDurationMs: 10, handoffSyncDurationMs: 4, zeroChangeSkipsDelta: 2, aiCallsMade: 0, monitoringAiCalls: 0 },
      },
      {
        schemaVersion: 1,
        timestamp: adoptionMs + 120_000,
        attribution: 'scratch_key',
        tasks: { completedDelta: 2, failedDelta: 1 },
        overhead: { tickDurationMs: 20, handoffSyncDurationMs: 6, zeroChangeSkipsDelta: 1, aiCallsMade: 1, monitoringAiCalls: 0 },
      },
    ];
    writeFileSync(ledger, `${ledgerSamples.map((s) => JSON.stringify(s)).join('\n')}\n`, 'utf8');

    const scriptPath = join(process.cwd(), 'scripts', 'pilot-metrics-report.mjs');
    const jsonOut = execFileSync(
      'node',
      [
        scriptPath,
        '--project',
        repo,
        '--jsonl',
        jsonl,
        '--adoption-iso',
        adoptionIso,
        '--now-iso',
        nowIso,
        '--window-hours',
        '24',
        '--ledger',
        ledger,
        '--write-baseline',
        baseline,
        '--json',
      ],
      { encoding: 'utf8' },
    );

    const report = JSON.parse(jsonOut);
    assert.equal(report.preAdoption.turns, 1);
    assert.equal(report.preAdoption.intervalInputTokens, 1000);
    assert.equal(report.preAdoption.compactionsCount, 1);
    assert.equal(report.preAdoption.mdReadCalls, 1);
    assert.equal(report.preAdoption.mdReadChars, 400);
    assert.equal(report.preAdoption.mdReadApproxTokens, 100);
    assert.equal(report.preAdoption.commitsCount, 1);
    assert.equal(report.preAdoption.docOnlyCommitsCount, 1);
    assert.equal(report.preAdoption.codeCommitsCount, 0);

    assert.equal(report.postAdoption.turns, 1);
    assert.equal(report.postAdoption.intervalInputTokens, 200);
    assert.equal(report.postAdoption.intervalCacheHitRatio, 0.9);
    assert.equal(report.postAdoption.mdReadCalls, 1);
    assert.equal(report.postAdoption.mdReadChars, 120);
    assert.equal(report.postAdoption.mdReadApproxTokens, 30);
    assert.equal(report.postAdoption.commitsCount, 1);
    assert.equal(report.postAdoption.docOnlyCommitsCount, 0);
    assert.equal(report.postAdoption.codeCommitsCount, 1);

    assert.equal(report.ledgerOverlay.samplesCount, 2);
    assert.equal(report.ledgerOverlay.ambiguousAttributionCount, 1);
    assert.equal(report.ledgerOverlay.tasksCompletedDelta, 2);
    assert.equal(report.ledgerOverlay.tasksFailedDelta, 1);
    assert.equal(report.ledgerOverlay.avgTickOverheadMs, 15);
    assert.equal(report.ledgerOverlay.avgHandoffSyncMs, 5);
    assert.equal(report.ledgerOverlay.zeroChangeSkipsDelta, 3);
    assert.equal(report.ledgerOverlay.docOrgAiCalls, 1);
    assert.equal(report.ledgerOverlay.monitoringAiCalls, 0);
    assert.ok(Array.isArray(report.caveats) && report.caveats.length >= 3);
    assert.equal(existsSync(baseline), true);

    const textOut = execFileSync(
      'node',
      [
        scriptPath,
        '--project',
        repo,
        '--jsonl',
        jsonl,
        '--adoption-iso',
        adoptionIso,
        '--now-iso',
        nowIso,
        '--ledger',
        ledger,
      ],
      { encoding: 'utf8' },
    );
    assert.match(textOut, /Methodological Caveats/);
    assert.match(textOut, /differing measurement conditions/);
    assert.match(textOut, /Conditions Breakdown/);
    assert.match(textOut, /Ambiguous attributions:\s+1/);
    assert.match(textOut, /Monitoring AI calls:\s+0/);
    assert.equal(report.ledgerOverlay.conditionsBreakdown.distinctConditionBuckets, 1);
    assert.equal(report.ledgerOverlay.conditionsBreakdown.byProjectMode.unknown, 2);
  });

  it('buildTemporalConditions derives deterministic local calendar and time buckets', () => {
    const satMorning = buildTemporalConditions(Date.parse('2026-12-26T08:15:00+09:00'), 'Asia/Tokyo');
    assert.deepEqual(satMorning, {
      localTimezone: 'Asia/Tokyo',
      localDate: '2026-12-26',
      dayOfWeek: 'Sat',
      dayOfWeekIndex: 6,
      isWeekend: true,
      localHour: 8,
      timeBucket: '06-11',
    });

    const sunNight = buildTemporalConditions(Date.parse('2026-12-27T02:00:00+09:00'), 'Asia/Tokyo');
    assert.equal(sunNight.dayOfWeek, 'Sun');
    assert.equal(sunNight.dayOfWeekIndex, 0);
    assert.equal(sunNight.isWeekend, true);
    assert.equal(sunNight.localHour, 2);
    assert.equal(sunNight.timeBucket, '00-05');

    const monAfternoon = buildTemporalConditions(Date.parse('2026-12-28T13:30:00+09:00'), 'Asia/Tokyo');
    assert.equal(monAfternoon.dayOfWeek, 'Mon');
    assert.equal(monAfternoon.isWeekend, false);
    assert.equal(monAfternoon.timeBucket, '12-17');

    const monEvening = buildTemporalConditions(Date.parse('2026-12-28T20:00:00+09:00'), 'Asia/Tokyo');
    assert.equal(monEvening.timeBucket, '18-23');

    const invalidFallback = buildTemporalConditions(Date.parse('2026-12-28T10:00:00Z'), 'Invalid/Zone');
    assert.equal(invalidFallback.localTimezone, 'UTC');
    assert.equal(invalidFallback.localHour, 10);
  });

  it('sanitizeActiveTaskTitles redacts secrets/emails, strips control chars, and caps count & length', () => {
    const sanitized = sanitizeActiveTaskTitles([
      'Fix auth api_key=sk-supersecret1234567890\nfor user@example.com',
      '   ',
      'B'.repeat(120),
      'Third task with Bearer abcdefghijklmnop',
      'Fourth task must be dropped',
    ]);
    assert.equal(sanitized.length, 3);
    assert.equal(sanitized[0]!.includes('sk-supersecret'), false);
    assert.equal(sanitized[0]!.includes('user@example.com'), false);
    assert.equal(sanitized[0]!.includes('\n'), false);
    assert.equal(sanitized[0]!.includes('[REDACTED]'), true);
    assert.equal(sanitized[1]!.length, 80);
    assert.equal(sanitized[2]!.includes('abcdefghijklmnop'), false);
    assert.equal(sanitized[2]!.includes('[REDACTED]'), true);
  });

  it('supports backward-compatible legacy samples without conditions and aggregates conditionsBreakdown', () => {
    const dir = createTempDir('ug-legacy-compat-');
    const file = join(dir, 'legacy.ndjson');
    const legacySample: PilotTelemetrySample = {
      schemaVersion: 1,
      timestamp: 1_800_000_000_000,
      isoTime: new Date(1_800_000_000_000).toISOString(),
      projectId: '/repo/legacy',
      phase: 'post_adoption',
      attribution: 'scratch_key',
      sessionId: 'sess_legacy',
      harness: 'claude',
      provider: 'zai-glm',
      model: 'glm-5.3',
      effort: null,
      occupancy: { currentContextTokens: 10_000, modelContextWindow: 200_000, occupancyRatio: 0.05 },
      cumulative: makeCumulative(),
      interval: {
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
        counterResetDetected: false,
      },
      providerUsage: [],
      tasks: {
        runId: 'r1',
        totalTasks: 1,
        completedCount: 0,
        completedDelta: null,
        failedCount: 0,
        failedDelta: null,
        inProgressCount: 1,
        pendingCount: 0,
        activeWorkersCount: 1,
      },
      advisory: null,
      overhead: {
        tickDurationMs: 5,
        handoffSyncDurationMs: null,
        zeroChangeSkips: 0,
        zeroChangeSkipsDelta: null,
        aiCallsMade: 0,
        monitoringAiCalls: 0,
      },
      otherWorkspaceSessions: { count: 0, sessions: [] },
    };
    writeFileSync(file, `${JSON.stringify(legacySample)}\n`, 'utf8');
    const rehydrated = rehydrateLastWatermarkFromFile(file);
    assert.equal(rehydrated?.sessionId, 'sess_legacy');

    const condActive: PilotTelemetryConditions = {
      ...buildTemporalConditions(Date.parse('2026-12-26T19:00:00+09:00'), 'Asia/Tokyo'),
      projectMode: 'active',
      migrationStatus: 'migrated',
      model: 'glm-5.4',
      effort: 'high',
      usageLimits: {
        providerStopped: true,
        quotaLatched: true,
        scheduleStopped: false,
        rateLimited: true,
        activeStopReasons: ['quota:zai-glm:5h'],
      },
      workContext: {
        workspaceName: 'usage-guard',
        runId: 'r2',
        activeTaskTitles: ['Ship N1'],
        activeWorkersCount: 1,
      },
    };
    const condObserve: PilotTelemetryConditions = {
      ...buildTemporalConditions(Date.parse('2026-12-28T10:00:00+09:00'), 'Asia/Tokyo'),
      projectMode: 'observe_only',
      migrationStatus: null,
      model: 'glm-5.4',
      effort: 'medium',
      usageLimits: {
        providerStopped: false,
        quotaLatched: false,
        scheduleStopped: true,
        rateLimited: false,
        activeStopReasons: ['schedule:off_hours'],
      },
      workContext: {
        workspaceName: 'other',
        runId: 'r3',
        activeTaskTitles: [],
        activeWorkersCount: 0,
      },
    };

    const prodA: PilotTelemetrySample = {
      ...legacySample,
      phase: 'production',
      model: 'glm-5.4',
      effort: 'high',
      conditions: condActive,
    };
    const prodB: PilotTelemetrySample = {
      ...legacySample,
      phase: 'production',
      model: 'glm-5.4',
      effort: 'medium',
      conditions: condObserve,
    };

    const summary = summarizePilotTelemetry([legacySample, prodA, prodB]);
    assert.equal(summary.samplesCount, 3);
    assert.deepEqual(summary.conditionsBreakdown.byDayOfWeek, {
      unknown: 1,
      Sat: 1,
      Mon: 1,
    });
    assert.deepEqual(summary.conditionsBreakdown.byTimeBucket, {
      unknown: 1,
      '18-23': 1,
      '06-11': 1,
    });
    assert.deepEqual(summary.conditionsBreakdown.byModelEffort, {
      'glm-5.3/null': 1,
      'glm-5.4/high': 1,
      'glm-5.4/medium': 1,
    });
    assert.deepEqual(summary.conditionsBreakdown.byProjectMode, {
      unknown: 1,
      active: 1,
      observe_only: 1,
    });
    assert.equal(summary.conditionsBreakdown.quotaLimitedSamples, 1);
    assert.equal(summary.conditionsBreakdown.scheduleStoppedSamples, 1);
    assert.equal(summary.conditionsBreakdown.rateLimitedSamples, 1);
    assert.equal(summary.conditionsBreakdown.distinctConditionBuckets, 3);
  });

  it('throttles unchanged samples to unchangedHeartbeatIntervalMs, deduplicates unchanged providerUsage, rotates to .gz, and compacts oversized ledgers', () => {
    const dir = createTempDir('ug-pilot-compact-');
    const recorder = new PilotTelemetryRecorder({
      dir,
      minWriteIntervalMs: 60_000,
      unchangedHeartbeatIntervalMs: 15 * 60_000,
      maxFileBytes: 2_500,
      compressRotated: true,
      maxRotatedArchives: 2,
      deduplicateProviderUsage: true,
    });

    const mkInput = (ts: number, inputTokens: number) => ({
      timestamp: ts,
      projectId: '/repo/compact-test',
      attribution: 'exact_session' as const,
      sessionId: 'sess_compact',
      harness: 'claude',
      provider: 'zai-glm',
      model: 'glm-5.4',
      effort: 'high',
      occupancy: { currentContextTokens: 40_000, modelContextWindow: 200_000, occupancyRatio: 0.2 },
      cumulative: makeCumulative({ input: inputTokens, total: inputTokens + 4700 }),
      providerUsage: [
        {
          provider: 'zai-glm',
          freshness: 'fresh',
          windows: [{ windowId: 'zai-glm:5h', usedPercent: 15, resetsAt: null }],
        },
      ],
      tasks: {
        runId: 'run_c',
        totalTasks: 2,
        completedCount: 1,
        failedCount: 0,
        inProgressCount: 0,
        pendingCount: 1,
        activeWorkersCount: 0,
      },
      advisory: null,
      overhead: { tickDurationMs: 5, handoffSyncDurationMs: null, zeroChangeSkips: 0, aiCallsMade: 0 },
      otherWorkspaceSessions: { count: 0, sessions: [] },
    });

    const t0 = 1_800_000_000_000;
    const w1 = recorder.record(mkInput(t0, 1000));
    assert.equal(w1.written, true);
    assert.equal(w1.sample.providerUsage.length, 1);

    // Identical state after 2 minutes (< 15m heartbeat) -> skipped!
    const w2 = recorder.record(mkInput(t0 + 120_000, 1000));
    assert.equal(w2.written, false);

    // Changed cumulative tokens after 2 minutes with identical providerUsage -> written with deduplicated empty providerUsage
    const w3 = recorder.record(mkInput(t0 + 180_000, 1500));
    assert.equal(w3.written, true);
    assert.equal(w3.sample.providerUsage.length, 0);

    // Unchanged state at 15m heartbeat -> written with full providerUsage restored
    const w4 = recorder.record(mkInput(t0 + 180_000 + 15 * 60_000, 1500));
    assert.equal(w4.written, true);
    assert.equal(w4.sample.providerUsage.length, 1);

    // Push past maxFileBytes to trigger gzip rotation
    let sawGzipRotate = false;
    for (let i = 1; i <= 10; i += 1) {
      const res = recorder.record(mkInput(t0 + 180_000 + 15 * 60_000 + i * 65_000, 1500 + i * 100));
      if (res.rotated) sawGzipRotate = true;
    }
    assert.equal(sawGzipRotate, true);
    const gz1 = w1.filePath.replace(/\.ndjson$/, '.1.ndjson.gz');
    assert.equal(existsSync(gz1), true);
    assert.equal(existsSync(w1.filePath.replace(/\.ndjson$/, '.1.ndjson')), false);

    // Oversized pre-existing ledger compaction preserves tail watermark & gzips older prefix
    const bigDir = createTempDir('ug-pilot-oversize-');
    const bigRecorder = new PilotTelemetryRecorder({
      dir: bigDir,
      maxFileBytes: 128 * 1024,
      compressRotated: true,
    });
    const bigFile = bigRecorder.resolveProjectFile('/repo/big').filePath;
    const sampleLine = `${JSON.stringify(w1.sample)}\n`;
    writeFileSync(bigFile, sampleLine.repeat(400), { mode: 0o600 });
    const beforeSize = statSync(bigFile).size;
    assert.ok(beforeSize > 128 * 1024);

    const reports = bigRecorder.compactOversizedLedgers({ keepTailBytes: 40 * 1024 });
    assert.equal(reports.length, 1);
    assert.ok(reports[0]!.afterBytes > 0 && reports[0]!.afterBytes <= 64 * 1024);
    assert.ok(reports[0]!.archivePath && existsSync(reports[0]!.archivePath));
    assert.ok(bigRecorder.getTotalLedgerBytes() < beforeSize);
    const tailWm = rehydrateLastWatermarkFromFile(bigFile);
    assert.equal(tailWm?.sessionId, 'sess_compact');
  });
});
