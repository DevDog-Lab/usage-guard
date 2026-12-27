import type { QuotaRule, QuotaWindowReading, UsageSnapshot, VerificationTier } from '../core/types.ts';
import type { SupportedLocale } from '../i18n/index.ts';

const PROVIDER_NAMES: Record<string, { readonly en: string; readonly ja: string }> = {
  codex: { en: 'Codex (OpenAI)', ja: 'Codex (OpenAI)' },
  'zai-glm': { en: 'Z.ai GLM', ja: 'Z.ai GLM' },
  zcode: { en: 'ZCode (Z.ai GLM)', ja: 'ZCode (Z.ai GLM)' },
  antigravity: { en: 'Antigravity', ja: 'Antigravity' },
  anthropic: { en: 'Claude (Anthropic)', ja: 'Claude (Anthropic)' },
  'opencode-go': { en: 'OpenCode Go', ja: 'OpenCode Go' },
  kimi: { en: 'Kimi Code', ja: 'Kimi Code' },
  minimax: { en: 'MiniMax', ja: 'MiniMax' },
  grok: { en: 'Grok', ja: 'Grok' },
  cursor: { en: 'Cursor', ja: 'Cursor' },
  muse: { en: 'Muse Code', ja: 'Muse Code' },
};

export function formatProviderName(providerId: string, locale: SupportedLocale): string {
  const entry = PROVIDER_NAMES[providerId.toLowerCase()];
  if (entry) return entry[locale];
  if (!providerId || providerId === 'unknown') {
    return locale === 'ja' ? '不明' : 'Unknown';
  }
  return providerId
    .split(/[-_]/g)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

export function formatWindowName(
  quotaKey: string,
  windowKind: QuotaWindowReading['windowKind'] | undefined,
  windowMinutes: number | null | undefined,
  locale: SupportedLocale,
): string {
  const safeKey = typeof quotaKey === 'string' ? quotaKey : '';
  const suffix = (safeKey.split(':')[2] ?? safeKey).toLowerCase();

  if (suffix === 'gemini-5h') return locale === 'ja' ? 'Gemini 5時間枠' : 'Gemini 5-Hour';
  if (suffix === 'gemini-weekly') return locale === 'ja' ? 'Gemini 週間枠' : 'Gemini Weekly';
  if (suffix === '3p-5h') return locale === 'ja' ? '3P (Claude/GPT) 5時間枠' : '3P (Claude/GPT) 5-Hour';
  if (suffix === '3p-weekly') return locale === 'ja' ? '3P (Claude/GPT) 週間枠' : '3P (Claude/GPT) Weekly';

  if (windowKind === 'session' || suffix === 'session' || windowMinutes === 300) {
    return locale === 'ja' ? '5時間枠' : '5-Hour Window';
  }
  if (windowKind === 'daily' || suffix === 'daily' || windowMinutes === 1440) {
    return locale === 'ja' ? '日間枠' : 'Daily Window';
  }
  if (windowKind === 'weekly' || suffix === 'weekly' || windowMinutes === 10080) {
    return locale === 'ja' ? '週間枠' : 'Weekly Window';
  }
  if (windowKind === 'monthly' || suffix === 'monthly' || windowMinutes === 43200) {
    return locale === 'ja' ? '月間枠' : 'Monthly Window';
  }
  if (windowMinutes && windowMinutes > 0) {
    const hours = Math.round(windowMinutes / 60);
    return locale === 'ja' ? `${hours}時間枠` : `${hours}h Window`;
  }
  return suffix;
}

export function formatVerificationTier(tier: VerificationTier, locale: SupportedLocale): string {
  switch (tier) {
    case 'live-verified':
      return locale === 'ja' ? '実機検証済み' : 'Live-verified';
    case 'mock-verified':
      return locale === 'ja' ? 'モック検証済み' : 'Mock-verified';
    case 'schema-only':
      return locale === 'ja' ? 'スキーマ検証済み（未検証）' : 'Schema-only (Unverified)';
    case 'unsupported':
      return locale === 'ja' ? '未対応' : 'Unsupported';
  }
}

export interface DynamicQuotaGroup {
  readonly providerId: string;
  readonly providerLabel: string;
  readonly items: readonly {
    readonly rule: QuotaRule;
    readonly windowLabel: string;
    readonly currentPercent: number | null;
    readonly estimatedOnly: boolean;
  }[];
}

/**
 * Dynamically merges all observed usage windows across live snapshots with persisted
 * QuotaRules, grouped by provider. Supports any current or future provider/window
 * without hardcoding a fixed list of 3 windows.
 */
export function buildDynamicQuotaGroups(
  snapshots: readonly UsageSnapshot[],
  savedRules: readonly QuotaRule[],
  locale: SupportedLocale,
): readonly DynamicQuotaGroup[] {
  const ruleByKey = new Map<string, QuotaRule>(savedRules.map((r) => [r.quotaKey, r]));
  const groupMap = new Map<
    string,
    Array<{
      readonly rule: QuotaRule;
      readonly windowLabel: string;
      readonly currentPercent: number | null;
      readonly estimatedOnly: boolean;
    }>
  >();
  const seenKeys = new Set<string>();

  // 1. Add every window observed from active (`status === 'ok'`) snapshots
  for (const snap of snapshots) {
    if (snap.status !== 'ok') continue;
    for (const win of snap.windows) {
      if (seenKeys.has(win.quotaKey)) continue;
      seenKeys.add(win.quotaKey);

      const existing = ruleByKey.get(win.quotaKey);
      const rule: QuotaRule = existing ?? {
        id: `auto:${win.quotaKey}`,
        enabled: false,
        quotaKey: win.quotaKey,
        stopThresholdPercent: 90,
      };
      const list = groupMap.get(snap.provider) ?? [];
      list.push({
        rule,
        windowLabel: formatWindowName(win.quotaKey, win.windowKind, win.windowMinutes, locale),
        currentPercent: win.usedPercent,
        estimatedOnly: win.estimatedOnly,
      });
      groupMap.set(snap.provider, list);
    }
  }

  // 2. Include any saved rule whose window is not currently in an ok snapshot
  for (const rule of savedRules) {
    if (seenKeys.has(rule.quotaKey)) continue;
    seenKeys.add(rule.quotaKey);
    const providerId = rule.quotaKey.split(':')[0] ?? 'unknown';
    const list = groupMap.get(providerId) ?? [];
    list.push({
      rule,
      windowLabel: formatWindowName(rule.quotaKey, undefined, undefined, locale),
      currentPercent: null,
      estimatedOnly: false,
    });
    groupMap.set(providerId, list);
  }

  const sortWeight = (key: string): number => {
    const s = (key.split(':')[2] ?? key).toLowerCase();
    if (s.includes('gemini-5h')) return 1;
    if (s.includes('gemini-weekly')) return 2;
    if (s.includes('3p-5h')) return 3;
    if (s.includes('3p-weekly')) return 4;
    if (s.includes('session') || s.includes('5h')) return 10;
    if (s.includes('daily')) return 20;
    if (s.includes('weekly')) return 30;
    if (s.includes('monthly')) return 40;
    return 50;
  };

  return Array.from(groupMap.entries()).map(([providerId, items]) => ({
    providerId,
    providerLabel: formatProviderName(providerId, locale),
    items: [...items].sort((a, b) => sortWeight(a.rule.quotaKey) - sortWeight(b.rule.quotaKey)),
  }));
}

export function formatWorkerStateLabel(
  params: {
    readonly state: string;
    readonly stopConfirmed: boolean;
    readonly resumeUncertain: boolean;
  },
  locale: SupportedLocale,
): { readonly label: string; readonly tone: 'accent' | 'warning' | 'danger' | 'success' | 'neutral' } {
  if (params.resumeUncertain) {
    return { label: locale === 'ja' ? '再開未確認' : 'Uncertain', tone: 'danger' };
  }
  if (params.stopConfirmed) {
    return { label: locale === 'ja' ? '一時停止中' : 'Paused', tone: 'warning' };
  }
  const s = params.state.toLowerCase();
  if (s.includes('working') || s.includes('running')) {
    return { label: locale === 'ja' ? '処理中' : 'Working', tone: 'accent' };
  }
  if (s.includes('done') || s.includes('idle') || s.includes('waiting')) {
    return { label: locale === 'ja' ? '待機中' : 'Idle', tone: 'neutral' };
  }
  if (s.includes('succeeded') || s.includes('completed')) {
    return { label: locale === 'ja' ? '完了' : 'Done', tone: 'success' };
  }
  if (s.includes('failed') || s.includes('error')) {
    return { label: locale === 'ja' ? '失敗' : 'Failed', tone: 'danger' };
  }
  if (s.includes('stopped') || s.includes('cancelled') || s.includes('canceled')) {
    return { label: locale === 'ja' ? '停止済み' : 'Stopped', tone: 'neutral' };
  }
  return { label: params.state, tone: 'neutral' };
}

export function formatStopReasonLabel(code: string, locale: SupportedLocale): string {
  const trimmed = code.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('quota:')) {
    const parts = trimmed.slice('quota:'.length).split(':');
    const provider = formatProviderName(parts[0] ?? 'unknown', locale);
    const windowName = formatWindowName(trimmed.slice('quota:'.length), undefined, undefined, locale);
    return locale === 'ja'
      ? `利用枠上限 (${provider} · ${windowName})`
      : `Quota limit (${provider} · ${windowName})`;
  }
  if (trimmed.startsWith('schedule:')) {
    return locale === 'ja' ? '時間帯ルールによる停止' : 'Schedule window stop';
  }
  if (trimmed.startsWith('manual_pause:')) {
    return locale === 'ja' ? '手動停止中' : 'Manually paused';
  }
  if (trimmed.startsWith('stale_safety:')) {
    return locale === 'ja' ? 'Usage鮮度不足による安全停止' : 'Fail-safe stop (stale usage cache)';
  }
  const holdKey = trimmed.startsWith('hold:') ? trimmed.slice('hold:'.length) : trimmed;
  switch (holdKey) {
    case 'waiting_reset':
      return locale === 'ja' ? '利用枠リセット待機中' : 'Waiting for quota reset';
    case 'coordinator_woken':
      return locale === 'ja' ? '司令塔へ再開通知済み' : 'Coordinator notified to resume';
    case 'manual_standalone_stop_now':
      return locale === 'ja' ? '手動停止中（自動再開待機）' : 'Manually stopped (standby)';
    case 'manual_pause':
      return locale === 'ja' ? '手動停止中' : 'Manually paused';
    case 'stale_cache':
      return locale === 'ja' ? 'Usage鮮度不足のため再開保留' : 'Resume held (stale cache)';
    case 'schedule_active':
      return locale === 'ja' ? '停止時間帯のため待機中' : 'Waiting for schedule window to end';
    case 'auto_resume_disabled':
      return locale === 'ja' ? '自動再開が OFF のため待機中' : 'Auto-resume disabled';
    case 'legacy_conflict':
      return locale === 'ja' ? '既存 Skill と競合のため保留' : 'Held (legacy skill active)';
    default:
      return trimmed;
  }
}

export function formatRotationPhaseLabel(phase: string, locale: SupportedLocale): string {
  switch (phase) {
    case 'observing':
      return locale === 'ja' ? '観測中' : 'Observing';
    case 'requested':
      return locale === 'ja' ? '交代要求済み' : 'Requested';
    case 'draining':
      return locale === 'ja' ? '進行中タスクの完了待ち' : 'Draining active tasks';
    case 'checkpoint_verified':
      return locale === 'ja' ? '引き継ぎ検証済み' : 'Checkpoint verified';
    case 'candidate_prepared':
      return locale === 'ja' ? '新世代の準備完了' : 'Candidate prepared';
    case 'old_fenced':
      return locale === 'ja' ? '旧司令塔を停止保護済み' : 'Old coordinator fenced';
    case 'new_active':
      return locale === 'ja' ? '新司令塔を起動済み' : 'New coordinator active';
    case 'cleanup_pending':
      return locale === 'ja' ? '後処理待ち' : 'Cleanup pending';
    case 'committed':
      return locale === 'ja' ? '交代完了' : 'Committed';
    case 'blocked':
      return locale === 'ja' ? '安全保留中' : 'Safely held';
    case 'rolled_back':
      return locale === 'ja' ? '元の司令塔へ復元済み' : 'Rolled back';
    default:
      return phase;
  }
}

export function formatRotationBlockReasonLabel(reason: string, locale: SupportedLocale): string {
  switch (reason) {
    case 'bootstrap_preblock_unavailable':
      return locale === 'ja'
        ? 'Orca 本体の事前ツール遮断が未対応のため安全保留（Issue #83801）'
        : 'Safely held pending Orca pre-execution tool blocking (Issue #83801)';
    case 'native_chat_hard_fence_unavailable':
      return locale === 'ja'
        ? '旧 Native Chat の停止確認待ち（二重稼働防止）'
        : 'Awaiting confirmation that the old Native Chat has stopped';
    case 'post_launch_settings_unverified':
      return locale === 'ja'
        ? '新司令塔の設定を実測確認できなかったため安全保留'
        : 'Held: new coordinator settings could not be verified at runtime';
    case 'post_launch_settings_mismatch':
      return locale === 'ja'
        ? '新司令塔の設定が指定と一致しなかったため安全ブロック'
        : 'Blocked: new coordinator runtime settings mismatched expected profile';
    case 'quota_latched':
      return locale === 'ja' ? '利用枠上限による停止中のため保留' : 'Held while quota stop is active';
    case 'schedule_stopped':
      return locale === 'ja' ? '停止時間帯のため保留' : 'Held during scheduled stop window';
    case 'manual_paused':
      return locale === 'ja' ? '手動停止中のため保留' : 'Held while manually paused';
    case 'dry_run_active':
      return locale === 'ja' ? 'Dry-Run モード有効のため保留' : 'Held while Dry-Run mode is active';
    case 'legacy_conflict':
      return locale === 'ja' ? '既存 Skill 競合のため保留' : 'Held due to legacy skill conflict';
    default:
      return reason;
  }
}
