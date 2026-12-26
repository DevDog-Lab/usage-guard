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
