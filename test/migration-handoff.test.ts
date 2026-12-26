import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  applyMigrationPlan,
  buildMigrationDryRunPlan,
  estimateTokens,
  rollbackMigration,
  scanProjectInventory,
  sha256Hex,
  slugifyHeading,
} from '../src/core/project-migration.ts';
import type { SemanticClassifier } from '../src/core/project-migration.ts';
import {
  DEFAULT_LIGHTWEIGHT_CLASSIFIER_POLICIES,
  buildBoundedClassifierPrompt,
  buildCliInvocation,
  createLightweightSemanticClassifier,
  defaultExecRunner,
  parseClassifierVerdict,
} from '../src/adapters/context/semantic-classifier.ts';
import {
  HandoffSyncController,
  archiveCompletedTasks,
  auditBootContextOverhead,
  buildDocSearchIndex,
  ingestSettledWorkerResults,
  renderCoordinatorHandoff,
  renderWorkerTaskHandoff,
} from '../src/core/handoff-guard.ts';
import type { HandoffState, HandoffTaskItem, SettledWorkerReport } from '../src/core/handoff-guard.ts';

async function createBloatedFixture(): Promise<{
  projectDir: string;
  outsideDir: string;
  cleanup: () => Promise<void>;
}> {
  const base = await mkdtemp(path.join(os.tmpdir(), 'ug-mig-test-'));
  const projectDir = path.join(base, 'project');
  const outsideDir = path.join(base, 'outside');
  await mkdir(path.join(projectDir, 'src'), { recursive: true });
  await mkdir(path.join(projectDir, 'docs'), { recursive: true });
  await mkdir(path.join(projectDir, 'node_modules', 'fake-pkg'), { recursive: true });
  await mkdir(path.join(projectDir, '.claude', 'rules'), { recursive: true });
  await mkdir(outsideDir, { recursive: true });

  // Live code referenced by an old doc
  await writeFile(path.join(projectDir, 'src', 'engine.ts'), 'export const engine = true;\n', 'utf8');

  // Ignored generated file & secrets
  await writeFile(path.join(projectDir, 'node_modules', 'fake-pkg', 'README.md'), '# Ignore Me\n', 'utf8');
  await writeFile(path.join(projectDir, '.env'), 'API_KEY=super-secret-value\n', 'utf8');
  await writeFile(path.join(projectDir, 'credentials.json'), '{"secret":"abc"}\n', 'utf8');
  await writeFile(path.join(projectDir, 'server.key'), 'PRIVATE KEY\n', 'utf8');

  // Outside secret & symlink escape
  await writeFile(path.join(outsideDir, 'outside.md'), '# Outside Secret Doc\n', 'utf8');
  await symlink(path.join(outsideDir, 'outside.md'), path.join(projectDir, 'docs', 'escape-link.md'));

  // Large AGENTS.md
  const agentsPadding = Array.from({ length: 120 }, (_, i) => `- Rule appendix line ${i + 1}: keep all safety invariants verified before deployment.`).join('\n');
  await writeFile(
    path.join(projectDir, 'AGENTS.md'),
    `# Project AGENTS\n\n## Prohibitions\n- NEVER commit secrets.\n- NEVER run git reset --hard.\n\n## Detailed Notes\n${agentsPadding}\n`,
    'utf8',
  );
  await writeFile(
    path.join(projectDir, '.claude', 'rules', 'safety.md'),
    '# Safety Rule\n- Always preserve user instructions and safety rules.\n',
    'utf8',
  );

  // Bloated DEV_STATUS.md with 30 completed tasks + critical sections
  const completedSections = Array.from({ length: 30 }, (_, i) => {
    const n = i + 1;
    return [
      `## [x] Completed Task ${n}`,
      `- [x] Implemented module part ${n} and verified unit assertions in \`src/engine.ts\`.`,
      `- Detailed completion notes for task ${n}: all checks passed with zero regressions across core handlers.`,
      '',
    ].join('\n');
  }).join('\n');

  const duplicateParagraph =
    'This is an intentionally duplicated handoff instruction block that exceeds one hundred and twenty characters so the deterministic scanner reliably detects exact duplicates across multiple markdown documents.';

  await writeFile(
    path.join(projectDir, 'docs', 'DEV_STATUS.md'),
    [
      '# Development Status',
      '',
      '## Requirements & Prohibitions',
      '- Preserve all existing requirements and safety prohibitions during migration.',
      '',
      '## Open Items & Uncertainties',
      '- Verify native chat orchestration hook behavior on future Orca releases.',
      '',
      duplicateParagraph,
      '',
      completedSections,
    ].join('\n'),
    'utf8',
  );

  // Duplicate handoff note
  await writeFile(
    path.join(projectDir, 'docs', 'HANDOFF_OLD.md'),
    [
      '# Old Handoff Notes',
      '',
      '## Decisions & Rationale',
      '- Keep deterministic zero-AI migration as default for safety and predictability.',
      '',
      duplicateParagraph,
      '',
    ].join('\n'),
    'utf8',
  );

  // Old doc referencing LIVE code (must NOT be flagged stale solely by mtime!)
  const liveDocPath = path.join(projectDir, 'docs', 'LIVE_SPEC.md');
  await writeFile(
    liveDocPath,
    '# Live Engine Spec\n\nImplemented in [engine.ts](../src/engine.ts) and verified via `src/engine.ts`.\n',
    'utf8',
  );
  const ancientTime = new Date('2020-01-01T00:00:00.000Z');
  await utimes(liveDocPath, ancientTime, ancientTime);

  // Stale doc referencing DELETED code (should be flagged)
  await writeFile(
    path.join(projectDir, 'docs', 'STALE_SPEC.md'),
    '# Deleted Feature Spec\n\nSee [deleted.ts](../src/deleted-module.ts) for details.\n',
    'utf8',
  );

  return {
    projectDir,
    outsideDir,
    cleanup: async () => {
      await rm(base, { recursive: true, force: true });
    },
  };
}

test('AC-B: scanProjectInventory excludes secrets, node_modules, and symlink escapes; never flags live-referenced doc stale by mtime alone', async () => {
  const fixture = await createBloatedFixture();
  try {
    const inv = await scanProjectInventory(fixture.projectDir);
    const paths = inv.files.map((f) => f.path);

    // Must exclude node_modules, .env, credentials.json, server.key, and symlink escape
    assert.ok(!paths.some((p) => p.includes('node_modules')));
    assert.ok(!paths.some((p) => p.includes('.env')));
    assert.ok(!paths.some((p) => p.includes('escape-link.md')));

    assert.ok(inv.warnings.some((w) => w.kind === 'skipped_symlink_escape' && w.path.includes('escape-link.md')));
    assert.ok(inv.warnings.some((w) => w.kind === 'skipped_secret' && w.path === '.env'));
    assert.ok(inv.warnings.some((w) => w.kind === 'skipped_secret' && w.path === 'credentials.json'));
    assert.ok(inv.warnings.some((w) => w.kind === 'skipped_secret' && w.path === 'server.key'));

    // Duplicate block detected across DEV_STATUS.md and HANDOFF_OLD.md
    assert.ok(inv.duplicateBlocks.length >= 1);
    const dup = inv.duplicateBlocks[0]!;
    assert.ok(dup.locations.length >= 2);

    // Completed sections detected in DEV_STATUS.md
    const devStatus = inv.files.find((f) => f.path === 'docs/DEV_STATUS.md');
    assert.ok(devStatus);
    assert.equal(devStatus.completedSections.length, 30);

    // Dry-run plan checks
    const plan = await buildMigrationDryRunPlan(inv);
    assert.equal(plan.aiCallsMade, 0);
    assert.equal(plan.usedSemanticClassifier, false);
    assert.deepEqual(plan.irreversibleOperations, []);
    assert.ok(plan.estimatedTokenSavings > 0);
    assert.ok(plan.preservedExistingConventions.some((s) => s.includes('AGENTS.md')));

    // LIVE_SPEC.md has ancient mtime (2020) but live repo reference -> must NOT be flagged stale
    assert.ok(!plan.conflictsOrAmbiguous.some((c) => c.kind === 'potentially_stale_doc' && c.paths.includes('docs/LIVE_SPEC.md')));
    // STALE_SPEC.md references deleted file -> MUST be flagged
    assert.ok(plan.conflictsOrAmbiguous.some((c) => c.kind === 'potentially_stale_doc' && c.paths.includes('docs/STALE_SPEC.md')));
  } finally {
    await fixture.cleanup();
  }
});

test('AC-B: unapproved applyMigrationPlan fails closed; approved apply compacts sources, preserves critical sections, and rollback restores byte-for-byte', async () => {
  const fixture = await createBloatedFixture();
  try {
    const inv = await scanProjectInventory(fixture.projectDir);
    const plan = await buildMigrationDryRunPlan(inv);

    // Fails closed without explicit approval
    const rejected = await applyMigrationPlan(plan, { approved: false });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.status, 'rejected_unapproved');
    assert.equal(rejected.backupManifestPath, null);

    // Capture original contents & SHA-256 hashes
    const origAgentsBuf = await readFile(path.join(fixture.projectDir, 'AGENTS.md'));
    const origDevStatusBuf = await readFile(path.join(fixture.projectDir, 'docs', 'DEV_STATUS.md'));
    const origHandoffOldBuf = await readFile(path.join(fixture.projectDir, 'docs', 'HANDOFF_OLD.md'));
    const origAgentsHash = sha256Hex(origAgentsBuf);
    const origDevStatusHash = sha256Hex(origDevStatusBuf);
    const origHandoffOldHash = sha256Hex(origHandoffOldBuf);
    const beforeDevStatusTokens = estimateTokens(origDevStatusBuf.toString('utf8'));
    const beforeHandoffOldTokens = estimateTokens(origHandoffOldBuf.toString('utf8'));

    // Approved apply
    const applied = await applyMigrationPlan(plan, { approved: true });
    assert.equal(applied.ok, true);
    assert.equal(applied.status, 'applied');
    assert.ok(applied.backupManifestPath);
    assert.ok(applied.createdPaths.includes('docs/DOC_INDEX.md'));
    assert.ok(applied.createdPaths.includes('docs/HANDOFF.md'));
    const archiveCreated = applied.createdPaths.find((p) => p.startsWith('docs/archive/') && p.endsWith('.completed.md'));
    assert.ok(archiveCreated, 'Expected completed-sections archive file to be created');
    assert.ok(applied.modifiedPaths.includes('docs/DEV_STATUS.md'));
    assert.ok(applied.modifiedPaths.includes('docs/HANDOFF_OLD.md'));

    // Generated handoff preserves critical sections & references
    const handoffText = await readFile(path.join(fixture.projectDir, 'docs', 'HANDOFF.md'), 'utf8');
    assert.match(handoffText, /Prohibitions/);
    assert.match(handoffText, /Requirements & Prohibitions/);
    assert.match(handoffText, /Open Items & Uncertainties/);
    assert.match(handoffText, /Decisions & Rationale/);

    // Protected instruction file AGENTS.md MUST remain untouched
    assert.equal(sha256Hex(await readFile(path.join(fixture.projectDir, 'AGENTS.md'))), origAgentsHash);

    // Bloated docs/DEV_STATUS.md IS actually shrunk with working archive links & critical sections intact
    const afterDevStatus = await readFile(path.join(fixture.projectDir, 'docs', 'DEV_STATUS.md'), 'utf8');
    const afterDevStatusTokens = estimateTokens(afterDevStatus);
    assert.ok(
      afterDevStatusTokens < beforeDevStatusTokens,
      `Expected DEV_STATUS.md tokens to shrink (${afterDevStatusTokens} < ${beforeDevStatusTokens})`,
    );
    assert.match(afterDevStatus, /## Requirements & Prohibitions/);
    assert.match(afterDevStatus, /## Open Items & Uncertainties/);
    assert.match(afterDevStatus, /## Archived Completed Sections/);
    const relArchive = path.posix.relative('docs', archiveCreated!);
    assert.ok(afterDevStatus.includes(`(${relArchive}#${slugifyHeading('[x] Completed Task 1')})`));
    assert.ok(afterDevStatus.includes(`(${relArchive}#${slugifyHeading('[x] Completed Task 30')})`));
    assert.ok(!afterDevStatus.includes('Detailed completion notes for task 1:'));

    const archiveContent = await readFile(path.join(fixture.projectDir, archiveCreated!), 'utf8');
    assert.match(archiveContent, /## \[x\] Completed Task 1/);
    assert.match(archiveContent, /## \[x\] Completed Task 30/);
    assert.match(archiveContent, /Detailed completion notes for task 1:/);

    // Duplicate secondary doc docs/HANDOFF_OLD.md IS actually shrunk via canonical pointer
    const afterHandoffOld = await readFile(path.join(fixture.projectDir, 'docs', 'HANDOFF_OLD.md'), 'utf8');
    const afterHandoffOldTokens = estimateTokens(afterHandoffOld);
    assert.ok(
      afterHandoffOldTokens < beforeHandoffOldTokens,
      `Expected HANDOFF_OLD.md tokens to shrink (${afterHandoffOldTokens} < ${beforeHandoffOldTokens})`,
    );
    assert.match(afterHandoffOld, /## Decisions & Rationale/);
    assert.match(afterHandoffOld, /> See canonical section in \[DEV_STATUS\.md\]\(DEV_STATUS\.md#open-items-uncertainties\)\./);
    assert.ok(!afterHandoffOld.includes('This is an intentionally duplicated handoff instruction block'));

    // Plan savings match ACTUAL net token reduction of modified source docs exactly
    const actualNetSavings =
      (beforeDevStatusTokens - afterDevStatusTokens) + (beforeHandoffOldTokens - afterHandoffOldTokens);
    assert.equal(plan.estimatedTokenSavings, actualNetSavings);

    // Rollback restores modified source files byte-for-byte & removes newly created files
    const rollback = await rollbackMigration(applied.backupManifestPath!);
    assert.equal(rollback.ok, true);
    assert.deepEqual(rollback.errors, []);
    assert.equal(sha256Hex(await readFile(path.join(fixture.projectDir, 'docs', 'DEV_STATUS.md'))), origDevStatusHash);
    assert.equal(sha256Hex(await readFile(path.join(fixture.projectDir, 'docs', 'HANDOFF_OLD.md'))), origHandoffOldHash);
    assert.equal(sha256Hex(await readFile(path.join(fixture.projectDir, 'AGENTS.md'))), origAgentsHash);
    await assert.rejects(() => readFile(path.join(fixture.projectDir, 'docs', 'DOC_INDEX.md')));
    await assert.rejects(() => readFile(path.join(fixture.projectDir, 'docs', 'HANDOFF.md')));
    await assert.rejects(() => readFile(path.join(fixture.projectDir, archiveCreated!)));
  } finally {
    await fixture.cleanup();
  }
});

test('AC-B: concurrent edit conflict aborts applyMigrationPlan cleanly without overwriting user changes', async () => {
  const fixture = await createBloatedFixture();
  try {
    const inv = await scanProjectInventory(fixture.projectDir);
    const plan = await buildMigrationDryRunPlan(inv);

    // Simulate user editing AGENTS.md after dry-run
    const modifiedContent = '# Modified By User\n- Important concurrent edit.\n';
    await writeFile(path.join(fixture.projectDir, 'AGENTS.md'), modifiedContent, 'utf8');

    const result = await applyMigrationPlan(plan, { approved: true });
    assert.equal(result.ok, false);
    assert.equal(result.status, 'aborted_conflict');
    assert.ok(result.conflicts.some((c) => c.startsWith('AGENTS.md')));

    // User's edit must remain completely intact
    assert.equal(await readFile(path.join(fixture.projectDir, 'AGENTS.md'), 'utf8'), modifiedContent);
    await assert.rejects(() => readFile(path.join(fixture.projectDir, 'docs', 'DOC_INDEX.md')));
  } finally {
    await fixture.cleanup();
  }
});

test('buildMigrationDryRunPlan invokes optional SemanticClassifier only when supplied', async () => {
  const fixture = await createBloatedFixture();
  try {
    const inv = await scanProjectInventory(fixture.projectDir);
    let calls = 0;
    const classifier: SemanticClassifier = {
      name: 'mock-classifier',
      async classifyConflict() {
        calls += 1;
        return {
          decision: 'preserve_both',
          rationale: 'Both documents contain context-specific guidance.',
        };
      },
    };
    const plan = await buildMigrationDryRunPlan(inv, { semanticClassifier: classifier });
    assert.equal(plan.usedSemanticClassifier, true);
    assert.equal(plan.aiCallsMade, calls);
    assert.ok(calls >= 1);
    assert.ok(plan.conflictsOrAmbiguous.some((c) => c.resolvedBySemanticClassifier));
  } finally {
    await fixture.cleanup();
  }
});

function makeBaseState(completedCount = 0): HandoffState {
  const completedItems: HandoffTaskItem[] = Array.from({ length: completedCount }, (_, i) => ({
    id: `T-${i + 1}`,
    title: `Completed Task ${i + 1}`,
    status: 'completed',
    commit: `abc${String(i + 1).padStart(4, '0')}`,
    summary: `Completed task ${i + 1} with deterministic unit test coverage and full verification evidence.`,
    details: 'Extended historical log detail '.repeat(20),
  }));

  return {
    goal: 'Ship deterministic Usage Guard migration and handoff guard modules.',
    currentPosition: 'Core modules implemented and awaiting final test run.',
    completedItems,
    inProgressItems: [{ id: 'W1B', title: 'Write integration tests', status: 'in_progress' }],
    todoItems: [{ id: 'W2', title: 'Wire CLI commands', status: 'todo' }],
    nextPriorityTasks: [{ id: 'W2', title: 'Wire CLI commands', status: 'todo' }],
    dependenciesAndBlockers: ['Waiting on coordinator review of W1B diff.'],
    decisionsWithRationale: [
      {
        id: 'ADR-01',
        decision: 'Zero AI calls for deterministic migration and handoff sync',
        rationale: 'Saves quota and prevents non-deterministic truncation of safety rules.',
      },
    ],
    userConstraintsAndProhibitions: [
      'CRITICAL_PROHIBITION: NEVER commit secrets or run destructive git commands.',
      'CRITICAL_PROHIBITION: NEVER remove user safety instructions.',
    ],
    changedFilesAndRefs: [
      { title: 'project-migration.ts', path: 'src/core/project-migration.ts', heading: 'applyMigrationPlan' },
    ],
    verificationStatus: {
      passedTests: ['pnpm run typecheck'],
      remainingChecks: ['pnpm test'],
    },
    uncommittedState: '3 new files untracked in worktree.',
    resumeInstructions: 'Run pnpm test and report exact output to coordinator.',
  };
}

test('Handoff Guard: soft budget archives older completed items first and NEVER truncates critical sections', () => {
  const state = makeBaseState(25);
  const rendered = renderCoordinatorHandoff(state, { softTokenBudget: 400 });

  assert.equal(rendered.usedAiCalls, 0);
  assert.ok(rendered.archivedCompletedItems.length > 0);
  assert.equal(rendered.overBudget, true);
  assert.ok(rendered.overBudgetReason && rendered.overBudgetReason.includes('preserved without truncation'));

  // Critical prohibitions, decisions, blockers, uncommitted state, and resume instructions MUST remain intact
  assert.match(rendered.content, /CRITICAL_PROHIBITION: NEVER commit secrets/);
  assert.match(rendered.content, /CRITICAL_PROHIBITION: NEVER remove user safety instructions/);
  assert.match(rendered.content, /ADR-01/);
  assert.match(rendered.content, /Waiting on coordinator review of W1B diff/);
  assert.match(rendered.content, /3 new files untracked in worktree/);
  assert.match(rendered.content, /Run pnpm test and report exact output to coordinator/);
});

test('Handoff Guard: static boot prefix is byte-identical across dynamic updates & hash-stable sync produces 0 writes on no-op', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ug-sync-test-'));
  try {
    const targetPath = path.join(tmpDir, 'HANDOFF.md');
    const state1 = makeBaseState(1);
    const state2 = { ...state1, currentPosition: 'Updated progress position after tests passed.' };

    const r1 = renderCoordinatorHandoff(state1);
    const r2 = renderCoordinatorHandoff(state2);

    // Prompt-cache prefix stability: static prefix byte-identical
    assert.equal(r1.staticPrefix, r2.staticPrefix);
    assert.ok(r1.content.startsWith(r1.staticPrefix));
    assert.ok(r2.content.startsWith(r2.staticPrefix));

    const controller = new HandoffSyncController({ debounceMs: 10 });
    const w1 = await controller.syncContent(targetPath, r1.content, r1.contentHash);
    assert.equal(w1.written, true);
    assert.equal(w1.skippedNoOp, false);
    assert.equal(w1.aiCalls, 0);

    // Repeated sync with identical state -> 0 writes, 0 AI calls
    const w2 = await controller.syncContent(targetPath, r1.content, r1.contentHash);
    assert.equal(w2.written, false);
    assert.equal(w2.skippedNoOp, true);
    assert.equal(w2.writeCount, 1);
    assert.equal(w2.aiCalls, 0);

    // Changed state writes again
    const w3 = await controller.syncContent(targetPath, r2.content, r2.contentHash);
    assert.equal(w3.written, true);
    assert.equal(w3.writeCount, 2);

    controller.dispose();
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('Handoff Guard: worker handoff is strictly task-scoped; settled worker ingestion deduplicates by dispatchId', () => {
  const state = makeBaseState(2);
  const workerRendered = renderWorkerTaskHandoff(state, {
    taskId: 'task_w1b',
    dispatchId: 'ctx_w1b',
    title: 'Implement migration engine',
    goal: 'Create project-migration.ts and handoff-guard.ts',
    instructions: ['Only create new owned files.'],
    relevantFiles: [{ title: 'project-migration.ts', path: 'src/core/project-migration.ts' }],
    verificationCommands: ['pnpm run typecheck', 'pnpm test'],
  });
  assert.equal(workerRendered.role, 'worker');
  assert.match(workerRendered.content, /task_w1b/);
  assert.match(workerRendered.content, /CRITICAL_PROHIBITION/);
  // Must NOT drag unrelated completed tasks into worker scope
  assert.ok(!workerRendered.content.includes('Completed Task 1'));

  const reports: readonly SettledWorkerReport[] = [
    {
      dispatchId: 'ctx_001',
      taskId: 'task_001',
      role: 'author',
      outcome: 'succeeded',
      summary: 'Implemented core helper with zero runtime dependencies.',
      filesModified: ['src/core/project-migration.ts'],
      verificationEvidence: ['node --test passed'],
      commit: '1111aaa',
    },
    // Duplicate dispatchId — must be skipped!
    {
      dispatchId: 'ctx_001',
      taskId: 'task_001',
      role: 'author',
      outcome: 'succeeded',
      summary: 'Duplicate replay of ctx_001.',
    },
  ];

  const ingested1 = ingestSettledWorkerResults(state, reports);
  assert.equal(ingested1.ingestedCount, 1);
  assert.equal(ingested1.duplicateSkippedCount, 1);
  assert.deepEqual(ingested1.skippedKeys, ['ctx_001']);

  // Second ingestion pass with same dispatchId -> skipped again
  const ingested2 = ingestSettledWorkerResults(ingested1.state, [reports[0]!]);
  assert.equal(ingested2.ingestedCount, 0);
  assert.equal(ingested2.duplicateSkippedCount, 1);
});

test('Handoff Guard: archiveCompletedTasks, buildDocSearchIndex, and auditBootContextOverhead preserve safety rules', async () => {
  const fixture = await createBloatedFixture();
  try {
    const state = makeBaseState(8);
    const archived = archiveCompletedTasks(state.completedItems, {
      archivePath: 'docs/archive/completed.md',
      keepRecentCount: 3,
    });
    assert.equal(archived.activeItems.length, 3);
    assert.equal(archived.archivedItems.length, 5);
    assert.equal(archived.compactPointerLines.length, 5);
    assert.match(archived.archiveMarkdown, /## T-1 Completed Task 1/);

    const index = await buildDocSearchIndex(fixture.projectDir);
    assert.ok(index.entries.some((e) => e.path === 'AGENTS.md'));
    assert.ok(!index.entries.some((e) => e.path.includes('.env')));
    assert.ok(index.contentHash.length === 64);

    const audit = await auditBootContextOverhead(fixture.projectDir, { softBudgetTokens: 500 });
    assert.equal(audit.removedInstructionsCount, 0);
    assert.equal(audit.overSoftBudget, true);
    assert.ok(audit.files.some((f) => f.path === 'AGENTS.md' && f.protectedInstruction === true));
    assert.ok(audit.files.some((f) => f.path === '.claude/rules/safety.md' && f.protectedInstruction === true));
    assert.ok(audit.suggestions.length >= 1);
  } finally {
    await fixture.cleanup();
  }
});

test('H1 P1-1: scan skips in-root symlink aliasing .env as skipped_secret; rollback rejects symlink target/parent and outside manifest', async () => {
  const fixture = await createBloatedFixture();
  try {
    // In-root symlink aliasing .env -> MUST be skipped as skipped_secret
    await symlink(path.join(fixture.projectDir, '.env'), path.join(fixture.projectDir, 'docs', 'notes.md'));
    const inv = await scanProjectInventory(fixture.projectDir);
    assert.ok(!inv.files.some((f) => f.path === 'docs/notes.md'));
    assert.ok(
      inv.warnings.some((w) => w.kind === 'skipped_secret' && w.path === 'docs/notes.md'),
      'Expected docs/notes.md -> ../.env to be rejected as skipped_secret',
    );

    // Apply clean migration
    const plan = await buildMigrationDryRunPlan(inv);
    const applied = await applyMigrationPlan(plan, { approved: true });
    assert.equal(applied.ok, true);
    assert.ok(applied.backupManifestPath);

    // Replace created docs/DOC_INDEX.md with a symlink pointing outside project -> rollback MUST reject!
    const indexAbs = path.join(fixture.projectDir, 'docs', 'DOC_INDEX.md');
    const outsideTarget = path.join(fixture.outsideDir, 'victim.md');
    await writeFile(outsideTarget, '# Do Not Delete\n', 'utf8');
    await rm(indexAbs);
    await symlink(outsideTarget, indexAbs);

    const rbSym = await rollbackMigration(applied.backupManifestPath!, {
      expectedProjectRoot: fixture.projectDir,
    });
    assert.equal(rbSym.ok, false);
    assert.ok(rbSym.errors.some((e) => /symlink/i.test(e)));
    assert.equal(await readFile(outsideTarget, 'utf8'), '# Do Not Delete\n');

    // Rollback rejects manifest outside backup root
    const evilManifest = path.join(fixture.outsideDir, 'evil-manifest.json');
    await writeFile(evilManifest, await readFile(applied.backupManifestPath!, 'utf8'), 'utf8');
    const rbOutside = await rollbackMigration(evilManifest, {
      expectedProjectRoot: fixture.projectDir,
    });
    assert.equal(rbOutside.ok, false);
    assert.ok(rbOutside.errors.some((e) => /escapes|outside|Rejected/i.test(e)));

    // Restore regular file, then replace parent dir with symlink -> rollback MUST reject!
    await rm(indexAbs);
    const docsDir = path.join(fixture.projectDir, 'docs');
    const docsBackup = path.join(fixture.projectDir, 'docs-real-tmp');
    const outsideDocs = path.join(fixture.outsideDir, 'fake-docs');
    await mkdir(outsideDocs, { recursive: true });
    await writeFile(path.join(outsideDocs, 'HANDOFF.md'), '# Outside\n', 'utf8');
    const { rename: fsRename } = await import('node:fs/promises');
    await fsRename(docsDir, docsBackup);
    await symlink(outsideDocs, docsDir);
    const rbParentSym = await rollbackMigration(applied.backupManifestPath!, {
      expectedProjectRoot: fixture.projectDir,
    });
    assert.equal(rbParentSym.ok, false);
    assert.ok(rbParentSym.errors.some((e) => /symlink/i.test(e)));
    assert.equal(await readFile(path.join(outsideDocs, 'HANDOFF.md'), 'utf8'), '# Outside\n');
  } finally {
    await fixture.cleanup();
  }
});

test('H1 P1-2: apply detects newly created file conflict, persists in_progress manifest before swap via onManifestCreated, and rollback refuses to clobber post-migration edit', async () => {
  const fixture = await createBloatedFixture();
  try {
    // 1. Newly created file appearing at target path after dry-run MUST abort apply!
    const inv1 = await scanProjectInventory(fixture.projectDir);
    const plan1 = await buildMigrationDryRunPlan(inv1);
    assert.equal(plan1.expectedFiles['docs/DOC_INDEX.md']?.exists, false);
    await writeFile(path.join(fixture.projectDir, 'docs', 'DOC_INDEX.md'), '# Race Created\n', 'utf8');
    const conflictRes = await applyMigrationPlan(plan1, { approved: true });
    assert.equal(conflictRes.ok, false);
    assert.equal(conflictRes.status, 'aborted_conflict');
    assert.ok(conflictRes.conflicts.some((c) => c.includes('docs/DOC_INDEX.md')));
    assert.equal(
      await readFile(path.join(fixture.projectDir, 'docs', 'DOC_INDEX.md'), 'utf8'),
      '# Race Created\n',
    );
    await rm(path.join(fixture.projectDir, 'docs', 'DOC_INDEX.md'));

    // 2. onManifestCreated fires BEFORE the first target file swap with status='in_progress'
    const inv2 = await scanProjectInventory(fixture.projectDir);
    const plan2 = await buildMigrationDryRunPlan(inv2);
    let callbackSawInProgress = false;
    let targetAbsentAtCallback = false;
    let callbackManifestPath: string | null = null;
    const applied = await applyMigrationPlan(plan2, {
      approved: true,
      onManifestCreated: async (manifestPath) => {
        callbackManifestPath = manifestPath;
        const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
        callbackSawInProgress = manifest.status === 'in_progress';
        try {
          await readFile(path.join(fixture.projectDir, 'docs', 'DOC_INDEX.md'));
          targetAbsentAtCallback = false;
        } catch {
          targetAbsentAtCallback = true;
        }
      },
    });
    assert.equal(applied.ok, true);
    assert.equal(callbackSawInProgress, true);
    assert.equal(targetAbsentAtCallback, true);
    assert.equal(callbackManifestPath, applied.backupManifestPath);
    const finalManifest = JSON.parse(await readFile(applied.backupManifestPath!, 'utf8'));
    assert.equal(finalManifest.status, 'applied');

    // 3. Post-migration edit to generated file -> rollback MUST NOT clobber or unlink it!
    const userEdit = '# User Post-Migration Work\nImportant unsaved decisions.\n';
    await writeFile(path.join(fixture.projectDir, 'docs', 'HANDOFF.md'), userEdit, 'utf8');
    const rbEdited = await rollbackMigration(applied.backupManifestPath!, {
      expectedProjectRoot: fixture.projectDir,
    });
    assert.equal(rbEdited.ok, false);
    assert.ok(rbEdited.errors.some((e) => e.includes('post_migration_edit_conflict') && e.includes('docs/HANDOFF.md')));
    assert.equal(await readFile(path.join(fixture.projectDir, 'docs', 'HANDOFF.md'), 'utf8'), userEdit);
  } finally {
    await fixture.cleanup();
  }
});

test('H1 P1-3: same-basename docs get distinct archive paths and unowned HANDOFF.md is never overwritten', async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'ug-mig-p13-'));
  try {
    await mkdir(path.join(base, 'a'), { recursive: true });
    await mkdir(path.join(base, 'b'), { recursive: true });
    await mkdir(path.join(base, 'docs'), { recursive: true });

    const longCompleted = (label: string) =>
      [
        `# Status ${label}`,
        '',
        `## [x] Completed Work ${label}`,
        ...Array.from({ length: 12 }, (_, i) => `- [x] Completed step ${i + 1} for ${label} with full verification details.`),
        '',
      ].join('\n');

    await writeFile(path.join(base, 'a', 'STATUS.md'), longCompleted('Alpha'), 'utf8');
    await writeFile(path.join(base, 'b', 'STATUS.md'), longCompleted('Beta'), 'utf8');

    const unownedHandoff = '# Team Handcrafted Handoff\nDO NOT OVERWRITE THIS FILE.\n';
    await writeFile(path.join(base, 'docs', 'HANDOFF.md'), unownedHandoff, 'utf8');

    const inv = await scanProjectInventory(base);
    const plan = await buildMigrationDryRunPlan(inv);

    const archiveActions = plan.actions.filter((a) => a.kind === 'archive_completed');
    assert.equal(archiveActions.length, 2);
    assert.notEqual(archiveActions[0]!.targetPath, archiveActions[1]!.targetPath);

    assert.ok(
      plan.conflictsOrAmbiguous.some(
        (c) => c.kind === 'unowned_target_conflict' && c.paths.includes('docs/HANDOFF.md'),
      ),
    );
    const handoffAction = plan.actions.find((a) => a.kind === 'generate_handoff');
    assert.ok(handoffAction);
    assert.notEqual(handoffAction.targetPath, 'docs/HANDOFF.md');

    const applied = await applyMigrationPlan(plan, { approved: true });
    assert.equal(applied.ok, true);
    assert.equal(await readFile(path.join(base, 'docs', 'HANDOFF.md'), 'utf8'), unownedHandoff);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('Finding 1-1: combines completed-section archive and duplicate-block dedup into ONE write per file and protects post-migration edits on rollback', async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'ug-mig-f11-combo-'));
  try {
    await mkdir(path.join(base, 'docs'), { recursive: true });
    const sharedBlock =
      'This shared explanatory architecture background paragraph is deliberately longer than one hundred and twenty characters so deterministic deduplication catches it cleanly.';

    await writeFile(
      path.join(base, 'docs', 'ARCHITECTURE_SPEC.md'),
      ['# Architecture Spec', '', '## Overview', sharedBlock, ''].join('\n'),
      'utf8',
    );

    const completed = Array.from({ length: 10 }, (_, i) => [
      `## [x] Finished Step ${i + 1}`,
      `- [x] Completed verification pass ${i + 1} with deterministic assertions across handlers.`,
      '',
    ].join('\n')).join('\n');

    const origCombo = [
      '# Combined Status',
      '',
      '## Requirements',
      '- Keep all critical requirements visible inline.',
      '',
      sharedBlock,
      '',
      completed,
    ].join('\n');
    const comboPath = path.join(base, 'docs', 'STATUS_COMBO.md');
    await writeFile(comboPath, origCombo, 'utf8');
    const origComboHash = sha256Hex(origCombo);

    const inv = await scanProjectInventory(base);
    const plan = await buildMigrationDryRunPlan(inv);

    // Must have exactly ONE planned write action targeting docs/STATUS_COMBO.md
    const writesToCombo = plan.actions.filter(
      (a) => a.targetPath === 'docs/STATUS_COMBO.md' && a.plannedContent !== undefined,
    );
    assert.equal(writesToCombo.length, 1);
    assert.equal(writesToCombo[0]!.kind, 'compact_source');

    const applied = await applyMigrationPlan(plan, { approved: true });
    assert.equal(applied.ok, true);

    const afterCombo = await readFile(comboPath, 'utf8');
    assert.ok(estimateTokens(afterCombo) < estimateTokens(origCombo));
    assert.match(afterCombo, /## Requirements/);
    assert.match(afterCombo, /## Archived Completed Sections/);
    assert.match(afterCombo, /\[ARCHITECTURE_SPEC\.md\]\(ARCHITECTURE_SPEC\.md#overview\)/);
    assert.ok(!afterCombo.includes(sharedBlock));

    // Post-migration user edit to compacted source doc MUST NOT be clobbered on rollback
    const userEdit = `${afterCombo}\n## User Post-Migration Addition\n- Keep this.\n`;
    await writeFile(comboPath, userEdit, 'utf8');
    const rbBlocked = await rollbackMigration(applied.backupManifestPath!);
    assert.equal(rbBlocked.ok, false);
    assert.ok(rbBlocked.errors.some((e) => e.includes('post_migration_edit_conflict') && e.includes('docs/STATUS_COMBO.md')));
    assert.equal(await readFile(comboPath, 'utf8'), userEdit);

    // Restoring the exact compacted content allows clean byte-for-byte rollback
    await writeFile(comboPath, afterCombo, 'utf8');
    const rbOk = await rollbackMigration(applied.backupManifestPath!);
    assert.equal(rbOk.ok, true);
    assert.equal(sha256Hex(await readFile(comboPath)), origComboHash);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('Finding 1-2: clean deterministic migration makes 0 AI calls even when SemanticClassifier is configured', async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'ug-mig-f12-zero-'));
  try {
    await mkdir(path.join(base, 'src'), { recursive: true });
    await mkdir(path.join(base, 'docs'), { recursive: true });
    await writeFile(path.join(base, 'src', 'app.ts'), 'export const ok = true;\n', 'utf8');
    await writeFile(path.join(base, 'AGENTS.md'), '# Agents\n- NEVER commit secrets.\n', 'utf8');
    await writeFile(path.join(base, 'docs', 'SPEC.md'), '# Spec\nImplemented in [app.ts](../src/app.ts).\n', 'utf8');
    const dup =
      'A clean exact duplicate paragraph over one hundred and twenty characters with zero prohibitions or conflicting status claims between documents.';
    await writeFile(path.join(base, 'docs', 'GUIDE.md'), `# Guide\n\n## Usage\n\n${dup}\n`, 'utf8');
    await writeFile(path.join(base, 'docs', 'NOTES.md'), `# Notes\n\n${dup}\n`, 'utf8');

    let calls = 0;
    const classifier: SemanticClassifier = {
      name: 'should-not-be-called',
      async classifyConflict() {
        calls += 1;
        return { decision: 'needs_human_review', rationale: 'unexpected call' };
      },
    };

    const inv = await scanProjectInventory(base);
    const plan = await buildMigrationDryRunPlan(inv, { semanticClassifier: classifier });
    assert.equal(calls, 0);
    assert.equal(plan.aiCallsMade, 0);
    assert.equal(plan.usedSemanticClassifier, false);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('Finding 1-2: createLightweightSemanticClassifier enforces opt-in, dry-run, provider allowlist, quota gate, and maxCallsPerRun', async () => {
  let execCalls = 0;
  const fakeExec = async () => {
    execCalls += 1;
    return {
      exitCode: 0,
      stdout: JSON.stringify({
        decision: 'keep_both',
        confidence: 0.92,
        rationale: 'Both excerpts remain relevant.',
      }),
      stderr: '',
    };
  };

  const sampleConflict = {
    id: 'c1',
    kind: 'potentially_stale_doc' as const,
    paths: ['docs/OLD.md'],
    reason: 'Broken reference',
    snippets: ['See removed module.'],
  };

  // 1. Disabled by default (enabled: false) -> 0 AI calls
  const disabled = createLightweightSemanticClassifier({
    config: {
      enabled: false,
      policy: DEFAULT_LIGHTWEIGHT_CLASSIFIER_POLICIES[0]!,
    },
    checkQuotaAndSafety: () => ({ allowed: true }),
    execRunner: fakeExec,
  });
  const vDisabled = await disabled.classifyConflict(sampleConflict);
  assert.equal(vDisabled.decision, 'needs_human_review');
  assert.equal(execCalls, 0);
  assert.equal(disabled.getStats().callsMade, 0);
  assert.equal(disabled.getStats().lastBlockReason, 'disabled_opt_in_required');

  // 2. dryRunForbidsAi -> 0 AI calls
  const dryForbidden = createLightweightSemanticClassifier({
    config: {
      enabled: true,
      dryRunForbidsAi: true,
      policy: DEFAULT_LIGHTWEIGHT_CLASSIFIER_POLICIES[1]!,
    },
    checkQuotaAndSafety: () => ({ allowed: true }),
    execRunner: fakeExec,
  });
  const vDry = await dryForbidden.classifyConflict(sampleConflict);
  assert.equal(vDry.decision, 'needs_human_review');
  assert.equal(execCalls, 0);
  assert.equal(dryForbidden.getStats().lastBlockReason, 'dry_run_forbids_ai');

  // 3. Unapproved provider -> 0 AI calls
  const badProvider = createLightweightSemanticClassifier({
    config: {
      enabled: true,
      policy: { harness: 'codex', provider: 'unapproved-vendor', model: 'some-model', effort: 'low' },
      approvedProviders: ['zai-glm', 'google', 'openai'],
    },
    checkQuotaAndSafety: () => ({ allowed: true }),
    execRunner: fakeExec,
  });
  const vProv = await badProvider.classifyConflict(sampleConflict);
  assert.equal(vProv.decision, 'needs_human_review');
  assert.equal(execCalls, 0);
  assert.match(badProvider.getStats().lastBlockReason ?? '', /provider_not_approved/);

  // 4. Quota/safety gate denies -> 0 AI calls
  const quotaBlocked = createLightweightSemanticClassifier({
    config: {
      enabled: true,
      policy: DEFAULT_LIGHTWEIGHT_CLASSIFIER_POLICIES[0]!,
    },
    checkQuotaAndSafety: () => ({ allowed: false, reason: 'quota_latched' }),
    execRunner: fakeExec,
  });
  const vQuota = await quotaBlocked.classifyConflict(sampleConflict);
  assert.equal(vQuota.decision, 'needs_human_review');
  assert.equal(execCalls, 0);
  assert.equal(quotaBlocked.getStats().lastBlockReason, 'quota_latched');

  // 5. maxCallsPerRun strictly enforced
  const budgeted = createLightweightSemanticClassifier({
    config: {
      enabled: true,
      policy: DEFAULT_LIGHTWEIGHT_CLASSIFIER_POLICIES[2]!,
      maxCallsPerRun: 1,
    },
    checkQuotaAndSafety: () => ({ allowed: true }),
    execRunner: fakeExec,
  });
  const v1 = await budgeted.classifyConflict(sampleConflict);
  const v2 = await budgeted.classifyConflict(sampleConflict);
  assert.equal(v1.decision, 'keep_both');
  assert.equal(v2.decision, 'needs_human_review');
  assert.equal(execCalls, 1);
  assert.equal(budgeted.getStats().callsMade, 1);
  assert.equal(budgeted.getStats().callsBlocked, 1);
  assert.match(budgeted.getStats().lastBlockReason ?? '', /max_calls_per_run_exceeded/);
});

test('Finding 1-2: bounded redacted prompt, CLI invocation builders, strict JSON parsing, and fail-closed fallbacks', () => {
  // CLI invocations across all 3 harnesses enforce strict no-tools / read-only flags
  const agy = buildCliInvocation({ harness: 'antigravity', provider: 'google', model: 'gemini-helium', effort: 'low' });
  assert.equal(agy.ok, true);
  if (agy.ok) {
    assert.equal(agy.command, 'agy');
    assert.deepEqual(agy.args, [
      '--mode',
      'plan',
      '--sandbox',
      '--disable-slash-commands',
      '--output-format',
      'json',
      '--model',
      'gemini-helium',
      '--effort',
      'low',
      '--print',
    ]);
    assert.equal(agy.args.includes('--dangerously-skip-permissions'), false);
  }
  const agyNoEffort = buildCliInvocation({ harness: 'antigravity', provider: 'google', model: 'gemini-pro-orchestrator-neon', effort: null });
  assert.equal(agyNoEffort.ok, true);
  if (agyNoEffort.ok) {
    assert.equal(agyNoEffort.args.includes('--effort'), false);
    assert.equal(agyNoEffort.args.includes('--sandbox'), true);
    assert.equal(agyNoEffort.args.includes('--dangerously-skip-permissions'), false);
  }
  const claude = buildCliInvocation({ harness: 'claude', provider: 'zai-glm', model: 'glm-5.3-flash', effort: 'low' });
  assert.equal(claude.ok, true);
  if (claude.ok) {
    assert.equal(claude.command, 'claude');
    assert.deepEqual(claude.args, [
      '-p',
      '--output-format',
      'json',
      '--permission-mode',
      'plan',
      '--disallowedTools',
      'Bash,Edit,Write,MultiEdit,NotebookEdit,WebFetch,WebSearch,Agent',
      '--model',
      'glm-5.3-flash',
      '--effort',
      'low',
    ]);
    assert.equal(claude.args.includes('--dangerously-skip-permissions'), false);
  }
  const claudeNoEffort = buildCliInvocation({ harness: 'claude', provider: 'zai-glm', model: 'glm-5.3-flash', effort: null });
  assert.equal(claudeNoEffort.ok, true);
  if (claudeNoEffort.ok) {
    assert.equal(claudeNoEffort.args.includes('--effort'), false);
    assert.equal(claudeNoEffort.args.includes('--disallowedTools'), true);
  }
  const codex = buildCliInvocation({ harness: 'codex', provider: 'openai', model: 'gpt-6-luna', effort: 'low' });
  assert.equal(codex.ok, true);
  if (codex.ok) {
    assert.equal(codex.command, 'codex');
    assert.deepEqual(codex.args, [
      'exec',
      '--sandbox',
      'read-only',
      '--web-search',
      'disabled',
      '--model',
      'gpt-6-luna',
      '-c',
      'model_reasoning_effort=low',
      '--json',
      '-',
    ]);
    assert.equal(codex.args.includes('--dangerously-bypass-approvals-and-sandbox'), false);
  }
  const codexNoEffort = buildCliInvocation({ harness: 'codex', provider: 'openai', model: 'gpt-6-luna', effort: null });
  assert.equal(codexNoEffort.ok, true);
  if (codexNoEffort.ok) {
    assert.equal(codexNoEffort.args.includes('-c'), false);
    assert.equal(codexNoEffort.args.includes('--sandbox'), true);
    assert.equal(codexNoEffort.args.includes('read-only'), true);
  }
  // Reject unsafe model identifier
  const badModel = buildCliInvocation({ harness: 'claude', provider: 'zai-glm', model: 'glm; rm -rf /', effort: 'low' });
  assert.equal(badModel.ok, false);

  // Bounded & secret-redacted prompt
  const hugeText = `api_key=sk-supersecretvalue1234567890 user@example.com ${'x'.repeat(5_000)}`;
  const prompt = buildBoundedClassifierPrompt(
    {
      id: 'prompt-check',
      kind: 'semantic_conflict',
      paths: ['docs/A.md', 'docs/B.md'],
      reason: 'Contradiction test',
      snippets: [hugeText],
    },
    500,
  );
  assert.ok(!prompt.includes('sk-supersecretvalue'));
  assert.ok(!prompt.includes('user@example.com'));
  assert.ok(prompt.includes('[REDACTED]'));
  assert.ok(prompt.length < 1_500);

  // Valid envelope JSON (Claude/AGY wrapper)
  const wrapped = parseClassifierVerdict(
    JSON.stringify({
      result: '```json\n{"decision":"archive_stale","confidence":0.95,"rationale":"All referenced files removed."}\n```',
    }),
  );
  assert.equal(wrapped.decision, 'archive_stale');
  assert.equal(wrapped.confidence, 0.95);

  // Valid Codex JSONL output
  const codexJsonl = [
    JSON.stringify({ type: 'thread.started' }),
    JSON.stringify({
      type: 'item.completed',
      item: { text: JSON.stringify({ decision: 'deduplicate_keep_a', confidence: 0.88, rationale: 'A is canonical.' }) },
    }),
  ].join('\n');
  assert.equal(parseClassifierVerdict(codexJsonl).decision, 'deduplicate_keep_a');

  // Fail closed on malformed JSON, invalid decision, and low confidence
  assert.equal(parseClassifierVerdict('not json at all').decision, 'needs_human_review');
  assert.equal(
    parseClassifierVerdict(JSON.stringify({ decision: 'delete_everything', rationale: 'oops' })).decision,
    'needs_human_review',
  );
  assert.equal(
    parseClassifierVerdict(JSON.stringify({ decision: 'archive_stale', confidence: 0.3, rationale: 'guess' })).decision,
    'needs_human_review',
  );
});

test('Finding 1-2: semantic verdicts (archive_stale, deduplicate_keep_a, needs_human_review) and contradiction detection stay reversible', async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'ug-mig-f12-e2e-'));
  try {
    await mkdir(path.join(base, 'src'), { recursive: true });
    await mkdir(path.join(base, 'docs'), { recursive: true });
    await writeFile(path.join(base, 'src', 'feature.ts'), 'export const feature = true;\n', 'utf8');

    const staleOrig = [
      '# Legacy Feature Spec',
      '',
      'This document describes the removed legacy subsystem in detail.',
      'Reference: [old-feature.ts](../src/old-feature.ts).',
      'Additional historical notes '.repeat(18),
      '',
    ].join('\n');
    await writeFile(path.join(base, 'docs', 'STALE_LEGACY.md'), staleOrig, 'utf8');
    const origStaleHash = sha256Hex(staleOrig);

    // Two docs with contradictory status claims about src/feature.ts
    await writeFile(
      path.join(base, 'docs', 'DOC_A.md'),
      '# Feature Module\n\n`src/feature.ts` is deprecated and removed from the pipeline.\n',
      'utf8',
    );
    await writeFile(
      path.join(base, 'docs', 'DOC_B.md'),
      '# Feature Module\n\n`src/feature.ts` is active and canonical in the pipeline.\n',
      'utf8',
    );

    // Ambiguous duplicate prose paragraph containing soft directive wording ("do not") across two non-instruction docs
    const softDup =
      'Please do not forget to inspect the generated local index before editing historical notes because duplicated guidance prose drifts out of sync across team documents.';
    const origKeepA = ['# Alpha Guide', '', '## Workflow', '', softDup, ''].join('\n');
    const origDropB = ['# Beta Guide', '', '## Workflow', '', softDup, ''].join('\n');
    await writeFile(path.join(base, 'docs', 'ALPHA.md'), origKeepA, 'utf8');
    await writeFile(path.join(base, 'docs', 'BETA.md'), origDropB, 'utf8');
    const origBetaHash = sha256Hex(origDropB);

    const seenKinds: string[] = [];
    const classifier = createLightweightSemanticClassifier({
      config: {
        enabled: true,
        policy: DEFAULT_LIGHTWEIGHT_CLASSIFIER_POLICIES[0]!,
        maxCallsPerRun: 5,
      },
      checkQuotaAndSafety: () => ({ allowed: true }),
      execRunner: async (req) => {
        if (req.stdin.includes('Kind: potentially_stale_doc')) {
          seenKinds.push('potentially_stale_doc');
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              decision: 'archive_stale',
              confidence: 0.96,
              rationale: 'Only references missing file src/old-feature.ts.',
            }),
            stderr: '',
          };
        }
        if (req.stdin.includes('Kind: ambiguous_duplicate')) {
          seenKinds.push('ambiguous_duplicate');
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              decision: 'deduplicate_keep_a',
              confidence: 0.94,
              rationale: 'ALPHA.md is canonical; BETA.md can link to it.',
            }),
            stderr: '',
          };
        }
        seenKinds.push('semantic_conflict');
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            decision: 'needs_human_review',
            confidence: 0.9,
            rationale: 'Docs disagree on whether src/feature.ts is active or deprecated.',
          }),
          stderr: '',
        };
      },
    });

    const inv = await scanProjectInventory(base);
    const plan = await buildMigrationDryRunPlan(inv, { semanticClassifier: classifier });
    assert.ok(seenKinds.includes('potentially_stale_doc'));
    assert.ok(seenKinds.includes('ambiguous_duplicate'));
    assert.ok(seenKinds.includes('semantic_conflict'));
    assert.equal(plan.usedSemanticClassifier, true);
    assert.equal(plan.aiCallsMade, classifier.getStats().callsMade);

    const staleConflict = plan.conflictsOrAmbiguous.find((c) => c.paths.includes('docs/STALE_LEGACY.md'));
    assert.ok(staleConflict?.resolvedBySemanticClassifier);
    assert.match(staleConflict?.classifierVerdict ?? '', /^archive_stale:/);

    const dupConflict = plan.conflictsOrAmbiguous.find(
      (c) => c.paths.includes('docs/ALPHA.md') && c.paths.includes('docs/BETA.md'),
    );
    assert.ok(dupConflict?.resolvedBySemanticClassifier);
    assert.match(dupConflict?.classifierVerdict ?? '', /^deduplicate_keep_a:/);

    const contradiction = plan.conflictsOrAmbiguous.find(
      (c) => c.kind === 'semantic_conflict' && c.paths.includes('docs/DOC_A.md') && c.paths.includes('docs/DOC_B.md'),
    );
    assert.ok(contradiction?.resolvedBySemanticClassifier);
    assert.match(contradiction?.classifierVerdict ?? '', /^needs_human_review:/);

    const applied = await applyMigrationPlan(plan, { approved: true });
    assert.equal(applied.ok, true);
    const staleArchive = applied.createdPaths.find((p) => p.endsWith('.stale.md'));
    assert.ok(staleArchive);

    const stubAfter = await readFile(path.join(base, 'docs', 'STALE_LEGACY.md'), 'utf8');
    assert.ok(estimateTokens(stubAfter) < estimateTokens(staleOrig));
    assert.match(stubAfter, /Archived stale document:/);

    const betaAfter = await readFile(path.join(base, 'docs', 'BETA.md'), 'utf8');
    assert.ok(estimateTokens(betaAfter) < estimateTokens(origDropB));
    assert.match(betaAfter, /> See canonical section in \[ALPHA\.md\]\(ALPHA\.md#workflow\)\./);
    assert.equal(await readFile(path.join(base, 'docs', 'ALPHA.md'), 'utf8'), origKeepA);

    assert.equal(
      await readFile(path.join(base, 'docs', 'DOC_A.md'), 'utf8'),
      '# Feature Module\n\n`src/feature.ts` is deprecated and removed from the pipeline.\n',
    );

    const rb = await rollbackMigration(applied.backupManifestPath!);
    assert.equal(rb.ok, true);
    assert.equal(sha256Hex(await readFile(path.join(base, 'docs', 'STALE_LEGACY.md'))), origStaleHash);
    assert.equal(sha256Hex(await readFile(path.join(base, 'docs', 'BETA.md'))), origBetaHash);
    await assert.rejects(() => readFile(path.join(base, staleArchive!)));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('G1: defaultExecRunner isolates classifier cwd in an ephemeral temp directory and removes it afterwards', async () => {
  const { stat } = await import('node:fs/promises');
  const res = await defaultExecRunner({
    command: process.execPath,
    args: ['-e', 'process.stdout.write(process.cwd())'],
    stdin: '',
    timeoutMs: 5_000,
  });
  assert.equal(res.exitCode, 0);
  const usedCwd = res.stdout.trim();
  assert.notEqual(usedCwd, process.cwd());
  assert.ok(usedCwd.includes('usage-guard-cls-'), `Expected isolated temp dir, got ${usedCwd}`);
  await assert.rejects(() => stat(usedCwd));
});

test('P1 Bug 1a: prompts/, contracts/CONTRACT.md, and *governance*.md are strictly protected from auto-mutation', async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'ug-mig-p1-prot-'));
  try {
    await mkdir(path.join(base, 'prompts'), { recursive: true });
    await mkdir(path.join(base, 'contracts', 'video-job-api', '1.5.0'), { recursive: true });
    await mkdir(path.join(base, 'docs'), { recursive: true });

    const sharedDup =
      'This intentionally duplicated contract and governance clause exceeds one hundred and twenty characters so deduplication would otherwise touch every non-protected file.';
    const completedBlock = Array.from(
      { length: 10 },
      (_, i) => `- [x] Completed specification verification item ${i + 1} with detailed validation notes.`,
    ).join('\n');

    const promptPath = path.join(base, 'prompts', 'CLAUDE_WORKER.md');
    const contractPath = path.join(base, 'contracts', 'video-job-api', '1.5.0', 'CONTRACT.md');
    const govPath = path.join(base, 'docs', '05-orca-agent-governance.md');
    const regularPath = path.join(base, 'docs', 'notes.md');

    const promptContent = `# Worker Prompt\n\n${sharedDup}\n\n## [x] Completed Checklist\n${completedBlock}\n`;
    const contractContent = `# Video Job API Contract 1.5.0\n\n${sharedDup}\n\n## [x] Completed Schema Check\n${completedBlock}\n`;
    const govContent = `# Orca Agent Governance\n\n${sharedDup}\n\n## [x] Completed Policy Review\n${completedBlock}\n`;
    const regularContent = `# Regular Notes\n\n${sharedDup}\n`;

    await writeFile(promptPath, promptContent, 'utf8');
    await writeFile(contractPath, contractContent, 'utf8');
    await writeFile(govPath, govContent, 'utf8');
    await writeFile(regularPath, regularContent, 'utf8');

    const promptHash = sha256Hex(promptContent);
    const contractHash = sha256Hex(contractContent);
    const govHash = sha256Hex(govContent);

    const inv = await scanProjectInventory(base);
    const plan = await buildMigrationDryRunPlan(inv);

    // None of the protected files may have planned writes or archive extractions
    const mutatedTargets = plan.actions
      .filter((a) => a.plannedContent !== undefined)
      .map((a) => a.targetPath);
    assert.ok(!mutatedTargets.includes('prompts/CLAUDE_WORKER.md'));
    assert.ok(!mutatedTargets.includes('contracts/video-job-api/1.5.0/CONTRACT.md'));
    assert.ok(!mutatedTargets.includes('docs/05-orca-agent-governance.md'));
    assert.ok(!plan.actions.some((a) => a.kind === 'archive_completed' && a.sourcePaths.includes('prompts/CLAUDE_WORKER.md')));
    assert.ok(!plan.actions.some((a) => a.kind === 'archive_completed' && a.sourcePaths.includes('contracts/video-job-api/1.5.0/CONTRACT.md')));
    assert.ok(!plan.actions.some((a) => a.kind === 'archive_completed' && a.sourcePaths.includes('docs/05-orca-agent-governance.md')));

    const applied = await applyMigrationPlan(plan, { approved: true });
    assert.equal(applied.ok, true);
    assert.equal(sha256Hex(await readFile(promptPath)), promptHash);
    assert.equal(sha256Hex(await readFile(contractPath)), contractHash);
    assert.equal(sha256Hex(await readFile(govPath)), govHash);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('P1 Bug 1b/1c: modular docs beat COMPLETE_SINGLE_FILE.md as canonical with zero circular pointers', async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'ug-mig-p1-bundle-'));
  try {
    await mkdir(path.join(base, 'docs'), { recursive: true });

    const blockA =
      'Alpha module acceptance paragraph deliberately longer than one hundred and twenty characters for exact duplicate detection between modular doc 01 and single-file bundle.';
    const blockB =
      'Beta quality acceptance paragraph deliberately longer than one hundred and twenty characters for exact duplicate detection between modular doc 06 and single-file bundle.';

    // COMPLETE_SINGLE_FILE.md sorts BEFORE docs/01.md and docs/06.md alphabetically!
    const bundleContent = [
      '# Complete Single File Spec',
      '',
      '## Module 01',
      '',
      blockA,
      '',
      '## Quality Acceptance',
      '',
      blockB,
      '',
    ].join('\n');
    const doc01Content = ['# Module 01 Spec', '', '## Overview', '', blockA, ''].join('\n');
    const doc06Content = ['# Quality Acceptance', '', '## Acceptance Criteria', '', blockB, ''].join('\n');

    await writeFile(path.join(base, 'COMPLETE_SINGLE_FILE.md'), bundleContent, 'utf8');
    await writeFile(path.join(base, 'docs', '01-architecture.md'), doc01Content, 'utf8');
    await writeFile(path.join(base, 'docs', '06-quality-acceptance.md'), doc06Content, 'utf8');

    const inv = await scanProjectInventory(base);
    const plan = await buildMigrationDryRunPlan(inv);
    const applied = await applyMigrationPlan(plan, { approved: true });
    assert.equal(applied.ok, true);

    const after01 = await readFile(path.join(base, 'docs', '01-architecture.md'), 'utf8');
    const after06 = await readFile(path.join(base, 'docs', '06-quality-acceptance.md'), 'utf8');
    const afterBundle = await readFile(path.join(base, 'COMPLETE_SINGLE_FILE.md'), 'utf8');

    // Modular source docs stay untouched with full original content (never point into COMPLETE_SINGLE_FILE.md!)
    assert.equal(after01, doc01Content);
    assert.equal(after06, doc06Content);
    assert.ok(!after01.includes('COMPLETE_SINGLE_FILE.md'));
    assert.ok(!after06.includes('COMPLETE_SINGLE_FILE.md'));

    // Bundled copy points outward to BOTH modular canonical docs
    assert.match(afterBundle, /\[01-architecture\.md\]\(docs\/01-architecture\.md#overview\)/);
    assert.match(afterBundle, /\[06-quality-acceptance\.md\]\(docs\/06-quality-acceptance\.md#acceptance-criteria\)/);
    assert.ok(!afterBundle.includes(blockA));
    assert.ok(!afterBundle.includes(blockB));

    // Startup handoff omits bundled copy critical links and stays well below soft token budget
    const afterHandoff = await readFile(path.join(base, 'docs', 'HANDOFF.md'), 'utf8');
    assert.ok(!afterHandoff.includes('(COMPLETE_SINGLE_FILE.md#'));
    assert.ok(estimateTokens(afterHandoff) < 4_000);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('P1 Bug 1d: PHASE1_VALIDATION.md (>24KB, 10 dated sections) archives oldest 5, keeps summary + open + newest 5, and rolls back byte-for-byte', async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'ug-mig-p1-hist-'));
  try {
    await mkdir(path.join(base, 'docs'), { recursive: true });

    const filler =
      'Detailed deterministic validation transcript recording passing checks, fixture checksums, timings, and observed telemetry metrics for this run. ';
    const datedSections = Array.from({ length: 10 }, (_, idx) => {
      const day = String(idx + 1).padStart(2, '0');
      const body = Array.from({ length: 18 }, (__, j) => `- Run check ${j + 1}: ${filler}`).join('\n');
      return [`## 2026-10-${day} Validation Batch ${idx + 1}`, body, ''].join('\n');
    }).join('\n');

    const origContent = [
      '# Phase 1 Validation Report',
      '',
      '## Summary',
      '- Overall phase 1 validation ledger summary line kept inline.',
      '',
      '## Open Items & Uncertainties',
      '- Still tracking live soak verification on next release.',
      '',
      datedSections,
    ].join('\n');

    assert.ok(Buffer.byteLength(origContent, 'utf8') >= 24_576, 'Fixture must be >= 24KB');

    const targetPath = path.join(base, 'docs', 'PHASE1_VALIDATION.md');
    await writeFile(targetPath, origContent, 'utf8');
    const origHash = sha256Hex(origContent);
    const beforeTokens = estimateTokens(origContent);

    const inv = await scanProjectInventory(base);
    const plan = await buildMigrationDryRunPlan(inv);

    const historyArchiveAction = plan.actions.find(
      (a) => a.kind === 'archive_completed' && a.targetPath.endsWith('.history.md'),
    );
    assert.ok(historyArchiveAction, 'Expected .history.md archive action');
    assert.match(historyArchiveAction.plannedContent ?? '', /<!-- usage-guard:generated-archive -->/);

    const applied = await applyMigrationPlan(plan, { approved: true });
    assert.equal(applied.ok, true);

    const afterContent = await readFile(targetPath, 'utf8');
    const afterTokens = estimateTokens(afterContent);
    assert.ok(afterTokens < beforeTokens, `Expected token reduction (${afterTokens} < ${beforeTokens})`);

    // Summary, open items, and newest 5 dated sections (2026-10-06 .. 2026-10-10) stay inline
    assert.match(afterContent, /## Summary/);
    assert.match(afterContent, /## Open Items & Uncertainties/);
    for (let d = 6; d <= 10; d += 1) {
      const day = String(d).padStart(2, '0');
      assert.ok(afterContent.includes(`## 2026-10-${day} Validation Batch ${d}`), `Expected 2026-10-${day} preserved`);
    }

    // Oldest 5 dated sections (2026-10-01 .. 2026-10-05) moved out with concise pointer summary line
    assert.match(
      afterContent,
      /> Archived 5 older dated log sections \(2026-10-01 \.\. 2026-10-05\) to \[docs\/archive\/.+\.history\.md\]\(archive\/.+\.history\.md\)\./,
    );
    for (let d = 1; d <= 5; d += 1) {
      const day = String(d).padStart(2, '0');
      assert.ok(!afterContent.includes(`## 2026-10-${day} Validation Batch ${d}`), `Expected 2026-10-${day} archived`);
    }

    const archiveText = await readFile(path.join(base, historyArchiveAction.targetPath), 'utf8');
    assert.match(archiveText, /<!-- usage-guard:generated-archive -->/);
    for (let d = 1; d <= 5; d += 1) {
      const day = String(d).padStart(2, '0');
      assert.ok(archiveText.includes(`## 2026-10-${day} Validation Batch ${d}`));
    }

    // Rollback restores PHASE1_VALIDATION.md byte-for-byte and removes the archive file
    const rb = await rollbackMigration(applied.backupManifestPath!);
    assert.equal(rb.ok, true);
    assert.equal(sha256Hex(await readFile(targetPath)), origHash);
    await assert.rejects(() => readFile(path.join(base, historyArchiveAction.targetPath)));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('Pilot Bug #5 & #6: migration ignores pre-existing managed docs/HANDOFF.md and renderCoordinatorHandoff bounds 371 archived links under soft budget', async () => {
  // Bug #6: 371 archived completed tasks stay well under 8,000-token soft budget
  const bigState = makeBaseState(371);
  const rendered = renderCoordinatorHandoff(bigState, { maxCompletedInline: 0 });
  assert.equal(rendered.archivedCompletedItems.length, 371);
  assert.equal(rendered.overBudget, false);
  assert.ok(rendered.approxTokens < 3_000, `Expected compact handoff (<3000 tokens), got ${rendered.approxTokens}`);
  assert.match(rendered.content, /\.\.\.and 356 earlier archived item\(s\) preserved in \[docs\/archive\/completed-tasks\.md\]/);
  assert.match(rendered.content, /Completed Task 371/);

  // Bug #5: Pre-existing Usage Guard-managed docs/HANDOFF.md does not cause conflicting duplicate writes during migration
  const base = await mkdtemp(path.join(os.tmpdir(), 'ug-mig-pilot-bug5-'));
  try {
    await mkdir(path.join(base, 'docs'), { recursive: true });
    await writeFile(
      path.join(base, 'docs', 'HANDOFF.md'),
      `<!-- usage-guard:generated-handoff -->\n${rendered.content}`,
      'utf8',
    );
    await writeFile(
      path.join(base, 'docs', 'NOTES.md'),
      '# Notes\n\n## [x] Completed Legacy Setup\n' + 'Legacy setup log line '.repeat(80) + '\n',
      'utf8',
    );

    const inv = await scanProjectInventory(base);
    const plan = await buildMigrationDryRunPlan(inv);
    // Live Usage Guard-managed docs/HANDOFF.md must be preserved untouched (0 conflicting writes!)
    const handoffWrites = plan.actions.filter(
      (a) => a.targetPath === 'docs/HANDOFF.md' && a.plannedContent !== undefined,
    );
    assert.equal(handoffWrites.length, 0);

    const applied = await applyMigrationPlan(plan, { approved: true });
    assert.equal(applied.ok, true);
    assert.equal(
      await readFile(path.join(base, 'docs', 'HANDOFF.md'), 'utf8'),
      `<!-- usage-guard:generated-handoff -->\n${rendered.content}`,
    );
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
