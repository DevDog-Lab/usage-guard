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
  rollbackMigration,
  scanProjectInventory,
  sha256Hex,
} from '../src/core/project-migration.ts';
import type { SemanticClassifier } from '../src/core/project-migration.ts';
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

test('AC-B: unapproved applyMigrationPlan fails closed; approved apply preserves critical sections and rollback restores byte-for-byte', async () => {
  const fixture = await createBloatedFixture();
  try {
    const inv = await scanProjectInventory(fixture.projectDir);
    const plan = await buildMigrationDryRunPlan(inv);

    // Fails closed without explicit approval
    const rejected = await applyMigrationPlan(plan, { approved: false });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.status, 'rejected_unapproved');
    assert.equal(rejected.backupManifestPath, null);

    // Capture original AGENTS.md and DEV_STATUS.md hashes
    const origAgentsHash = sha256Hex(await readFile(path.join(fixture.projectDir, 'AGENTS.md')));
    const origDevStatusHash = sha256Hex(await readFile(path.join(fixture.projectDir, 'docs', 'DEV_STATUS.md')));

    // Approved apply
    const applied = await applyMigrationPlan(plan, { approved: true });
    assert.equal(applied.ok, true);
    assert.equal(applied.status, 'applied');
    assert.ok(applied.backupManifestPath);
    assert.ok(applied.createdPaths.includes('docs/DOC_INDEX.md'));
    assert.ok(applied.createdPaths.includes('docs/HANDOFF.md'));

    // Generated handoff preserves critical sections & references
    const handoffText = await readFile(path.join(fixture.projectDir, 'docs', 'HANDOFF.md'), 'utf8');
    assert.match(handoffText, /Prohibitions/);
    assert.match(handoffText, /Requirements & Prohibitions/);
    assert.match(handoffText, /Open Items & Uncertainties/);
    assert.match(handoffText, /Decisions & Rationale/);

    // Original AGENTS.md and DEV_STATUS.md are untouched
    assert.equal(sha256Hex(await readFile(path.join(fixture.projectDir, 'AGENTS.md'))), origAgentsHash);
    assert.equal(sha256Hex(await readFile(path.join(fixture.projectDir, 'docs', 'DEV_STATUS.md'))), origDevStatusHash);

    // Rollback cleanly removes newly created files & verifies hashes
    const rollback = await rollbackMigration(applied.backupManifestPath!);
    assert.equal(rollback.ok, true);
    assert.deepEqual(rollback.errors, []);
    await assert.rejects(() => readFile(path.join(fixture.projectDir, 'docs', 'DOC_INDEX.md')));
    await assert.rejects(() => readFile(path.join(fixture.projectDir, 'docs', 'HANDOFF.md')));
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
