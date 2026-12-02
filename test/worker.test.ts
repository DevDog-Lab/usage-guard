import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseAgyUsageJsonPayload } from '../src/adapters/usage/antigravity.ts';
import { AuditLogger, redactSensitiveText } from '../src/core/audit.ts';
import { EN_MESSAGES } from '../src/i18n/en.ts';
import { resolveLocale } from '../src/i18n/index.ts';
import { JA_MESSAGES } from '../src/i18n/ja.ts';
import { buildStatusBarPayload, MAX_ORCA_TOOLTIP_LENGTH } from '../src/ui/status-bar.ts';

describe('Antigravity agy usage --json parser, i18n, StatusBar & AuditLogger', () => {
  it('parses official agy usage --json and normalizes 1970-01-01T00:00:00Z reset_time to null', () => {
    const readAt = Date.parse('2026-12-02T19:24:30+09:00');
    const payload = {
      status: 'SUCCESS',
      num_turns: 0,
      usage: { total_tokens: 0 },
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                {
                  id: 'gemini-5h',
                  window: '5h',
                  remaining_fraction: 0.8738,
                  reset_time: '2026-12-02T13:44:02Z',
                },
                {
                  id: 'gemini-weekly',
                  window: 'weekly',
                  remaining_fraction: 0.96,
                  reset_time: '2026-12-08T14:59:27Z',
                },
              ],
            },
            {
              name: 'Claude and GPT models',
              buckets: [
                {
                  id: '3p-5h',
                  window: '5h',
                  remaining_fraction: 1,
                  reset_time: '1970-01-01T00:00:00Z',
                },
              ],
            },
          ],
        },
      },
    };

    const snap = parseAgyUsageJsonPayload(payload, readAt);
    assert.equal(snap.status, 'ok');
    assert.equal(snap.source, 'agy-usage-cli');
    assert.equal(snap.serverTimestampAvailable, false);
    assert.equal(snap.sourceUpdatedAt, readAt);
    assert.equal(snap.windows.length, 3);

    const g5h = snap.windows.find((w) => w.quotaKey.endsWith(':gemini-5h'))!;
    assert.equal(g5h.usedPercent, 12.6);
    assert.equal(g5h.resetsAt, Date.parse('2026-12-02T13:44:02Z'));

    // 100% remaining -> 0% used, epoch-zero reset normalized to null
    const thirdParty5h = snap.windows.find((w) => w.quotaKey.endsWith(':3p-5h'))!;
    assert.equal(thirdParty5h.usedPercent, 0);
    assert.equal(thirdParty5h.resetsAt, null);
  });

  it('maintains strict EN/JA i18n key parity and respects <= 250 char Orca tooltip limit', () => {
    assert.deepEqual(Object.keys(EN_MESSAGES).sort(), Object.keys(JA_MESSAGES).sort());
    assert.equal(resolveLocale('auto', 'ja-JP'), 'ja');
    assert.equal(resolveLocale('auto', 'en-US'), 'en');
    assert.equal(resolveLocale('en', 'ja-JP'), 'en');

    const payload = buildStatusBarPayload({
      locale: 'ja',
      dryRun: true,
      legacySkillActive: true,
      hasStaleCache: true,
      activeStopCodes: Array.from({ length: 20 }, (_, i) => `quota:provider_${i}:session_window`),
      usageSummary: 'codex 10% · zai-glm 92%',
    });
    assert.equal(payload.tone, 'warning');
    assert.ok(payload.tooltip.length <= MAX_ORCA_TOOLTIP_LENGTH);
  });

  it('redacts emails, API keys, and tokens in AuditLogger and enforces retention', () => {
    let clock = 1_800_000_000_000;
    const logger = new AuditLogger({ maxEntries: 2, retentionMs: 1000, nowFn: () => clock });

    const entry = logger.record({
      eventKind: 'hook_deny',
      targetRef: 'user@example.com api_key=secret123456',
      reasonCodes: ['Bearer eyJhbGciOiJIUzI1NiJ9.abcdef'],
      outcome: 'blocked sk-abcdefghijklmnop',
      dryRun: true,
    });

    assert.equal(entry.targetRef.includes('user@example.com'), false);
    assert.equal(entry.targetRef.includes('secret123456'), false);
    assert.equal(entry.reasonCodes[0]?.includes('eyJhbGci'), false);
    assert.equal(entry.outcome.includes('sk-abcdef'), false);
    assert.equal(redactSensitiveText('safe-text'), 'safe-text');

    clock += 2000;
    assert.equal(logger.list().length, 0);
  });
});
