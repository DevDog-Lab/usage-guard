#!/usr/bin/env node
/**
 * Builds a clean, symlink-free, node_modules-free Orca plugin distribution directory (`dist-pkg/`).
 * Passes `orca plugin validate`, `orca plugin inspect`, `orca plugin check`, and `orca plugin dev load`.
 */
import { cp, lstat, mkdir, readdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const ROOT = resolve('.');
const OUT = process.env.USAGE_GUARD_PKG_OUT ? resolve(process.env.USAGE_GUARD_PKG_OUT) : join(ROOT, 'dist-pkg');
const DIST_SRC = process.env.USAGE_GUARD_DIST_SRC ? resolve(process.env.USAGE_GUARD_DIST_SRC) : join(ROOT, 'dist/src');

async function exists(path) {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

async function assertNoSymlinks(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      throw new Error(`Symlink not allowed in dist-pkg: ${full}`);
    }
    if (entry.isDirectory()) {
      await assertNoSymlinks(full);
    }
  }
}

async function copyIfPresent(relPath) {
  const src = join(ROOT, relPath);
  if (!(await exists(src))) return;
  const dst = join(OUT, relPath);
  await cp(src, dst, { recursive: true, dereference: false });
}

await rm(OUT, { recursive: true, force: true });
await mkdir(OUT, { recursive: true });

// Copy compiled JS worker & core modules (excluding tests & source maps)
await cp(DIST_SRC, join(OUT, 'dist/src'), {
  recursive: true,
  filter: (src) => !src.endsWith('.map') && !src.endsWith('.d.ts'),
});

// Copy declarative TSX panel + minimal type imports needed by Orca's panel loader
await mkdir(join(OUT, 'src'), { recursive: true });
await cp(join(ROOT, 'src/panel.tsx'), join(OUT, 'src/panel.tsx'));
await cp(join(ROOT, 'src/protocol.ts'), join(OUT, 'src/protocol.ts'));
await cp(join(ROOT, 'src/core/types.ts'), join(OUT, 'src/core/types.ts'));
await cp(join(ROOT, 'src/core/context-types.ts'), join(OUT, 'src/core/context-types.ts'));
await cp(join(ROOT, 'src/core/context-self-monitor.ts'), join(OUT, 'src/core/context-self-monitor.ts'));
await cp(join(ROOT, 'src/core/pilot-telemetry.ts'), join(OUT, 'src/core/pilot-telemetry.ts'));
await cp(join(ROOT, 'src/core/coordinator-switch.ts'), join(OUT, 'src/core/coordinator-switch.ts'));
await cp(join(ROOT, 'src/core/generation-rotation.ts'), join(OUT, 'src/core/generation-rotation.ts'));
await cp(join(ROOT, 'src/core/audit.ts'), join(OUT, 'src/core/audit.ts'));
await cp(join(ROOT, 'src/core/store.ts'), join(OUT, 'src/core/store.ts'));
await cp(join(ROOT, 'src/core/handoff-guard.ts'), join(OUT, 'src/core/handoff-guard.ts'));
await cp(join(ROOT, 'src/core/project-migration.ts'), join(OUT, 'src/core/project-migration.ts'));
await cp(join(ROOT, 'src/core/freshness.ts'), join(OUT, 'src/core/freshness.ts'));
await cp(join(ROOT, 'src/core/health-monitor.ts'), join(OUT, 'src/core/health-monitor.ts'));
await cp(join(ROOT, 'src/core/standalone-chat.ts'), join(OUT, 'src/core/standalone-chat.ts'));
await cp(join(ROOT, 'src/core/transactions.ts'), join(OUT, 'src/core/transactions.ts'));
await mkdir(join(OUT, 'src/adapters/usage'), { recursive: true });
await cp(join(ROOT, 'src/adapters/usage/types.ts'), join(OUT, 'src/adapters/usage/types.ts'));
await cp(join(ROOT, 'src/adapters/usage/runners.ts'), join(OUT, 'src/adapters/usage/runners.ts'));
await cp(join(ROOT, 'src/adapters/usage/antigravity.ts'), join(OUT, 'src/adapters/usage/antigravity.ts'));
await cp(join(ROOT, 'src/adapters/usage/orca-cli.ts'), join(OUT, 'src/adapters/usage/orca-cli.ts'));
await mkdir(join(OUT, 'src/adapters/execution'), { recursive: true });
await cp(join(ROOT, 'src/adapters/execution/orchestration.ts'), join(OUT, 'src/adapters/execution/orchestration.ts'));
await cp(join(ROOT, 'src/adapters/execution/orchestration-cli.ts'), join(OUT, 'src/adapters/execution/orchestration-cli.ts'));
await cp(join(ROOT, 'src/adapters/execution/remote-proxy.ts'), join(OUT, 'src/adapters/execution/remote-proxy.ts'));
await mkdir(join(OUT, 'src/adapters/context'), { recursive: true });
await cp(join(ROOT, 'src/adapters/context/semantic-classifier.ts'), join(OUT, 'src/adapters/context/semantic-classifier.ts'));
await cp(join(ROOT, 'src/ui/status-bar.ts'), join(OUT, 'src/ui/status-bar.ts'));
await cp(join(ROOT, 'src/ui/labels.ts'), join(OUT, 'src/ui/labels.ts'));
await cp(join(ROOT, 'src/i18n'), join(OUT, 'src/i18n'), { recursive: true });

await copyIfPresent('orca-plugin.json');
await copyIfPresent('bin');
await copyIfPresent('LICENSE');
await copyIfPresent('README.md');
await copyIfPresent('README.ja.md');

await assertNoSymlinks(OUT);
console.log(`Built clean Orca plugin package at ${OUT}`);
