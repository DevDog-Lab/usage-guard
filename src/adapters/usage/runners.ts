import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { UsageSnapshot } from '../../core/types.ts';
import {
  normalizeAntigravitySnapshot,
  parseAgyUsageJsonPayload,
  type SanitizedAntigravitySnapshot,
} from './antigravity.ts';
import { parseOrcaAccountListPayload } from './orca-cli.ts';
import type { UsageProviderAdapter } from './types.ts';

const execFileAsync = promisify(execFile);

export const DEFAULT_ORCA_BIN = '/Applications/Orca.app/Contents/Resources/bin/orca';
export const DEFAULT_AGY_BIN = join(homedir(), '.local/bin/agy');
export const DEFAULT_AGY_SNAPSHOT_PATH = join(
  homedir(),
  '.local/share/usage-guard/antigravity/quota.json',
);

export class OrcaCliUsageAdapter implements UsageProviderAdapter {
  readonly id = 'orca-cli';
  readonly supportedProviders = [
    'codex',
    'zai-glm',
    'anthropic',
    'opencode-go',
    'kimi',
    'minimax',
    'grok',
    'cursor',
    'muse',
  ] as const;

  private readonly orcaBin: string;
  private readonly timeoutMs: number;

  constructor(options?: { readonly orcaBin?: string; readonly timeoutMs?: number }) {
    this.orcaBin = options?.orcaBin ?? DEFAULT_ORCA_BIN;
    this.timeoutMs = options?.timeoutMs ?? 15_000;
  }

  async readSnapshots(now: number = Date.now()): Promise<readonly UsageSnapshot[]> {
    try {
      const { stdout } = await execFileAsync(
        this.orcaBin,
        ['account', 'list', '--json'],
        { timeout: this.timeoutMs, maxBuffer: 4 * 1024 * 1024 },
      );
      const parsed: unknown = JSON.parse(stdout);
      const snaps = parseOrcaAccountListPayload(parsed, now);
      if (snaps.length > 0) return snaps;
    } catch {
      // Fall through to explicit outage snapshots below (Codex #8: never hide CLI outage as empty list)
    }
    return this.supportedProviders.map((provider) => ({
      provider,
      source: 'orca-cli',
      status: 'error',
      readAt: now,
      sourceUpdatedAt: null,
      serverTimestampAvailable: true,
      resetDetectionCapability: 'none',
      accountFingerprint: null,
      windows: [],
      errorCode: 'orca_cli_unreachable_or_parse_error',
    }));
  }
}

export class AntigravityStandaloneAdapter implements UsageProviderAdapter {
  readonly id = 'antigravity-standalone';
  readonly supportedProviders = ['antigravity'] as const;

  private readonly agyBin: string;
  private readonly snapshotPath: string;
  private readonly timeoutMs: number;

  constructor(options?: {
    readonly agyBin?: string;
    readonly snapshotPath?: string;
    readonly timeoutMs?: number;
  }) {
    this.agyBin = options?.agyBin ?? DEFAULT_AGY_BIN;
    this.snapshotPath = options?.snapshotPath ?? DEFAULT_AGY_SNAPSHOT_PATH;
    this.timeoutMs = options?.timeoutMs ?? 15_000;
  }

  /**
   * Primary: official `agy usage --json` (zero LLM tokens; detects 0% reset while paused/idle).
   * Secondary fallback: passive Status Line snapshot written by `bin/antigravity-statusline-receiver.mjs`.
   */
  async readSnapshots(now: number = Date.now()): Promise<readonly UsageSnapshot[]> {
    try {
      const { stdout } = await execFileAsync(
        this.agyBin,
        ['usage', '--json'],
        { timeout: this.timeoutMs, maxBuffer: 2 * 1024 * 1024 },
      );
      const parsed: unknown = JSON.parse(stdout);
      const cliSnapshot = parseAgyUsageJsonPayload(parsed, now);
      if (cliSnapshot.status === 'ok') {
        return [cliSnapshot];
      }
    } catch {
      // Fall through to passive Status Line snapshot
    }

    try {
      const raw = await readFile(this.snapshotPath, 'utf8');
      const sanitized = JSON.parse(raw) as SanitizedAntigravitySnapshot;
      return [normalizeAntigravitySnapshot(sanitized, now)];
    } catch {
      return [
        {
          provider: 'antigravity',
          source: 'antigravity-standalone',
          status: 'unavailable',
          readAt: now,
          sourceUpdatedAt: null,
          serverTimestampAvailable: false,
          accountFingerprint: null,
          windows: [],
          errorCode: 'agy_cli_and_snapshot_unavailable',
        },
      ];
    }
  }
}
