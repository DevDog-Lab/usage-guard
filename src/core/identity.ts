import { createHash } from 'node:crypto';
import type { AgentSurface, SessionIdentity } from './types.ts';

function shortHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

function extractHost(urlValue: string | undefined): string | null {
  if (!urlValue) return null;
  try {
    return new URL(urlValue).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function extractModelFlag(command: string): string | null {
  // Matches: --model foo, --model=foo, -m foo
  const match = /(?:--model(?:=|\s+)|-m\s+)([A-Za-z0-9._:/-]+)/.exec(command);
  return match?.[1] ?? null;
}

export interface LaunchObservation {
  readonly agent: string;
  readonly command: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly surface?: AgentSurface;
}

/**
 * Resolves a non-secret SessionIdentity from an `agent.launch.before` event.
 * Never retains raw API keys, OAuth tokens, emails, or arbitrary environment values.
 */
export function resolveLaunchIdentity(obs: LaunchObservation): SessionIdentity {
  const harness = obs.agent.trim().toLowerCase();
  const surface: AgentSurface = obs.surface ?? 'terminal';
  const model = extractModelFlag(obs.command);

  if (harness === 'claude') {
    const baseHost = extractHost(obs.env['ANTHROPIC_BASE_URL']);
    const configDir = obs.env['CLAUDE_CONFIG_DIR'];
    const accountFingerprint = configDir ? `cfg:${shortHash(configDir)}` : 'default';

    if (
      baseHost &&
      (baseHost === 'api.z.ai' ||
        baseHost.endsWith('.z.ai') ||
        baseHost === 'bigmodel.cn' ||
        baseHost.endsWith('.bigmodel.cn'))
    ) {
      return {
        harness,
        surface,
        provider: 'zai-glm',
        accountFingerprint,
        model,
        confidence: 'verified',
      };
    }

    if (baseHost && baseHost !== 'anthropic.com' && !baseHost.endsWith('.anthropic.com')) {
      return {
        harness,
        surface,
        provider: `custom:${baseHost}`,
        accountFingerprint,
        model,
        confidence: 'verified',
      };
    }

    return {
      harness,
      surface,
      provider: 'anthropic',
      accountFingerprint,
      model,
      confidence: 'verified',
    };
  }

  if (harness === 'codex') {
    const codexHome = obs.env['CODEX_HOME'];
    return {
      harness,
      surface,
      provider: 'codex',
      accountFingerprint: codexHome ? `home:${shortHash(codexHome)}` : 'default',
      model,
      confidence: 'verified',
    };
  }

  if (harness === 'zcode') {
    return {
      harness,
      surface,
      provider: 'zai-glm',
      accountFingerprint: 'default',
      model,
      confidence: 'verified',
    };
  }

  if (harness === 'antigravity') {
    return {
      harness,
      surface,
      provider: 'antigravity',
      accountFingerprint: 'default',
      model,
      confidence: 'verified',
    };
  }

  // Generic Orca harness (opencode, kimi, minimax, grok, cursor, muse, etc.)
  return {
    harness,
    surface,
    provider: harness,
    accountFingerprint: 'default',
    model,
    confidence: 'verified',
  };
}

/**
 * Creates a fail-safe unknown identity for pre-existing or restored sessions
 * whose launch provenance was not observed.
 */
export function createUnknownIdentity(harness: string | null, surface: AgentSurface): SessionIdentity {
  return {
    harness: harness?.trim().toLowerCase() || 'unknown',
    surface,
    provider: 'unknown',
    accountFingerprint: null,
    model: null,
    confidence: 'unknown',
  };
}

/**
 * Verifies whether a candidate current identity safely matches the recorded session identity
 * for auto-resume. Never returns true for unknown confidence.
 */
export function identitiesMatchForResume(
  recorded: SessionIdentity,
  current: SessionIdentity,
): boolean {
  if (recorded.confidence === 'unknown' || current.confidence === 'unknown') {
    return false;
  }
  return (
    recorded.harness === current.harness &&
    recorded.provider === current.provider &&
    recorded.accountFingerprint !== null &&
    recorded.accountFingerprint === current.accountFingerprint
  );
}
