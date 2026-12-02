/**
 * Orca `trusted-worker` entrypoint for Usage Guard.
 *
 * - Default export `activate(orca)` and named export `deactivate()` match Orca Host API 1.10.
 * - Defaults to `dryRun: true` and `autoResume: false` until verified & explicitly enabled.
 * - Checks `LegacySkillConflictGuard` (read-only) on every tick to prevent racing with
 *   `com.devdoglab.usage-guard.host`.
 * - Detects OS sleep/wake and clock jumps via monotonic vs wall-clock drift.
 */
import { performance } from 'node:perf_hooks';
import { HookGuard } from './adapters/execution/hook-guard.ts';
import { checkLegacySkillConflict } from './adapters/execution/legacy-conflict.ts';
import {
  AntigravityStandaloneAdapter,
  OrcaCliUsageAdapter,
} from './adapters/usage/runners.ts';
import { AuditLogger } from './core/audit.ts';
import { DEFAULT_FRESHNESS_CONFIG, evaluateFreshness } from './core/freshness.ts';
import { resolveLaunchIdentity } from './core/identity.ts';
import { ControlTransactionRegistry } from './core/transactions.ts';
import type { FreshnessConfig, SessionIdentity, UsageSnapshot } from './core/types.ts';
import { resolveLocale } from './i18n/index.ts';
import { buildStatusBarPayload } from './ui/status-bar.ts';

interface MinimalOrcaWorkerApi {
  readonly locale?: string;
  readonly host: {
    call(method: string, params?: unknown): Promise<unknown>;
  };
  readonly settings: {
    get(): Promise<Record<string, unknown>>;
    onDidChange?(handler: () => void): { dispose(): void };
  };
  readonly storage: {
    get(key: string): Promise<unknown>;
    set(key: string, value: unknown): Promise<void>;
  };
  readonly events: {
    on(event: string, handler: (payload: Record<string, unknown>) => void): { dispose(): void };
  };
  readonly hooks: {
    on(
      hook: string,
      handler: (
        event: Record<string, unknown>,
        next: (event?: Record<string, unknown>) => unknown,
      ) => unknown,
    ): { dispose(): void };
  };
  log(message: string): void;
}

interface WorkerSettings {
  dryRun: boolean;
  autoResume: boolean;
  readIntervalMs: number;
  freshnessConfig: FreshnessConfig;
  localeSetting: string;
}

let activeTimer: ReturnType<typeof setInterval> | null = null;
const disposables: Array<{ dispose(): void }> = [];

function parseSettings(raw: Record<string, unknown>): WorkerSettings {
  const dryRun = typeof raw['dryRun'] === 'boolean' ? raw['dryRun'] : true;
  const autoResume = typeof raw['autoResume'] === 'boolean' ? raw['autoResume'] : false;
  const readSec =
    typeof raw['readIntervalSeconds'] === 'number' && raw['readIntervalSeconds'] >= 15
      ? raw['readIntervalSeconds']
      : 60;
  const staleMin =
    typeof raw['staleThresholdMinutes'] === 'number' && raw['staleThresholdMinutes'] >= 1
      ? raw['staleThresholdMinutes']
      : 15;
  const staleAction =
    raw['staleSafetyAction'] === 'fail_safe_stop' ? 'fail_safe_stop' : 'warn_and_block_resume';
  const localeSetting = typeof raw['locale'] === 'string' ? raw['locale'] : 'auto';

  return {
    dryRun,
    autoResume,
    readIntervalMs: readSec * 1000,
    freshnessConfig: {
      freshThresholdMs: Math.min(DEFAULT_FRESHNESS_CONFIG.freshThresholdMs, staleMin * 60_000),
      staleThresholdMs: staleMin * 60_000,
      staleSafetyAction: staleAction,
    },
    localeSetting,
  };
}

function summarizeSnapshots(snapshots: readonly UsageSnapshot[]): string | null {
  const parts: string[] = [];
  for (const snap of snapshots) {
    if (snap.status !== 'ok') continue;
    const primary = snap.windows.find((w) => w.windowKind === 'session') ?? snap.windows[0];
    if (primary && primary.usedPercent !== null) {
      parts.push(`${snap.provider} ${Math.round(primary.usedPercent)}%`);
    }
  }
  return parts.length > 0 ? parts.slice(0, 3).join(' · ') : null;
}

export default async function activate(orca: MinimalOrcaWorkerApi): Promise<void> {
  const transactions = new ControlTransactionRegistry();
  const audit = new AuditLogger();
  const orcaUsage = new OrcaCliUsageAdapter();
  const agyUsage = new AntigravityStandaloneAdapter();
  const observedIdentities = new Map<string, SessionIdentity>();

  let settings = parseSettings(await orca.settings.get().catch(() => ({})));
  let lastUsageReadAt = 0;
  let latestSnapshots: readonly UsageSnapshot[] = [];
  let lastWallClock = Date.now();
  let lastMonotonic = performance.now();

  const hookGuard = new HookGuard({
    get dryRun() {
      return settings.dryRun;
    },
    transactions,
    getPolicyForTerminal: () => null,
    getPolicyForLaunch: () => null,
  });

  // Observe launch identities (non-secret) and enforce preventive hook guard
  disposables.push(
    orca.hooks.on('agent.launch.before', (event, next) => {
      const agent = typeof event['agent'] === 'string' ? event['agent'] : 'unknown';
      const terminalId = typeof event['terminalId'] === 'string' ? event['terminalId'] : null;
      const command = typeof event['command'] === 'string' ? event['command'] : '';
      const env =
        event['env'] && typeof event['env'] === 'object'
          ? (event['env'] as Record<string, string | undefined>)
          : {};

      if (terminalId) {
        observedIdentities.set(
          terminalId,
          resolveLaunchIdentity({ agent, command, env, surface: 'terminal' }),
        );
      }

      const decision = hookGuard.onAgentLaunchBefore({
        workspaceId: typeof event['workspaceId'] === 'string' ? event['workspaceId'] : null,
        agent,
      });
      if (decision.action === 'deny') {
        audit.record({
          eventKind: 'hook_deny',
          targetRef: `launch:${agent}`,
          reasonCodes: [decision.deny],
          outcome: 'denied',
          dryRun: settings.dryRun,
        });
        return { deny: decision.deny };
      }
      return next(event);
    }),
  );

  disposables.push(
    orca.hooks.on('terminal.send', (event, next) => {
      const decision = hookGuard.onTerminalSend({
        terminalId: String(event['terminalId'] ?? ''),
        text: String(event['text'] ?? ''),
        enter: Boolean(event['enter']),
      });
      if (decision.action === 'deny') {
        return { deny: decision.deny };
      }
      return next(event);
    }),
  );

  disposables.push(
    orca.hooks.on('agent.prompt.before', (event, next) => {
      const decision = hookGuard.onAgentPromptBefore({
        terminalId: String(event['terminalId'] ?? ''),
        prompt: String(event['prompt'] ?? ''),
      });
      if (decision.action === 'deny') {
        return { deny: decision.deny };
      }
      return next(event);
    }),
  );

  disposables.push(
    orca.hooks.on('agent.tool.before', (event, next) => {
      const decision = hookGuard.onAgentToolBefore({
        ...(typeof event['terminalId'] === 'string' ? { terminalId: event['terminalId'] } : {}),
        agent: String(event['agent'] ?? ''),
      });
      if (decision.action === 'deny') {
        return { deny: decision.deny };
      }
      return next(event);
    }),
  );

  async function tick(): Promise<void> {
    const nowWall = Date.now();
    const nowMono = performance.now();
    const wallDelta = nowWall - lastWallClock;
    const monoDelta = nowMono - lastMonotonic;
    const wokeFromSleep = Math.abs(wallDelta - monoDelta) > 5_000;
    lastWallClock = nowWall;
    lastMonotonic = nowMono;

    if (wokeFromSleep) {
      audit.record({
        eventKind: 'reconcile',
        targetRef: 'worker',
        reasonCodes: ['sleep_wake_or_clock_jump'],
        outcome: 'forced_recheck',
        dryRun: settings.dryRun,
      });
    }

    settings = parseSettings(await orca.settings.get().catch(() => ({})));
    const legacyConflict = await checkLegacySkillConflict({ now: nowWall });

    if (wokeFromSleep || nowWall - lastUsageReadAt >= settings.readIntervalMs) {
      const [orcaSnaps, agySnaps] = await Promise.all([
        orcaUsage.readSnapshots(nowWall),
        agyUsage.readSnapshots(nowWall),
      ]);
      latestSnapshots = [...orcaSnaps, ...agySnaps];
      lastUsageReadAt = nowWall;
    }

    const hasStaleCache = latestSnapshots.some((snap) => {
      if (snap.status !== 'ok') return false;
      const assessment = evaluateFreshness(snap, nowWall, settings.freshnessConfig);
      return assessment.state === 'stale';
    });

    const locale = resolveLocale(settings.localeSetting, orca.locale);
    const statusBar = buildStatusBarPayload({
      locale,
      dryRun: settings.dryRun,
      legacySkillActive: legacyConflict.active,
      hasStaleCache,
      activeStopCodes: [],
      usageSummary: summarizeSnapshots(latestSnapshots),
    });

    await orca.host.call('statusBar.update', statusBar).catch(() => {});
  }

  await tick();
  activeTimer = setInterval(() => {
    void tick();
  }, 15_000);

  orca.log('Usage Guard worker activated (dryRun default, legacy conflict guard enabled)');
}

export async function deactivate(): Promise<void> {
  if (activeTimer) {
    clearInterval(activeTimer);
    activeTimer = null;
  }
  while (disposables.length > 0) {
    disposables.pop()?.dispose();
  }
}
