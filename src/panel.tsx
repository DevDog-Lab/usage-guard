/**
 * Usage Guard — Orca Declarative UI Panel (`"ui": "components"`).
 *
 * Organized into 5 clear tabs for high scannability:
 * 1. Overview (Global toggles, conflict/stale callouts, live Usage, Workers, Manual/Override controls)
 * 2. Usage Rules (Per-provider enable, 5h/weekly/monthly thresholds, freshness & stale safety stop)
 * 3. Schedules (Multi-weekday, multiple time windows, specific dates, overnight, IANA timezone)
 * 4. Support Matrix (Dual-axis Usage vs Execution Control & 5-target Native Chat vs Terminal matrix)
 * 5. Audit Log (Redacted non-secret history + clear)
 */
import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  Checkbox,
  EmptyState,
  env,
  Field,
  Heading,
  Input,
  KeyValue,
  plugin,
  Progress,
  read,
  Row,
  Select,
  Separator,
  set,
  Slider,
  Stack,
  Switch,
  Tab,
  Table,
  Tabs,
  Text,
  type PanelContext,
} from 'orca';
import type { DashboardSnapshot } from './protocol.ts';
import type { ScheduleRule, Weekday } from './core/types.ts';

const dashboardAtom = atom<DashboardSnapshot | null>(null);
const activeTabAtom = atom<string>('overview');
const errorBannerAtom = atom<string | null>(null);
const busyAtom = atom<boolean>(false);

// Schedule draft atoms
const schedNameAtom = atom<string>('Weekday Peak');
const schedProviderAtom = atom<string>('zai-glm');
const schedTzAtom = atom<string>('Asia/Tokyo');
const schedStartAtom = atom<string>('15:00');
const schedEndAtom = atom<string>('19:00');
const schedAllDayAtom = atom<boolean>(false);
const schedSpecificDateAtom = atom<string>('');
const schedDaysAtom = atom<Record<Weekday, boolean>>({
  0: false,
  1: true,
  2: true,
  3: true,
  4: true,
  5: true,
  6: false,
});

// Override draft atoms
const overrideMinsAtom = atom<string>('30');
const overrideReasonAtom = atom<string>('');

const UI_TEXT = {
  en: {
    title: 'Usage Guard',
    refresh: 'Refresh',
    tabOverview: 'Overview',
    tabUsage: 'Usage Rules',
    tabSchedules: 'Schedules',
    tabMatrix: 'Support Matrix',
    tabAudit: 'Audit Log',
    loading: 'Loading Usage Guard state...',
    conflictTitle: 'Legacy Skill Active — Safe Mode',
    conflictBody:
      'com.devdoglab.usage-guard.host is running. Live orchestration mutations are blocked automatically to prevent dual-control races.',
    dryRunTitle: 'Dry-Run Mode Enabled',
    dryRunBody: 'Rules and stop/resume decisions are evaluated and logged without stopping live agents.',
    masterCard: 'Global Controls',
    enabledLabel: 'Enable Usage Guard',
    dryRunLabel: 'Dry-Run Mode (Safe Observation)',
    autoResumeLabel:
      'Automatically resume after a verified quota reset, provided all execution conditions are satisfied.',
    manualPauseAll: 'Manual Pause (Supported Workers)',
    manualResumeAll: 'Clear Manual Pause',
    overrideCard: 'Temporary Override',
    overrideDuration: 'Duration (minutes)',
    overrideReason: 'Reason (non-secret)',
    overrideAdd: 'Apply Override',
    overrideRevoke: 'Revoke',
    usageCard: 'Live Provider Usage',
    workersCard: 'Monitored Workers & Sessions',
    noWorkers: 'No active orchestration workers detected.',
    freshnessCard: 'Usage Cache Freshness & Stale Safety',
    staleMinutes: 'Stale Threshold (minutes)',
    staleAction: 'When Usage Cache Is Stale',
    staleWarn: 'Warn & Block Auto-Resume Only',
    staleStop: 'Fail-Safe Stop Running Workers',
    quotaRulesCard: 'Quota Stop Thresholds',
    addScheduleCard: 'Add Schedule Rule',
    ruleName: 'Rule Name',
    targetProvider: 'Target Provider',
    timezone: 'IANA Timezone',
    startTime: 'Start (HH:MM, inclusive)',
    endTime: 'End (HH:MM, exclusive; < Start = overnight)',
    allDay: 'All-Day Stop',
    specificDate: 'Specific Date (optional YYYY-MM-DD)',
    addRule: 'Save Schedule Rule',
    delete: 'Delete',
    matrixCard: 'Dual-Axis Capability & Verification Matrix',
    matrixNote:
      'Usage acquisition and execution control are tracked separately. Standalone & Coordinator Native Chat interruption is read-only due to Orca Host API 1.10 limits.',
    auditCard: 'Operation Audit Log (Redacted)',
    clearAudit: 'Clear Log',
    noAudit: 'No audit events recorded yet.',
    weekdays: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'],
  },
  ja: {
    title: 'Usage Guard',
    refresh: '更新',
    tabOverview: '概要',
    tabUsage: '利用枠ルール',
    tabSchedules: '時間帯ルール',
    tabMatrix: '対応状況',
    tabAudit: '操作履歴',
    loading: 'Usage Guard の状態を読み込み中...',
    conflictTitle: '既存 Skill 稼働中 — 競合防止モード',
    conflictBody:
      'com.devdoglab.usage-guard.host が稼働中です。二重制御を防ぐため、Usage Guard の実停止・再開操作を自動的にブロックしています。',
    dryRunTitle: 'Dry-Run モード有効',
    dryRunBody: '停止・再開判定とログ記録のみを行い、稼働中エージェントへの実操作は行いません。',
    masterCard: '全体制御',
    enabledLabel: 'Usage Guard を有効化',
    dryRunLabel: 'Dry-Run モード（安全監視）',
    autoResumeLabel:
      '利用枠のリセットを確認し、すべての稼働条件を満たした場合に自動再開します。',
    manualPauseAll: '対応対象を手動停止',
    manualResumeAll: '手動停止を解除',
    overrideCard: '一時的な制限解除',
    overrideDuration: '解除時間（分）',
    overrideReason: '理由（機密情報不可）',
    overrideAdd: '一時解除を適用',
    overrideRevoke: '解除取消',
    usageCard: '現在の Usage 状況',
    workersCard: '監視対象 Worker / セッション',
    noWorkers: '監視対象のオーケストレーション Worker はありません。',
    freshnessCard: 'Usage キャッシュ鮮度と安全停止',
    staleMinutes: '鮮度切れ閾値（分）',
    staleAction: 'キャッシュ鮮度不足時の動作',
    staleWarn: '警告表示＆自動再開のみ禁止',
    staleStop: '稼働中 Worker を安全停止',
    quotaRulesCard: '利用枠別の停止閾値',
    addScheduleCard: '時間帯ルールの追加',
    ruleName: 'ルール名',
    targetProvider: '対象プロバイダー',
    timezone: 'タイムゾーン (IANA)',
    startTime: '開始時刻 (HH:MM・含む)',
    endTime: '終了時刻 (HH:MM・含まない／開始より前で日付またぎ)',
    allDay: '終日停止',
    specificDate: '特定日付 (任意 YYYY-MM-DD)',
    addRule: 'ルールを保存',
    delete: '削除',
    matrixCard: '二軸対応状況マトリクス（Usage取得 / 実行制御）',
    matrixNote:
      'Usage 取得と実行制御の対応状況は分離して管理しています。司令塔・独立 Native Chat の直接停止は Orca 公式 API 未提供のため読み取り専用です。',
    auditCard: '操作履歴（機密マスク済み）',
    clearAudit: '履歴を消去',
    noAudit: '操作履歴はまだありません。',
    weekdays: ['日', '月', '火', '水', '木', '金', '土'],
  },
} as const;

function pickLang(snap: DashboardSnapshot | null): 'en' | 'ja' {
  const override = snap?.config.locale;
  if (override === 'en' || override === 'ja') return override;
  return env.locale.toLowerCase().startsWith('ja') ? 'ja' : 'en';
}

async function callWorker(name: string, input?: unknown): Promise<void> {
  set(busyAtom, true);
  set(errorBannerAtom, null);
  try {
    const next = (await plugin.request(name, input as never)) as unknown as DashboardSnapshot;
    if (next && typeof next === 'object') {
      set(dashboardAtom, next);
    }
  } catch (err) {
    set(errorBannerAtom, err instanceof Error ? err.message : String(err));
  } finally {
    set(busyAtom, false);
  }
}

export function setup(ctx: PanelContext): void {
  void callWorker('dashboard.get');
  ctx.subscriptions.push(
    plugin.on('dashboard.updated', (payload) => {
      if (payload && typeof payload === 'object') {
        set(dashboardAtom, payload as unknown as DashboardSnapshot);
      }
    }),
  );
}

export default function UsageGuardPanel() {
  const snap = read(dashboardAtom);
  const tab = read(activeTabAtom);
  const errBanner = read(errorBannerAtom);
  const busy = read(busyAtom);
  const lang = pickLang(snap);
  const L = UI_TEXT[lang];

  if (!snap) {
    return (
      <Stack gap="md">
        <Heading level={2}>{L.title}</Heading>
        <Text muted>{L.loading}</Text>
      </Stack>
    );
  }

  const isManuallyPausedAll = snap.manualPausedTargets.includes('*');

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Row gap="sm" align="center">
          <Heading level={2}>{L.title}</Heading>
          <Badge tone={snap.config.dryRun ? 'neutral' : 'success'}>
            {snap.statusKind}
          </Badge>
        </Row>
        <Button
          size="sm"
          variant="outline"
          icon="refresh"
          disabled={busy}
          onPress={() => void callWorker('refresh.now')}
        >
          {L.refresh}
        </Button>
      </Row>

      {errBanner ? <Callout tone="danger" title="Error">{errBanner}</Callout> : null}

      {snap.legacyConflict.active ? (
        <Callout tone="warning" title={L.conflictTitle}>
          {L.conflictBody} ({snap.legacyConflict.reason})
        </Callout>
      ) : null}

      {snap.config.dryRun ? (
        <Callout tone="neutral" title={L.dryRunTitle}>
          {L.dryRunBody}
        </Callout>
      ) : null}

      <Tabs
        label={L.title}
        value={tab}
        onChange={(next) => set(activeTabAtom, next)}
      >
        {/* TAB 1: OVERVIEW */}
        <Tab value="overview" label={L.tabOverview} icon="gauge">
          <Stack gap="md">
            <Card title={L.masterCard}>
              <Stack gap="sm">
                <Switch
                  label={L.enabledLabel}
                  checked={snap.config.enabled}
                  disabled={busy}
                  onChange={(checked) => void callWorker('config.patch', { enabled: checked })}
                />
                <Switch
                  label={L.dryRunLabel}
                  checked={snap.config.dryRun}
                  disabled={busy}
                  onChange={(checked) => void callWorker('config.patch', { dryRun: checked })}
                />
                <Switch
                  label={L.autoResumeLabel}
                  checked={snap.config.autoResume}
                  disabled={busy}
                  onChange={(checked) => void callWorker('config.patch', { autoResume: checked })}
                />
                <Row gap="sm">
                  <Button
                    size="sm"
                    variant="outline"
                    tone={isManuallyPausedAll ? 'success' : 'warning'}
                    disabled={busy}
                    onPress={() => void callWorker('manual.togglePause', '*')}
                  >
                    {isManuallyPausedAll ? L.manualResumeAll : L.manualPauseAll}
                  </Button>
                </Row>
              </Stack>
            </Card>

            <Card title={L.usageCard}>
              <Stack gap="sm">
                {snap.usage.length === 0 ? (
                  <Text muted>No usage readings yet.</Text>
                ) : (
                  snap.usage.map((u) => (
                    <Stack key={`${u.snapshot.source}:${u.snapshot.provider}`} gap="xs">
                      <Row justify="between" align="center">
                        <Text weight="semibold">
                          {u.snapshot.provider} ({u.snapshot.source})
                        </Text>
                        <Badge
                          tone={
                            u.freshness.state === 'fresh'
                              ? 'success'
                              : u.freshness.state === 'stale'
                                ? 'warning'
                                : 'neutral'
                          }
                        >
                          {u.snapshot.status} / {u.freshness.state}
                        </Badge>
                      </Row>
                      {u.snapshot.windows.map((w) => (
                        <Progress
                          key={w.quotaKey}
                          label={`${w.quotaKey}: ${w.usedPercent ?? '?'}%${w.estimatedOnly ? ' (est)' : ''}`}
                          value={w.usedPercent ?? 0}
                        />
                      ))}
                      <Separator />
                    </Stack>
                  ))
                )}
              </Stack>
            </Card>

            <Card title={L.workersCard}>
              {snap.workers.length === 0 ? (
                <EmptyState title={L.noWorkers} icon="bot" />
              ) : (
                <Table
                  label={L.workersCard}
                  columns={[
                    { key: 'dispatch', label: 'Dispatch', width: 'sm' },
                    { key: 'surface', label: 'Target', width: 'md' },
                    { key: 'agent', label: 'Agent / Model', width: 'md' },
                    { key: 'state', label: 'State', width: 'sm' },
                    { key: 'reasons', label: 'Stop / Hold Reason', width: 'md' },
                  ]}
                  rows={snap.workers.map((w) => ({
                    key: w.dispatchId,
                    cells: {
                      dispatch: w.dispatchId,
                      surface: w.surfaceClass,
                      agent: `${w.agent ?? '?'} ${w.model ?? ''}`.trim(),
                      state: w.resumeUncertain ? 'UNCERTAIN' : w.state,
                      reasons:
                        [...w.stopReasons, ...(w.holdReason ? [`hold:${w.holdReason}`] : [])].join(
                          ', ',
                        ) || '-',
                    },
                  }))}
                />
              )}
            </Card>

            <Card title={L.overrideCard}>
              <Stack gap="sm">
                <Row gap="sm">
                  <Input
                    label={L.overrideDuration}
                    value={read(overrideMinsAtom)}
                    onChange={(v) => set(overrideMinsAtom, v)}
                  />
                  <Input
                    label={L.overrideReason}
                    value={read(overrideReasonAtom)}
                    onChange={(v) => set(overrideReasonAtom, v)}
                  />
                </Row>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onPress={() =>
                    void callWorker('override.create', {
                      targetScope: 'all',
                      targetId: '*',
                      durationMinutes: Number(read(overrideMinsAtom)) || 30,
                      reason: read(overrideReasonAtom) || 'Temporary override',
                    })
                  }
                >
                  {L.overrideAdd}
                </Button>
                {snap.overrides.map((ov) => (
                  <Row key={ov.id} justify="between" align="center">
                    <Text size="sm">
                      {ov.targetScope}:{ov.targetId} — {ov.reason}
                    </Text>
                    <Button
                      size="xs"
                      variant="ghost"
                      tone="danger"
                      onPress={() => void callWorker('override.revoke', ov.id)}
                    >
                      {L.overrideRevoke}
                    </Button>
                  </Row>
                ))}
              </Stack>
            </Card>
          </Stack>
        </Tab>

        {/* TAB 2: USAGE RULES */}
        <Tab value="usage" label={L.tabUsage} icon="activity">
          <Stack gap="md">
            <Card title={L.freshnessCard}>
              <Stack gap="sm">
                <Slider
                  label={L.staleMinutes}
                  min={5}
                  max={60}
                  step={5}
                  showValue
                  value={Math.round(snap.config.freshness.staleThresholdMs / 60_000)}
                  onChange={(mins) =>
                    void callWorker('config.patch', {
                      freshness: {
                        ...snap.config.freshness,
                        staleThresholdMs: mins * 60_000,
                      },
                    })
                  }
                />
                <Select
                  label={L.staleAction}
                  value={snap.config.freshness.staleSafetyAction}
                  options={[
                    { value: 'warn_and_block_resume', label: L.staleWarn },
                    { value: 'fail_safe_stop', label: L.staleStop },
                  ]}
                  onChange={(val) =>
                    void callWorker('config.patch', {
                      freshness: {
                        ...snap.config.freshness,
                        staleSafetyAction:
                          val === 'fail_safe_stop' ? 'fail_safe_stop' : 'warn_and_block_resume',
                      },
                    })
                  }
                />
              </Stack>
            </Card>

            <Card title={L.quotaRulesCard}>
              <Stack gap="sm">
                {snap.config.quotaRules.map((rule) => (
                  <Stack key={rule.id} gap="xs">
                    <Row justify="between" align="center">
                      <Switch
                        label={rule.quotaKey}
                        checked={rule.enabled}
                        onChange={(checked) =>
                          void callWorker('quota.upsert', { ...rule, enabled: checked })
                        }
                      />
                      <Badge tone="neutral">{rule.stopThresholdPercent}%</Badge>
                    </Row>
                    <Slider
                      label={rule.id}
                      labelHidden
                      min={10}
                      max={100}
                      step={5}
                      showValue
                      value={rule.stopThresholdPercent}
                      onChange={(pct) =>
                        void callWorker('quota.upsert', { ...rule, stopThresholdPercent: pct })
                      }
                    />
                    <Separator />
                  </Stack>
                ))}
              </Stack>
            </Card>
          </Stack>
        </Tab>

        {/* TAB 3: SCHEDULES */}
        <Tab value="schedules" label={L.tabSchedules} icon="calendar">
          <Stack gap="md">
            <Card title={L.addScheduleCard}>
              <Stack gap="sm">
                <Input
                  label={L.ruleName}
                  value={read(schedNameAtom)}
                  onChange={(v) => set(schedNameAtom, v)}
                />
                <Row gap="sm">
                  <Select
                    label={L.targetProvider}
                    value={read(schedProviderAtom)}
                    options={[
                      { value: '*', label: 'All Providers (*)' },
                      { value: 'zai-glm', label: 'Z.ai GLM / ZCode' },
                      { value: 'codex', label: 'Codex (OpenAI)' },
                      { value: 'antigravity', label: 'Antigravity' },
                      { value: 'anthropic', label: 'Claude (Anthropic)' },
                    ]}
                    onChange={(v) => set(schedProviderAtom, v)}
                  />
                  <Input
                    label={L.timezone}
                    value={read(schedTzAtom)}
                    onChange={(v) => set(schedTzAtom, v)}
                  />
                </Row>
                <Field label="Weekdays">
                  <Row gap="sm" wrap>
                    {([0, 1, 2, 3, 4, 5, 6] as Weekday[]).map((wd) => {
                      const days = read(schedDaysAtom);
                      return (
                        <Checkbox
                          key={wd}
                          label={L.weekdays[wd]}
                          checked={days[wd]}
                          onChange={(checked) =>
                            set(schedDaysAtom, { ...days, [wd]: checked })
                          }
                        />
                      );
                    })}
                  </Row>
                </Field>
                <Switch
                  label={L.allDay}
                  checked={read(schedAllDayAtom)}
                  onChange={(checked) => set(schedAllDayAtom, checked)}
                />
                {!read(schedAllDayAtom) ? (
                  <Row gap="sm">
                    <Input
                      label={L.startTime}
                      value={read(schedStartAtom)}
                      onChange={(v) => set(schedStartAtom, v)}
                    />
                    <Input
                      label={L.endTime}
                      value={read(schedEndAtom)}
                      onChange={(v) => set(schedEndAtom, v)}
                    />
                  </Row>
                ) : null}
                <Input
                  label={L.specificDate}
                  value={read(schedSpecificDateAtom)}
                  placeholder="2026-12-25"
                  onChange={(v) => set(schedSpecificDateAtom, v)}
                />
                <Button
                  size="sm"
                  disabled={busy}
                  onPress={() => {
                    const days = read(schedDaysAtom);
                    const weekdays = ([0, 1, 2, 3, 4, 5, 6] as Weekday[]).filter((d) => days[d]);
                    const specDate = read(schedSpecificDateAtom).trim();
                    const allDay = read(schedAllDayAtom);
                    const rule: ScheduleRule = {
                      id: `sched_${Date.now()}`,
                      name: read(schedNameAtom).trim() || 'Schedule',
                      enabled: true,
                      targetProviders: [read(schedProviderAtom)],
                      timezone: read(schedTzAtom).trim() || 'Asia/Tokyo',
                      ...(specDate ? { specificDates: [specDate] } : { weekdays }),
                      ...(allDay
                        ? { allDay: true }
                        : {
                            startTime: read(schedStartAtom).trim(),
                            endTime: read(schedEndAtom).trim(),
                          }),
                    };
                    void callWorker('schedule.upsert', rule);
                  }}
                >
                  {L.addRule}
                </Button>
              </Stack>
            </Card>

            {snap.config.scheduleRules.map((r) => (
              <Card key={r.id} title={r.name}>
                <Row justify="between" align="center">
                  <Text size="sm">
                    {(r.targetProviders ?? ['*']).join(',')} | {r.timezone} |{' '}
                    {r.allDay ? 'All-Day' : `${r.startTime}-${r.endTime}`}
                  </Text>
                  <Button
                    size="xs"
                    variant="ghost"
                    tone="danger"
                    onPress={() => void callWorker('schedule.delete', r.id)}
                  >
                    {L.delete}
                  </Button>
                </Row>
              </Card>
            ))}
          </Stack>
        </Tab>

        {/* TAB 4: SUPPORT MATRIX */}
        <Tab value="matrix" label={L.tabMatrix} icon="layers">
          <Stack gap="md">
            <Callout tone="neutral">{L.matrixNote}</Callout>
            <KeyValue
              label="Legacy Skill Coexistence"
              items={[
                {
                  label: 'com.devdoglab.usage-guard.host',
                  value: snap.legacyConflict.active ? 'ACTIVE (Conflict Guard On)' : 'Inactive',
                  tone: snap.legacyConflict.active ? 'warning' : 'success',
                },
                {
                  label: 'Reason',
                  value: snap.legacyConflict.reason,
                },
              ]}
            />
            <Table
              label={L.matrixCard}
              columns={[
                { key: 'name', label: 'Agent / Provider', width: 'md' },
                { key: 'usage', label: 'Usage Support', width: 'sm' },
                { key: 'control', label: 'Control Support', width: 'sm' },
              ]}
              rows={snap.supportMatrix.map((entry) => ({
                key: entry.id,
                cells: {
                  name: entry.displayName,
                  usage: `${entry.usageSupport.supported ? 'Yes' : 'No'} (${entry.usageSupport.tier})`,
                  control: `${entry.controlSupport.activeInterrupt ? 'Yes' : 'Read-Only'} (${entry.controlSupport.tier})`,
                },
              }))}
            />
          </Stack>
        </Tab>

        {/* TAB 5: AUDIT LOG */}
        <Tab value="audit" label={L.tabAudit} icon="file-text">
          <Stack gap="md">
            <Row justify="end">
              <Button
                size="sm"
                variant="outline"
                tone="danger"
                disabled={busy}
                onPress={() => void callWorker('audit.clear')}
              >
                {L.clearAudit}
              </Button>
            </Row>
            {snap.auditEntries.length === 0 ? (
              <EmptyState title={L.noAudit} icon="file-text" />
            ) : (
              <Table
                label={L.auditCard}
                columns={[
                  { key: 'time', label: 'Time', width: 'sm' },
                  { key: 'kind', label: 'Event', width: 'sm' },
                  { key: 'target', label: 'Target', width: 'sm' },
                  { key: 'outcome', label: 'Outcome', width: 'md' },
                ]}
                rows={[...snap.auditEntries].reverse().slice(0, 100).map((e, idx) => ({
                  key: `${e.timestamp}_${idx}`,
                  cells: {
                    time: { type: 'relative', at: e.timestamp, format: 'short' },
                    kind: `${e.eventKind}${e.dryRun ? ' [dry]' : ''}`,
                    target: e.targetRef,
                    outcome: e.outcome,
                  },
                }))}
              />
            )}
          </Stack>
        </Tab>
      </Tabs>
    </Stack>
  );
}
