import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AgentModelDescriptor } from '../src/adapters/execution/orchestration-cli.ts';
import {
  evaluateCoordinatorSwitchDecision,
  isPayAsYouGoTarget,
  isTargetEligibleForSwitch,
  MAX_SWITCH_RULE_CANDIDATES,
  MAX_SWITCH_RULE_FIELD_LENGTH,
  MAX_SWITCH_RULE_ID_LENGTH,
  MAX_SWITCH_RULE_NAME_LENGTH,
  MAX_SWITCH_RULE_PROJECT_KEY_LENGTH,
  MAX_SWITCH_RULE_QUOTA_KEY_LENGTH,
  validateCoordinatorSwitchRule,
  validateSwitchTargetProfile,
  type CoordinatorSwitchRule,
  type SwitchHistoryEntry,
  type SwitchOriginRecord,
  type SwitchTargetProfile,
} from '../src/core/coordinator-switch.ts';
import type { CoordinatorGenerationBinding } from '../src/core/generation-rotation.ts';
import type { FreshnessState, QuotaWindowReading, UsageReadingStatus } from '../src/core/types.ts';
import type { UsageWithFreshness } from '../src/protocol.ts';

const NOW = 1_800_000_000_000;

function makeModels(): Record<string, readonly AgentModelDescriptor[]> {
  return {
    antigravity: [
      {
        id: 'gemini-helium',
        resolvedModel: 'gemini-helium',
        label: 'Gemini Helium',
        isDefault: true,
        efforts: ['low', 'medium', 'high'],
        effortsKnown: true,
      },
      {
        id: 'gemini-fixed',
        resolvedModel: 'gemini-fixed',
        label: 'Gemini Fixed',
        isDefault: false,
        efforts: [],
        effortsKnown: true,
      },
    ],
    codex: [
      {
        id: 'gpt-6.2-sol',
        resolvedModel: 'gpt-6.2-sol',
        label: 'GPT 6.2 Sol',
        isDefault: true,
        efforts: ['low', 'medium', 'high'],
        effortsKnown: true,
      },
      {
        id: 'codex-fixed',
        resolvedModel: 'codex-fixed',
        label: 'Codex Fixed',
        isDefault: false,
        efforts: [],
        effortsKnown: true,
      },
    ],
    claude: [
      {
        id: 'glm-5.4',
        resolvedModel: 'glm-5.4',
        label: 'GLM 5.4',
        isDefault: true,
        efforts: ['low', 'medium', 'high'],
        effortsKnown: true,
      },
      {
        id: 'claude-sonnet-4',
        resolvedModel: 'claude-sonnet-4',
        label: 'Claude Sonnet 4',
        isDefault: false,
        efforts: ['low', 'medium', 'high'],
        effortsKnown: true,
      },
    ],
  };
}

function makeBinding(
  overrides?: Partial<CoordinatorGenerationBinding>,
): CoordinatorGenerationBinding {
  return {
    projectId: 'proj-alpha',
    worktreeId: 'repo::/wt/alpha',
    runId: 'run_1',
    coordinatorSessionId: 'sess_1',
    coordinatorHandle: 'term_1',
    harness: 'antigravity',
    provider: 'antigravity',
    accountFingerprint: 'acct_agy_1',
    model: 'gemini-helium',
    effort: 'high',
    effortSupport: 'supported',
    surface: 'chat',
    generation: 1,
    status: 'active',
    updatedAt: NOW - 60_000,
    ...overrides,
  };
}

function makeUsage(
  provider: string,
  accountFingerprint: string | null,
  windows: readonly Partial<QuotaWindowReading>[],
  opts?: {
    readonly status?: UsageReadingStatus;
    readonly freshness?: FreshnessState;
    readonly sourceUpdatedAt?: number | null;
  },
): UsageWithFreshness {
  const status = opts?.status ?? 'ok';
  const freshnessState = opts?.freshness ?? 'fresh';
  const sourceUpdatedAt = opts?.sourceUpdatedAt === undefined ? NOW - 30_000 : opts.sourceUpdatedAt;
  return {
    snapshot: {
      provider,
      source: 'mock',
      status,
      readAt: NOW - 10_000,
      sourceUpdatedAt,
      serverTimestampAvailable: true,
      accountFingerprint,
      windows: windows.map((w, idx) => ({
        quotaKey: w.quotaKey ?? `${provider}:${accountFingerprint ?? 'default'}:w${idx}`,
        windowKind: w.windowKind ?? 'session',
        windowMinutes: w.windowMinutes ?? 300,
        usedPercent: w.usedPercent === undefined ? 10 : w.usedPercent,
        resetsAt: w.resetsAt === undefined ? NOW + 3_600_000 : w.resetsAt,
        estimatedOnly: w.estimatedOnly ?? false,
      })),
    },
    freshness: {
      state: freshnessState,
      dataAgeMs: sourceUpdatedAt === null ? null : NOW - sourceUpdatedAt,
      allowAutoResume: freshnessState === 'fresh',
      triggerStaleSafetyStop: freshnessState === 'stale',
      reason: freshnessState === 'fresh' ? 'within_fresh_threshold' : `mock_${freshnessState}`,
    },
  };
}

function makeTarget(overrides?: Partial<SwitchTargetProfile>): SwitchTargetProfile {
  return {
    harness: 'codex',
    provider: 'codex',
    accountFingerprint: 'acct_codex_1',
    model: 'gpt-6.2-sol',
    effort: 'medium',
    minAvailableHeadroomPercent: 20,
    allowPayAsYouGo: false,
    ...overrides,
  };
}

function makeRule(overrides?: Partial<CoordinatorSwitchRule>): CoordinatorSwitchRule {
  return {
    id: 'rule-agy-80-to-codex',
    name: 'Antigravity 80% -> Codex Sol Medium',
    enabled: true,
    scope: 'global',
    projectKey: null,
    source: {
      provider: 'antigravity',
      harness: 'antigravity',
      model: null,
      accountFingerprint: null,
    },
    triggerKind: 'usage_threshold',
    quotaKey: null,
    thresholdPercent: 80,
    candidates: [makeTarget()],
    autoReturnToOriginal: true,
    returnMaxUsedPercent: 20,
    cooldownMs: 10 * 60_000,
    maxConsecutiveFailures: 2,
    maxSwitchesPerWindow: 3,
    ...overrides,
  };
}

function makeHistoryEntry(overrides?: Partial<SwitchHistoryEntry>): SwitchHistoryEntry {
  return {
    at: NOW - 60_000,
    projectId: 'proj-alpha',
    fromRunId: 'run_0',
    toRunId: 'run_1',
    triggerKind: 'usage_threshold',
    ruleId: 'rule-agy-80-to-codex',
    fromTarget: {
      harness: 'antigravity',
      provider: 'antigravity',
      model: 'gemini-helium',
      effort: 'high',
      accountFingerprint: 'acct_agy_1',
    },
    toTarget: {
      harness: 'codex',
      provider: 'codex',
      model: 'gpt-6.2-sol',
      effort: 'medium',
      accountFingerprint: 'acct_codex_1',
    },
    outcome: 'committed',
    reason: 'committed:1->2',
    ...overrides,
  };
}

describe('PAYG detection & rule validation', () => {
  it('classifies PAYG vs subscription plans accurately including Claude routed to Z.ai GLM', () => {
    // PAYG API providers
    assert.equal(isPayAsYouGoTarget({ provider: 'anthropic', harness: 'claude' }, false), true);
    assert.equal(isPayAsYouGoTarget({ provider: 'anthropic', harness: 'codex' }, true), true);
    assert.equal(isPayAsYouGoTarget({ provider: 'openai', harness: 'openai' }, false), true);
    assert.equal(isPayAsYouGoTarget({ provider: 'google-api', harness: 'antigravity' }, false), true);
    assert.equal(isPayAsYouGoTarget({ provider: 'gemini-api', harness: 'antigravity' }, false), true);
    assert.equal(isPayAsYouGoTarget({ provider: 'custom-api', harness: 'custom' }, false), true);

    // Claude routed to Z.ai GLM is NOT PAYG
    assert.equal(isPayAsYouGoTarget({ provider: 'anthropic', harness: 'claude' }, true), false);

    // Flat-rate / subscription plans
    for (const plan of [
      'antigravity',
      'codex',
      'zai-glm',
      'opencode-go',
      'kimi',
      'minimax',
      'cursor',
      'grok',
      'muse',
    ]) {
      assert.equal(
        isPayAsYouGoTarget({ provider: plan, harness: plan }, false),
        false,
        `expected subscription plan ${plan} not to be PAYG`,
      );
    }
  });

  it('validates switch rules strictly and rejects malformed fields', () => {
    const valid = validateCoordinatorSwitchRule(makeRule());
    assert.ok(valid !== null);
    assert.equal(valid.id, 'rule-agy-80-to-codex');
    assert.equal(valid.candidates[0]?.model, 'gpt-6.2-sol');

    const badCases: unknown[] = [
      null,
      { ...makeRule(), id: '' },
      { ...makeRule(), scope: 'project', projectKey: null },
      { ...makeRule(), scope: 'global', projectKey: 'proj-alpha' },
      { ...makeRule(), triggerKind: 'unknown_trigger' },
      { ...makeRule(), triggerKind: 'usage_threshold', thresholdPercent: null },
      { ...makeRule(), thresholdPercent: 0 },
      { ...makeRule(), thresholdPercent: 101 },
      { ...makeRule(), thresholdPercent: Number.NaN },
      { ...makeRule(), candidates: [] },
      { ...makeRule(), candidates: [makeTarget({ minAvailableHeadroomPercent: -1 })] },
      { ...makeRule(), candidates: [makeTarget({ minAvailableHeadroomPercent: 120 })] },
      { ...makeRule(), candidates: [makeTarget({ model: '   ' })] },
      { ...makeRule(), returnMaxUsedPercent: Number.POSITIVE_INFINITY },
      { ...makeRule(), cooldownMs: -1 },
      { ...makeRule(), maxConsecutiveFailures: 0 },
      { ...makeRule(), maxSwitchesPerWindow: 1.5 },
    ];
    for (const bad of badCases) {
      assert.equal(validateCoordinatorSwitchRule(bad), null, `expected rejection for ${String(bad)}`);
    }

    // quota_exhausted allows thresholdPercent: null
    const exhaustedValid = validateCoordinatorSwitchRule(
      makeRule({ triggerKind: 'quota_exhausted', thresholdPercent: null }),
    );
    assert.ok(exhaustedValid !== null);
    assert.equal(exhaustedValid.thresholdPercent, null);
  });

  it('validates effort-capable vs unsupported_fixed models from dynamic model descriptors', () => {
    const models = makeModels();

    // Supported model requires valid effort
    assert.equal(validateSwitchTargetProfile(makeTarget({ effort: 'medium' }), models, false).ok, true);
    assert.equal(
      validateSwitchTargetProfile(makeTarget({ effort: null }), models, false).reason,
      'missing_effort_or_unverified',
    );
    assert.equal(
      validateSwitchTargetProfile(makeTarget({ effort: 'ultra' }), models, false).reason,
      'unsupported_effort_value',
    );

    // Unknown model still requires explicit effort (fail-closed)
    assert.equal(
      validateSwitchTargetProfile(makeTarget({ model: 'brand-new-model', effort: null }), models, false)
        .reason,
      'missing_effort_or_unverified',
    );
    assert.equal(
      validateSwitchTargetProfile(makeTarget({ model: 'brand-new-model', effort: 'high' }), models, false)
        .ok,
      true,
    );

    // unsupported_fixed model accepts null effort and rejects non-null effort
    const fixedOk = validateSwitchTargetProfile(
      makeTarget({ model: 'codex-fixed', effort: null }),
      models,
      false,
    );
    assert.equal(fixedOk.ok, true);
    assert.equal(fixedOk.effortSupport, 'unsupported_fixed');

    const fixedBad = validateSwitchTargetProfile(
      makeTarget({ model: 'codex-fixed', effort: 'low' }),
      models,
      false,
    );
    assert.equal(fixedBad.ok, false);
    assert.equal(fixedBad.reason, 'effort_unsupported_by_model');
  });
});

describe('isTargetEligibleForSwitch fail-closed checks', () => {
  const models = makeModels();
  const current = {
    harness: 'antigravity',
    provider: 'antigravity',
    accountFingerprint: 'acct_agy_1',
    model: 'gemini-helium',
    effort: 'high',
  };

  it('rejects insufficient headroom across ANY observed window, stale/unknown/null usage, policy stop, PAYG, and account mismatch', () => {
    // 1. Multi-window headroom check: 5h has 70% headroom, weekly has only 15% headroom < 20%
    const lowHeadroom = isTargetEligibleForSwitch({
      current,
      candidate: makeTarget({ minAvailableHeadroomPercent: 20 }),
      usageWithFreshness: [
        makeUsage('codex', 'acct_codex_1', [
          { quotaKey: 'codex:5h', usedPercent: 30 },
          { quotaKey: 'codex:weekly', usedPercent: 85 },
        ]),
      ],
      providerPolicies: { codex: { shouldStop: false } },
      availableModelsByHarness: models,
      claudeRoutedToZai: false,
    });
    assert.equal(lowHeadroom.eligible, false);
    assert.equal(lowHeadroom.reason, 'insufficient_headroom');
    assert.equal(lowHeadroom.remainingHeadroomPercent, 15);

    // 2. Stale usage
    const stale = isTargetEligibleForSwitch({
      current,
      candidate: makeTarget(),
      usageWithFreshness: [
        makeUsage('codex', 'acct_codex_1', [{ usedPercent: 10 }], { freshness: 'stale' }),
      ],
      providerPolicies: { codex: { shouldStop: false } },
      availableModelsByHarness: models,
      claudeRoutedToZai: false,
    });
    assert.equal(stale.eligible, false);
    assert.equal(stale.reason, 'target_usage_not_fresh');

    // 3. Unknown / null window
    const nullWindow = isTargetEligibleForSwitch({
      current,
      candidate: makeTarget(),
      usageWithFreshness: [
        makeUsage('codex', 'acct_codex_1', [
          { quotaKey: 'codex:5h', usedPercent: 10 },
          { quotaKey: 'codex:weekly', usedPercent: null },
        ]),
      ],
      providerPolicies: { codex: { shouldStop: false } },
      availableModelsByHarness: models,
      claudeRoutedToZai: false,
    });
    assert.equal(nullWindow.eligible, false);
    assert.equal(nullWindow.reason, 'target_usage_window_unknown');

    // 4. Policy stopped (schedule stop / quota latch)
    const stopped = isTargetEligibleForSwitch({
      current,
      candidate: makeTarget(),
      usageWithFreshness: [makeUsage('codex', 'acct_codex_1', [{ usedPercent: 5 }])],
      providerPolicies: { codex: { shouldStop: true, reason: 'schedule_stop' } },
      availableModelsByHarness: models,
      claudeRoutedToZai: false,
    });
    assert.equal(stopped.eligible, false);
    assert.equal(stopped.reason, 'target_policy_stopped:schedule_stop');

    // 5. Unapproved PAYG (anthropic when not routed to zai-glm)
    const payg = isTargetEligibleForSwitch({
      current,
      candidate: makeTarget({
        harness: 'claude',
        provider: 'anthropic',
        accountFingerprint: 'acct_ant_1',
        model: 'claude-sonnet-4',
        effort: 'high',
        allowPayAsYouGo: false,
      }),
      usageWithFreshness: [makeUsage('anthropic', 'acct_ant_1', [{ usedPercent: 5 }])],
      providerPolicies: { anthropic: { shouldStop: false } },
      availableModelsByHarness: models,
      claudeRoutedToZai: false,
    });
    assert.equal(payg.eligible, false);
    assert.equal(payg.reason, 'pay_as_you_go_blocked');

    // 6. Account fingerprint mismatch
    const acctMismatch = isTargetEligibleForSwitch({
      current,
      candidate: makeTarget({ accountFingerprint: 'acct_codex_2' }),
      usageWithFreshness: [makeUsage('codex', 'acct_codex_1', [{ usedPercent: 5 }])],
      providerPolicies: { codex: { shouldStop: false } },
      availableModelsByHarness: models,
      claudeRoutedToZai: false,
    });
    assert.equal(acctMismatch.eligible, false);
    assert.equal(acctMismatch.reason, 'account_fingerprint_mismatch');

    // 7. Identical to current target
    const same = isTargetEligibleForSwitch({
      current,
      candidate: makeTarget({
        harness: 'antigravity',
        provider: 'antigravity',
        accountFingerprint: 'acct_agy_1',
        model: 'gemini-helium',
        effort: 'high',
      }),
      usageWithFreshness: [makeUsage('antigravity', 'acct_agy_1', [{ usedPercent: 10 }])],
      providerPolicies: { antigravity: { shouldStop: false } },
      availableModelsByHarness: models,
      claudeRoutedToZai: false,
    });
    assert.equal(same.eligible, false);
    assert.equal(same.reason, 'same_as_current_target');
  });
});

describe('evaluateCoordinatorSwitchDecision', () => {
  const models = makeModels();

  it('matches Antigravity 80% -> Codex gpt-6.2-sol Medium and respects safe boundary & project rule precedence', () => {
    const binding = makeBinding();
    const globalRule = makeRule({
      id: 'global-agy-80',
      candidates: [
        makeTarget({
          harness: 'claude',
          provider: 'anthropic',
          accountFingerprint: 'acct_ant_1',
          model: 'claude-sonnet-4',
          effort: 'high',
          allowPayAsYouGo: false,
        }),
        makeTarget({
          harness: 'codex',
          provider: 'codex',
          accountFingerprint: 'acct_codex_1',
          model: 'gpt-6.2-sol',
          effort: 'medium',
        }),
      ],
    });

    const usage = [
      makeUsage('antigravity', 'acct_agy_1', [{ quotaKey: 'antigravity:5h', usedPercent: 82 }]),
      makeUsage('anthropic', 'acct_ant_1', [{ quotaKey: 'anthropic:5h', usedPercent: 10 }]),
      makeUsage('codex', 'acct_codex_1', [{ quotaKey: 'codex:5h', usedPercent: 25 }]),
    ];

    // Held when safeBoundaryReached is false
    const waiting = evaluateCoordinatorSwitchDecision({
      binding,
      rules: [globalRule],
      origin: null,
      history: [],
      usageWithFreshness: usage,
      providerPolicies: { antigravity: { shouldStop: false }, codex: { shouldStop: false } },
      availableModelsByHarness: models,
      claudeRoutedToZai: false,
      safeBoundaryReached: false,
      now: NOW,
    });
    assert.equal(waiting.action, 'hold');
    assert.equal(waiting.reason, 'awaiting_safe_boundary');

    // Switches to Codex gpt-6.2-sol Medium after skipping unapproved PAYG Anthropic
    const decision = evaluateCoordinatorSwitchDecision({
      binding,
      rules: [globalRule],
      origin: null,
      history: [],
      usageWithFreshness: usage,
      providerPolicies: { antigravity: { shouldStop: false }, codex: { shouldStop: false } },
      availableModelsByHarness: models,
      claudeRoutedToZai: false,
      safeBoundaryReached: true,
      now: NOW,
    });
    assert.equal(decision.action, 'switch');
    assert.equal(decision.ruleId, 'global-agy-80');
    assert.equal(decision.triggerKind, 'usage_threshold');
    assert.equal(decision.selectedTarget?.harness, 'codex');
    assert.equal(decision.selectedTarget?.model, 'gpt-6.2-sol');
    assert.equal(decision.selectedTarget?.effort, 'medium');
    assert.equal(decision.skippedCandidates.length, 1);
    assert.equal(decision.skippedCandidates[0]?.reason, 'pay_as_you_go_blocked');

    // Project rule overrides global rule priority
    const projectRule = makeRule({
      id: 'proj-alpha-override',
      scope: 'project',
      projectKey: 'proj-alpha',
      candidates: [
        makeTarget({
          harness: 'claude',
          provider: 'zai-glm',
          accountFingerprint: 'acct_zai_1',
          model: 'glm-5.4',
          effort: 'high',
        }),
      ],
    });
    const projDecision = evaluateCoordinatorSwitchDecision({
      binding,
      rules: [globalRule, projectRule],
      origin: null,
      history: [],
      usageWithFreshness: [
        ...usage,
        makeUsage('zai-glm', 'acct_zai_1', [{ quotaKey: 'zai-glm:5h', usedPercent: 10 }]),
      ],
      providerPolicies: { antigravity: { shouldStop: false }, 'zai-glm': { shouldStop: false } },
      availableModelsByHarness: models,
      claudeRoutedToZai: true,
      safeBoundaryReached: true,
      now: NOW,
    });
    assert.equal(projDecision.action, 'switch');
    assert.equal(projDecision.ruleId, 'proj-alpha-override');
    assert.equal(projDecision.selectedTarget?.provider, 'zai-glm');
  });

  it('never triggers usage_threshold on stale source usage, while allowing quota_exhausted without safe boundary', () => {
    const binding = makeBinding();
    const thresholdRule = makeRule({ id: 'r-thresh', triggerKind: 'usage_threshold', thresholdPercent: 80 });
    const exhaustedRule = makeRule({ id: 'r-exhaust', triggerKind: 'quota_exhausted', thresholdPercent: null });

    const staleDecision = evaluateCoordinatorSwitchDecision({
      binding,
      rules: [thresholdRule],
      origin: null,
      history: [],
      usageWithFreshness: [
        makeUsage('antigravity', 'acct_agy_1', [{ usedPercent: 95 }], { freshness: 'stale' }),
        makeUsage('codex', 'acct_codex_1', [{ usedPercent: 10 }]),
      ],
      providerPolicies: { antigravity: { shouldStop: false }, codex: { shouldStop: false } },
      availableModelsByHarness: models,
      claudeRoutedToZai: false,
      safeBoundaryReached: true,
      now: NOW,
    });
    assert.equal(staleDecision.action, 'noop');

    // quota_exhausted takes priority over usage_threshold and does not wait for safeBoundaryReached
    const urgent = evaluateCoordinatorSwitchDecision({
      binding,
      rules: [thresholdRule, exhaustedRule],
      origin: null,
      history: [],
      usageWithFreshness: [
        makeUsage('antigravity', 'acct_agy_1', [{ usedPercent: 100 }]),
        makeUsage('codex', 'acct_codex_1', [{ usedPercent: 15 }]),
      ],
      providerPolicies: {
        antigravity: { shouldStop: true, reason: 'quota_latch' },
        codex: { shouldStop: false },
      },
      availableModelsByHarness: models,
      claudeRoutedToZai: false,
      rateLimitedProvider: true,
      safeBoundaryReached: false,
      now: NOW,
    });
    assert.equal(urgent.action, 'switch');
    assert.equal(urgent.ruleId, 'r-exhaust');
    assert.equal(urgent.triggerKind, 'quota_exhausted');
  });

  it('auto-returns to original on verified quota reset (exempt from ping-pong guard)', () => {
    const codexBinding = makeBinding({
      runId: 'run_2',
      harness: 'codex',
      provider: 'codex',
      accountFingerprint: 'acct_codex_1',
      model: 'gpt-6.2-sol',
      effort: 'medium',
      generation: 2,
    });
    const rule = makeRule({
      autoReturnToOriginal: true,
      returnMaxUsedPercent: 20,
      cooldownMs: 10 * 60_000,
    });
    const origin: SwitchOriginRecord = {
      projectId: 'proj-alpha',
      worktreeId: 'repo::/wt/alpha',
      original: {
        harness: 'antigravity',
        provider: 'antigravity',
        accountFingerprint: 'acct_agy_1',
        model: 'gemini-helium',
        effort: 'high',
        effortSupport: 'supported',
      },
      switchedByRuleId: rule.id,
      switchedAt: NOW - 30 * 60_000,
    };
    const recentSwitch = makeHistoryEntry({ at: NOW - 30 * 60_000 });

    // Still above returnMaxUsedPercent -> noop
    const notReady = evaluateCoordinatorSwitchDecision({
      binding: codexBinding,
      rules: [rule],
      origin,
      history: [recentSwitch],
      usageWithFreshness: [
        makeUsage('antigravity', 'acct_agy_1', [{ usedPercent: 25 }]),
        makeUsage('codex', 'acct_codex_1', [{ usedPercent: 40 }]),
      ],
      providerPolicies: { antigravity: { shouldStop: false }, codex: { shouldStop: false } },
      availableModelsByHarness: models,
      claudeRoutedToZai: false,
      safeBoundaryReached: true,
      now: NOW,
    });
    assert.equal(notReady.action, 'noop');

    // Recovered <= 20% and safeBoundaryReached -> return_to_original (even though A is in rolling window!)
    const ret = evaluateCoordinatorSwitchDecision({
      binding: codexBinding,
      rules: [rule],
      origin,
      history: [recentSwitch],
      usageWithFreshness: [
        makeUsage('antigravity', 'acct_agy_1', [{ usedPercent: 5 }]),
        makeUsage('codex', 'acct_codex_1', [{ usedPercent: 40 }]),
      ],
      providerPolicies: { antigravity: { shouldStop: false }, codex: { shouldStop: false } },
      availableModelsByHarness: models,
      claudeRoutedToZai: false,
      safeBoundaryReached: true,
      now: NOW,
    });
    assert.equal(ret.action, 'return_to_original');
    assert.equal(ret.triggerKind, 'quota_reset_return');
    assert.equal(ret.selectedTarget?.provider, 'antigravity');
    assert.equal(ret.selectedTarget?.model, 'gemini-helium');
    assert.equal(ret.selectedTarget?.effort, 'high');
  });

  it('enforces cooldown, rolling window cap, ping-pong prevention, and consecutive failure circuit breaker', () => {
    const binding = makeBinding();
    const usage = [
      makeUsage('antigravity', 'acct_agy_1', [{ usedPercent: 85 }]),
      makeUsage('codex', 'acct_codex_1', [{ usedPercent: 10 }]),
    ];
    const policies = { antigravity: { shouldStop: false }, codex: { shouldStop: false } };
    const rule = makeRule({
      cooldownMs: 10 * 60_000,
      maxSwitchesPerWindow: 2,
      maxConsecutiveFailures: 2,
    });

    // 1. Cooldown active
    const cooldown = evaluateCoordinatorSwitchDecision({
      binding,
      rules: [rule],
      origin: null,
      history: [makeHistoryEntry({ at: NOW - 5 * 60_000 })],
      usageWithFreshness: usage,
      providerPolicies: policies,
      availableModelsByHarness: models,
      claudeRoutedToZai: false,
      safeBoundaryReached: true,
      now: NOW,
    });
    assert.equal(cooldown.action, 'hold');
    assert.equal(cooldown.reason, 'switch_cooldown_active');

    // 2. Rolling window cap reached (2 committed within 2h, even after cooldown expired)
    const capped = evaluateCoordinatorSwitchDecision({
      binding,
      rules: [rule],
      origin: null,
      history: [
        makeHistoryEntry({ at: NOW - 20 * 60_000 }),
        makeHistoryEntry({ at: NOW - 60 * 60_000 }),
      ],
      usageWithFreshness: usage,
      providerPolicies: policies,
      availableModelsByHarness: models,
      claudeRoutedToZai: false,
      safeBoundaryReached: true,
      now: NOW,
    });
    assert.equal(capped.action, 'hold');
    assert.equal(capped.reason, 'switch_window_cap_reached');

    // 3. Ping-pong cycle guard: currently on Codex, attempting to switch back to Antigravity via usage_threshold
    const codexToAgyRule = makeRule({
      id: 'codex-to-agy',
      source: { provider: 'codex', harness: 'codex', model: null, accountFingerprint: null },
      candidates: [
        makeTarget({
          harness: 'antigravity',
          provider: 'antigravity',
          accountFingerprint: 'acct_agy_1',
          model: 'gemini-helium',
          effort: 'high',
        }),
      ],
      maxSwitchesPerWindow: 5,
    });
    const pingPong = evaluateCoordinatorSwitchDecision({
      binding: makeBinding({
        runId: 'run_2',
        harness: 'codex',
        provider: 'codex',
        accountFingerprint: 'acct_codex_1',
        model: 'gpt-6.2-sol',
        effort: 'medium',
      }),
      rules: [codexToAgyRule],
      origin: null,
      history: [makeHistoryEntry({ at: NOW - 30 * 60_000 })],
      usageWithFreshness: [
        makeUsage('codex', 'acct_codex_1', [{ usedPercent: 85 }]),
        makeUsage('antigravity', 'acct_agy_1', [{ usedPercent: 10 }]),
      ],
      providerPolicies: policies,
      availableModelsByHarness: models,
      claudeRoutedToZai: false,
      safeBoundaryReached: true,
      now: NOW,
    });
    assert.equal(pingPong.action, 'hold');
    assert.equal(pingPong.reason, 'ping_pong_cycle_blocked');

    // 4. Consecutive failure breaker (ignores interleaved 'held' safety holds)
    const tripped = evaluateCoordinatorSwitchDecision({
      binding,
      rules: [rule],
      origin: null,
      history: [
        makeHistoryEntry({ at: NOW - 20 * 60_000, outcome: 'failed', reason: 'launch_err' }),
        makeHistoryEntry({ at: NOW - 25 * 60_000, outcome: 'held', reason: 'awaiting_safe_boundary' }),
        makeHistoryEntry({ at: NOW - 30 * 60_000, outcome: 'rolled_back', reason: 'plv_fail' }),
      ],
      usageWithFreshness: usage,
      providerPolicies: policies,
      availableModelsByHarness: models,
      claudeRoutedToZai: false,
      safeBoundaryReached: true,
      now: NOW,
    });
    assert.equal(tripped.action, 'hold');
    assert.equal(tripped.reason, 'switch_consecutive_failures_breaker');
  });

  it('[P1-3] treats any claude harness as PAYG when not routed to Z.ai, rejects zai-glm label, and never fabricates allowPayAsYouGo on quota_reset_return', () => {
    const models = makeModels();
    assert.equal(isPayAsYouGoTarget({ harness: 'claude', provider: 'zai-glm' }, false), true);
    assert.equal(isPayAsYouGoTarget({ harness: 'claude', provider: 'custom-label' }, false), true);
    assert.equal(isPayAsYouGoTarget({ harness: 'claude', provider: 'zai-glm' }, true), false);

    // Even with allowPayAsYouGo: true, claude labeled zai-glm while unrouted MUST be rejected.
    const mislabeled = validateSwitchTargetProfile(
      makeTarget({
        harness: 'claude',
        provider: 'zai-glm',
        model: 'claude-sonnet-4-6',
        effort: 'medium',
        allowPayAsYouGo: true,
      }),
      models,
      false,
    );
    assert.equal(mislabeled.ok, false);
    assert.equal(mislabeled.reason, 'claude_not_routed_to_zai');

    // quota_reset_return to a PAYG origin must hold with pay_as_you_go_blocked (never fabricate allowPayAsYouGo: true).
    const returnRule = makeRule({
      id: 'rule-return-payg',
      autoReturnToOriginal: true,
      returnMaxUsedPercent: 30,
      source: { provider: 'anthropic', harness: 'claude', model: null, accountFingerprint: null },
      candidates: [makeTarget({ harness: 'codex', provider: 'codex', model: 'gpt-6.2-sol', effort: 'medium' })],
    });
    const paygOrigin: SwitchOriginRecord = {
      projectId: 'proj-payg',
      worktreeId: 'wt-payg',
      original: {
        harness: 'claude',
        provider: 'anthropic',
        accountFingerprint: 'acct_ant_1',
        model: 'claude-sonnet-4-6',
        effort: 'medium',
        effortSupport: 'supported',
      },
      switchedByRuleId: 'rule-return-payg',
      switchedAt: NOW - 60 * 60_000,
    };
    const paygReturn = evaluateCoordinatorSwitchDecision({
      binding: makeBinding({
        projectId: 'proj-payg',
        worktreeId: 'wt-payg',
        harness: 'codex',
        provider: 'codex',
        accountFingerprint: 'acct_codex_1',
        model: 'gpt-6.2-sol',
        effort: 'medium',
      }),
      rules: [returnRule],
      origin: paygOrigin,
      history: [],
      usageWithFreshness: [
        makeUsage('codex', 'acct_codex_1', [{ usedPercent: 20 }]),
        makeUsage('anthropic', 'acct_ant_1', [{ usedPercent: 10 }]),
      ],
      providerPolicies: { codex: { shouldStop: false }, anthropic: { shouldStop: false } },
      availableModelsByHarness: models,
      claudeRoutedToZai: false,
      safeBoundaryReached: true,
      now: NOW,
    });
    assert.equal(paygReturn.action, 'hold');
    assert.equal(paygReturn.reason, 'pay_as_you_go_blocked');

    // Subscription return explicitly carries allowPayAsYouGo: false.
    const subOrigin: SwitchOriginRecord = {
      projectId: 'proj-sub',
      worktreeId: 'wt-sub',
      original: {
        harness: 'antigravity',
        provider: 'antigravity',
        accountFingerprint: 'acct_agy_1',
        model: 'gemini-helium',
        effort: 'high',
        effortSupport: 'supported',
      },
      switchedByRuleId: 'rule-return-sub',
      switchedAt: NOW - 60 * 60_000,
    };
    const subReturn = evaluateCoordinatorSwitchDecision({
      binding: makeBinding({
        projectId: 'proj-sub',
        worktreeId: 'wt-sub',
        harness: 'codex',
        provider: 'codex',
        accountFingerprint: 'acct_codex_1',
        model: 'gpt-6.2-sol',
        effort: 'medium',
      }),
      rules: [makeRule({ id: 'rule-return-sub', autoReturnToOriginal: true, returnMaxUsedPercent: 30 })],
      origin: subOrigin,
      history: [],
      usageWithFreshness: [
        makeUsage('codex', 'acct_codex_1', [{ usedPercent: 20 }]),
        makeUsage('antigravity', 'acct_agy_1', [{ usedPercent: 10 }]),
      ],
      providerPolicies: { codex: { shouldStop: false }, antigravity: { shouldStop: false } },
      availableModelsByHarness: models,
      claudeRoutedToZai: false,
      safeBoundaryReached: true,
      now: NOW,
    });
    assert.equal(subReturn.action, 'return_to_original');
    assert.equal(subReturn.selectedTarget?.allowPayAsYouGo, false);
  });

  it('[P2-1] counts held outcomes toward maxConsecutiveFailures', () => {
    const models = makeModels();
    const rule = makeRule({ maxConsecutiveFailures: 2 });
    const decision = evaluateCoordinatorSwitchDecision({
      binding: makeBinding(),
      rules: [rule],
      origin: null,
      history: [
        makeHistoryEntry({ at: NOW - 10 * 60_000, outcome: 'held', reason: 'rollback_unsafe' }),
        makeHistoryEntry({ at: NOW - 20 * 60_000, outcome: 'held', reason: 'new_session_not_inactive' }),
      ],
      usageWithFreshness: [
        makeUsage('antigravity', 'acct_agy_1', [{ usedPercent: 90 }]),
        makeUsage('codex', 'acct_codex_1', [{ usedPercent: 10 }]),
      ],
      providerPolicies: { antigravity: { shouldStop: false }, codex: { shouldStop: false } },
      availableModelsByHarness: models,
      claudeRoutedToZai: false,
      safeBoundaryReached: true,
      now: NOW,
    });
    assert.equal(decision.action, 'hold');
    assert.equal(decision.reason, 'switch_consecutive_failures_breaker');
  });

  it('[P2-2] wildcard account selection returns exact eligible snapshot accountFingerprint and skips fresher low-headroom account', () => {
    const models = makeModels();
    const lowFresh = makeUsage('codex', 'acct_low', [{ usedPercent: 95 }], { sourceUpdatedAt: NOW });
    const okOlder = makeUsage('codex', 'acct_ok', [{ usedPercent: 20 }], { sourceUpdatedAt: NOW - 30_000 });
    const eligibility = isTargetEligibleForSwitch({
      current: {
        harness: 'antigravity',
        provider: 'antigravity',
        accountFingerprint: 'acct_agy_1',
        model: 'gemini-helium',
        effort: 'high',
      },
      candidate: makeTarget({ accountFingerprint: null, minAvailableHeadroomPercent: 30 }),
      usageWithFreshness: [lowFresh, okOlder],
      providerPolicies: { codex: { shouldStop: false } },
      availableModelsByHarness: models,
      claudeRoutedToZai: false,
    });
    assert.equal(eligibility.eligible, true);
    assert.equal(eligibility.resolvedAccountFingerprint, 'acct_ok');
    assert.equal(eligibility.remainingHeadroomPercent, 80);

    const decision = evaluateCoordinatorSwitchDecision({
      binding: makeBinding(),
      rules: [
        makeRule({
          candidates: [makeTarget({ accountFingerprint: null, minAvailableHeadroomPercent: 30 })],
        }),
      ],
      origin: null,
      history: [],
      usageWithFreshness: [
        makeUsage('antigravity', 'acct_agy_1', [{ usedPercent: 85 }]),
        lowFresh,
        okOlder,
      ],
      providerPolicies: { antigravity: { shouldStop: false }, codex: { shouldStop: false } },
      availableModelsByHarness: models,
      claudeRoutedToZai: false,
      safeBoundaryReached: true,
      now: NOW,
    });
    assert.equal(decision.action, 'switch');
    assert.equal(decision.selectedTarget?.accountFingerprint, 'acct_ok');
  });

  it('[P2-3] validateCoordinatorSwitchRule enforces string length and candidate count caps', () => {
    const base = makeRule();
    assert.ok(validateCoordinatorSwitchRule(base));
    assert.equal(validateCoordinatorSwitchRule({ ...base, id: 'x'.repeat(MAX_SWITCH_RULE_ID_LENGTH + 1) }), null);
    assert.equal(validateCoordinatorSwitchRule({ ...base, name: 'x'.repeat(MAX_SWITCH_RULE_NAME_LENGTH + 1) }), null);
    assert.equal(
      validateCoordinatorSwitchRule({
        ...base,
        scope: 'project',
        projectKey: 'p'.repeat(MAX_SWITCH_RULE_PROJECT_KEY_LENGTH + 1),
      }),
      null,
    );
    assert.equal(validateCoordinatorSwitchRule({ ...base, quotaKey: 'q'.repeat(MAX_SWITCH_RULE_QUOTA_KEY_LENGTH + 1) }), null);
    assert.equal(
      validateCoordinatorSwitchRule({
        ...base,
        source: { ...base.source, model: 'm'.repeat(MAX_SWITCH_RULE_FIELD_LENGTH + 1) },
      }),
      null,
    );
    assert.equal(
      validateCoordinatorSwitchRule({
        ...base,
        candidates: [{ ...base.candidates[0]!, model: 'm'.repeat(MAX_SWITCH_RULE_FIELD_LENGTH + 1) }],
      }),
      null,
    );
    assert.equal(
      validateCoordinatorSwitchRule({
        ...base,
        candidates: Array.from({ length: MAX_SWITCH_RULE_CANDIDATES + 1 }, () => base.candidates[0]!),
      }),
      null,
    );
  });
});
