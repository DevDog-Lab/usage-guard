import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  isWaitingForUsageGuardResume,
  PENDING_STOP_SETTLE_GRACE_MS,
  reconcileStandaloneChats,
  STANDALONE_RESUME_PROMPT,
  STANDALONE_STOP_PROMPT,
  type StandaloneChatSession,
} from '../src/core/standalone-chat.ts';
import type { PolicyEvaluation } from '../src/core/types.ts';

const STOP_POLICY: PolicyEvaluation = {
  activeStopReasons: [{ kind: 'quota', code: 'quota:zai-glm:default:session', detail: '92%' }],
  waivedStopReasons: [],
  shouldStop: true,
  eligibleForAutoResume: false,
  resumeBlockers: ['quota:zai-glm:default:session'],
};

const CLEAR_POLICY: PolicyEvaluation = {
  activeStopReasons: [],
  waivedStopReasons: [],
  shouldStop: false,
  eligibleForAutoResume: true,
  resumeBlockers: [],
};

describe('reconcileStandaloneChats', () => {
  it('stops only working standalone chats and resumes ONLY those it actually stopped', async () => {
    const sent: Array<{ sessionId: string; text: string; now: boolean | undefined }> = [];
    const sendMessage = async (
      sessionId: string,
      text: string,
      opts?: { readonly now?: boolean },
    ) => {
      sent.push({ sessionId, text, now: opts?.now });
      return { ok: true };
    };

    const sessionsTick1: StandaloneChatSession[] = [
      {
        orcaSessionId: 'sess_clatch_working',
        kind: 'chat',
        repo: 'clatch',
        workspace: 'main',
        title: 'クリップボード選択範囲の背景を黒に変更',
        worktreeId: 'wt_clatch',
        agent: 'claude',
        state: 'working',
      },
      {
        orcaSessionId: 'sess_idle_done',
        kind: 'chat',
        repo: 'other-repo',
        workspace: 'main',
        title: 'Already idle chat',
        worktreeId: 'wt_other',
        agent: 'claude',
        state: 'done',
      },
      {
        orcaSessionId: 'sess_coord',
        kind: 'chat',
        repo: 'yacumo',
        workspace: 'main',
        title: '司令塔',
        worktreeId: 'wt_yacumo',
        agent: 'claude',
        state: 'working',
      },
      {
        orcaSessionId: 'sess_terminal',
        kind: 'terminal',
        repo: 'clatch',
        workspace: 'main',
        title: 'term',
        worktreeId: 'wt_clatch',
        agent: 'claude',
        state: 'working',
      },
      {
        orcaSessionId: 'sess_self',
        kind: 'chat',
        repo: 'usage-guard',
        workspace: 'main',
        title: 'Usage Guard',
        worktreeId: 'wt_ug',
        agent: 'antigravity',
        state: 'working',
      },
    ];

    const excluded = new Set(['sess_coord']);
    const t0 = 1_700_000_000_000;

    // Tick 1: quota hit -> ONLY sess_clatch_working gets --now stop
    const r1 = await reconcileStandaloneChats({
      sessions: sessionsTick1,
      excludedSessionIds: excluded,
      tracked: new Map(),
      policyForSession: () => STOP_POLICY,
      policyForTracked: () => STOP_POLICY,
      sendMessage,
      dryRun: false,
      autoResume: true,
      legacySkillActive: false,
      now: t0,
    });
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.sessionId, 'sess_clatch_working');
    assert.equal(sent[0]?.text, STANDALONE_STOP_PROMPT);
    assert.equal(sent[0]?.now, true);
    assert.equal(r1.nextTracked.size, 1);
    assert.equal(r1.nextTracked.get('sess_clatch_working')?.stopConfirmedAt, null);

    // Tick 2: sess_clatch_working finishes turn (state === 'done') while quota still latched -> confirmed & held
    const sessionsTick2 = sessionsTick1.map((s) =>
      s.orcaSessionId === 'sess_clatch_working' ? { ...s, state: 'done' } : s,
    );
    const r2 = await reconcileStandaloneChats({
      sessions: sessionsTick2,
      excludedSessionIds: excluded,
      tracked: r1.nextTracked,
      policyForSession: () => STOP_POLICY,
      policyForTracked: () => STOP_POLICY,
      sendMessage,
      dryRun: false,
      autoResume: true,
      legacySkillActive: false,
      now: t0 + 15_000,
    });
    assert.equal(sent.length, 1);
    assert.equal(r2.nextTracked.get('sess_clatch_working')?.stopConfirmedAt, t0 + 15_000);
    assert.equal(r2.nextTracked.get('sess_clatch_working')?.holdReason, 'quota:zai-glm:default:session');

    // Tick 3: quota resets -> ONLY sess_clatch_working gets resume prompt ONCE, idle chat NEVER touched
    const r3 = await reconcileStandaloneChats({
      sessions: sessionsTick2,
      excludedSessionIds: excluded,
      tracked: r2.nextTracked,
      policyForSession: () => CLEAR_POLICY,
      policyForTracked: () => CLEAR_POLICY,
      sendMessage,
      dryRun: false,
      autoResume: true,
      legacySkillActive: false,
      now: t0 + 300_000,
    });
    assert.equal(sent.length, 2);
    assert.equal(sent[1]?.sessionId, 'sess_clatch_working');
    assert.equal(sent[1]?.text, STANDALONE_RESUME_PROMPT);
    assert.equal(sent[1]?.now, false);
    assert.equal(r3.nextTracked.size, 0);
  });

  it('does not send duplicate resume if user already resumed the chat manually', async () => {
    const sent: string[] = [];
    const t0 = 1_700_000_000_000;

    const r = await reconcileStandaloneChats({
      sessions: [
        {
          orcaSessionId: 'sess_clatch',
          kind: 'chat',
          repo: 'clatch',
          workspace: 'main',
          title: 'Clatch task',
          worktreeId: 'wt_clatch',
          agent: 'claude',
          state: 'working',
        },
      ],
      excludedSessionIds: new Set(),
      tracked: new Map([
        [
          'sess_clatch',
          {
            sessionId: 'sess_clatch',
            repo: 'clatch',
            workspace: 'main',
            worktreeId: 'wt_clatch',
            title: 'Clatch task',
            agent: 'claude',
            stopSentAt: t0 - 60_000,
            stopConfirmedAt: t0 - 45_000,
            stopAttempts: 1,
            lastStopAttemptAt: t0 - 60_000,
            resumeAttempts: 0,
            lastResumeAttemptAt: null,
            holdReason: 'quota:zai-glm:default:session',
            lastError: null,
          },
        ],
      ]),
      policyForSession: () => CLEAR_POLICY,
      policyForTracked: () => CLEAR_POLICY,
      sendMessage: async (sid) => {
        sent.push(sid);
        return { ok: true };
      },
      dryRun: false,
      autoResume: true,
      legacySkillActive: false,
      now: t0,
    });

    assert.equal(sent.length, 0);
    assert.equal(r.nextTracked.size, 0);
    assert.ok(r.events.some((e) => e.kind === 'standalone_superseded'));
  });

  it('keeps tracking an in-flight --now stop during settle grace window when policy clears early, then auto-resumes once done', async () => {
    const sent: Array<{ sessionId: string; text: string; now: boolean | undefined }> = [];
    const sendMessage = async (
      sessionId: string,
      text: string,
      opts?: { readonly now?: boolean },
    ) => {
      sent.push({ sessionId, text, now: opts?.now });
      return { ok: true };
    };
    const t0 = 1_700_000_000_000;
    const workingSession: StandaloneChatSession = {
      orcaSessionId: 'sess_devdog_mail',
      kind: 'chat',
      repo: 'devdog-news-pipeline',
      workspace: 'main',
      title: 'WEBメール構築',
      worktreeId: 'wt_devdog',
      agent: 'claude',
      state: 'working',
    };

    // Tick 1: manual pause sends --now stop while still working (stopConfirmedAt = null)
    const r1 = await reconcileStandaloneChats({
      sessions: [workingSession],
      excludedSessionIds: new Set(),
      tracked: new Map(),
      policyForSession: () => STOP_POLICY,
      policyForTracked: () => STOP_POLICY,
      sendMessage,
      dryRun: false,
      autoResume: true,
      legacySkillActive: false,
      now: t0,
    });
    assert.equal(sent.length, 1);
    assert.equal(r1.nextTracked.size, 1);

    // Tick 2 (10s later): pause cleared BEFORE chat finished obeying --now stop -> MUST keep tracking!
    const r2 = await reconcileStandaloneChats({
      sessions: [workingSession],
      excludedSessionIds: new Set(),
      tracked: r1.nextTracked,
      policyForSession: () => CLEAR_POLICY,
      policyForTracked: () => CLEAR_POLICY,
      sendMessage,
      dryRun: false,
      autoResume: true,
      legacySkillActive: false,
      now: t0 + 10_000,
    });
    assert.equal(sent.length, 1);
    assert.equal(r2.nextTracked.size, 1);
    assert.equal(
      r2.nextTracked.get('sess_devdog_mail')?.holdReason,
      'awaiting_stop_settle_before_resume',
    );

    // Tick 3 (25s later): chat finishes obeying stop and hits state === 'done' -> confirms & auto-resumes immediately!
    const r3 = await reconcileStandaloneChats({
      sessions: [{ ...workingSession, state: 'done' }],
      excludedSessionIds: new Set(),
      tracked: r2.nextTracked,
      policyForSession: () => CLEAR_POLICY,
      policyForTracked: () => CLEAR_POLICY,
      sendMessage,
      dryRun: false,
      autoResume: true,
      legacySkillActive: false,
      now: t0 + 25_000,
    });
    assert.equal(sent.length, 2);
    assert.equal(sent[1]?.sessionId, 'sess_devdog_mail');
    assert.equal(sent[1]?.text, STANDALONE_RESUME_PROMPT);
    assert.equal(r3.nextTracked.size, 0);

    // After grace window expires while STILL working -> drops cleanly without duplicate resume
    const rExpired = await reconcileStandaloneChats({
      sessions: [workingSession],
      excludedSessionIds: new Set(),
      tracked: r1.nextTracked,
      policyForSession: () => CLEAR_POLICY,
      policyForTracked: () => CLEAR_POLICY,
      sendMessage,
      dryRun: false,
      autoResume: true,
      legacySkillActive: false,
      now: t0 + PENDING_STOP_SETTLE_GRACE_MS + 1_000,
    });
    assert.equal(rExpired.nextTracked.size, 0);
  });

  it('isWaitingForUsageGuardResume matches only explicit Usage Guard pause-wait messages', () => {
    assert.equal(
      isWaitingForUsageGuardResume(
        '停止したまま待機します。Usage Guard の再開指示はまだ来ていません。',
      ),
      true,
    );
    assert.equal(
      isWaitingForUsageGuardResume(
        '画像 19 枚の読み取りを完了し、worker_done を送りました。以降は待機します。',
      ),
      false,
    );
    assert.equal(
      isWaitingForUsageGuardResume('Task 5b-1 と修正 1 を main に取り込んで push しました。'),
      false,
    );
    assert.equal(isWaitingForUsageGuardResume(null), false);
  });
});
