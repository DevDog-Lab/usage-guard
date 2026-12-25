import type { ContextCapabilitySupport } from '../../core/context-types.ts';
import type { UsageSnapshot, VerificationTier } from '../../core/types.ts';

export interface UsageProviderAdapter {
  readonly id: string;
  readonly supportedProviders: readonly string[];
  /** Reads latest usage snapshots without performing any LLM inference. */
  readSnapshots(now?: number): Promise<readonly UsageSnapshot[]>;
}

export interface AgentCapabilityMatrixEntry {
  readonly id: string;
  readonly displayName: string;
  readonly usageSupport: {
    readonly supported: boolean;
    readonly adapter: string | null;
    readonly tier: VerificationTier;
    readonly notes: string;
  };
  readonly controlSupport: {
    readonly scheduleControl: boolean;
    readonly preventiveHooks: boolean;
    readonly activeInterrupt: boolean;
    readonly sessionRestore: boolean;
    readonly tier: VerificationTier;
    readonly notes: string;
  };
  /** Optional REQ-01/REQ-05 context observation and rotation lifecycle capability matrix. */
  readonly contextSupport?: ContextCapabilitySupport;
}

/**
 * Dual-axis support matrix separating Usage Acquisition from Execution Control,
 * explicitly tracking verification tiers for UI and README rendering.
 */
export const AGENT_CAPABILITY_MATRIX: readonly AgentCapabilityMatrixEntry[] = [
  {
    id: 'codex',
    displayName: 'Codex (OpenAI)',
    usageSupport: {
      supported: true,
      adapter: 'orca-cli',
      tier: 'live-verified',
      notes: '5h session + weekly via orca account list --json (subject to Orca background polling staleness).',
    },
    controlSupport: {
      scheduleControl: true,
      preventiveHooks: true,
      activeInterrupt: true,
      sessionRestore: true,
      tier: 'mock-verified',
      notes: 'Terminal interrupt & resume pending isolated live CLI verification.',
    },
    contextSupport: {
      contextObservation: 'partial',
      cacheObservation: 'partial',
      freshSessionLaunch: 'partial',
      safeRetirementFence: 'partial',
      documentManagement: 'unknown',
      tier: 'mock-verified',
      notes: 'Codex JSONL token_count parser implemented (model_context_window, last/total usage, cached_input_tokens); live rotation & retirement fence pending verification.',
    },
  },
  {
    id: 'claude-zai-glm',
    displayName: 'Claude Code + Z.ai GLM',
    usageSupport: {
      supported: true,
      adapter: 'orca-cli',
      tier: 'live-verified',
      notes: '5h session + monthly via rateLimits.zcode; distinguished by ANTHROPIC_BASE_URL host.',
    },
    controlSupport: {
      scheduleControl: true,
      preventiveHooks: true,
      activeInterrupt: true,
      sessionRestore: true,
      tier: 'mock-verified',
      notes: 'Requires verified launch provenance; terminal interrupt pending isolated live verification.',
    },
    contextSupport: {
      contextObservation: 'partial',
      cacheObservation: 'partial',
      freshSessionLaunch: 'partial',
      safeRetirementFence: 'partial',
      documentManagement: 'unknown',
      tier: 'mock-verified',
      notes: 'Claude Code JSONL parser implemented; Z.ai GLM V1/V2 cache pricing & TTL remain unverified (never assumed Anthropic).',
    },
  },
  {
    id: 'zcode',
    displayName: 'ZCode (Z.ai GLM)',
    usageSupport: {
      supported: true,
      adapter: 'orca-cli',
      tier: 'live-verified',
      notes: '5h session + monthly via rateLimits.zcode.',
    },
    controlSupport: {
      scheduleControl: true,
      preventiveHooks: true,
      activeInterrupt: true,
      sessionRestore: true,
      tier: 'mock-verified',
      notes: 'Terminal interrupt & resume pending isolated live CLI verification.',
    },
    contextSupport: {
      contextObservation: 'unknown',
      cacheObservation: 'unknown',
      freshSessionLaunch: 'unknown',
      safeRetirementFence: 'unknown',
      documentManagement: 'unknown',
      tier: 'schema-only',
      notes: 'ZCode session context telemetry format not yet verified.',
    },
  },
  {
    id: 'antigravity',
    displayName: 'Antigravity (agy)',
    usageSupport: {
      supported: true,
      adapter: 'agy-usage-cli',
      tier: 'live-verified',
      notes: 'Live-verified via official agy usage --json (0 tokens, works while paused/idle); standalone Status Line receiver as secondary fallback.',
    },
    controlSupport: {
      scheduleControl: true,
      preventiveHooks: true,
      activeInterrupt: true,
      sessionRestore: true,
      tier: 'mock-verified',
      notes: 'Terminal interrupt & resume pending isolated live CLI verification.',
    },
    contextSupport: {
      contextObservation: 'partial',
      cacheObservation: 'unsupported',
      freshSessionLaunch: 'partial',
      safeRetirementFence: 'partial',
      documentManagement: 'unknown',
      tier: 'mock-verified',
      notes: 'Sanitized per-session statusline snapshots supported when emitted by official statusline; cache token counts not exposed.',
    },
  },
  {
    id: 'claude-anthropic',
    displayName: 'Claude Code (Anthropic)',
    usageSupport: {
      supported: true,
      adapter: 'orca-cli',
      tier: 'schema-only',
      notes: 'Schema verified via Orca source; live Anthropic account unverified.',
    },
    controlSupport: {
      scheduleControl: true,
      preventiveHooks: true,
      activeInterrupt: true,
      sessionRestore: true,
      tier: 'mock-verified',
      notes: 'Includes agent.tool.before defense-in-depth hook.',
    },
    contextSupport: {
      contextObservation: 'partial',
      cacheObservation: 'partial',
      freshSessionLaunch: 'partial',
      safeRetirementFence: 'partial',
      documentManagement: 'unknown',
      tier: 'mock-verified',
      notes: 'Claude Code JSONL parser implemented; live Anthropic account pricing/telemetry unverified.',
    },
  },
  {
    id: 'opencode-go',
    displayName: 'OpenCode Go',
    usageSupport: {
      supported: true,
      adapter: 'orca-cli',
      tier: 'schema-only',
      notes: 'Schema verified via Orca source; live account unverified.',
    },
    controlSupport: {
      scheduleControl: true,
      preventiveHooks: true,
      activeInterrupt: true,
      sessionRestore: true,
      tier: 'schema-only',
      notes: 'Unverified on live account.',
    },
  },
  {
    id: 'kimi',
    displayName: 'Kimi Code',
    usageSupport: {
      supported: true,
      adapter: 'orca-cli',
      tier: 'schema-only',
      notes: 'Schema verified via Orca source; live account unverified.',
    },
    controlSupport: {
      scheduleControl: true,
      preventiveHooks: true,
      activeInterrupt: true,
      sessionRestore: true,
      tier: 'schema-only',
      notes: 'Unverified on live account.',
    },
  },
  {
    id: 'minimax',
    displayName: 'MiniMax',
    usageSupport: {
      supported: true,
      adapter: 'orca-cli',
      tier: 'schema-only',
      notes: 'Schema verified via Orca source; live account unverified.',
    },
    controlSupport: {
      scheduleControl: true,
      preventiveHooks: true,
      activeInterrupt: true,
      sessionRestore: false,
      tier: 'schema-only',
      notes: 'Unverified on live account.',
    },
  },
  {
    id: 'grok',
    displayName: 'Grok',
    usageSupport: {
      supported: true,
      adapter: 'orca-cli',
      tier: 'schema-only',
      notes: 'Schema verified via Orca source; live account unverified.',
    },
    controlSupport: {
      scheduleControl: true,
      preventiveHooks: true,
      activeInterrupt: true,
      sessionRestore: true,
      tier: 'schema-only',
      notes: 'Unverified on live account.',
    },
  },
  {
    id: 'cursor',
    displayName: 'Cursor',
    usageSupport: {
      supported: true,
      adapter: 'orca-cli',
      tier: 'schema-only',
      notes: 'Schema verified via Orca source; live account unverified.',
    },
    controlSupport: {
      scheduleControl: true,
      preventiveHooks: true,
      activeInterrupt: true,
      sessionRestore: true,
      tier: 'schema-only',
      notes: 'Unverified on live account.',
    },
  },
  {
    id: 'muse',
    displayName: 'Muse Code',
    usageSupport: {
      supported: true,
      adapter: 'orca-cli',
      tier: 'schema-only',
      notes: 'Local token accounting only (estimatedOnly=true; never triggers auto-resume).',
    },
    controlSupport: {
      scheduleControl: true,
      preventiveHooks: true,
      activeInterrupt: true,
      sessionRestore: true,
      tier: 'schema-only',
      notes: 'Unverified on live account.',
    },
  },
  {
    id: 'other-orca-terminal',
    displayName: 'Other Orca Terminal Agents (pi, droid, devin, copilot, qwen-code, kiro, etc.)',
    usageSupport: {
      supported: false,
      adapter: null,
      tier: 'unsupported',
      notes: 'Pluggable UsageProviderAdapter ready; schedule control works independently.',
    },
    controlSupport: {
      scheduleControl: true,
      preventiveHooks: true,
      activeInterrupt: true,
      sessionRestore: true,
      tier: 'schema-only',
      notes: 'Schedule control & hooks available for terminal sessions.',
    },
  },
  {
    id: 'native-chat',
    displayName: 'Native Orca Chat (kind: "chat")',
    usageSupport: {
      supported: true,
      adapter: 'orca-cli',
      tier: 'live-verified',
      notes: 'Shares underlying provider usage reading.',
    },
    controlSupport: {
      scheduleControl: false,
      preventiveHooks: false,
      activeInterrupt: false,
      sessionRestore: false,
      tier: 'unsupported',
      notes: 'Orca Host API 1.10 provides no native Chat interrupt or restore API (read-only visibility only).',
    },
    contextSupport: {
      contextObservation: 'partial',
      cacheObservation: 'unknown',
      freshSessionLaunch: 'supported',
      safeRetirementFence: 'partial',
      documentManagement: 'unknown',
      tier: 'schema-only',
      notes: 'Option B cooperative auto-rotation: sends `--now` retirement stop, verifies non-working (`done`/etc.) state, permanently fences retired session and Run IDs, and launches a fresh successor via `orca agent launch --surface chat` (closing old tab not required). Falls back automatically to Option A explicit operator confirmation when stop or state safety cannot be verified; context observation is partial via JSONL/statusline where available.',
    },
  },
];
