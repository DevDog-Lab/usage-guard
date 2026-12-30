#!/usr/bin/env node
/**
 * Zero-AI continuous health check & Orca Automation `--precheck` probe for Usage Guard Context Guard.
 *
 * Queries the live local Usage Guard plugin (`orca plugin dev request local.usage-guard dashboard.get --json`),
 * inspects self-monitor alerts, pilot-metrics disk usage, and active-mode project Git cleanliness.
 *
 * Modes:
 *   Default (diagnostic): prints a concise health summary; exits 0 if healthy, 2 if anomalies found.
 *   --precheck:           for Orca Automation `--precheck <cmd>`.
 *                         Exits 0 ONLY when anomalies are found (so Orca wakes the coordinator!).
 *                         Exits 1 when healthy (so Orca skips the run with status `skipped_precheck` and 0 AI calls!).
 *   --json:               prints structured JSON summary.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';

const DEFAULT_ORCA_BIN =
  process.env['ORCA_CLI_COMMAND'] || '/Applications/Orca.app/Contents/Resources/bin/orca';
const PILOT_METRICS_DIR = join(homedir(), '.local', 'share', 'usage-guard', 'pilot-metrics');
const MAX_LEDGER_BYTES = 32 * 1024 * 1024;

function parseArgs(argv) {
  return {
    precheck: argv.includes('--precheck'),
    json: argv.includes('--json'),
  };
}

function measureLedgerBytes(dir) {
  if (!existsSync(dir)) return 0;
  let total = 0;
  try {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.ndjson') && !name.endsWith('.ndjson.gz')) continue;
      try {
        const st = statSync(join(dir, name));
        if (st.isFile()) total += st.size;
      } catch {
        // ignore transient file race
      }
    }
  } catch {
    return 0;
  }
  return total;
}

function checkGitTrackedDirty(projectPath) {
  if (!projectPath || !isAbsolute(projectPath) || !existsSync(projectPath)) return null;
  try {
    const out = execFileSync(
      'git',
      ['-C', projectPath, 'status', '--porcelain', '--untracked-files=no'],
      { encoding: 'utf8', timeout: 5_000, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    return out
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
  } catch {
    return null;
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const anomalies = [];
  let dashboard = null;
  let pluginReachable = false;

  try {
    const raw = execFileSync(
      DEFAULT_ORCA_BIN,
      ['plugin', 'dev', 'request', 'local.usage-guard', 'dashboard.get', '--json'],
      { encoding: 'utf8', timeout: 15_000, maxBuffer: 8 * 1024 * 1024 },
    );
    const parsed = JSON.parse(raw);
    if (parsed?.ok && parsed?.result?.result) {
      dashboard = parsed.result.result;
      pluginReachable = true;
    } else {
      anomalies.push({
        severity: 'critical',
        code: 'plugin_rpc_invalid',
        summary: 'Usage Guard dashboard.get returned an unexpected payload',
      });
    }
  } catch (err) {
    anomalies.push({
      severity: 'critical',
      code: 'plugin_unreachable',
      summary: `Usage Guard plugin unreachable: ${err instanceof Error ? err.message : String(err)}`.slice(0, 200),
    });
  }

  const ledgerBytes = measureLedgerBytes(PILOT_METRICS_DIR);
  if (ledgerBytes > MAX_LEDGER_BYTES) {
    anomalies.push({
      severity: 'warning',
      code: 'pilot_ledger_bloated',
      summary: `pilot-metrics directory is ${(ledgerBytes / (1024 * 1024)).toFixed(1)} MiB (limit ${(MAX_LEDGER_BYTES / (1024 * 1024)).toFixed(1)} MiB)`,
    });
  }

  let activeProjects = [];
  let monitoredCount = 0;

  if (dashboard) {
    if (dashboard.health?.healthy === false || dashboard.health?.storageHealthy === false) {
      anomalies.push({
        severity: 'critical',
        code: 'plugin_unhealthy',
        summary: `Usage Guard health degraded (healthy=${dashboard.health?.healthy}, storageHealthy=${dashboard.health?.storageHealthy})`,
      });
    }
    const cg = dashboard.contextGuard;
    const selfAlerts = cg?.selfMonitor?.activeAlerts ?? [];
    for (const a of selfAlerts) {
      anomalies.push({
        severity: a.severity ?? 'warning',
        code: a.code ?? 'self_monitor_alert',
        project: a.projectName ?? a.projectId,
        autoDemoted: a.autoDemoted === true,
        summary: a.summary ?? a.code,
        detail: a.detail ?? '',
      });
    }

    monitoredCount = (cg?.discoveredProjects ?? []).length;
    const overrides = cg?.config?.projectOverrides ?? {};
    for (const [key, ov] of Object.entries(overrides)) {
      if (ov?.mode !== 'active') continue;
      activeProjects.push(key);
      const dirty = checkGitTrackedDirty(key);
      if (dirty && dirty.length > 0) {
        const hasManagedDirty = dirty.some(
          (line) =>
            line.includes('HANDOFF.md') ||
            line.includes('DOC_INDEX.md') ||
            line.includes('completed-tasks.md'),
        );
        if (hasManagedDirty) {
          anomalies.push({
            severity: 'critical',
            code: 'active_project_managed_docs_dirty',
            project: basename(key) || key,
            summary: `${basename(key) || key} (active): managed doc file(s) dirty in git status`,
            detail: dirty.slice(0, 5).join('; '),
          });
        }
      }
    }
  }

  const report = {
    checkedAtIso: new Date().toISOString(),
    healthy: anomalies.length === 0,
    pluginReachable,
    monitoredCount,
    activeProjects,
    ledgerMiB: Number((ledgerBytes / (1024 * 1024)).toFixed(2)),
    anomaliesCount: anomalies.length,
    anomalies,
  };

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else if (anomalies.length === 0) {
    process.stdout.write(
      `OK: Usage Guard healthy (monitored=${monitoredCount}, active=${activeProjects.length}, ledger=${report.ledgerMiB} MiB, anomalies=0)\n`,
    );
  } else {
    process.stdout.write(
      `ALERT: ${anomalies.length} anomaly(s) detected (monitored=${monitoredCount}, ledger=${report.ledgerMiB} MiB):\n`,
    );
    for (const a of anomalies) {
      process.stdout.write(`  - [${a.severity}] ${a.code}: ${a.summary}${a.detail ? ` (${a.detail})` : ''}\n`);
    }
  }

  if (opts.precheck) {
    // Orca --precheck convention: exit 0 = CONTINUE (wake coordinator), non-zero = SKIP (0 AI calls).
    process.exit(anomalies.length > 0 ? 0 : 1);
  }
  process.exit(anomalies.length > 0 ? 2 : 0);
}

main();
