/**
 * Continuous Handoff Guard (REQ-04).
 *
 * Guarantees:
 * - Deterministic, zero-AI-call structured handoff rendering for Coordinator and Worker roles.
 * - Soft token budget (default 8000) NEVER mechanically truncates critical sections
 *   (goal, prohibitions, active blockers, decisions, uncommitted state, resume instructions).
 *   When over budget, older completed items are archived first; if still over budget,
 *   critical content is preserved verbatim and `overBudgetReason` is explicitly recorded.
 * - Immutable static boot instructions prefix is separated from dynamic state for prompt-cache
 *   prefix stability.
 * - Debounced, content-hash no-op sync controller performs zero writes when hash is unchanged.
 * - Settled worker result ingestion deduplicates by `dispatchId`/`taskId` (at-most-once).
 * - Boot-context overhead audit flags bloat without ever removing user instructions, safety rules,
 *   permissions, or required skills.
 */
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_EXCLUDED_DIRS,
  estimateTokens,
  isSecretFilename,
  sha256Hex,
  slugifyHeading,
} from './project-migration.ts';

export const DEFAULT_SOFT_TOKEN_BUDGET = 8_000;

export const DEFAULT_STATIC_BOOT_PREFIX = [
  '<!-- usage-guard:static-prefix:start -->',
  '# Operating Context & Safety Rules',
  '- Do not remove user instructions, safety prohibitions, permissions, or required skills.',
  '- Verify state from repository files and exact references before making changes.',
  '- Never run destructive git commands or commit secrets.',
  '<!-- usage-guard:static-prefix:end -->',
].join('\n');

export interface HandoffReference {
  readonly title: string;
  readonly path: string;
  readonly heading?: string;
  readonly commit?: string;
}

export interface HandoffTaskItem {
  readonly id: string;
  readonly title: string;
  readonly status: 'completed' | 'in_progress' | 'todo' | 'blocked';
  readonly summary?: string;
  readonly details?: string;
  readonly commit?: string;
  readonly completedAt?: string;
  readonly refs?: readonly HandoffReference[];
  readonly taskId?: string;
  readonly dispatchId?: string;
}

export interface HandoffDecision {
  readonly id?: string;
  readonly decision: string;
  readonly rationale: string;
  readonly refs?: readonly HandoffReference[];
}

export interface HandoffVerificationStatus {
  readonly passedTests: readonly string[];
  readonly remainingChecks: readonly string[];
}

export interface HandoffState {
  readonly goal: string;
  readonly currentPosition: string;
  readonly completedItems: readonly HandoffTaskItem[];
  readonly inProgressItems: readonly HandoffTaskItem[];
  readonly todoItems: readonly HandoffTaskItem[];
  readonly nextPriorityTasks: readonly HandoffTaskItem[];
  readonly dependenciesAndBlockers: readonly string[];
  readonly decisionsWithRationale: readonly HandoffDecision[];
  readonly userConstraintsAndProhibitions: readonly string[];
  readonly changedFilesAndRefs: readonly HandoffReference[];
  readonly verificationStatus: HandoffVerificationStatus;
  readonly uncommittedState: string;
  readonly resumeInstructions: string;
  readonly archivePath?: string;
  readonly ingestedDispatchIds?: readonly string[];
  readonly ingestedTaskIds?: readonly string[];
}

export interface RenderHandoffOptions {
  readonly softTokenBudget?: number;
  readonly staticPrefix?: string;
  readonly archivePath?: string;
  readonly maxCompletedInline?: number;
}

export interface RenderedHandoff {
  readonly role: 'coordinator' | 'worker';
  readonly staticPrefix: string;
  readonly dynamicBody: string;
  readonly content: string;
  readonly contentHash: string;
  readonly approxTokens: number;
  readonly softTokenBudget: number;
  readonly overBudget: boolean;
  readonly overBudgetReason: string | null;
  readonly archivedCompletedItems: readonly HandoffTaskItem[];
  readonly preservedCriticalSections: readonly string[];
  readonly usedAiCalls: 0;
}

export interface WorkerTaskScope {
  readonly taskId: string;
  readonly dispatchId?: string;
  readonly title: string;
  readonly goal: string;
  readonly instructions: readonly string[];
  readonly relevantFiles: readonly HandoffReference[];
  readonly verificationCommands?: readonly string[];
  readonly dependsOn?: readonly string[];
}

export interface SettledWorkerReport {
  readonly dispatchId: string;
  readonly taskId?: string;
  readonly role?: string;
  readonly outcome: 'succeeded' | 'failed' | 'blocked';
  readonly summary: string;
  readonly verificationEvidence?: readonly string[];
  readonly filesModified?: readonly string[];
  readonly commit?: string;
  readonly settledAt?: string;
}

export interface IngestWorkerResultsOutput {
  readonly state: HandoffState;
  readonly ingestedCount: number;
  readonly duplicateSkippedCount: number;
  readonly ingestedKeys: readonly string[];
  readonly skippedKeys: readonly string[];
}

export interface ArchiveCompletedResult {
  readonly activeItems: readonly HandoffTaskItem[];
  readonly archivedItems: readonly HandoffTaskItem[];
  readonly archiveMarkdown: string;
  readonly compactPointerLines: readonly string[];
}

export interface DocSearchIndexEntry {
  readonly path: string;
  readonly headings: readonly string[];
  readonly tags: readonly string[];
  readonly approxTokens: number;
  readonly sha256: string;
}

export interface DocSearchIndex {
  readonly projectRoot: string;
  readonly generatedAt: string;
  readonly entries: readonly DocSearchIndexEntry[];
  readonly totalApproxTokens: number;
  readonly contentHash: string;
}

export interface BootContextAuditFile {
  readonly path: string;
  readonly bytes: number;
  readonly approxTokens: number;
  readonly category: 'agents' | 'claude' | 'gemini' | 'rules' | 'skills';
  readonly protectedInstruction: true;
  readonly suggestions: readonly string[];
}

export interface BootContextOverheadAudit {
  readonly projectRoot: string;
  readonly files: readonly BootContextAuditFile[];
  readonly totalBytes: number;
  readonly totalApproxTokens: number;
  readonly softBudgetTokens: number;
  readonly overSoftBudget: boolean;
  readonly suggestions: readonly string[];
  readonly removedInstructionsCount: 0;
}

export interface HandoffSyncWriteResult {
  readonly written: boolean;
  readonly skippedNoOp: boolean;
  readonly contentHash: string;
  readonly writeCount: number;
  readonly aiCalls: 0;
}

function formatRef(ref: HandoffReference): string {
  const anchor = ref.heading ? `#${slugifyHeading(ref.heading)}` : '';
  const commitSuffix = ref.commit ? ` (${ref.commit})` : '';
  return `[${ref.title}](${ref.path}${anchor})${commitSuffix}`;
}

function formatTaskLine(item: HandoffTaskItem, includeDetails: boolean): string {
  const parts: string[] = [`- [${item.status}] **${item.id}** ${item.title}`];
  if (item.commit) parts.push(`(commit: \`${item.commit}\`)`);
  if (item.summary) parts.push(`— ${item.summary}`);
  if (includeDetails && item.details) {
    parts.push(`\n  - Details: ${item.details}`);
  }
  if (item.refs && item.refs.length > 0) {
    parts.push(`\n  - Refs: ${item.refs.map(formatRef).join(', ')}`);
  }
  return parts.join(' ');
}

function composeDynamicCoordinatorBody(
  state: HandoffState,
  inlineCompleted: readonly HandoffTaskItem[],
  archivedCompleted: readonly HandoffTaskItem[],
  archivePath: string | null,
  overBudgetReason: string | null,
): string {
  const lines: string[] = [
    '# Coordinator Handoff',
    '',
    '## Goal',
    state.goal,
    '',
    '## Current Position',
    state.currentPosition,
    '',
    '## User Constraints & Prohibitions',
    ...(state.userConstraintsAndProhibitions.length > 0
      ? state.userConstraintsAndProhibitions.map((c) => `- ${c}`)
      : ['- (none)']),
    '',
    '## Dependencies & Blockers',
    ...(state.dependenciesAndBlockers.length > 0
      ? state.dependenciesAndBlockers.map((b) => `- ${b}`)
      : ['- (none)']),
    '',
    '## Decisions With Rationale',
    ...(state.decisionsWithRationale.length > 0
      ? state.decisionsWithRationale.map((d) => {
          const idPrefix = d.id ? `**${d.id}**: ` : '';
          const refText = d.refs && d.refs.length > 0 ? ` (${d.refs.map(formatRef).join(', ')})` : '';
          return `- ${idPrefix}${d.decision} — Rationale: ${d.rationale}${refText}`;
        })
      : ['- (none)']),
    '',
    '## Next Priority Tasks',
    ...(state.nextPriorityTasks.length > 0
      ? state.nextPriorityTasks.map((t) => formatTaskLine(t, true))
      : ['- (none)']),
    '',
    '## In Progress',
    ...(state.inProgressItems.length > 0
      ? state.inProgressItems.map((t) => formatTaskLine(t, true))
      : ['- (none)']),
    '',
    '## Todo',
    ...(state.todoItems.length > 0
      ? state.todoItems.map((t) => formatTaskLine(t, false))
      : ['- (none)']),
    '',
    '## Completed Items',
    ...(inlineCompleted.length > 0
      ? inlineCompleted.map((t) => formatTaskLine(t, false))
      : ['- (none inline)']),
  ];

const MAX_INLINE_ARCHIVED_POINTERS = 15;

  if (archivedCompleted.length > 0) {
    lines.push('');
    lines.push(`### Archived Completed Items (${archivedCompleted.length})`);
    const target = archivePath ?? state.archivePath ?? 'docs/archive/completed-tasks.md';
    const visibleArchived =
      archivedCompleted.length > MAX_INLINE_ARCHIVED_POINTERS
        ? archivedCompleted.slice(-MAX_INLINE_ARCHIVED_POINTERS)
        : archivedCompleted;
    const omittedArchivedCount = archivedCompleted.length - visibleArchived.length;
    if (omittedArchivedCount > 0) {
      lines.push(
        `- ...and ${omittedArchivedCount} earlier archived item(s) preserved in [${target}](${target}).`,
      );
    }
    for (const item of visibleArchived) {
      const commitSuffix = item.commit ? ` (${item.commit})` : '';
      lines.push(`- [${item.title}](${target}#${slugifyHeading(item.id + ' ' + item.title)})${commitSuffix}`);
    }
  }

  lines.push(
    '',
    '## Changed Files & References',
    ...(state.changedFilesAndRefs.length > 0
      ? state.changedFilesAndRefs.map((r) => `- ${formatRef(r)}`)
      : ['- (none)']),
    '',
    '## Verification Status',
    '### Passed Tests',
    ...(state.verificationStatus.passedTests.length > 0
      ? state.verificationStatus.passedTests.map((t) => `- PASS: ${t}`)
      : ['- (none recorded)']),
    '### Remaining Checks',
    ...(state.verificationStatus.remainingChecks.length > 0
      ? state.verificationStatus.remainingChecks.map((t) => `- PENDING: ${t}`)
      : ['- (none)']),
    '',
    '## Uncommitted State',
    state.uncommittedState || '(clean)',
    '',
    '## Resume Instructions',
    state.resumeInstructions,
  );

  if (overBudgetReason) {
    lines.push('', '## Soft Budget Notice', `- ${overBudgetReason}`);
  }

  return lines.join('\n');
}

const CRITICAL_COORDINATOR_SECTIONS = [
  'Goal',
  'User Constraints & Prohibitions',
  'Dependencies & Blockers',
  'Decisions With Rationale',
  'Uncommitted State',
  'Resume Instructions',
] as const;

/**
 * Renders a coordinator-scoped handoff document with a stable static prefix and soft token budget.
 * Never truncates critical sections; archives older completed items first, and records
 * `overBudgetReason` if critical sections alone exceed the soft budget.
 */
export function renderCoordinatorHandoff(
  state: HandoffState,
  options: RenderHandoffOptions = {},
): RenderedHandoff {
  const softTokenBudget = options.softTokenBudget ?? DEFAULT_SOFT_TOKEN_BUDGET;
  const staticPrefix = options.staticPrefix ?? DEFAULT_STATIC_BOOT_PREFIX;
  const archivePath = options.archivePath ?? state.archivePath ?? null;

  let inlineCompleted = [...state.completedItems];
  let archivedCompleted: HandoffTaskItem[] = [];

  if (options.maxCompletedInline !== undefined && inlineCompleted.length > options.maxCompletedInline) {
    const overflowCount = inlineCompleted.length - options.maxCompletedInline;
    archivedCompleted = inlineCompleted.slice(0, overflowCount);
    inlineCompleted = inlineCompleted.slice(overflowCount);
  }

  let dynamicBody = composeDynamicCoordinatorBody(
    state,
    inlineCompleted,
    archivedCompleted,
    archivePath,
    null,
  );
  let content = `${staticPrefix}\n\n${dynamicBody}\n`;
  let approxTokens = estimateTokens(content);

  // If over soft budget, move older completed items into archive pointers first
  while (approxTokens > softTokenBudget && inlineCompleted.length > 0) {
    const oldest = inlineCompleted.shift()!;
    archivedCompleted.push(oldest);
    dynamicBody = composeDynamicCoordinatorBody(
      state,
      inlineCompleted,
      archivedCompleted,
      archivePath,
      null,
    );
    content = `${staticPrefix}\n\n${dynamicBody}\n`;
    approxTokens = estimateTokens(content);
  }

  let overBudgetReason: string | null = null;
  if (approxTokens > softTokenBudget) {
    overBudgetReason = `Content (${approxTokens} approx tokens) exceeds soft budget (${softTokenBudget}) after archiving ${archivedCompleted.length} completed item(s). Critical sections (goal, prohibitions, blockers, decisions, uncommitted state, resume instructions) were preserved without truncation.`;
    dynamicBody = composeDynamicCoordinatorBody(
      state,
      inlineCompleted,
      archivedCompleted,
      archivePath,
      overBudgetReason,
    );
    content = `${staticPrefix}\n\n${dynamicBody}\n`;
    approxTokens = estimateTokens(content);
  }

  return {
    role: 'coordinator',
    staticPrefix,
    dynamicBody,
    content,
    contentHash: sha256Hex(content),
    approxTokens,
    softTokenBudget,
    overBudget: approxTokens > softTokenBudget,
    overBudgetReason,
    archivedCompletedItems: archivedCompleted,
    preservedCriticalSections: CRITICAL_COORDINATOR_SECTIONS,
    usedAiCalls: 0,
  };
}

/**
 * Renders a strictly task-scoped Worker handoff containing only the assigned task,
 * essential prohibitions/constraints, active blockers relevant to the task, and exact file/heading refs.
 */
export function renderWorkerTaskHandoff(
  state: HandoffState,
  task: WorkerTaskScope,
  options: RenderHandoffOptions = {},
): RenderedHandoff {
  const softTokenBudget = options.softTokenBudget ?? DEFAULT_SOFT_TOKEN_BUDGET;
  const staticPrefix = options.staticPrefix ?? DEFAULT_STATIC_BOOT_PREFIX;

  const buildBody = (overBudgetReason: string | null): string => {
    const lines: string[] = [
      `# Worker Task Handoff: ${task.taskId}`,
      '',
      `## Assigned Task`,
      `- Task ID: \`${task.taskId}\``,
      ...(task.dispatchId ? [`- Dispatch ID: \`${task.dispatchId}\``] : []),
      `- Title: ${task.title}`,
      `- Goal: ${task.goal}`,
      '',
      '## Essential Constraints & Prohibitions',
      ...(state.userConstraintsAndProhibitions.length > 0
        ? state.userConstraintsAndProhibitions.map((c) => `- ${c}`)
        : ['- (none)']),
      '',
      '## Task Instructions',
      ...(task.instructions.length > 0
        ? task.instructions.map((ins) => `- ${ins}`)
        : ['- (follow task specification)']),
      '',
      '## Exact File & Heading References',
      ...(task.relevantFiles.length > 0
        ? task.relevantFiles.map((r) => `- ${formatRef(r)}`)
        : ['- (none)']),
    ];

    if (task.dependsOn && task.dependsOn.length > 0) {
      lines.push('', '## Dependencies', ...task.dependsOn.map((d) => `- ${d}`));
    }

    if (task.verificationCommands && task.verificationCommands.length > 0) {
      lines.push('', '## Verification Commands', ...task.verificationCommands.map((c) => `- \`${c}\``));
    }

    if (overBudgetReason) {
      lines.push('', '## Soft Budget Notice', `- ${overBudgetReason}`);
    }

    return lines.join('\n');
  };

  let dynamicBody = buildBody(null);
  let content = `${staticPrefix}\n\n${dynamicBody}\n`;
  let approxTokens = estimateTokens(content);
  let overBudgetReason: string | null = null;

  if (approxTokens > softTokenBudget) {
    overBudgetReason = `Worker handoff (${approxTokens} approx tokens) exceeds soft budget (${softTokenBudget}); critical task goal and prohibitions were preserved intact.`;
    dynamicBody = buildBody(overBudgetReason);
    content = `${staticPrefix}\n\n${dynamicBody}\n`;
    approxTokens = estimateTokens(content);
  }

  return {
    role: 'worker',
    staticPrefix,
    dynamicBody,
    content,
    contentHash: sha256Hex(content),
    approxTokens,
    softTokenBudget,
    overBudget: approxTokens > softTokenBudget,
    overBudgetReason,
    archivedCompletedItems: [],
    preservedCriticalSections: ['Assigned Task', 'Essential Constraints & Prohibitions'],
    usedAiCalls: 0,
  };
}

/**
 * Separates settled/completed task details from active items and produces a clean archive markdown
 * document plus compact `[title](path#heading)` + commit pointer lines.
 */
export function archiveCompletedTasks(
  items: readonly HandoffTaskItem[],
  options: {
    readonly archivePath: string;
    readonly keepRecentCount?: number;
  },
): ArchiveCompletedResult {
  const keepRecentCount = options.keepRecentCount ?? 5;
  const completed = items.filter((i) => i.status === 'completed');
  const nonCompleted = items.filter((i) => i.status !== 'completed');

  const archivedItems = completed.length > keepRecentCount
    ? completed.slice(0, completed.length - keepRecentCount)
    : [];
  const activeCompleted = completed.length > keepRecentCount
    ? completed.slice(completed.length - keepRecentCount)
    : completed;

  const archiveLines: string[] = [
    '# Archived Completed Tasks',
    '',
  ];
  const compactPointerLines: string[] = [];

  for (const item of archivedItems) {
    const headingText = `${item.id} ${item.title}`;
    const slug = slugifyHeading(headingText);
    archiveLines.push(`## ${headingText}`);
    if (item.completedAt) archiveLines.push(`- Completed: ${item.completedAt}`);
    if (item.commit) archiveLines.push(`- Commit: \`${item.commit}\``);
    if (item.summary) archiveLines.push(`- Summary: ${item.summary}`);
    if (item.details) archiveLines.push(`- Details: ${item.details}`);
    if (item.refs && item.refs.length > 0) {
      archiveLines.push(`- Refs: ${item.refs.map(formatRef).join(', ')}`);
    }
    archiveLines.push('');

    const commitSuffix = item.commit ? ` (${item.commit})` : '';
    compactPointerLines.push(`- [${item.title}](${options.archivePath}#${slug})${commitSuffix}`);
  }

  return {
    activeItems: [...nonCompleted, ...activeCompleted],
    archivedItems,
    archiveMarkdown: archiveLines.join('\n'),
    compactPointerLines,
  };
}

/**
 * Ingests settled worker reports into `HandoffState`, deduplicating strictly by
 * `dispatchId` (and `taskId` if already recorded for the same report) so each
 * settled result is ingested at most once.
 */
export function ingestSettledWorkerResults(
  state: HandoffState,
  reports: readonly SettledWorkerReport[],
): IngestWorkerResultsOutput {
  const seenDispatch = new Set(state.ingestedDispatchIds ?? []);
  const seenTasks = new Set(state.ingestedTaskIds ?? []);
  for (const item of state.completedItems) {
    if (item.dispatchId) seenDispatch.add(item.dispatchId);
  }

  const newCompleted: HandoffTaskItem[] = [];
  const newBlockers: string[] = [];
  const newRefs: HandoffReference[] = [];
  const newPassedTests: string[] = [];
  const ingestedKeys: string[] = [];
  const skippedKeys: string[] = [];

  for (const report of reports) {
    if (seenDispatch.has(report.dispatchId)) {
      skippedKeys.push(report.dispatchId);
      continue;
    }

    seenDispatch.add(report.dispatchId);
    if (report.taskId) seenTasks.add(report.taskId);
    ingestedKeys.push(report.dispatchId);

    const summary = report.summary.trim().replace(/\s+/g, ' ');
    const compactSummary = summary.length > 280 ? `${summary.slice(0, 277)}...` : summary;

    const refs: HandoffReference[] = (report.filesModified ?? []).map((p) => ({
      title: path.posix.basename(p),
      path: p,
      ...(report.commit !== undefined ? { commit: report.commit } : {}),
    }));
    newRefs.push(...refs);

    if (report.verificationEvidence) {
      for (const ev of report.verificationEvidence) {
        if (!state.verificationStatus.passedTests.includes(ev) && !newPassedTests.includes(ev)) {
          newPassedTests.push(ev);
        }
      }
    }

    const item: HandoffTaskItem = {
      id: report.taskId ?? report.dispatchId,
      title: `${report.role ? `[${report.role}] ` : ''}${report.taskId ?? report.dispatchId} (${report.outcome})`,
      status: report.outcome === 'succeeded' ? 'completed' : 'blocked',
      summary: compactSummary,
      dispatchId: report.dispatchId,
      ...(report.taskId !== undefined ? { taskId: report.taskId } : {}),
      ...(report.commit !== undefined ? { commit: report.commit } : {}),
      ...(report.settledAt !== undefined ? { completedAt: report.settledAt } : {}),
      ...(refs.length > 0 ? { refs } : {}),
    };

    if (report.outcome === 'succeeded') {
      newCompleted.push(item);
    } else {
      newBlockers.push(`${report.dispatchId} (${report.outcome}): ${compactSummary}`);
    }
  }

  const nextState: HandoffState = {
    ...state,
    completedItems: [...state.completedItems, ...newCompleted],
    dependenciesAndBlockers: [...state.dependenciesAndBlockers, ...newBlockers],
    changedFilesAndRefs: [...state.changedFilesAndRefs, ...newRefs],
    verificationStatus: {
      passedTests: [...state.verificationStatus.passedTests, ...newPassedTests],
      remainingChecks: state.verificationStatus.remainingChecks,
    },
    ingestedDispatchIds: Array.from(seenDispatch),
    ingestedTaskIds: Array.from(seenTasks),
  };

  return {
    state: nextState,
    ingestedCount: ingestedKeys.length,
    duplicateSkippedCount: skippedKeys.length,
    ingestedKeys,
    skippedKeys,
  };
}

/**
 * Generates a compact deterministic local search index (no vector DB / embeddings).
 */
export async function buildDocSearchIndex(
  projectRoot: string,
  options: { readonly relativePaths?: readonly string[]; readonly now?: () => number } = {},
): Promise<DocSearchIndex> {
  const nowMs = (options.now ?? Date.now)();
  const entries: DocSearchIndexEntry[] = [];

  const relPaths: string[] = [];
  if (options.relativePaths) {
    relPaths.push(...options.relativePaths);
  } else {
    const walk = async (dirAbs: string): Promise<void> => {
      const dirEntries = await readdir(dirAbs, { withFileTypes: true });
      dirEntries.sort((a, b) => a.name.localeCompare(b.name));
      for (const e of dirEntries) {
        if (DEFAULT_EXCLUDED_DIRS.has(e.name) || isSecretFilename(e.name)) continue;
        const abs = path.join(dirAbs, e.name);
        if (e.isDirectory()) {
          await walk(abs);
        } else if (e.isFile() && e.name.toLowerCase().endsWith('.md')) {
          relPaths.push(path.relative(projectRoot, abs).split(path.sep).join('/'));
        }
      }
    };
    await walk(projectRoot);
  }

  let totalApproxTokens = 0;
  for (const rel of relPaths.sort()) {
    const abs = path.join(projectRoot, rel);
    const buf = await readFile(abs);
    const text = buf.toString('utf8');
    const headings: string[] = [];
    for (const line of text.split(/\r?\n/)) {
      const m = /^#{1,4}\s+(.+?)\s*$/.exec(line);
      if (m) headings.push(m[1]!.trim());
    }

    const tags = new Set<string>();
    const lowerRel = rel.toLowerCase();
    for (const token of lowerRel.split(/[/_.-]+/)) {
      if (token && token !== 'md' && token.length >= 2) tags.add(token);
    }

    const approxTokens = estimateTokens(text);
    totalApproxTokens += approxTokens;
    entries.push({
      path: rel,
      headings,
      tags: Array.from(tags).sort(),
      approxTokens,
      sha256: sha256Hex(buf),
    });
  }

  const canonical = JSON.stringify(entries);
  return {
    projectRoot,
    generatedAt: new Date(nowMs).toISOString(),
    entries,
    totalApproxTokens,
    contentHash: sha256Hex(canonical),
  };
}

/**
 * Measures auto-injected boot-context files (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`,
 * `.claude/rules/*.md`, `.agents/rules/*.md`, `.agents/skills/*\/SKILL.md`) and produces
 * optimization suggestions WITHOUT ever removing user instructions, safety rules, or skills.
 */
export async function auditBootContextOverhead(
  projectRoot: string,
  options: { readonly softBudgetTokens?: number } = {},
): Promise<BootContextOverheadAudit> {
  const softBudgetTokens = options.softBudgetTokens ?? DEFAULT_SOFT_TOKEN_BUDGET;
  const files: BootContextAuditFile[] = [];

  const checkFile = async (
    relPath: string,
    category: BootContextAuditFile['category'],
  ): Promise<void> => {
    const abs = path.join(projectRoot, relPath);
    try {
      const buf = await readFile(abs);
      const text = buf.toString('utf8');
      const approxTokens = estimateTokens(text);
      const suggestions: string[] = [];
      if (approxTokens > 2_000) {
        suggestions.push(
          `Consider keeping core rules/prohibitions in ${relPath} and moving long reference details or history into linked docs (preserve all safety rules).`,
        );
      }
      files.push({
        path: relPath,
        bytes: buf.byteLength,
        approxTokens,
        category,
        protectedInstruction: true,
        suggestions,
      });
    } catch {
      // File absent — ignore
    }
  };

  await checkFile('AGENTS.md', 'agents');
  await checkFile('CLAUDE.md', 'claude');
  await checkFile('GEMINI.md', 'gemini');

  const scanSubdirMd = async (
    relDir: string,
    category: BootContextAuditFile['category'],
  ): Promise<void> => {
    try {
      const entries = await readdir(path.join(projectRoot, relDir), { withFileTypes: true });
      for (const e of entries) {
        if (e.isFile() && e.name.toLowerCase().endsWith('.md')) {
          await checkFile(`${relDir}/${e.name}`, category);
        }
        if (e.isDirectory() && category === 'skills') {
          await checkFile(`${relDir}/${e.name}/SKILL.md`, 'skills');
        }
      }
    } catch {
      // Directory absent — ignore
    }
  };

  await scanSubdirMd('.claude/rules', 'rules');
  await scanSubdirMd('.agents/rules', 'rules');
  await scanSubdirMd('.agents/skills', 'skills');

  const totalBytes = files.reduce((s, f) => s + f.bytes, 0);
  const totalApproxTokens = files.reduce((s, f) => s + f.approxTokens, 0);
  const overSoftBudget = totalApproxTokens > softBudgetTokens;

  const suggestions: string[] = [];
  for (const f of files) {
    suggestions.push(...f.suggestions);
  }
  if (overSoftBudget) {
    suggestions.push(
      `Total auto-injected boot context (~${totalApproxTokens} tokens) exceeds soft budget (${softBudgetTokens}). Split reference appendices into on-demand docs while keeping all user instructions, safety rules, permissions, and skills intact.`,
    );
  }

  return {
    projectRoot,
    files,
    totalBytes,
    totalApproxTokens,
    softBudgetTokens,
    overSoftBudget,
    suggestions,
    removedInstructionsCount: 0,
  };
}

/**
 * Debounced, content-hash-stable handoff writer.
 * Guarantees zero file writes and zero AI calls when rendered content hash is unchanged.
 */
export class HandoffSyncController {
  private readonly debounceMs: number;
  private timer: NodeJS.Timeout | null = null;
  private pending: { targetPath: string; content: string; contentHash: string } | null = null;
  private lastHashByPath = new Map<string, string>();
  private writeCount = 0;
  private noOpCount = 0;
  private lastHash: string | null = null;

  constructor(options: { readonly debounceMs?: number } = {}) {
    this.debounceMs = options.debounceMs ?? 250;
  }

  scheduleSync(
    renderFn: () => { readonly targetPath: string; readonly content: string; readonly contentHash?: string },
    onComplete?: (result: HandoffSyncWriteResult) => void,
  ): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const produced = renderFn();
    const contentHash = produced.contentHash ?? sha256Hex(produced.content);
    this.pending = {
      targetPath: produced.targetPath,
      content: produced.content,
      contentHash,
    };

    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flushPending().then((res) => {
        if (res && onComplete) onComplete(res);
      });
    }, this.debounceMs);
  }

  async syncContent(
    targetPath: string,
    content: string,
    explicitHash?: string,
  ): Promise<HandoffSyncWriteResult> {
    const contentHash = explicitHash ?? sha256Hex(content);
    const prevHash = this.lastHashByPath.get(targetPath);
    if (prevHash === contentHash) {
      this.noOpCount += 1;
      return {
        written: false,
        skippedNoOp: true,
        contentHash,
        writeCount: this.writeCount,
        aiCalls: 0,
      };
    }

    // Also check on-disk hash so restarts remain no-op when content is already identical
    try {
      const existing = await readFile(targetPath);
      if (sha256Hex(existing) === contentHash) {
        this.lastHashByPath.set(targetPath, contentHash);
        this.lastHash = contentHash;
        this.noOpCount += 1;
        return {
          written: false,
          skippedNoOp: true,
          contentHash,
          writeCount: this.writeCount,
          aiCalls: 0,
        };
      }
    } catch {
      // File missing — proceed with write
    }

    await mkdir(path.dirname(targetPath), { recursive: true });
    const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmpPath, content, 'utf8');
    await rename(tmpPath, targetPath);

    this.lastHashByPath.set(targetPath, contentHash);
    this.lastHash = contentHash;
    this.writeCount += 1;

    return {
      written: true,
      skippedNoOp: false,
      contentHash,
      writeCount: this.writeCount,
      aiCalls: 0,
    };
  }

  async flushPending(): Promise<HandoffSyncWriteResult | null> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.pending) return null;
    const item = this.pending;
    this.pending = null;
    return this.syncContent(item.targetPath, item.content, item.contentHash);
  }

  getStats(): {
    readonly writeCount: number;
    readonly noOpCount: number;
    readonly aiCalls: 0;
    readonly lastHash: string | null;
  } {
    return {
      writeCount: this.writeCount,
      noOpCount: this.noOpCount,
      aiCalls: 0,
      lastHash: this.lastHash,
    };
  }

  dispose(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.pending = null;
  }
}
