/**
 * Pure helpers for:
 * 1. Separating Antigravity Gemini (`gemini-*`) vs 3P (`3p-*`, e.g. Claude Sonnet/Opus) quota pools by model name
 * 2. Building structured coordinator `handoff` messages when Usage Guard stops workers at quota/schedule limits
 */
import type { QuotaRule, SessionIdentity, UsageSnapshot } from './types.ts';

export type AntigravityModelPool = 'gemini' | '3p' | 'unknown';

/**
 * Classifies an Antigravity model string into its billing/quota pool:
 * - `'gemini'`: Gemini / Neon / Hydrogen / Flash / Pro models -> `antigravity:default:gemini-*`
 * - `'3p'`: Third-party models hosted on Antigravity (Claude Sonnet/Opus/Haiku, GPT/o-series) -> `antigravity:default:3p-*`
 * - `'unknown'`: Missing or unrecognized model name (conservatively matches all antigravity rules)
 */
export function classifyAntigravityModelPool(model: string | null | undefined): AntigravityModelPool {
  const m = (model ?? '').trim().toLowerCase();
  if (!m) return 'unknown';
  if (
    m.includes('claude') ||
    m.includes('sonnet') ||
    m.includes('opus') ||
    m.includes('haiku') ||
    m.includes('gpt') ||
    m.includes('3p') ||
    /\bo[134]\b/.test(m)
  ) {
    return '3p';
  }
  if (
    m.includes('gemini') ||
    m.includes('neon') ||
    m.includes('hydrogen') ||
    m.includes('flash') ||
    m.includes('pro')
  ) {
    return 'gemini';
  }
  return 'unknown';
}

/**
 * Selects the enabled QuotaRules applicable to a specific SessionIdentity.
 * For `antigravity`, isolates `gemini-*` rules from `3p-*` rules whenever the model pool is known,
 * so hitting 85% on Gemini (Neon) never blocks Antigravity 3P (Claude Sonnet).
 */
export function selectQuotaRulesForIdentity(
  rules: readonly QuotaRule[],
  identity: Pick<SessionIdentity, 'provider' | 'model'>,
): readonly QuotaRule[] {
  const providerRules = rules.filter(
    (r) => r.enabled && r.quotaKey.startsWith(`${identity.provider}:`),
  );
  if (identity.provider !== 'antigravity') {
    return providerRules;
  }
  const pool = classifyAntigravityModelPool(identity.model);
  if (pool === 'gemini') {
    return providerRules.filter((r) => r.quotaKey.includes(':gemini-'));
  }
  if (pool === '3p') {
    return providerRules.filter((r) => r.quotaKey.includes(':3p-'));
  }
  return providerRules;
}

export interface StoppedWorkerNoticeItem {
  readonly dispatchId: string;
  readonly taskId: string | null;
  readonly workspaceName: string | null;
  readonly agent: string | null;
  readonly model: string | null;
  readonly stopReasons: readonly string[];
}

function formatJstTimestamp(epochMs: number | null): string {
  if (epochMs === null || !Number.isFinite(epochMs)) return 'unknown';
  try {
    return (
      new Intl.DateTimeFormat('ja-JP', {
        timeZone: 'Asia/Tokyo',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }).format(new Date(epochMs)) + ' JST'
    );
  } catch {
    return 'unknown';
  }
}

export function shouldNotifyCoordinatorOnStop(
  items: readonly StoppedWorkerNoticeItem[],
): boolean {
  return items.some((w) => w.stopReasons.some((r) => r.startsWith('quota:')));
}

/**
 * Builds the structured `handoff` subject & body sent to a Run's coordinator immediately
 * after Usage Guard stops one or more workers for that Run.
 */
export function buildStopCoordinatorHandoff(input: {
  readonly runId: string;
  readonly stoppedWorkers: readonly StoppedWorkerNoticeItem[];
  readonly snapshots: readonly UsageSnapshot[];
  readonly quotaRules: readonly QuotaRule[];
}): { readonly subject: string; readonly body: string } {
  const { stoppedWorkers, snapshots, quotaRules } = input;
  const allReasons = Array.from(new Set(stoppedWorkers.flatMap((w) => w.stopReasons)));
  const quotaKeys = allReasons
    .filter((r) => r.startsWith('quota:'))
    .map((r) => r.slice('quota:'.length));
  const primaryQuotaKey = quotaKeys[0] ?? null;
  const eventKind = primaryQuotaKey ? 'quota_stopped' : 'policy_stopped';

  const windowIndex = new Map<string, { usedPercent: number | null; resetsAt: number | null }>();
  for (const snap of snapshots) {
    if (snap.status !== 'ok') continue;
    for (const win of snap.windows) {
      windowIndex.set(win.quotaKey, {
        usedPercent: win.usedPercent,
        resetsAt: win.resetsAt,
      });
    }
  }

  const ruleThresholdByKey = new Map(quotaRules.map((r) => [r.quotaKey, r.stopThresholdPercent]));

  const subject = primaryQuotaKey
    ? `Usage Guard: ${eventKind} (${primaryQuotaKey})`
    : `Usage Guard: ${eventKind} (${allReasons[0] ?? 'stop'})`;

  const lines: string[] = ['Usage Guard が利用枠・稼働ルール到達のため Worker を停止しました。'];
  lines.push(`- event: ${eventKind}`);

  if (quotaKeys.length > 0) {
    for (const key of quotaKeys) {
      const win = windowIndex.get(key);
      const threshold = ruleThresholdByKey.get(key);
      const pctStr = win && win.usedPercent !== null ? `${Math.round(win.usedPercent)}%` : 'n/a';
      const thStr = threshold !== undefined ? ` / 閾値 ${threshold}%` : '';
      lines.push(`- quotaKey: ${key} (${pctStr}${thStr})`);
      if (win?.resetsAt) {
        lines.push(`- resetsAt: ${formatJstTimestamp(win.resetsAt)}`);
      }
    }
  } else if (allReasons.length > 0) {
    lines.push(`- reasons: ${allReasons.join(', ')}`);
  }

  const workerSummaries = stoppedWorkers.map((w) => {
    const parts = [
      w.taskId ? `task=${w.taskId}` : null,
      w.workspaceName ? `worktree=${w.workspaceName}` : null,
      w.agent ? `agent=${w.agent}` : null,
      w.model ? `model=${w.model}` : null,
    ].filter(Boolean);
    return `${w.dispatchId}${parts.length > 0 ? ` (${parts.join(', ')})` : ''}`;
  });
  lines.push(`- stoppedWorkers: ${workerSummaries.join('; ')}`);

  // Include other active session/5h windows so the coordinator can see available capacity
  const stoppedSet = new Set(quotaKeys);
  const otherWindows: string[] = [];
  for (const snap of snapshots) {
    if (snap.status !== 'ok') continue;
    for (const win of snap.windows) {
      if (stoppedSet.has(win.quotaKey)) continue;
      if (win.windowKind !== 'session' && win.windowMinutes !== 300) continue;
      if (win.usedPercent === null) continue;
      otherWindows.push(`${win.quotaKey}=${Math.round(win.usedPercent)}%`);
    }
  }
  if (otherWindows.length > 0) {
    lines.push(`- otherWindows: ${otherWindows.join(', ')}`);
  }

  lines.push('');
  lines.push(
    '別モデル（例: Antigravity 3P / Sonnet 等）で継続する場合は、上記の停止 Worker / task を代替モデルで引き継ぎ起動してください（同タスクが稼働・完了すれば、リセット後の自動再開による重複起動は自動で抑止されます）。リセット待ちでよい場合はこのまま待機してください。',
  );
  lines.push(
    '注意: 利用枠・稼働時間帯の停止/再開は Usage Guard が一元管理します。司令塔側で独自の時間帯制限や事前起動抑制ルールを勝手に作ったり記録したりしないでください。',
  );

  return {
    subject,
    body: lines.join('\n'),
  };
}
