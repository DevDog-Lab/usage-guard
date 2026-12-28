import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildRemotePluginRequestArgs,
  FORWARDABLE_REMOTE_RPC_METHODS,
  mergeDiscoveredEnvironments,
  OrcaRemoteProxyClient,
  parsePairedEnvironmentsFromEnvironmentList,
  parsePairedEnvironmentsFromHostList,
  parseRemotePluginRequestResponse,
  parseRemoteUsageGuardPlugin,
  validateRemoteEnvironmentSelector,
  validateRemotePluginKey,
} from '../src/adapters/execution/remote-proxy.ts';
import { AGENT_CAPABILITY_MATRIX } from '../src/adapters/usage/types.ts';
import { createDefaultPersistedState, hydratePersistedState, STORAGE_KEYS } from '../src/core/store.ts';
import type { DashboardSnapshot } from '../src/protocol.ts';
import {
  buildStatusBarPayload,
  MAX_ORCA_STATUSBAR_TEXT_LENGTH,
  MAX_ORCA_TOOLTIP_LENGTH,
} from '../src/ui/status-bar.ts';
import activate, { deactivate } from '../src/worker.ts';

function buildFakeRemoteDashboard(overrides: Partial<DashboardSnapshot> = {}): DashboardSnapshot {
  const defaults = createDefaultPersistedState();
  return {
    generatedAt: 1_798_500_000_000,
    statusKind: 'normal',
    health: {
      healthy: true,
      storageHealthy: true,
      startedAt: 1_798_400_000_000,
      lastTickAt: 1_798_500_000_000,
      lastUsageReadAt: 1_798_500_000_000,
      lastResetCheckAt: null,
      lastResetCheckStatus: null,
      lastResetCheckSummary: null,
      nextResetCheckAt: null,
      nextResetCheckProvider: null,
      scheduledResetChecks: [],
    },
    config: { ...defaults.config, dryRun: false, autoResume: true, locale: 'ja' },
    legacyConflict: {
      active: false,
      legacyStopActive: false,
      legacyResumeActive: false,
      launchAgentLoaded: false,
      heartbeatAgeMs: null,
      pendingLegacyHolds: [],
      reason: 'none',
    },
    usage: [
      {
        snapshot: {
          provider: 'zai-glm',
          source: 'orca-cli',
          status: 'ok',
          readAt: 1_798_500_000_000,
          sourceUpdatedAt: 1_798_500_000_000,
          serverTimestampAvailable: true,
          accountFingerprint: 'default',
          windows: [
            {
              quotaKey: 'zai-glm:default:session',
              windowKind: 'session',
              windowMinutes: 300,
              usedPercent: 42,
              resetsAt: 1_798_510_000_000,
              estimatedOnly: false,
            },
          ],
        },
        freshness: {
          state: 'fresh',
          dataAgeMs: 1000,
          allowAutoResume: true,
          triggerStaleSafetyStop: false,
          reason: 'fresh',
        },
      },
    ],
    latches: [],
    workers: [],
    coordinators: [
      {
        runId: 'run_remote_1',
        projectName: 'ai-video-studio',
        workspaceName: 'main',
        worktreeId: 'wt-macmini::/Volumes/Development/DevDog-Lab/ai-video-studio',
        sessionId: 'sess-remote-1',
        agent: 'claude',
        state: 'working',
        threadTitle: 'Video司令塔',
        activeWorkerCount: 1,
      },
    ],
    standaloneChats: [],
    overrides: [],
    manualPausedTargets: [],
    nextTransitionAt: null,
    supportMatrix: AGENT_CAPABILITY_MATRIX,
    auditEntries: [],
    lastError: null,
    ...overrides,
  };
}

describe('Remote Control Mode adapter & parsers', () => {
  it('strictly validates environment selectors and plugin keys (rejects local, flags, pairing codes)', () => {
    assert.equal(validateRemoteEnvironmentSelector('Mac mini').ok, true);
    assert.equal(validateRemoteEnvironmentSelector('env_macmini_01').ok, true);
    assert.equal(validateRemoteEnvironmentSelector('').ok, false);
    assert.equal(validateRemoteEnvironmentSelector('local').ok, false);
    assert.equal(validateRemoteEnvironmentSelector('this machine').ok, false);
    assert.equal(validateRemoteEnvironmentSelector('--host').ok, false);
    assert.equal(validateRemoteEnvironmentSelector('-v').ok, false);
    assert.equal(validateRemoteEnvironmentSelector('orca://pair?token=secret').ok, false);
    assert.equal(validateRemoteEnvironmentSelector('mac\nmini').ok, false);

    assert.equal(validateRemotePluginKey('local.usage-guard').ok, true);
    assert.equal(validateRemotePluginKey('-evil').ok, false);
    assert.equal(validateRemotePluginKey('../escape').ok, false);
    assert.equal(validateRemotePluginKey('a b').ok, false);
  });

  it('merges paired environments from environment list and host list while excluding local and ssh targets', () => {
    const fromEnv = parsePairedEnvironmentsFromEnvironmentList({
      ok: true,
      result: {
        environments: [
          { id: 'env_1', name: 'Mac mini', platform: 'darwin', connected: true },
        ],
      },
    });
    const fromHost = parsePairedEnvironmentsFromHostList({
      ok: true,
      result: {
        hosts: [
          { kind: 'local', id: 'local', name: 'this machine', selector: '--host local' },
          { kind: 'ssh', id: 'ssh-1', name: 'vps', selector: '--host ssh:ssh-1', connected: true },
          {
            kind: 'paired',
            id: 'env_1',
            name: 'Mac mini',
            selector: '--environment env_1',
            platform: 'darwin',
            connected: true,
          },
          {
            kind: 'paired',
            id: 'env_2',
            name: 'Studio Linux',
            selector: '--environment Studio Linux',
            platform: 'linux',
            connected: false,
          },
        ],
      },
    });

    const merged = mergeDiscoveredEnvironments(fromEnv, fromHost);
    assert.equal(merged.length, 2);
    assert.equal(merged[0]?.name, 'Mac mini');
    assert.equal(merged[0]?.selector, 'env_1');
    assert.equal(merged[1]?.name, 'Studio Linux');
    assert.equal(merged[1]?.selector, 'Studio Linux');
  });

  it('parses remote Usage Guard plugin inspection states honestly', () => {
    const okRes = parseRemoteUsageGuardPlugin({
      ok: true,
      result: {
        plugins: [
          {
            pluginKey: 'local.usage-guard',
            name: 'Usage Guard',
            status: 'running',
            isDev: true,
            hasWorker: true,
            needsReconsent: false,
          },
        ],
      },
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.pluginKey, 'local.usage-guard');

    const notDev = parseRemoteUsageGuardPlugin({
      ok: true,
      result: {
        plugins: [
          {
            pluginKey: 'devdog.usage-guard',
            name: 'Usage Guard',
            status: 'running',
            isDev: false,
            hasWorker: true,
            needsReconsent: false,
          },
        ],
      },
    });
    assert.equal(notDev.ok, false);
    assert.equal(notDev.errorCode, 'not_dev_plugin');

    const missing = parseRemoteUsageGuardPlugin({ ok: true, result: { plugins: [] } });
    assert.equal(missing.ok, false);
    assert.equal(missing.errorCode, 'not_found');
  });

  it('builds strict CLI request args and blocks non-allowlisted methods', () => {
    const args = buildRemotePluginRequestArgs({
      environment: 'Mac mini',
      pluginKey: 'local.usage-guard',
      method: 'config.patch',
      input: { dryRun: false },
      timeoutMs: 20_000,
    });
    assert.deepEqual(args, [
      'plugin',
      'dev',
      'request',
      'local.usage-guard',
      'config.patch',
      '--environment',
      'Mac mini',
      '--panel',
      'usage-guard-remote',
      '--timeout-ms',
      '20000',
      '--json',
      '--data',
      '{"dryRun":false}',
    ]);

    assert.equal(FORWARDABLE_REMOTE_RPC_METHODS.has('remote.setConfig'), false);
    assert.equal(FORWARDABLE_REMOTE_RPC_METHODS.has('worker.open'), false);
    assert.throws(() =>
      buildRemotePluginRequestArgs({
        environment: 'Mac mini',
        pluginKey: 'local.usage-guard',
        method: 'remote.setConfig',
      }),
    );

    const parsedErr = parseRemotePluginRequestResponse({
      ok: false,
      error: {
        code: 'plugin_request_failed',
        message: 'Worker unavailable',
        data: { requestCode: 'unavailable' },
      },
    });
    assert.equal(parsedErr.ok, false);
    assert.equal(parsedErr.errorCode, 'unavailable');
  });

  it('hydrates remoteControl config safely in Store v2 and formats remote status bar within limits', () => {
    const base = createDefaultPersistedState();
    const hydrated = hydratePersistedState({
      ...base,
      config: {
        ...base.config,
        remoteControl: {
          mode: 'remote',
          environment: 'Mac mini',
          remotePluginKey: 'local.usage-guard',
          pollIntervalSeconds: 20,
        },
      },
    });
    assert.equal(hydrated.config.remoteControl?.mode, 'remote');
    assert.equal(hydrated.config.remoteControl?.environment, 'Mac mini');
    assert.equal(hydrated.config.remoteControl?.pollIntervalSeconds, 20);

    const sbJa = buildStatusBarPayload({
      locale: 'ja',
      displayMode: 'compact',
      stateKind: 'normal',
      dryRun: false,
      legacySkillActive: false,
      hasStaleCache: false,
      activeStopCodes: [],
      usageSummary: 'zai-glm 42%',
      remoteTargetLabel: 'Mac mini',
    });
    assert.equal(sbJa.text, 'Usage Guard · Mac mini');
    assert.ok(sbJa.tooltip.includes('[リモート: Mac mini]'));
    assert.ok(sbJa.text.length <= MAX_ORCA_STATUSBAR_TEXT_LENGTH);
    assert.ok(sbJa.tooltip.length <= MAX_ORCA_TOOLTIP_LENGTH);
  });
});

describe('Worker Remote Control Mode end-to-end integration', () => {
  it('passes through all local hooks, forwards panel RPCs to remote host, opens workspaces locally, and handles offline fallback', async () => {
    const remoteDashboard = buildFakeRemoteDashboard();
    const forwardedCalls: Array<{ method: string; data: unknown }> = [];
    let remoteOnline = true;

    const proxyClient = new OrcaRemoteProxyClient({
      runner: async (args) => {
        if (args[0] === 'environment' && args[1] === 'list') {
          return {
            stdout: JSON.stringify({
              ok: true,
              result: {
                environments: [
                  { id: 'env_macmini', name: 'Mac mini', platform: 'darwin', connected: true },
                ],
              },
            }),
            stderr: '',
          };
        }
        if (args[0] === 'host' && args[1] === 'list') {
          return {
            stdout: JSON.stringify({
              ok: true,
              result: {
                hosts: [
                  { kind: 'local', id: 'local', name: 'this machine', selector: '--host local' },
                ],
              },
            }),
            stderr: '',
          };
        }
        if (args[0] === 'plugin' && args[1] === 'list') {
          if (!remoteOnline) {
            return {
              stdout: JSON.stringify({
                ok: false,
                error: { code: 'unavailable', message: 'Host Mac mini is offline' },
              }),
              stderr: '',
            };
          }
          return {
            stdout: JSON.stringify({
              ok: true,
              result: {
                plugins: [
                  {
                    pluginKey: 'local.usage-guard',
                    name: 'Usage Guard',
                    status: 'running',
                    isDev: true,
                    hasWorker: true,
                    needsReconsent: false,
                  },
                ],
              },
            }),
            stderr: '',
          };
        }
        if (args[0] === 'plugin' && args[1] === 'dev' && args[2] === 'request') {
          if (!remoteOnline) {
            return {
              stdout: JSON.stringify({
                ok: false,
                error: { code: 'unavailable', message: 'Host Mac mini is offline' },
              }),
              stderr: '',
            };
          }
          const method = args[4] ?? '';
          const dataIdx = args.indexOf('--data');
          const parsedData = dataIdx >= 0 && args[dataIdx + 1] ? JSON.parse(args[dataIdx + 1]!) : undefined;
          forwardedCalls.push({ method, data: parsedData });
          if (method === 'context.runMigrationDryRun') {
            return {
              stdout: JSON.stringify({
                ok: true,
                result: {
                  pluginKey: 'local.usage-guard',
                  name: method,
                  result: {
                    dashboard: remoteDashboard,
                    dryRunPlanSummary: { estimatedTokenSavings: 1200, conflictsCount: 0 },
                  },
                },
              }),
              stderr: '',
            };
          }
          return {
            stdout: JSON.stringify({
              ok: true,
              result: {
                pluginKey: 'local.usage-guard',
                name: method,
                result: remoteDashboard,
              },
            }),
            stderr: '',
          };
        }
        return { stdout: '{}', stderr: '' };
      },
    });

    const defaults = createDefaultPersistedState();
    const persisted = {
      ...defaults,
      config: {
        ...defaults.config,
        remoteControl: {
          mode: 'remote' as const,
          environment: 'env_macmini',
          remotePluginKey: null,
          pollIntervalSeconds: 30,
        },
      },
    };
    const memStorage = new Map<string, unknown>([[STORAGE_KEYS.state, persisted]]);
    const panelHandlers = new Map<string, (input: unknown) => unknown | Promise<unknown>>();
    const hooks = new Map<string, (ev: Record<string, unknown>, next: (e?: Record<string, unknown>) => unknown) => unknown>();
    const openedWorkspaces: string[] = [];
    const statusUpdates: Array<Record<string, unknown>> = [];

    const mockOrca = {
      locale: 'ja',
      _remoteProxyClient: proxyClient,
      host: {
        async call(method: string, params?: unknown) {
          if (method === 'statusBar.update' && params && typeof params === 'object') {
            statusUpdates.push(params as Record<string, unknown>);
            return { ok: true };
          }
          if (method === 'workspace.list') {
            return {
              workspaces: [
                {
                  id: 'runtime:env_macmini::/Volumes/Development/DevDog-Lab/ai-video-studio',
                  name: 'main',
                  project: 'ai-video-studio',
                  path: '/Volumes/Development/DevDog-Lab/ai-video-studio',
                  hostId: 'runtime:env_macmini',
                },
              ],
              truncated: false,
            };
          }
          if (method === 'workspace.open' && params && typeof params === 'object') {
            openedWorkspaces.push(String((params as Record<string, unknown>)['workspaceId'] ?? ''));
            return { opened: true };
          }
          return null;
        },
      },
      settings: {
        async get() {
          return {};
        },
        async set() {},
      },
      storage: {
        async get(k: string) {
          return memStorage.get(k) ?? null;
        },
        async set(k: string, v: unknown) {
          memStorage.set(k, JSON.parse(JSON.stringify(v)));
        },
      },
      panels: {
        handle(name: string, handler: (input: unknown) => unknown | Promise<unknown>) {
          panelHandlers.set(name, handler);
          return { dispose() {} };
        },
        post() {},
      },
      events: {
        on() {
          return { dispose() {} };
        },
      },
      hooks: {
        on(name: string, handler: (ev: Record<string, unknown>, next: (e?: Record<string, unknown>) => unknown) => unknown) {
          hooks.set(name, handler);
          return { dispose() {} };
        },
      },
      log() {},
    };

    try {
      await activate(mockOrca);

      // Wait briefly for initial async remote tick
      await new Promise((r) => setTimeout(r, 30));

      // 1. ALL 4 local hooks MUST pass through unconditionally in Remote Control Mode
      for (const hookName of ['agent.launch.before', 'terminal.send', 'agent.prompt.before', 'agent.tool.before']) {
        const fn = hooks.get(hookName);
        assert.ok(fn, `expected hook ${hookName} to be registered`);
        let nextCalled = false;
        const out = fn({ agent: 'codex', terminalId: 'term_1', text: 'hi', prompt: 'hi' }, () => {
          nextCalled = true;
          return 'CONTINUE';
        });
        assert.equal(nextCalled, true, `${hookName} must pass through in Remote Control Mode`);
        assert.equal(out, 'CONTINUE');
      }

      // 2. dashboard.get returns Mac mini snapshot with local remoteControl stamped
      const dash = (await panelHandlers.get('dashboard.get')!(undefined)) as DashboardSnapshot;
      assert.equal(dash.coordinators[0]?.projectName, 'ai-video-studio');
      assert.equal(dash.remoteControl?.mode, 'remote');
      assert.equal(dash.remoteControl?.connected, true);
      assert.equal(dash.remoteControl?.remoteMachineName, 'Mac mini');
      assert.equal(dash.remoteControl?.availableEnvironments.length, 1);

      // 3. Status bar mirrors Mac mini with remote tag
      const lastSb = statusUpdates[statusUpdates.length - 1];
      assert.equal(lastSb?.['text'], 'Usage Guard · Mac mini');
      assert.ok(String(lastSb?.['tooltip'] ?? '').includes('[リモート: Mac mini]'));

      // 4. Nested response RPCs preserve summary & stamp remoteControl onto dashboard
      const dryRes = (await panelHandlers.get('context.runMigrationDryRun')!({
        projectRoot: '/Volumes/Development/DevDog-Lab/ai-video-studio',
      })) as { dashboard: DashboardSnapshot; dryRunPlanSummary: { estimatedTokenSavings: number } };
      assert.equal(dryRes.dryRunPlanSummary.estimatedTokenSavings, 1200);
      assert.equal(dryRes.dashboard.remoteControl?.connected, true);

      // 5. worker.open opens the matching workspace LOCALLY on the client window (NOT forwarded to Mac mini)
      const countBeforeOpen = forwardedCalls.length;
      await panelHandlers.get('worker.open')!({
        worktreeId: 'wt-macmini::/Volumes/Development/DevDog-Lab/ai-video-studio',
        projectName: 'ai-video-studio',
        workspaceName: 'main',
      });
      assert.equal(forwardedCalls.length, countBeforeOpen, 'worker.open must not forward to remote host');
      assert.deepEqual(openedWorkspaces, [
        'runtime:env_macmini::/Volumes/Development/DevDog-Lab/ai-video-studio',
      ]);

      // 6. Remote offline fails gracefully on mutating RPC and updates connected=false
      remoteOnline = false;
      await assert.rejects(
        async () => panelHandlers.get('config.patch')!({ dryRun: true }),
        /offline/i,
      );
      const afterOffline = (await panelHandlers.get('remote.getStatus')!({})) as {
        remoteControl: { connected: boolean; lastError: string | null };
      };
      assert.equal(afterOffline.remoteControl.connected, false);
      assert.ok(afterOffline.remoteControl.lastError?.includes('offline'));

      // 7. Switching back to Local Mode persists cleanly
      const switchedBack = (await panelHandlers.get('remote.setConfig')!({
        mode: 'local',
      })) as DashboardSnapshot;
      assert.equal(switchedBack.remoteControl?.mode, 'local');
    } finally {
      await deactivate();
    }
  });
});
