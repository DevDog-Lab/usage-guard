import { redactSensitiveText } from './audit.ts';
import type { PolicyEvaluation } from './types.ts';

export interface StandaloneChatSession {
  readonly orcaSessionId: string;
  readonly kind: string | null;
  readonly repo: string | null;
  readonly workspace: string | null;
  readonly title: string | null;
  readonly worktreeId: string | null;
  readonly agent: string | null;
  readonly state: string | null;
}

export interface TrackedStandaloneChat {
  readonly sessionId: string;
  readonly repo: string | null;
  readonly workspace: string | null;
  readonly worktreeId: string | null;
  readonly title: string | null;
  readonly agent: string | null;
  readonly stopSentAt: number;
  readonly stopConfirmedAt: number | null;
  readonly stopAttempts: number;
  readonly lastStopAttemptAt: number | null;
  readonly resumeAttempts: number;
  readonly lastResumeAttemptAt: number | null;
  readonly holdReason: string | null;
  readonly lastError: string | null;
}

export interface StandaloneChatEvent {
  readonly kind:
    | 'standalone_stop_sent'
    | 'standalone_stop_failed'
    | 'standalone_stop_confirmed'
    | 'standalone_resumed'
    | 'standalone_resume_failed'
    | 'standalone_superseded'
    | 'standalone_vanished'
    | 'standalone_dry_run_skip';
  readonly sessionId: string;
  readonly detail: string;
}

export const STANDALONE_STOP_PROMPT =
  'Usage Guard からの自動停止指示です（利用枠・稼働時間帯・手動停止のいずれかに到達しました）。今すぐ進行中のツール実行・作業を安全な区切りで中断し、追加の作業をせずにターンを終了してください。条件が解除され次第、Usage Guard から自動で再開指示を送ります。';

export const STANDALONE_RESUME_PROMPT =
  'Usage Guard による停止条件（利用枠・稼働時間帯・手動停止）が解除されました。中断していた作業をそのまま再開してください。';

const MAX_STOP_ATTEMPTS = 2;
const STOP_RETRY_GAP_MS = 60_000;
const MAX_RESUME_ATTEMPTS = 3;
const RESUME_RETRY_GAP_MS = 120_000;
export const PENDING_STOP_SETTLE_GRACE_MS = 5 * 60_000;

/**
 * Strictly detects whether an idle (`done`) session's latest assistant message explicitly states
 * it is still paused waiting for a Usage Guard resume instruction (used only by explicit user
 * Force Restart & Resume recovery for sessions orphaned across restarts/race windows).
 */
export function isWaitingForUsageGuardResume(lastAssistantMessage: string | null | undefined): boolean {
  if (!lastAssistantMessage) return false;
  const text = lastAssistantMessage.trim();
  if (!text) return false;
  if (!/usage\s*guard/i.test(text)) return false;
  return (
    /停止したまま|再開指示.{0,16}(?:まだ|来|待|届)|一時停止.{0,24}待機|停止.{0,24}待機|waiting for.{0,24}resume|paused by usage guard/i.test(
      text,
    )
  );
}

export function isEligibleStandaloneChat(
  session: StandaloneChatSession,
  excludedSessionIds: ReadonlySet<string>,
): boolean {
  if (session.kind !== 'chat') return false;
  if (excludedSessionIds.has(session.orcaSessionId)) return false;
  if (session.repo && session.repo.toLowerCase() === 'usage-guard') return false;
  if (!session.agent) return false;
  return true;
}

export async function reconcileStandaloneChats(params: {
  readonly sessions: readonly StandaloneChatSession[];
  readonly excludedSessionIds: ReadonlySet<string>;
  readonly tracked: ReadonlyMap<string, TrackedStandaloneChat>;
  readonly policyForSession: (session: StandaloneChatSession) => PolicyEvaluation;
  readonly policyForTracked: (record: TrackedStandaloneChat) => PolicyEvaluation;
  readonly sendMessage: (
    sessionId: string,
    text: string,
    options?: { readonly now?: boolean },
  ) => Promise<{ readonly ok: boolean; readonly error?: string }>;
  readonly dryRun: boolean;
  readonly autoResume: boolean;
  readonly legacySkillActive: boolean;
  readonly now: number;
}): Promise<{
  readonly nextTracked: Map<string, TrackedStandaloneChat>;
  readonly events: readonly StandaloneChatEvent[];
}> {
  const nextTracked = new Map<string, TrackedStandaloneChat>(params.tracked);
  const events: StandaloneChatEvent[] = [];
  const sessionById = new Map(params.sessions.map((s) => [s.orcaSessionId, s]));

  // 1. Stop pass: interrupt working standalone chats whose policy requires stopping
  for (const session of params.sessions) {
    if (!isEligibleStandaloneChat(session, params.excludedSessionIds)) continue;
    if (session.state !== 'working') continue;

    const policy = params.policyForSession(session);
    if (!policy.shouldStop) continue;

    const existing = nextTracked.get(session.orcaSessionId);
    if (existing) {
      if (existing.stopAttempts >= MAX_STOP_ATTEMPTS) continue;
      if (
        existing.lastStopAttemptAt !== null &&
        params.now - existing.lastStopAttemptAt < STOP_RETRY_GAP_MS
      ) {
        continue;
      }
    }

    const reason =
      policy.activeStopReasons.map((r) => r.code).join(', ') || 'policy_stop';

    if (params.dryRun || params.legacySkillActive) {
      events.push({
        kind: 'standalone_dry_run_skip',
        sessionId: session.orcaSessionId,
        detail: `Would send --now stop to standalone chat ${session.repo ?? session.orcaSessionId} (${reason})`,
      });
      continue;
    }

    const res = await params.sendMessage(session.orcaSessionId, STANDALONE_STOP_PROMPT, {
      now: true,
    });
    if (res.ok) {
      nextTracked.set(session.orcaSessionId, {
        sessionId: session.orcaSessionId,
        repo: session.repo,
        workspace: session.workspace,
        worktreeId: session.worktreeId,
        title: session.title,
        agent: session.agent,
        stopSentAt: existing?.stopSentAt ?? params.now,
        stopConfirmedAt: null,
        stopAttempts: (existing?.stopAttempts ?? 0) + 1,
        lastStopAttemptAt: params.now,
        resumeAttempts: existing?.resumeAttempts ?? 0,
        lastResumeAttemptAt: existing?.lastResumeAttemptAt ?? null,
        holdReason: reason,
        lastError: null,
      });
      events.push({
        kind: 'standalone_stop_sent',
        sessionId: session.orcaSessionId,
        detail: `Sent --now stop to standalone chat ${session.repo ?? session.orcaSessionId} (${reason})`,
      });
    } else {
      const errMsg = redactSensitiveText(res.error ?? 'send_failed');
      events.push({
        kind: 'standalone_stop_failed',
        sessionId: session.orcaSessionId,
        detail: `Failed to send --now stop to standalone chat ${session.repo ?? session.orcaSessionId}: ${errMsg}`,
      });
    }
  }

  // 2. Reconciliation & Auto-Resume pass for every tracked standalone chat
  for (const [sessionId, record] of Array.from(nextTracked.entries())) {
    const live = sessionById.get(sessionId);
    if (!live) {
      events.push({
        kind: 'standalone_vanished',
        sessionId,
        detail: `Standalone chat ${record.repo ?? sessionId} no longer exists; removed from standby`,
      });
      nextTracked.delete(sessionId);
      continue;
    }

    let current = record;
    if (current.stopConfirmedAt === null && live.state === 'done') {
      current = {
        ...current,
        stopConfirmedAt: params.now,
        repo: live.repo ?? current.repo,
        workspace: live.workspace ?? current.workspace,
        title: live.title ?? current.title,
      };
      nextTracked.set(sessionId, current);
      events.push({
        kind: 'standalone_stop_confirmed',
        sessionId,
        detail: `Standalone chat ${current.repo ?? sessionId} stopped and waiting for auto-resume`,
      });
    } else if (current.stopConfirmedAt !== null && live.state === 'working') {
      // User manually resumed this chat while it was held
      events.push({
        kind: 'standalone_superseded',
        sessionId,
        detail: `Standalone chat ${current.repo ?? sessionId} is already working again; removed from standby`,
      });
      nextTracked.delete(sessionId);
      continue;
    }

    const policy = params.policyForTracked(current);
    if (!policy.eligibleForAutoResume) {
      const reason =
        policy.resumeBlockers.join(', ') ||
        policy.activeStopReasons.map((r) => r.code).join(', ') ||
        'policy_blocked';
      nextTracked.set(sessionId, { ...current, holdReason: reason });
      continue;
    }

    // Policy cleared! If a --now stop was recently sent and the chat is still finishing its
    // turn to obey that stop (`stopConfirmedAt === null && live.state === 'working'`), keep
    // tracking it through the settle grace window so the moment it transitions to `done` we
    // auto-resume it instead of leaving it stranded waiting for Usage Guard.
    if (current.stopConfirmedAt === null || live.state !== 'done') {
      const refAt = current.lastStopAttemptAt ?? current.stopSentAt;
      if (
        current.stopConfirmedAt === null &&
        live.state === 'working' &&
        params.now - refAt < PENDING_STOP_SETTLE_GRACE_MS
      ) {
        nextTracked.set(sessionId, {
          ...current,
          holdReason: 'awaiting_stop_settle_before_resume',
        });
        continue;
      }
      nextTracked.delete(sessionId);
      continue;
    }

    if (!params.autoResume || params.dryRun || params.legacySkillActive) {
      continue;
    }

    if (current.resumeAttempts >= MAX_RESUME_ATTEMPTS) {
      nextTracked.set(sessionId, { ...current, holdReason: 'max_resume_attempts_reached' });
      continue;
    }

    if (
      current.lastResumeAttemptAt !== null &&
      params.now - current.lastResumeAttemptAt < RESUME_RETRY_GAP_MS
    ) {
      continue;
    }

    const res = await params.sendMessage(sessionId, STANDALONE_RESUME_PROMPT, { now: false });
    if (res.ok) {
      events.push({
        kind: 'standalone_resumed',
        sessionId,
        detail: `Auto-resumed standalone chat ${current.repo ?? sessionId} after stop condition cleared`,
      });
      nextTracked.delete(sessionId);
    } else {
      const errMsg = redactSensitiveText(res.error ?? 'resume_send_failed');
      nextTracked.set(sessionId, {
        ...current,
        resumeAttempts: current.resumeAttempts + 1,
        lastResumeAttemptAt: params.now,
        holdReason: `resume_failed:${errMsg}`,
        lastError: errMsg,
      });
      events.push({
        kind: 'standalone_resume_failed',
        sessionId,
        detail: `Failed to auto-resume standalone chat ${current.repo ?? sessionId}: ${errMsg}`,
      });
    }
  }

  return { nextTracked, events };
}
