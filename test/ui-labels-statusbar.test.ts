import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { UsageSnapshot } from '../src/core/types.ts';
import {
  buildDynamicQuotaGroups,
  formatProviderName,
  formatRotationBlockReasonLabel,
  formatRotationPhaseLabel,
  formatStopReasonLabel,
  formatVerificationTier,
  formatWindowName,
  formatWorkerStateLabel,
} from '../src/ui/labels.ts';
import { buildStatusBarPayload } from '../src/ui/status-bar.ts';

describe('Dynamic Human-Readable UI Labels & Quota Groups', () => {
  it('dynamically generates quota controls for all discovered windows (Codex, Z.ai GLM, Antigravity, future providers)', () => {
    const snapshots: UsageSnapshot[] = [
      {
        provider: 'codex',
        source: 'orca-cli',
        status: 'ok',
        readAt: 1000,
        sourceUpdatedAt: 1000,
        serverTimestampAvailable: true,
        accountFingerprint: 'default',
        windows: [
          { quotaKey: 'codex:default:session', windowKind: 'session', windowMinutes: 300, usedPercent: 49, resetsAt: null, estimatedOnly: false },
          { quotaKey: 'codex:default:weekly', windowKind: 'weekly', windowMinutes: 10080, usedPercent: 22, resetsAt: null, estimatedOnly: false },
        ],
      },
      {
        provider: 'zai-glm',
        source: 'orca-cli',
        status: 'ok',
        readAt: 1000,
        sourceUpdatedAt: 1000,
        serverTimestampAvailable: true,
        accountFingerprint: 'default',
        windows: [
          { quotaKey: 'zai-glm:default:session', windowKind: 'session', windowMinutes: 300, usedPercent: 28, resetsAt: null, estimatedOnly: false },
          { quotaKey: 'zai-glm:default:monthly', windowKind: 'monthly', windowMinutes: 43200, usedPercent: 6, resetsAt: null, estimatedOnly: false },
        ],
      },
      {
        provider: 'antigravity',
        source: 'agy-usage-cli',
        status: 'ok',
        readAt: 1000,
        sourceUpdatedAt: 1000,
        serverTimestampAvailable: false,
        accountFingerprint: 'default',
        windows: [
          { quotaKey: 'antigravity:default:gemini-5h', windowKind: 'session', windowMinutes: 300, usedPercent: 41, resetsAt: null, estimatedOnly: false },
          { quotaKey: 'antigravity:default:gemini-weekly', windowKind: 'weekly', windowMinutes: 10080, usedPercent: 11, resetsAt: null, estimatedOnly: false },
          { quotaKey: 'antigravity:default:3p-5h', windowKind: 'session', windowMinutes: 300, usedPercent: 0, resetsAt: null, estimatedOnly: false },
          { quotaKey: 'antigravity:default:3p-weekly', windowKind: 'weekly', windowMinutes: 10080, usedPercent: 15, resetsAt: null, estimatedOnly: false },
        ],
      },
      {
        provider: 'future-ai',
        source: 'custom',
        status: 'ok',
        readAt: 1000,
        sourceUpdatedAt: 1000,
        serverTimestampAvailable: true,
        accountFingerprint: 'default',
        windows: [
          { quotaKey: 'future-ai:default:daily', windowKind: 'daily', windowMinutes: 1440, usedPercent: 33, resetsAt: null, estimatedOnly: false },
        ],
      },
    ];

    const groupsJa = buildDynamicQuotaGroups(snapshots, [], 'ja');
    assert.equal(groupsJa.length, 4);
    assert.equal(groupsJa[0]?.providerLabel, 'Codex (OpenAI)');
    assert.equal(groupsJa[0]?.items.length, 2);
    assert.equal(groupsJa[0]?.items[0]?.windowLabel, '5時間枠');
    assert.equal(groupsJa[0]?.items[1]?.windowLabel, '週間枠');
    assert.equal(groupsJa[1]?.items[1]?.windowLabel, '月間枠');
    assert.equal(groupsJa[2]?.items.length, 4);
    assert.equal(groupsJa[2]?.items[2]?.windowLabel, '3P (Claude/GPT) 5時間枠');
    assert.equal(groupsJa[3]?.providerLabel, 'Future Ai');
    assert.equal(groupsJa[3]?.items[0]?.windowLabel, '日間枠');

    assert.equal(formatProviderName('zai-glm', 'en'), 'Z.ai GLM');
    assert.equal(formatWindowName('codex:default:session', 'session', 300, 'en'), '5-Hour Window');
    assert.equal(formatVerificationTier('live-verified', 'ja'), '実機検証済み');
    assert.equal(formatVerificationTier('unsupported', 'en'), 'Unsupported');
  });

  it('renders 3 status bar display modes (icon_only, compact default, detailed) with concise text', () => {
    const base = {
      locale: 'ja' as const,
      dryRun: true,
      legacySkillActive: false,
      hasStaleCache: false,
      activeStopCodes: [],
      usageSummary: 'codex 49% · zai-glm 28%',
    };

    const iconOnly = buildStatusBarPayload({ ...base, displayMode: 'icon_only' });
    assert.equal(iconOnly.text, '');
    assert.equal(iconOnly.icon, 'gauge');

    const compactDry = buildStatusBarPayload({ ...base, displayMode: 'compact' });
    assert.equal(compactDry.text, 'Usage Guard · Dry Run');

    const compactConflict = buildStatusBarPayload({
      ...base,
      displayMode: 'compact',
      legacySkillActive: true,
    });
    assert.equal(compactConflict.text, 'Usage Guard · Conflict');
    assert.equal(compactConflict.icon, 'warning');

    const compactStoppedCount = buildStatusBarPayload({
      ...base,
      displayMode: 'compact',
      dryRun: false,
      activeStopCodes: ['quota:codex:default:session'],
      stoppedWorkerCount: 2,
    });
    assert.equal(compactStoppedCount.text, 'Usage Guard · 2');
    assert.equal(compactStoppedCount.icon, 'pause');

    const detailed = buildStatusBarPayload({ ...base, displayMode: 'detailed' });
    assert.ok(detailed.text.includes('codex 49%'));
  });

  it('humanizes worker states, stop/hold reasons, rotation phases, and block reasons in JA and EN', () => {
    const workingJa = formatWorkerStateLabel(
      { state: 'in_progress (working)', stopConfirmed: false, resumeUncertain: false },
      'ja',
    );
    assert.equal(workingJa.label, '処理中');
    assert.equal(workingJa.tone, 'accent');

    const idleEn = formatWorkerStateLabel(
      { state: 'in_progress (done)', stopConfirmed: false, resumeUncertain: false },
      'en',
    );
    assert.equal(idleEn.label, 'Idle');

    const pausedJa = formatWorkerStateLabel(
      { state: 'in_progress (done)', stopConfirmed: true, resumeUncertain: false },
      'ja',
    );
    assert.equal(pausedJa.label, '一時停止中');
    assert.equal(pausedJa.tone, 'warning');

    const uncertainJa = formatWorkerStateLabel(
      { state: 'in_progress (done)', stopConfirmed: true, resumeUncertain: true },
      'ja',
    );
    assert.equal(uncertainJa.label, '再開未確認');
    assert.equal(uncertainJa.tone, 'danger');

    assert.equal(
      formatStopReasonLabel('quota:zai-glm:default:session', 'ja'),
      '利用枠上限 (Z.ai GLM · 5時間枠)',
    );
    assert.equal(
      formatStopReasonLabel('hold:waiting_reset', 'ja'),
      '利用枠リセット待機中',
    );
    assert.equal(
      formatStopReasonLabel('schedule:weekday-peak', 'en'),
      'Schedule window stop',
    );

    assert.equal(formatRotationPhaseLabel('draining', 'ja'), '進行中タスクの完了待ち');
    assert.equal(formatRotationPhaseLabel('blocked', 'en'), 'Safely held');
    assert.ok(
      formatRotationBlockReasonLabel('bootstrap_preblock_unavailable', 'ja').includes('#83801'),
    );
    assert.ok(
      formatRotationBlockReasonLabel('post_launch_settings_mismatch', 'en').includes('mismatched'),
    );
  });
});
