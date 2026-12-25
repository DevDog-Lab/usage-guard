/**
 * Production Lightweight SemanticClassifier Adapter (Finding 1-2).
 *
 * Security & quota invariants:
 * - Disabled by default (`enabled: false`): zero AI calls without explicit user opt-in.
 * - Zero resident monitoring AI: strictly one-shot, non-interactive CLI calls only for
 *   unresolved ambiguous items passed by the migration planner.
 * - Checks `checkQuotaAndSafety()` gate BEFORE every AI call and fails closed to
 *   `needs_human_review` with 0 AI calls when denied, stale, stopped, dry-run, or over budget.
 * - Never hardcodes a single model: accepts any configured `SemanticClassifierModelPolicy`
 *   (with approved provider/harness allowlists and lightweight presets exported for convenience).
 * - Sends ONLY bounded, secret-redacted excerpts (default <= 2,000 chars) via stdin (`shell: false`).
 * - Strictly parses JSON verdict output and fails closed to `needs_human_review` on any error,
 *   timeout, malformed JSON, unknown decision, or low confidence.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  redactBoundedExcerpt,
  type SemanticClassifier,
  type SemanticConflictDecision,
  type SemanticConflictInput,
  type SemanticConflictVerdict,
} from '../../core/project-migration.ts';

export type SemanticClassifierHarness = 'claude' | 'antigravity' | 'codex';
export type SemanticClassifierEffort = 'low' | 'medium' | 'high';

export interface SemanticClassifierModelPolicy {
  readonly harness: SemanticClassifierHarness;
  readonly provider: string;
  readonly model: string;
  readonly effort: SemanticClassifierEffort | null;
}

/**
 * Reference lightweight model policies across user-approved providers.
 * Callers select or customize their own policy via `SemanticClassifierConfig.policy`.
 */
export const DEFAULT_LIGHTWEIGHT_CLASSIFIER_POLICIES: readonly SemanticClassifierModelPolicy[] = [
  { harness: 'claude', provider: 'zai-glm', model: 'glm-5.3-flash', effort: 'low' },
  { harness: 'antigravity', provider: 'google', model: 'gemini-helium', effort: 'low' },
  { harness: 'codex', provider: 'openai', model: 'gpt-6-luna', effort: 'low' },
];

export const DEFAULT_MAX_CALLS_PER_RUN = 5;
export const DEFAULT_MAX_EXCERPT_CHARS = 2_000;
export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_MIN_CONFIDENCE = 0.7;
const MAX_OUTPUT_BYTES = 256 * 1024;
const SAFE_MODEL_TOKEN_RE = /^[A-Za-z0-9._:/-]+$/;

const CANONICAL_DECISIONS = new Set<SemanticConflictDecision>([
  'deduplicate_keep_a',
  'deduplicate_keep_b',
  'archive_stale',
  'keep_both',
  'needs_human_review',
]);

const ACTION_DECISIONS = new Set<SemanticConflictDecision>([
  'deduplicate_keep_a',
  'deduplicate_keep_b',
  'archive_stale',
]);

export interface SemanticClassifierSafetyGateResult {
  readonly allowed: boolean;
  readonly reason?: string;
}

export interface SemanticClassifierConfig {
  /** Explicit user opt-in. Must be strictly `true` before any AI call can execute. */
  readonly enabled: boolean;
  /** Configured harness/provider/model/effort policy (never hardcoded to a single model). */
  readonly policy: SemanticClassifierModelPolicy;
  /** Optional allowlist of approved provider names. */
  readonly approvedProviders?: readonly string[];
  /** Optional allowlist of approved harnesses. */
  readonly approvedHarnesses?: readonly string[];
  /** Maximum AI calls allowed for this classifier instance. Default: 5. */
  readonly maxCallsPerRun?: number;
  /** Maximum total excerpt characters sent per conflict prompt. Default: 2,000. */
  readonly maxExcerptChars?: number;
  /** Timeout per one-shot CLI invocation in milliseconds. Default: 30,000. */
  readonly timeoutMs?: number;
  /** When true, AI calls are blocked (e.g., strict zero-AI dry-run). Default: false. */
  readonly dryRunForbidsAi?: boolean;
  /** Minimum confidence in [0, 1] required for mutating verdicts. Default: 0.7. */
  readonly minConfidence?: number;
}

export interface ExecRunnerRequest {
  readonly command: string;
  readonly args: readonly string[];
  readonly stdin: string;
  readonly timeoutMs: number;
}

export interface ExecRunnerResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut?: boolean;
}

export type ExecRunner = (req: ExecRunnerRequest) => Promise<ExecRunnerResult>;

export interface SemanticClassifierStats {
  readonly callsMade: number;
  readonly callsBlocked: number;
  readonly callsFailed: number;
  readonly lastBlockReason: string | null;
}

export interface LightweightSemanticClassifierOptions {
  readonly config: SemanticClassifierConfig;
  /**
   * Safety and quota gate checked immediately before EVERY AI call.
   * Must fail closed if quota is latched/stopped, state is stale/unknown, or safety denies.
   */
  readonly checkQuotaAndSafety: () =>
    | SemanticClassifierSafetyGateResult
    | Promise<SemanticClassifierSafetyGateResult>;
  /** Pluggable one-shot CLI runner (used for deterministic unit tests). */
  readonly execRunner?: ExecRunner;
}

export interface LightweightSemanticClassifier extends SemanticClassifier {
  getStats(): SemanticClassifierStats;
}

export function buildCliInvocation(
  policy: SemanticClassifierModelPolicy,
): { readonly ok: true; readonly command: string; readonly args: readonly string[] } | { readonly ok: false; readonly reason: string } {
  if (!policy.model || !SAFE_MODEL_TOKEN_RE.test(policy.model)) {
    return { ok: false, reason: 'invalid_model_identifier' };
  }
  if (policy.effort !== null && !['low', 'medium', 'high'].includes(policy.effort)) {
    return { ok: false, reason: 'invalid_effort_value' };
  }
  switch (policy.harness) {
    case 'antigravity':
      return {
        ok: true,
        command: 'agy',
        args: [
          '--mode',
          'plan',
          '--sandbox',
          '--disable-slash-commands',
          '--output-format',
          'json',
          '--model',
          policy.model,
          ...(policy.effort ? ['--effort', policy.effort] : []),
          '--print',
        ],
      };
    case 'claude':
      return {
        ok: true,
        command: 'claude',
        args: [
          '-p',
          '--output-format',
          'json',
          '--permission-mode',
          'plan',
          '--disallowedTools',
          'Bash,Edit,Write,MultiEdit,NotebookEdit,WebFetch,WebSearch,Agent',
          '--model',
          policy.model,
          ...(policy.effort ? ['--effort', policy.effort] : []),
        ],
      };
    case 'codex':
      return {
        ok: true,
        command: 'codex',
        args: [
          'exec',
          '--sandbox',
          'read-only',
          '--web-search',
          'disabled',
          '--model',
          policy.model,
          ...(policy.effort ? ['-c', 'model_reasoning_effort=' + policy.effort] : []),
          '--json',
          '-',
        ],
      };
    default:
      return { ok: false, reason: `unsupported_harness:${String(policy.harness)}` };
  }
}

/**
 * Constructs a strictly bounded, secret-redacted one-shot prompt from diff/excerpt items only.
 * Never includes full repository content.
 */
export function buildBoundedClassifierPrompt(
  input: SemanticConflictInput,
  maxExcerptChars: number = DEFAULT_MAX_EXCERPT_CHARS,
): string {
  const safeMax = Math.max(100, Math.min(maxExcerptChars, DEFAULT_MAX_EXCERPT_CHARS));
  const safeId = redactBoundedExcerpt(input.id, 80);
  const safeKind = redactBoundedExcerpt(input.kind ?? 'semantic_conflict', 64);
  const safeReason = redactBoundedExcerpt(input.reason, 240);
  const safePaths = input.paths.slice(0, 4).map((p) => redactBoundedExcerpt(p, 160));
  const safeEvidence = (input.evidence ?? [])
    .slice(0, 5)
    .map((e) => redactBoundedExcerpt(e, 180));

  const snippetCount = Math.min(input.snippets.length, 4);
  const perSnippetBudget = snippetCount > 0 ? Math.max(60, Math.floor(safeMax / snippetCount)) : safeMax;
  let remaining = safeMax;
  const safeSnippets: string[] = [];
  for (let i = 0; i < snippetCount && remaining > 0; i += 1) {
    const budget = Math.min(perSnippetBudget, remaining);
    const cleaned = redactBoundedExcerpt(input.snippets[i] ?? '', budget);
    safeSnippets.push(cleaned);
    remaining -= cleaned.length;
  }

  const lines: string[] = [
    'You are a lightweight semantic conflict classifier for documentation migration.',
    'Judge ONLY from the bounded excerpts below. Do NOT read any files, run commands, or call tools.',
    'Respond with a SINGLE JSON object only (no markdown prose):',
    '{"decision":"deduplicate_keep_a"|"deduplicate_keep_b"|"archive_stale"|"keep_both"|"needs_human_review","confidence":0.0,"rationale":"short plain explanation"}',
    'If uncertain, ambiguous, or safety-critical, choose "needs_human_review" or "keep_both".',
    '',
    `Conflict ID: ${safeId}`,
    `Kind: ${safeKind}`,
    `Paths: ${JSON.stringify(safePaths)}`,
    `Reason: ${safeReason}`,
  ];

  if (safeEvidence.length > 0) {
    lines.push('Evidence:');
    for (const ev of safeEvidence) {
      lines.push(`- ${ev}`);
    }
  }

  lines.push('Excerpts:');
  if (safeSnippets.length === 0) {
    lines.push('(none)');
  } else {
    safeSnippets.forEach((snippet, idx) => {
      lines.push(`[Excerpt ${idx + 1}]`);
      lines.push(snippet);
    });
  }

  return lines.join('\n');
}

function failClosed(reason: string): SemanticConflictVerdict {
  return {
    decision: 'needs_human_review',
    rationale: redactBoundedExcerpt(reason, 300),
    confidence: 0,
  };
}

function extractJsonCandidate(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return null;

  try {
    return JSON.parse(trimmed);
  } catch {
    // Try fenced ```json ... ``` block
    const fencedMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
    if (fencedMatch?.[1]) {
      try {
        return JSON.parse(fencedMatch[1].trim());
      } catch {
        // continue
      }
    }
    // Try extracting the outermost JSON object substring
    const firstBrace = trimmed.indexOf('{');
    const lastBrace = trimmed.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try {
        return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

function unwrapEnvelope(parsed: unknown): unknown {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.decision === 'string') {
    return obj;
  }
  if (obj.structured_output && typeof obj.structured_output === 'object') {
    return obj.structured_output;
  }
  if (typeof obj.result === 'string') {
    return extractJsonCandidate(obj.result);
  }
  if (typeof obj.response === 'string') {
    return extractJsonCandidate(obj.response);
  }
  if (typeof obj.output_text === 'string') {
    return extractJsonCandidate(obj.output_text);
  }
  if (typeof obj.text === 'string') {
    return extractJsonCandidate(obj.text);
  }
  return null;
}

function parseCodexJsonlCandidate(stdout: string): unknown {
  const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const ev = JSON.parse(lines[i]!) as Record<string, unknown>;
      if (typeof ev.decision === 'string') return ev;
      if (ev.item && typeof ev.item === 'object') {
        const item = ev.item as Record<string, unknown>;
        if (typeof item.text === 'string') {
          const inner = extractJsonCandidate(item.text);
          if (inner !== null) return unwrapEnvelope(inner) ?? inner;
        }
      }
      if (typeof ev.message === 'string') {
        const inner = extractJsonCandidate(ev.message);
        if (inner !== null) return unwrapEnvelope(inner) ?? inner;
      }
    } catch {
      // ignore non-JSON line
    }
  }
  return null;
}

/**
 * Strictly validates CLI output and fails closed to `needs_human_review` on any malformed,
 * unexpected, or low-confidence verdict.
 */
export function parseClassifierVerdict(
  rawStdout: string,
  minConfidence: number = DEFAULT_MIN_CONFIDENCE,
): SemanticConflictVerdict {
  const direct = extractJsonCandidate(rawStdout);
  const candidate =
    unwrapEnvelope(direct) ??
    parseCodexJsonlCandidate(rawStdout);

  if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) {
    return failClosed('Malformed classifier output: expected JSON verdict object.');
  }

  const obj = candidate as Record<string, unknown>;
  const decisionRaw = obj.decision;
  if (typeof decisionRaw !== 'string' || !CANONICAL_DECISIONS.has(decisionRaw as SemanticConflictDecision)) {
    return failClosed(`Invalid classifier decision value: ${String(decisionRaw)}`);
  }
  const decision = decisionRaw as SemanticConflictDecision;

  if (typeof obj.rationale !== 'string' || obj.rationale.trim().length === 0) {
    return failClosed('Classifier verdict missing non-empty rationale.');
  }
  const rationale = redactBoundedExcerpt(obj.rationale.trim(), 400);

  let confidence: number | undefined;
  if (obj.confidence !== undefined) {
    if (typeof obj.confidence !== 'number' || !Number.isFinite(obj.confidence) || obj.confidence < 0 || obj.confidence > 1) {
      return failClosed('Classifier verdict has invalid confidence score.');
    }
    confidence = obj.confidence;
  }

  if (
    ACTION_DECISIONS.has(decision) &&
    confidence !== undefined &&
    confidence < minConfidence
  ) {
    return {
      decision: 'needs_human_review',
      confidence,
      rationale: redactBoundedExcerpt(
        `Downgraded low-confidence verdict (${decision}, confidence=${confidence.toFixed(2)} < ${minConfidence.toFixed(2)}): ${rationale}`,
        400,
      ),
    };
  }

  return {
    decision,
    rationale,
    ...(confidence !== undefined ? { confidence } : {}),
  };
}

/**
 * Default production one-shot CLI runner using `spawn` with `shell: false`, strict timeout,
 * an isolated empty temp `cwd` (zero workspace edit surface), and bounded stdout/stderr buffers.
 */
export async function defaultExecRunner(req: ExecRunnerRequest): Promise<ExecRunnerResult> {
  const isolatedCwd = mkdtempSync(join(tmpdir(), 'usage-guard-cls-'));
  try {
    return await new Promise<ExecRunnerResult>((resolve) => {
      let stdoutBytes = 0;
      let stderrBytes = 0;
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let settled = false;
      let timedOut = false;

      const finish = (result: ExecRunnerResult): void => {
        if (settled) return;
        settled = true;
        resolve(result);
      };

      let child;
      try {
        child = spawn(req.command, [...req.args], {
          cwd: isolatedCwd,
          stdio: ['pipe', 'pipe', 'pipe'],
          shell: false,
        });
      } catch (err) {
        finish({
          exitCode: -1,
          stdout: '',
          stderr: err instanceof Error ? err.message : String(err),
        });
        return;
      }

      let killTimer: NodeJS.Timeout | undefined;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGTERM');
        killTimer = setTimeout(() => {
          child.kill('SIGKILL');
        }, 2_000);
        killTimer.unref?.();
      }, req.timeoutMs);
      timer.unref?.();

      const clearTimers = (): void => {
        clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
      };

      child.stdout?.on('data', (chunk: Buffer) => {
        if (stdoutBytes >= MAX_OUTPUT_BYTES) return;
        const slice = chunk.subarray(0, MAX_OUTPUT_BYTES - stdoutBytes);
        stdoutChunks.push(slice);
        stdoutBytes += slice.byteLength;
      });

      child.stderr?.on('data', (chunk: Buffer) => {
        if (stderrBytes >= MAX_OUTPUT_BYTES) return;
        const slice = chunk.subarray(0, MAX_OUTPUT_BYTES - stderrBytes);
        stderrChunks.push(slice);
        stderrBytes += slice.byteLength;
      });

      child.on('error', (err) => {
        clearTimers();
        finish({
          exitCode: -1,
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: err.message,
          ...(timedOut ? { timedOut: true } : {}),
        });
      });

      child.on('close', (code) => {
        clearTimers();
        finish({
          exitCode: code,
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
          ...(timedOut ? { timedOut: true } : {}),
        });
      });

      child.stdin?.on('error', () => {
        // Ignore EPIPE if process exits early
      });
      child.stdin?.end(req.stdin, 'utf8');
    });
  } finally {
    try {
      rmSync(isolatedCwd, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of empty isolated temp directory
    }
  }
}

export function createLightweightSemanticClassifier(
  options: LightweightSemanticClassifierOptions,
): LightweightSemanticClassifier {
  const { config, checkQuotaAndSafety } = options;
  const execRunner = options.execRunner ?? defaultExecRunner;
  const maxCallsPerRun = config.maxCallsPerRun ?? DEFAULT_MAX_CALLS_PER_RUN;
  const maxExcerptChars = Math.min(config.maxExcerptChars ?? DEFAULT_MAX_EXCERPT_CHARS, DEFAULT_MAX_EXCERPT_CHARS);
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const minConfidence = config.minConfidence ?? DEFAULT_MIN_CONFIDENCE;

  let callsMade = 0;
  let callsBlocked = 0;
  let callsFailed = 0;
  let lastBlockReason: string | null = null;

  const block = (reason: string): SemanticConflictVerdict => {
    callsBlocked += 1;
    lastBlockReason = reason;
    return failClosed(`Semantic classifier blocked (${reason}).`);
  };

  return {
    name: `lightweight:${config.policy.harness}:${config.policy.provider}:${config.policy.model}:${config.policy.effort ?? 'fixed'}`,

    getCallsMade(): number {
      return callsMade;
    },

    getStats(): SemanticClassifierStats {
      return {
        callsMade,
        callsBlocked,
        callsFailed,
        lastBlockReason,
      };
    },

    async classifyConflict(input: SemanticConflictInput): Promise<SemanticConflictVerdict> {
      // 1. Explicit user opt-in required
      if (config.enabled !== true) {
        return block('disabled_opt_in_required');
      }

      // 2. Dry-run AI prohibition
      if (config.dryRunForbidsAi === true) {
        return block('dry_run_forbids_ai');
      }

      // 3. Approved harness allowlist check
      if (config.approvedHarnesses && !config.approvedHarnesses.includes(config.policy.harness)) {
        return block(`harness_not_approved:${config.policy.harness}`);
      }

      // 4. Approved provider allowlist check
      if (config.approvedProviders && !config.approvedProviders.includes(config.policy.provider)) {
        return block(`provider_not_approved:${config.policy.provider}`);
      }

      // 5. Build & validate CLI invocation (no flag/shell injection)
      const invocation = buildCliInvocation(config.policy);
      if (!invocation.ok) {
        return block(invocation.reason);
      }

      // 6. Per-run budget limit
      if (callsMade >= maxCallsPerRun) {
        return block(`max_calls_per_run_exceeded:${maxCallsPerRun}`);
      }

      // 7. Quota & safety gate check BEFORE every AI call (fail closed)
      let gate: SemanticClassifierSafetyGateResult;
      try {
        gate = await checkQuotaAndSafety();
      } catch (err) {
        return block(`safety_gate_error:${err instanceof Error ? err.message : String(err)}`);
      }
      if (!gate || gate.allowed !== true) {
        return block(gate?.reason ?? 'safety_gate_denied');
      }

      // 8. Build bounded, redacted diff/excerpt-only prompt and execute one-shot CLI
      const stdinPrompt = buildBoundedClassifierPrompt(input, maxExcerptChars);
      callsMade += 1;

      let result: ExecRunnerResult;
      try {
        // Antigravity CLI (`agy`) consumes the prompt as the value of `--print <prompt>`
        // (placing another flag after `--print` causes `agy` to treat that flag as the prompt).
        const runArgs =
          config.policy.harness === 'antigravity'
            ? [...invocation.args, stdinPrompt]
            : invocation.args;
        const runStdin = config.policy.harness === 'antigravity' ? '' : stdinPrompt;
        result = await execRunner({
          command: invocation.command,
          args: runArgs,
          stdin: runStdin,
          timeoutMs,
        });
      } catch (err) {
        callsFailed += 1;
        return failClosed(`Classifier CLI execution failed: ${err instanceof Error ? err.message : String(err)}`);
      }

      if (result.timedOut) {
        callsFailed += 1;
        return failClosed(`Classifier CLI timed out after ${timeoutMs}ms.`);
      }

      if (result.exitCode !== 0) {
        callsFailed += 1;
        const errDetail = result.stderr.trim() || `exit code ${String(result.exitCode)}`;
        return failClosed(`Classifier CLI failed: ${errDetail}`);
      }

      const verdict = parseClassifierVerdict(result.stdout, minConfidence);
      if (verdict.decision === 'needs_human_review' && verdict.confidence === 0) {
        callsFailed += 1;
      }
      return verdict;
    },
  };
}
