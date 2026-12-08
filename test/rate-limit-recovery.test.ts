import assert from 'node:assert/strict';
import test from 'node:test';
import {
  INITIAL_RATE_LIMIT_COOLDOWN_MS,
  isTransientRateLimitErrorMessage,
  TransientRateLimitRecoveryTracker,
  type RateLimitCandidateSession,
} from '../src/core/rate-limit-recovery.ts';

function makeSession(overrides: Partial<RateLimitCandidateSession>): RateLimitCandidateSession {
  return {
    orcaSessionId: 'sess-1',
    repo: 'the-last-calc',
    workspace: 'main',
    title: 'Coordinator',
    agent: 'claude',
    provider: 'zai-glm',
    state: 'done',
    lastAssistantMessage:
      'API Error: Request rejected (429) · [1302][Rate limit reached for requests][202612081225541cd4082aad9f4a5d]',
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

test('isTransientRateLimitErrorMessage matches 429/[1302] and rejects [1308] and normal prose', () => {
  assert.equal(
    isTransientRateLimitErrorMessage(
      'API Error: Request rejected (429) · [1302][Rate limit reached for requests][abc]',
    ),
    true,
  );
  assert.equal(
    isTransientRateLimitErrorMessage(
      'API Error: Request rejected (429) · [1308][Usage limit reached for 5 hour]',
    ),
    false,
  );
  assert.equal(
    isTransientRateLimitErrorMessage(
      '**結論**: worker は docs 作りに取りかかっていますが、現在 429 の再試行中です（飽和）。',
    ),
    false,
  );
  assert.equal(isTransientRateLimitErrorMessage(null), false);
});

test('enforces 90s cooldown, staggers 1 session per tick, and skips policy-stopped providers', () => {
  const tracker = new TransientRateLimitRecoveryTracker();
  const t0 = 1_700_000_000_000;
  const s1 = makeSession({ orcaSessionId: 's1', updatedAt: t0 });
  const s2 = makeSession({ orcaSessionId: 's2', updatedAt: t0 + 10_000 });

  // Before 90s cooldown: nothing selected
  const early = tracker.evaluate({
    sessions: [s1, s2],
    isProviderStopped: () => false,
    now: t0 + INITIAL_RATE_LIMIT_COOLDOWN_MS - 1_000,
  });
  assert.equal(early.retryTarget, null);

  // When provider is stopped by 85% quota policy: skipped
  const stopped = tracker.evaluate({
    sessions: [s1, s2],
    isProviderStopped: (p) => p === 'zai-glm',
    now: t0 + INITIAL_RATE_LIMIT_COOLDOWN_MS + 10_000,
  });
  assert.equal(stopped.retryTarget, null);

  // After cooldown: picks oldest session ONLY (s1) to stagger wakeups
  const pick1 = tracker.evaluate({
    sessions: [s2, s1],
    isProviderStopped: () => false,
    now: t0 + INITIAL_RATE_LIMIT_COOLDOWN_MS + 20_000,
  });
  assert.equal(pick1.retryTarget?.session.orcaSessionId, 's1');
  assert.equal(pick1.retryTarget?.attemptNumber, 1);

  // Mark s1 sent -> next tick picks s2, never duplicates s1 for same updatedAt
  tracker.markRetrySent('s1', t0, t0 + INITIAL_RATE_LIMIT_COOLDOWN_MS + 20_000);
  const pick2 = tracker.evaluate({
    sessions: [s1, s2],
    isProviderStopped: () => false,
    now: t0 + INITIAL_RATE_LIMIT_COOLDOWN_MS + 35_000,
  });
  assert.equal(pick2.retryTarget?.session.orcaSessionId, 's2');
});

test('caps at 3 retries per hour with exponential backoff and emits exhausted alert once', () => {
  const tracker = new TransientRateLimitRecoveryTracker();
  let t = 1_700_000_000_000;

  // Attempt 1 (90s)
  const a1 = tracker.evaluate({
    sessions: [makeSession({ updatedAt: t })],
    isProviderStopped: () => false,
    now: t + 90_000,
  });
  assert.equal(a1.retryTarget?.attemptNumber, 1);
  tracker.markRetrySent('sess-1', t, t + 90_000);

  // Attempt 2 requires 180s backoff after new error
  const tErr2 = t + 100_000;
  const tooSoon2 = tracker.evaluate({
    sessions: [makeSession({ updatedAt: tErr2 })],
    isProviderStopped: () => false,
    now: tErr2 + 120_000,
  });
  assert.equal(tooSoon2.retryTarget, null);

  const a2 = tracker.evaluate({
    sessions: [makeSession({ updatedAt: tErr2 })],
    isProviderStopped: () => false,
    now: tErr2 + 180_000,
  });
  assert.equal(a2.retryTarget?.attemptNumber, 2);
  tracker.markRetrySent('sess-1', tErr2, tErr2 + 180_000);

  // Attempt 3 requires 360s backoff
  const tErr3 = tErr2 + 190_000;
  const a3 = tracker.evaluate({
    sessions: [makeSession({ updatedAt: tErr3 })],
    isProviderStopped: () => false,
    now: tErr3 + 360_000,
  });
  assert.equal(a3.retryTarget?.attemptNumber, 3);
  tracker.markRetrySent('sess-1', tErr3, tErr3 + 360_000);

  // 4th error within the hour -> exhausted alert once, no more retries
  const tErr4 = tErr3 + 370_000;
  const a4 = tracker.evaluate({
    sessions: [makeSession({ updatedAt: tErr4 })],
    isProviderStopped: () => false,
    now: tErr4 + 400_000,
  });
  assert.equal(a4.retryTarget, null);
  assert.equal(a4.exhaustedAlerts.length, 1);

  // Subsequent tick does not repeat the alert
  const a5 = tracker.evaluate({
    sessions: [makeSession({ updatedAt: tErr4 })],
    isProviderStopped: () => false,
    now: tErr4 + 415_000,
  });
  assert.equal(a5.exhaustedAlerts.length, 0);
});
