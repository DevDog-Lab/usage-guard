/**
 * Automatic Generation Rotation State Machine (REQ-02), Shared Safety Priority Gate (REQ-06),
 * Persistent Coordinator↔Run↔Project↔Generation Registry (Gap #1), and Worker Generation Policy.
 *
 * Pure, deterministic, crash-safe state machine with zero Node I/O, zero AI calls,
 * and zero Orca runtime dependencies.
 */

import type { TaskRelatedness } from './context-types.ts';
import {
  isValidSwitchHistoryEntry,
  isValidSwitchOriginRecord,
  makeSwitchOriginKey,
  MAX_SWITCH_HISTORY_ENTRIES,
  type RequestedSwitchTarget,
  type SwitchHistoryEntry,
  type SwitchOriginRecord,
  type SwitchTriggerKind,
} from './coordinator-switch.ts';
import type { AgentSurface, PolicyEvaluation } from './types.ts';

// ---------------------------------------------------------------------------
// 1. Persistent Coordinator ↔ Run ↔ Project ↔ Generation Registry (Gap #1)
// ---------------------------------------------------------------------------

export type CoordinatorBindingStatus = 'active' | 'draining' | 'fenced' | 'retired';

export type EffortSupportKind = 'supported' | 'unsupported_fixed' | 'unknown';

export type EffortVerificationStatus = 'verified' | 'admitted_only' | 'unverified';

export type FieldVerificationProvenance =
  | 'observed_runtime'
  | 'admitted_launch'
  | 'configured_intent'
  | 'inferred_usage'
  | 'unavailable';

export type PostLaunchVerificationField =
  | 'sessionId'
  | 'worktreeId'
  | 'harness'
  | 'provider'
  | 'accountFingerprint'
  | 'model'
  | 'effort';

export interface FieldVerificationDetail {
  readonly field: PostLaunchVerificationField;
  readonly expected: string | null;
  readonly observed: string | null;
  readonly matched: boolean;
  readonly provenance: FieldVerificationProvenance;
}

export type PostLaunchVerificationLevel =
  | 'verified'
  | 'admitted_only'
  | 'configured_only'
  | 'inferred_only'
  | 'unverified';

export interface PostLaunchSettingsCheckInput {
  readonly sessionId: string | null;
  readonly worktreeId: string | null;
  readonly harness: string | null;
  readonly provider?: string | null;
  readonly accountFingerprint?: string | null;
  readonly model: string | null;
  readonly effort: string | null;
  readonly effortVerificationStatus?: EffortVerificationStatus;
  readonly fieldProvenance?: Partial<
    Record<PostLaunchVerificationField, FieldVerificationProvenance>
  >;
}

export interface PostLaunchSettingsCheckResult {
  readonly ok: boolean;
  readonly mismatches: readonly string[];
  readonly missingRequiredFields: readonly string[];
  readonly inferredOnlyFields: readonly string[];
  readonly configuredOnlyFields: readonly string[];
  readonly fieldVerifications: readonly FieldVerificationDetail[];
  readonly verificationLevel: PostLaunchVerificationLevel;
  readonly checkedFields: readonly string[];
}

export interface CoordinatorGenerationBinding {
  readonly projectId: string;
  readonly projectName?: string | null;
  readonly workspaceName?: string | null;
  readonly worktreeId: string;
  readonly runId: string;
  readonly coordinatorSessionId: string | null;
  readonly coordinatorHandle: string | null;
  readonly harness: string;
  readonly provider: string;
  readonly accountFingerprint: string | null;
  readonly model: string | null;
  readonly effort: string | null;
  readonly effortSupport?: EffortSupportKind;
  readonly surface: AgentSurface;
  readonly generation: number;
  readonly status: CoordinatorBindingStatus;
  readonly updatedAt: number;
}

export function makeCoordinatorBindingKey(projectId: string, runId: string): string {
  return `${projectId}::${runId}`;
}

// ---------------------------------------------------------------------------
// 2. Shared Safety Priority Gate (REQ-06)
// ---------------------------------------------------------------------------

export const SAFETY_GATE_PRECEDENCE = [
  'manual_pause',
  'legacy_conflict',
  'quota_latch',
  'schedule_stop',
  'stale_safety',
  'dry_run',
  'project_opt_in_not_active',
  'capability_unsupported',
] as const;

export type SafetyGateReason =
  | (typeof SAFETY_GATE_PRECEDENCE)[number]
  | 'target_provider_unavailable';

const EXTENDED_SAFETY_GATE_PRECEDENCE: readonly SafetyGateReason[] = [
  'manual_pause',
  'legacy_conflict',
  'quota_latch',
  'schedule_stop',
  'stale_safety',
  'target_provider_unavailable',
  'dry_run',
  'project_opt_in_not_active',
  'capability_unsupported',
];

export type SafetyGateOperation = 'rotation' | 'migration' | 'deferred_resume';

export type ProjectContextGuardMode = 'observe_only' | 'dry_run' | 'active' | 'paused';

const HARD_STOP_REASONS: ReadonlySet<SafetyGateReason> = new Set<SafetyGateReason>([
  'manual_pause',
  'legacy_conflict',
  'quota_latch',
  'schedule_stop',
  'stale_safety',
  'target_provider_unavailable',
]);

export interface SharedSafetyGateInput {
  readonly operation: SafetyGateOperation;
  readonly manualPaused: boolean;
  readonly legacyConflictActive: boolean;
  readonly quotaLatched: boolean;
  readonly scheduleStopped: boolean;
  readonly staleSafetyActive: boolean;
  readonly dryRun: boolean;
  readonly projectMode: ProjectContextGuardMode;
  readonly projectAllowAutoRotation?: boolean;
  readonly projectApprovedMigration?: boolean;
  readonly capabilitySupported: boolean;
  /** When true, source-provider quota/schedule stops do not block switching to a healthy target. */
  readonly isCrossProviderSwitch?: boolean;
  /** When true, the target provider is blocked (quota latch, schedule stop, pause, or unavailable). */
  readonly targetProviderBlocked?: boolean;
  readonly policyEvaluation?: PolicyEvaluation | null;
  readonly detail?: string;
}

export interface SharedSafetyGateResult {
  readonly allowed: boolean;
  readonly blockingReason: SafetyGateReason | null;
  readonly allBlockingReasons: readonly SafetyGateReason[];
  readonly holdBothGenerations: boolean;
  readonly detail: string;
}

/**
 * Shared safety priority gate enforced across rotation, migration, and deferred resume.
 *
 * Precedence (highest first):
 * manual_pause > legacy_conflict > quota_latch > schedule_stop > stale_safety
 *   > target_provider_unavailable > dry_run > project_opt_in_not_active > capability_unsupported
 *
 * When `isCrossProviderSwitch` is true, source-provider `quota_latch` and `schedule_stop`
 * do not block switching away to a healthy target, while `manual_pause`, `legacy_conflict`,
 * `stale_safety`, `dry_run`, and `targetProviderBlocked` always block.
 *
 * Rotation, migration, and deferred resume must NEVER clear, bypass, or override any
 * stop reason emitted by Usage Guard.
 */
export function evaluateSharedSafetyGate(input: SharedSafetyGateInput): SharedSafetyGateResult {
  const active = new Set<SafetyGateReason>();
  const isCrossProvider = input.isCrossProviderSwitch === true;

  if (input.manualPaused || input.projectMode === 'paused') {
    active.add('manual_pause');
  }
  if (input.legacyConflictActive) {
    active.add('legacy_conflict');
  }
  if (!isCrossProvider && input.quotaLatched) {
    active.add('quota_latch');
  }
  if (!isCrossProvider && input.scheduleStopped) {
    active.add('schedule_stop');
  }
  if (input.staleSafetyActive) {
    active.add('stale_safety');
  }
  if (input.targetProviderBlocked) {
    active.add('target_provider_unavailable');
  }

  // Merge active stop reasons from PolicyEvaluation if provided (OR-combined, never weakened).
  if (input.policyEvaluation) {
    for (const reason of input.policyEvaluation.activeStopReasons) {
      switch (reason.kind) {
        case 'manual_pause':
          active.add('manual_pause');
          break;
        case 'quota':
          if (!isCrossProvider) active.add('quota_latch');
          break;
        case 'schedule':
          if (!isCrossProvider) active.add('schedule_stop');
          break;
        case 'stale_safety':
          active.add('stale_safety');
          break;
      }
    }
  }

  if (input.dryRun || input.projectMode === 'dry_run') {
    active.add('dry_run');
  }

  if (input.projectMode !== 'active') {
    // Only mark opt-in not active when mode is observe_only (dry_run/paused already categorized above).
    if (input.projectMode === 'observe_only') {
      active.add('project_opt_in_not_active');
    }
  } else {
    if (input.operation === 'rotation' && input.projectAllowAutoRotation === false) {
      active.add('project_opt_in_not_active');
    }
    if (input.operation === 'migration' && input.projectApprovedMigration === false) {
      active.add('project_opt_in_not_active');
    }
  }

  if (!input.capabilitySupported) {
    active.add('capability_unsupported');
  }

  const ordered = EXTENDED_SAFETY_GATE_PRECEDENCE.filter((reason) => active.has(reason));
  const blockingReason = ordered[0] ?? null;
  const holdBothGenerations = ordered.some((r) => HARD_STOP_REASONS.has(r));

  return {
    allowed: blockingReason === null,
    blockingReason,
    allBlockingReasons: ordered,
    holdBothGenerations,
    detail:
      blockingReason === null
        ? 'allowed'
        : input.detail
          ? `${blockingReason}: ${input.detail}`
          : blockingReason,
  };
}

// ---------------------------------------------------------------------------
// 3. Rotation State Machine Types (REQ-02)
// ---------------------------------------------------------------------------

export type RotationPhase =
  | 'observing'
  | 'requested'
  | 'draining'
  | 'checkpoint_verified'
  | 'candidate_prepared'
  | 'old_fenced'
  | 'new_active'
  | 'cleanup_pending'
  | 'committed'
  | 'blocked'
  | 'rolled_back';

export type SafeRetirementFenceCapability =
  | 'verified_hard_fence'
  | 'cooperative_now_fence'
  | 'manual_confirmation_required'
  | 'unsupported';

export interface RotationAuditEvent {
  readonly seq: number;
  readonly timestamp: number;
  readonly rotationId: string;
  readonly generation: number;
  readonly fromPhase: RotationPhase;
  readonly toPhase: RotationPhase;
  readonly eventType: string;
  readonly detail: string;
}

export interface RotationCandidateSpec {
  readonly projectId: string;
  readonly projectName?: string | null;
  readonly workspaceName?: string | null;
  readonly worktreeId: string;
  readonly harness: string;
  readonly provider: string;
  readonly accountFingerprint: string | null;
  readonly model: string | null;
  readonly effort: string | null;
  readonly effortSupport?: EffortSupportKind;
  readonly surface: AgentSurface;
  readonly handoffPath: string | null;
  readonly handoffHash: string | null;
  readonly uncommittedStateVerified: boolean;
  readonly hasUncommittedConflicts?: boolean;
  readonly safeRetirementFenceCapability: SafeRetirementFenceCapability;
  readonly launchPromptRef?: string | null;
}

export interface GenerationRotationRecord {
  readonly rotationId: string;
  readonly projectId: string;
  readonly worktreeId: string;
  readonly role: 'coordinator' | 'worker';
  readonly fromGeneration: number;
  readonly toGeneration: number;
  readonly oldRunId: string;
  readonly oldSessionId: string | null;
  readonly oldHandle: string | null;
  readonly newRunId: string | null;
  readonly newSessionId: string | null;
  readonly newHandle: string | null;
  readonly phase: RotationPhase;
  readonly priorPhaseBeforeBlock: RotationPhase | null;
  readonly blockReason: string | null;
  readonly holdReason: string | null;
  readonly rollbackReason?: string | null;
  readonly holdBothGenerations: boolean;
  readonly launchOperationId: string;
  readonly fenceRequestId: string;
  readonly launchOutcomeUncertain: boolean;
  readonly launchState?: 'none' | 'pending' | 'uncertain_failed' | 'verified';
  readonly launchAttempted: boolean;
  /** Single-shot post-launch verification bootstrap tracking (backward compatible). */
  readonly bootstrapAttempted?: boolean;
  readonly bootstrapSessionId?: string | null;
  readonly bootstrapNonce?: string | null;
  /** Option B cooperative retirement journal (backward compatible; absent on legacy records). */
  readonly retirementStopSentAt?: number | null;
  readonly retirementStopAttempts?: number;
  readonly lastRetirementStopAttemptAt?: number | null;
  /** Set when Option B cannot verify safety and falls back to Option A manual confirmation. */
  readonly fallbackToManualReason?: string | null;
  /**
   * Operator-supplied handoff location for the successor. Journaled at request time because the
   * candidate is normally prepared on a later tick, once the drain completes (backward compatible;
   * absent on legacy records).
   */
  readonly requestedHandoffPath?: string | null;
  readonly requestedHandoffHash?: string | null;
  /** Optional auto-switching metadata (backward compatible; absent on legacy records). */
  readonly switchTriggerKind?: SwitchTriggerKind;
  readonly switchRuleId?: string | null;
  readonly requestedTarget?: RequestedSwitchTarget | null;
  readonly oldGenerationFenced: boolean;
  readonly operatorFenceConfirmed: boolean;
  readonly carriedBacklogTaskIds: readonly string[];
  readonly completedTaskIds: readonly string[];
  readonly carriedDependencies: Record<string, readonly string[]>;
  readonly candidate: RotationCandidateSpec | null;
  readonly postLaunchVerification?: PostLaunchSettingsCheckResult | null;
  readonly events: readonly RotationAuditEvent[];
  readonly createdAt: number;
  readonly updatedAt: number;
}

export type StrictListResult<T> =
  | { readonly ok: true; readonly items: readonly T[] }
  | { readonly ok: false; readonly error: string };

export interface DrainWorkerEntry {
  readonly dispatchId: string;
  readonly runId: string;
  readonly taskId: string | null;
  readonly parentDispatchId?: string | null;
  readonly outcome: string | null;
  readonly activity: string | null;
  readonly liveness: string | null;
  readonly keepOpen?: boolean;
  readonly inFlightVerification?: boolean;
}

export interface DrainSessionEntry {
  readonly orcaSessionId: string;
  readonly state: string | null;
}

export interface DrainTaskEntry {
  readonly id: string;
  readonly status: string;
  readonly dependsOn?: readonly string[];
  readonly title?: string;
}

export interface DrainGateEntry {
  readonly id: string;
  readonly taskId: string | null;
  readonly status: string;
  readonly title?: string;
}

export interface DispatchFenceEntry {
  readonly rotationId: string;
  readonly generation: number;
  readonly runId: string | null;
  readonly sessionId: string | null;
  readonly terminalId: string | null;
  readonly workspaceId: string | null;
  readonly agent: string | null;
  readonly scope: 'old_generation' | 'both_generations' | 'uncertain_launch';
  readonly reason: string;
}

export interface RotationFenceCheckTarget {
  readonly terminalId?: string | undefined;
  readonly sessionId?: string | null | undefined;
  readonly workspaceId?: string | null | undefined;
  readonly agent?: string | undefined;
  readonly runId?: string | null | undefined;
  readonly taskId?: string | null | undefined;
  readonly dispatchId?: string | null | undefined;
}

export interface RotationTransitionResult {
  readonly ok: boolean;
  readonly record: GenerationRotationRecord | null;
  readonly reason: string;
  readonly idempotentReplay?: boolean;
  readonly pendingWorkerDispatchIds?: readonly string[];
  readonly openGateIds?: readonly string[];
  readonly preservedKeepOpenDispatchIds?: readonly string[];
}

export interface RequestRotationInput {
  readonly rotationId: string;
  readonly projectId: string;
  readonly worktreeId: string;
  readonly role: 'coordinator' | 'worker';
  readonly oldRunId: string;
  readonly oldSessionId: string | null;
  readonly oldHandle: string | null;
  readonly fromGeneration: number;
  readonly launchOperationId: string;
  readonly fenceRequestId: string;
  readonly safetyGate: SharedSafetyGateInput;
  /** Optional handoff location for the successor (bounded and sanitized; see the record fields). */
  readonly requestedHandoffPath?: string;
  readonly requestedHandoffHash?: string;
  /** Optional auto-switching metadata (backward compatible). */
  readonly switchTriggerKind?: SwitchTriggerKind;
  readonly switchRuleId?: string | null;
  readonly requestedTarget?: RequestedSwitchTarget | null;
  readonly now: number;
}

export interface DrainCheckInput {
  readonly rotationId: string;
  readonly generation: number;
  readonly safetyGate: SharedSafetyGateInput;
  readonly workerListResult: StrictListResult<DrainWorkerEntry>;
  readonly sessionListResult: StrictListResult<DrainSessionEntry>;
  readonly taskListResult: StrictListResult<DrainTaskEntry>;
  readonly gateListResult: StrictListResult<DrainGateEntry>;
  readonly pendingQuestionsCount?: number;
  readonly inFlightVerification?: boolean;
  readonly now: number;
}

export interface PrepareCandidateInput {
  readonly rotationId: string;
  readonly generation: number;
  readonly safetyGate: SharedSafetyGateInput;
  readonly candidate: RotationCandidateSpec;
  readonly now: number;
}

export interface FenceOldGenerationInput {
  readonly rotationId: string;
  readonly generation: number;
  readonly safetyGate: SharedSafetyGateInput;
  readonly fenceVerified: boolean;
  readonly operatorFenceConfirmed?: boolean;
  /** Live old-session state observed via a strict session list (Option B cooperative fence). */
  readonly oldSessionState?: string | null;
  readonly detail?: string;
  /** Why Option B stepped aside to Option A (recorded as `fallbackToManualReason`). */
  readonly fallbackToManualReason?: string | null;
  readonly now: number;
}

export type CandidateLaunchResult =
  | {
      readonly kind: 'launched';
      readonly newRunId: string;
      readonly newSessionId: string | null;
      readonly newHandle: string | null;
    }
  | {
      readonly kind: 'uncertain';
      readonly error: string;
      readonly operationId?: string | null;
    }
  | {
      readonly kind: 'failed';
      readonly error: string;
    };

export interface ActivateNewGenerationInput {
  readonly rotationId: string;
  readonly generation: number;
  readonly launchOperationId: string;
  readonly safetyGate: SharedSafetyGateInput;
  readonly launchResult: CandidateLaunchResult;
  readonly verifiedLaunchReceipt?: boolean;
  readonly postLaunchVerification?: PostLaunchSettingsCheckResult | null;
  readonly now: number;
}

/**
 * Bounded, control-char-free text for an operator-supplied handoff reference, or null when the
 * value is absent or unusable (the caller then falls back to its default handoff location).
 */
function normalizeHandoffReference(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  return trimmed;
}

const FENCED_ACTIVE_PHASES: ReadonlySet<RotationPhase> = new Set<RotationPhase>([
  'draining',
  'checkpoint_verified',
  'candidate_prepared',
  'old_fenced',
  'new_active',
  'cleanup_pending',
  'blocked',
]);

const TERMINAL_TASK_STATUSES: ReadonlySet<string> = new Set([
  'completed',
  'done',
  'succeeded',
  'cancelled',
  'canceled',
  'abandoned',
]);

const CLOSED_GATE_STATUSES: ReadonlySet<string> = new Set([
  'resolved',
  'closed',
  'approved',
  'rejected',
  'cancelled',
  'canceled',
]);

function isGateOpenForDrain(status: string | null | undefined): boolean {
  if (typeof status !== 'string') return true;
  const normalized = status.trim().toLowerCase();
  if (!normalized) return true;
  return !CLOSED_GATE_STATUSES.has(normalized);
}

const VERIFIED_NON_WORKING_SESSION_STATES: ReadonlySet<string> = new Set([
  'idle',
  'stopped',
  'exited',
  'closed',
  'missing',
  'done',
  'not_found',
]);

/**
 * True only when a strictly listed old-session state proves the old coordinator is NOT working.
 * Shared by the engine (fence decision) and the runtime (retirement re-check) so both agree.
 */
export function isVerifiedNonWorkingSessionState(
  state: string | null | undefined,
): state is string {
  return typeof state === 'string' && VERIFIED_NON_WORKING_SESSION_STATES.has(state);
}

/**
 * Option B cooperative retirement: asks the old Native Chat coordinator to stop on its own
 * (`orca agent send --now`). The prompt must make the old coordinator end its turn WITHOUT
 * dispatching anything, so the next strict session list can verify a non-working state.
 */
export const COORDINATOR_RETIREMENT_PROMPT =
  'Usage Guard によるコーディネーターの世代交代（引継ぎ）です。あなたのこのスレッドは退役済みのコーディネーターとして扱われ、以後は自動では再開されません。' +
  '今すぐ安全に停止してください: 新しい Task の dispatch・Worker の起動・メッセージの送信を行わず、進行中の処理を安全な区切りで終え、追加の作業をせずにこのターンを終了してください。' +
  '引継ぎ内容は後継のコーディネーターが引き取ります。\n' +
  'Usage Guard generation rotation: this coordinator thread is RETIRED and will never be auto-resumed. ' +
  'Stop now: dispatch no new tasks or workers, send no messages, finish what is in flight at a safe point, ' +
  'and end this turn without further work. A successor coordinator takes over.';

/** Maximum `--now` retirement stop attempts before Option B falls back to Option A. */
export const COOPERATIVE_RETIREMENT_MAX_STOP_ATTEMPTS = 2;
/** Minimum interval between `--now` retirement stop attempts. */
export const COOPERATIVE_RETIREMENT_STOP_RETRY_INTERVAL_MS = 60_000;
/** Default cooldown after a failed/rolled-back autonomous rotation before retrying. */
export const DEFAULT_ROTATION_FAILURE_COOLDOWN_MS = 15 * 60_000;
/** Consecutive same-reason failures that trip the autonomous rotation circuit breaker. */
export const DEFAULT_ROTATION_CIRCUIT_BREAKER_THRESHOLD = 2;

export type FallbackToManualReason =
  | 'old_session_id_unresolved'
  | 'old_session_state_unverified'
  | 'old_session_still_working_after_stop'
  | 'retirement_stop_send_failed'
  | 'retirement_stop_unconfirmed';

const SETTLED_WORKER_OUTCOMES: ReadonlySet<string> = new Set([
  'succeeded',
  'failed',
  'stopped',
  'cancelled',
  'canceled',
  'completed',
  'abandoned',
]);

const BUSY_ACTIVITIES: ReadonlySet<string> = new Set([
  'working',
  'running',
  'busy',
  'verifying',
  'starting',
]);

function isWorkerActiveForDrain(w: DrainWorkerEntry): boolean {
  if (w.inFlightVerification === true) return true;
  if (w.outcome === null || w.outcome === 'in_progress' || w.outcome === 'pending') {
    return true;
  }
  if (!SETTLED_WORKER_OUTCOMES.has(w.outcome)) {
    return true;
  }
  if (w.liveness === 'live' && w.activity !== null && BUSY_ACTIVITIES.has(w.activity)) {
    return true;
  }
  return false;
}

function collectRunAndDescendantWorkers(
  allWorkers: readonly DrainWorkerEntry[],
  oldRunId: string,
): readonly DrainWorkerEntry[] {
  const includedIds = new Set<string>();
  const included: DrainWorkerEntry[] = [];

  for (const w of allWorkers) {
    if (w.runId === oldRunId) {
      includedIds.add(w.dispatchId);
      included.push(w);
    }
  }

  // BFS over parentDispatchId chains so nested descendant workers spawned across runs are drained too.
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const w of allWorkers) {
      if (includedIds.has(w.dispatchId)) continue;
      if (w.parentDispatchId && includedIds.has(w.parentDispatchId)) {
        includedIds.add(w.dispatchId);
        included.push(w);
        expanded = true;
      }
    }
  }

  return included;
}

function trimSwitchHistory(entries: readonly SwitchHistoryEntry[]): SwitchHistoryEntry[] {
  if (entries.length <= MAX_SWITCH_HISTORY_ENTRIES) {
    return [...entries];
  }
  const result = [...entries];

  // Protect the newest committed entry and newest failure entry (failed/rolled_back/held) per project.
  const protectedIndices = new Set<number>();
  const seenCommittedByProject = new Set<string>();
  const seenFailureByProject = new Set<string>();
  for (let i = result.length - 1; i >= 0; i -= 1) {
    const e = result[i]!;
    if (e.outcome === 'committed' && !seenCommittedByProject.has(e.projectId)) {
      seenCommittedByProject.add(e.projectId);
      protectedIndices.add(i);
    } else if (
      (e.outcome === 'failed' || e.outcome === 'rolled_back' || e.outcome === 'held') &&
      !seenFailureByProject.has(e.projectId)
    ) {
      seenFailureByProject.add(e.projectId);
      protectedIndices.add(i);
    }
  }

  let excess = result.length - MAX_SWITCH_HISTORY_ENTRIES;
  const toRemove = new Set<number>();

  // Pass 1: evict oldest 'blocked' entries first.
  for (let i = 0; i < result.length && excess > 0; i += 1) {
    if (result[i]!.outcome === 'blocked') {
      toRemove.add(i);
      excess -= 1;
    }
  }

  // Pass 2: evict oldest non-protected entries.
  for (let i = 0; i < result.length && excess > 0; i += 1) {
    if (!toRemove.has(i) && !protectedIndices.has(i)) {
      toRemove.add(i);
      excess -= 1;
    }
  }

  // Pass 3: fallback when > MAX_SWITCH_HISTORY_ENTRIES distinct projects hold protected entries.
  for (let i = 0; i < result.length && excess > 0; i += 1) {
    if (!toRemove.has(i)) {
      toRemove.add(i);
      excess -= 1;
    }
  }

  return result.filter((_, idx) => !toRemove.has(idx));
}

function appendEvent(
  record: GenerationRotationRecord,
  toPhase: RotationPhase,
  eventType: string,
  detail: string,
  now: number,
  generationOverride?: number,
): readonly RotationAuditEvent[] {
  const nextSeq = record.events.length + 1;
  const event: RotationAuditEvent = {
    seq: nextSeq,
    timestamp: now,
    rotationId: record.rotationId,
    generation: generationOverride ?? record.fromGeneration,
    fromPhase: record.phase,
    toPhase,
    eventType,
    detail,
  };
  return [...record.events, event];
}

export interface BuildCandidateFromBindingInput {
  readonly binding: CoordinatorGenerationBinding;
  readonly record?: Pick<GenerationRotationRecord, 'requestedTarget'> | null;
  readonly handoffPath: string | null;
  readonly handoffHash: string | null;
  readonly uncommittedStateVerified: boolean;
  readonly hasUncommittedConflicts?: boolean;
  readonly safeRetirementFenceCapability: SafeRetirementFenceCapability;
  readonly launchPromptRef?: string | null;
}

/**
 * Builds a RotationCandidateSpec from an active coordinator binding, honoring
 * `record.requestedTarget` when performing a cross-target / cross-provider switch so
 * candidate integrity and post-launch verification check the ACTUAL target.
 */
export function buildCandidateFromBinding(
  input: BuildCandidateFromBindingInput,
): RotationCandidateSpec {
  const { binding, record } = input;
  const target = record?.requestedTarget ?? null;
  const effortSupport: EffortSupportKind = target
    ? (target.effortSupport ?? 'unknown')
    : (binding.effortSupport ?? 'unknown');
  const rawEffort = target ? target.effort : binding.effort;

  return {
    projectId: binding.projectId,
    ...(binding.projectName !== undefined ? { projectName: binding.projectName } : {}),
    ...(binding.workspaceName !== undefined ? { workspaceName: binding.workspaceName } : {}),
    worktreeId: binding.worktreeId,
    harness: target ? target.harness : binding.harness,
    provider: target ? target.provider : binding.provider,
    accountFingerprint: target ? target.accountFingerprint : binding.accountFingerprint,
    model: target ? target.model : binding.model,
    effort: effortSupport === 'unsupported_fixed' ? null : rawEffort,
    effortSupport,
    surface: binding.surface,
    handoffPath: input.handoffPath,
    handoffHash: input.handoffHash,
    uncommittedStateVerified: input.uncommittedStateVerified,
    ...(input.hasUncommittedConflicts !== undefined
      ? { hasUncommittedConflicts: input.hasUncommittedConflicts }
      : {}),
    safeRetirementFenceCapability: input.safeRetirementFenceCapability,
    ...(input.launchPromptRef !== undefined ? { launchPromptRef: input.launchPromptRef } : {}),
  };
}

export function validateCandidateIntegrity(candidate: RotationCandidateSpec): string | null {
  if (!candidate.projectId.trim()) return 'missing_project_id';
  if (!candidate.worktreeId.trim()) return 'missing_worktree_id';
  const harness = candidate.harness.trim();
  if (!harness || harness.toLowerCase() === 'unknown') return 'missing_harness';
  const provider = candidate.provider.trim();
  if (!provider || provider.toLowerCase() === 'unknown') return 'missing_provider';
  const model = typeof candidate.model === 'string' ? candidate.model.trim() : '';
  if (!model) return 'missing_model';
  const effortSupport: EffortSupportKind = candidate.effortSupport ?? 'unknown';
  const hasEffort =
    typeof candidate.effort === 'string' && candidate.effort.trim().length > 0;
  if (effortSupport === 'unsupported_fixed') {
    if (candidate.effort !== null && candidate.effort !== undefined && hasEffort) {
      return 'effort_unsupported_by_model';
    }
  } else if (!hasEffort) {
    return 'missing_effort_or_unverified';
  }
  if (!candidate.handoffPath || !candidate.handoffPath.trim()) return 'missing_handoff_path';
  if (!candidate.handoffHash || !candidate.handoffHash.trim()) return 'missing_handoff_hash';
  if (!candidate.uncommittedStateVerified) return 'uncommitted_state_unverified';
  if (candidate.hasUncommittedConflicts === true) return 'uncommitted_conflicts_present';
  return null;
}

const INFERRED_FIELD_REASON: Record<PostLaunchVerificationField, string> = {
  sessionId: 'inferred_session_id',
  worktreeId: 'inferred_worktree_id',
  harness: 'inferred_harness',
  provider: 'inferred_provider',
  accountFingerprint: 'inferred_account_fingerprint',
  model: 'inferred_model',
  effort: 'inferred_effort',
};

const CONFIGURED_ONLY_FIELD_REASON: Record<PostLaunchVerificationField, string> = {
  sessionId: 'configured_only_session_id',
  worktreeId: 'configured_only_worktree_id',
  harness: 'configured_only_harness',
  provider: 'configured_only_provider',
  accountFingerprint: 'configured_only_account_fingerprint',
  model: 'configured_only_model',
  effort: 'configured_only_effort',
};

const UNAVAILABLE_FIELD_REASON: Record<PostLaunchVerificationField, string> = {
  sessionId: 'missing_session_id',
  worktreeId: 'missing_worktree_id',
  harness: 'missing_harness',
  provider: 'missing_or_unknown_provider',
  accountFingerprint: 'missing_account_fingerprint',
  model: 'missing_model',
  effort: 'effort_unverified',
};

/**
 * Verifies observed launched session settings against the prepared candidate spec.
 * Strictly fail-closed: missing, unverified, or usage-inferred required fields NEVER pass as OK,
 * and aggregate verificationLevel equals the weakest provenance across all required fields.
 */
export function verifyLaunchedSessionSettings(
  candidate: RotationCandidateSpec,
  observed: PostLaunchSettingsCheckInput,
): PostLaunchSettingsCheckResult {
  const mismatches: string[] = [];
  const missingRequiredFields: string[] = [];
  const checkedFields: string[] = ['sessionId'];
  const fieldVerifications: FieldVerificationDetail[] = [];
  const fp = observed.fieldProvenance;

  const observedSessionId =
    typeof observed.sessionId === 'string' ? observed.sessionId.trim() : '';
  if (!observedSessionId) {
    missingRequiredFields.push('missing_session_id');
    mismatches.push('missing_session_id');
  }
  fieldVerifications.push({
    field: 'sessionId',
    expected: null,
    observed: observedSessionId || null,
    matched: Boolean(observedSessionId),
    provenance: !observedSessionId ? 'unavailable' : (fp?.sessionId ?? 'observed_runtime'),
  });

  checkedFields.push('worktreeId');
  const observedWorktreeId =
    typeof observed.worktreeId === 'string' ? observed.worktreeId.trim() : '';
  const expectedWorktreeId = candidate.worktreeId.trim();
  const worktreeMatched = Boolean(observedWorktreeId && observedWorktreeId === expectedWorktreeId);
  if (!observedWorktreeId) {
    missingRequiredFields.push('missing_worktree_id');
  } else if (!worktreeMatched) {
    mismatches.push(
      `worktree_mismatch:expected=${expectedWorktreeId},observed=${observedWorktreeId}`,
    );
  }
  fieldVerifications.push({
    field: 'worktreeId',
    expected: expectedWorktreeId,
    observed: observedWorktreeId || null,
    matched: worktreeMatched,
    provenance: !observedWorktreeId ? 'unavailable' : (fp?.worktreeId ?? 'observed_runtime'),
  });

  checkedFields.push('harness');
  const observedHarness =
    typeof observed.harness === 'string' ? observed.harness.trim() : '';
  const expectedHarness = candidate.harness.trim();
  const harnessMatched = Boolean(
    observedHarness && observedHarness.toLowerCase() === expectedHarness.toLowerCase(),
  );
  if (!observedHarness) {
    missingRequiredFields.push('missing_harness');
  } else if (!harnessMatched) {
    mismatches.push(
      `harness_mismatch:expected=${expectedHarness},observed=${observedHarness}`,
    );
  }
  fieldVerifications.push({
    field: 'harness',
    expected: expectedHarness,
    observed: observedHarness || null,
    matched: harnessMatched,
    provenance: !observedHarness ? 'unavailable' : (fp?.harness ?? 'observed_runtime'),
  });

  checkedFields.push('provider');
  const observedProvider =
    typeof observed.provider === 'string' ? observed.provider.trim() : '';
  const expectedProvider = candidate.provider.trim();
  const providerPresent = Boolean(observedProvider && observedProvider.toLowerCase() !== 'unknown');
  const providerMatched = Boolean(
    providerPresent && observedProvider.toLowerCase() === expectedProvider.toLowerCase(),
  );
  if (!providerPresent) {
    missingRequiredFields.push('missing_or_unknown_provider');
  } else if (!providerMatched) {
    mismatches.push(
      `provider_mismatch:expected=${expectedProvider},observed=${observedProvider}`,
    );
  }
  fieldVerifications.push({
    field: 'provider',
    expected: expectedProvider,
    observed: providerPresent ? observedProvider : null,
    matched: providerMatched,
    provenance: !providerPresent ? 'unavailable' : (fp?.provider ?? 'observed_runtime'),
  });

  // [P2-1] Always require and verify accountFingerprint, even when candidate.accountFingerprint is empty.
  checkedFields.push('accountFingerprint');
  const expectedAccount =
    typeof candidate.accountFingerprint === 'string' ? candidate.accountFingerprint.trim() : '';
  const observedAccount =
    typeof observed.accountFingerprint === 'string' ? observed.accountFingerprint.trim() : '';
  const accountMatched = Boolean(
    observedAccount && (!expectedAccount || observedAccount === expectedAccount),
  );
  if (!observedAccount) {
    missingRequiredFields.push('missing_account_fingerprint');
  } else if (expectedAccount && observedAccount !== expectedAccount) {
    mismatches.push(
      `account_mismatch:expected=${expectedAccount},observed=${observedAccount}`,
    );
  }
  fieldVerifications.push({
    field: 'accountFingerprint',
    expected: expectedAccount || null,
    observed: observedAccount || null,
    matched: accountMatched,
    provenance: !observedAccount ? 'unavailable' : (fp?.accountFingerprint ?? 'observed_runtime'),
  });

  checkedFields.push('model');
  const observedModel = typeof observed.model === 'string' ? observed.model.trim() : '';
  const expectedModel = (candidate.model ?? '').trim();
  const modelMatched = Boolean(observedModel && observedModel === expectedModel);
  if (!observedModel) {
    missingRequiredFields.push('missing_model');
  } else if (!modelMatched) {
    mismatches.push(
      `model_mismatch:expected=${expectedModel || 'none'},observed=${observedModel}`,
    );
  }
  fieldVerifications.push({
    field: 'model',
    expected: expectedModel || null,
    observed: observedModel || null,
    matched: modelMatched,
    provenance: !observedModel ? 'unavailable' : (fp?.model ?? 'observed_runtime'),
  });

  const effortSupport: EffortSupportKind = candidate.effortSupport ?? 'unknown';
  const observedEffort =
    typeof observed.effort === 'string' ? observed.effort.trim() : '';
  checkedFields.push('effort');
  let effortExpected: string | null = null;
  let effortMatched = false;
  let effortProvenance: FieldVerificationProvenance;
  if (effortSupport === 'unsupported_fixed') {
    effortMatched = !observedEffort;
    if (observedEffort) {
      mismatches.push(`unexpected_effort_for_fixed_model:observed=${observedEffort}`);
    }
    const derivedFixed: FieldVerificationProvenance =
      observed.effortVerificationStatus === 'unverified'
        ? 'unavailable'
        : observed.effortVerificationStatus === 'admitted_only'
          ? 'admitted_launch'
          : 'observed_runtime';
    effortProvenance = fp?.effort ?? derivedFixed;
  } else {
    const expectedEffort = (candidate.effort ?? '').trim();
    effortExpected = expectedEffort || null;
    if (!observedEffort) {
      missingRequiredFields.push('missing_effort_or_unverified');
    } else if (observedEffort.toLowerCase() !== expectedEffort.toLowerCase()) {
      mismatches.push(
        `effort_mismatch:expected=${expectedEffort || 'none'},observed=${observedEffort}`,
      );
    } else {
      effortMatched = true;
    }

    const derivedEffort: FieldVerificationProvenance = !observedEffort
      ? 'unavailable'
      : observed.effortVerificationStatus === 'verified'
        ? 'observed_runtime'
        : observed.effortVerificationStatus === 'admitted_only'
          ? 'admitted_launch'
          : 'unavailable';
    effortProvenance = fp?.effort ?? derivedEffort;
    if (effortProvenance === 'unavailable') {
      missingRequiredFields.push('effort_unverified');
    }
  }
  fieldVerifications.push({
    field: 'effort',
    expected: effortExpected,
    observed: observedEffort || null,
    matched: effortMatched,
    provenance: effortProvenance,
  });

  // [P1-4] & [P2-1] Collect usage-inferred, configured-only, and unavailable fields across ALL required checks.
  const requiredDetails = fieldVerifications;
  const inferredOnlyFields: string[] = [];
  const configuredOnlyFields: string[] = [];
  for (const detail of requiredDetails) {
    if (detail.provenance === 'inferred_usage') {
      inferredOnlyFields.push(INFERRED_FIELD_REASON[detail.field]);
    } else if (detail.provenance === 'configured_intent') {
      configuredOnlyFields.push(CONFIGURED_ONLY_FIELD_REASON[detail.field]);
    } else if (
      detail.provenance === 'unavailable' &&
      detail.field !== 'effort' &&
      !missingRequiredFields.includes(UNAVAILABLE_FIELD_REASON[detail.field])
    ) {
      missingRequiredFields.push(UNAVAILABLE_FIELD_REASON[detail.field]);
    }
  }

  let verificationLevel: PostLaunchVerificationLevel;
  if (mismatches.length > 0 || missingRequiredFields.length > 0) {
    verificationLevel = 'unverified';
  } else if (inferredOnlyFields.length > 0) {
    verificationLevel = 'inferred_only';
  } else if (configuredOnlyFields.length > 0) {
    verificationLevel = 'configured_only';
  } else if (requiredDetails.some((d) => d.provenance === 'admitted_launch')) {
    verificationLevel = 'admitted_only';
  } else if (requiredDetails.every((d) => d.provenance === 'observed_runtime')) {
    verificationLevel = 'verified';
  } else {
    verificationLevel = 'unverified';
  }

  return {
    ok:
      mismatches.length === 0 &&
      missingRequiredFields.length === 0 &&
      inferredOnlyFields.length === 0 &&
      configuredOnlyFields.length === 0,
    mismatches,
    missingRequiredFields,
    inferredOnlyFields,
    configuredOnlyFields,
    fieldVerifications,
    verificationLevel,
    checkedFields,
  };
}

// ---------------------------------------------------------------------------
// 4. GenerationRotationEngine
// ---------------------------------------------------------------------------

export interface GenerationRotationEngineState {
  readonly coordinatorGenerations: Record<string, CoordinatorGenerationBinding>;
  readonly activeRotations: Record<string, GenerationRotationRecord>;
  readonly retiredRunIds?: readonly string[];
  /** Old coordinator sessions permanently fenced after retirement (anti dual-execution fence). */
  readonly retiredSessionIds?: readonly string[];
  /** Original coordinator targets preserved across switches for quota-reset auto-return. */
  readonly switchOrigins?: Record<string, SwitchOriginRecord>;
  /** Bounded audit log of coordinator switch attempts/outcomes (max 50 entries). */
  readonly switchHistory?: readonly SwitchHistoryEntry[];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isTargetChanged(
  from: CoordinatorGenerationBinding | null,
  to: RotationCandidateSpec | null,
): boolean {
  if (!from || !to) return false;
  if (from.harness.trim().toLowerCase() !== to.harness.trim().toLowerCase()) return true;
  if (from.provider.trim().toLowerCase() !== to.provider.trim().toLowerCase()) return true;
  if ((from.accountFingerprint ?? '') !== (to.accountFingerprint ?? '')) return true;
  if ((from.model ?? '').trim().toLowerCase() !== (to.model ?? '').trim().toLowerCase()) return true;
  if ((from.effort ?? '').trim().toLowerCase() !== (to.effort ?? '').trim().toLowerCase()) return true;
  return false;
}

/**
 * Deterministic, crash-safe Automatic Generation Rotation state machine.
 *
 * Core invariants:
 * - Coordinator bindings persist across `activeWorkers === 0` (Gap #1).
 * - Strict CLI list errors (`ok: false`) NEVER look like 0 workers / vanished sessions (Gap #2).
 * - Safety gates always preempt rotation and hold BOTH generations on mid-rotation stops.
 * - Dual-execution invariant: new generation NEVER activates until old generation fence is verified.
 * - Fail-closed Native Chat fence: `manual_confirmation_required` / `unsupported` blocks before
 *   `new_active` unless verified non-working old session + explicit operator confirmation +
 *   verified launch receipt exist.
 * - Durable pre-launch journaling (`markLaunchPending`) records uncertainty before side effects.
 * - Crash/timeout/uncertain launch receipt fences entire workspace and NEVER relaunches automatically.
 * - Retired Run IDs AND retired old coordinator sessions remain permanently fenced even after `committed`.
 * - Option B (`cooperative_now_fence`): the old Native Chat coordinator is fenced automatically ONLY
 *   from a verified non-working old-session state AND `fenceVerified === true`; anything unverified
 *   falls back to Option A (`blocked` / `native_chat_hard_fence_unavailable`) for operator confirmation.
 * - Late/stale events (`generation < current` or wrong phase generation) are always rejected.
 */
export class GenerationRotationEngine {
  private readonly bindings = new Map<string, CoordinatorGenerationBinding>();
  private readonly rotations = new Map<string, GenerationRotationRecord>();
  private readonly latestRotationByProjectRun = new Map<string, string>();
  private readonly retiredRunIds = new Set<string>();
  private readonly retiredSessionIds = new Set<string>();
  /** Newly launched sessions blocked by post-launch settings mismatch or unverified settings. */
  private readonly fencedMismatchedSessionIds = new Set<string>();
  private readonly switchOrigins = new Map<string, SwitchOriginRecord>();
  private switchHistory: SwitchHistoryEntry[] = [];

  constructor(initialState?: Partial<GenerationRotationEngineState> | unknown) {
    if (isPlainRecord(initialState)) {
      this.hydrateState(initialState as Partial<GenerationRotationEngineState>);
    }
  }

  hydrateState(state: Partial<GenerationRotationEngineState> | unknown): void {
    this.bindings.clear();
    this.rotations.clear();
    this.latestRotationByProjectRun.clear();
    this.fencedMismatchedSessionIds.clear();
    // Retired sets are REPLACED only when the caller supplies them. Callers that omit them
    // (e.g. partial re-hydration) must never silently clear a permanent fence.
    const suppliedRetiredRunIds = isPlainRecord(state) ? state['retiredRunIds'] : undefined;
    if (Array.isArray(suppliedRetiredRunIds)) {
      this.retiredRunIds.clear();
    }
    const suppliedRetiredSessionIds = isPlainRecord(state) ? state['retiredSessionIds'] : undefined;
    if (Array.isArray(suppliedRetiredSessionIds)) {
      this.retiredSessionIds.clear();
    }

    if (!isPlainRecord(state)) return;

    const rawBindings = state['coordinatorGenerations'];
    if (isPlainRecord(rawBindings)) {
      for (const [key, value] of Object.entries(rawBindings)) {
        if (!isPlainRecord(value)) continue;
        if (typeof value['projectId'] !== 'string' || typeof value['runId'] !== 'string') continue;
        this.bindings.set(key, value as unknown as CoordinatorGenerationBinding);
      }
      this.pruneShadowFallbackBindings();
    }

    const rawRotations = state['activeRotations'];
    if (isPlainRecord(rawRotations)) {
      for (const [rotationId, value] of Object.entries(rawRotations)) {
        if (!isPlainRecord(value)) continue;
        if (
          typeof value['projectId'] !== 'string' ||
          typeof value['oldRunId'] !== 'string' ||
          typeof value['phase'] !== 'string'
        ) {
          continue;
        }
        const record = value as unknown as GenerationRotationRecord;
        this.rotations.set(rotationId, record);
        if (
          (record.phase === 'new_active' ||
            record.phase === 'cleanup_pending' ||
            record.phase === 'committed') &&
          record.oldRunId
        ) {
          this.retiredRunIds.add(record.oldRunId);
          if (typeof record.oldSessionId === 'string' && record.oldSessionId.trim()) {
            this.retiredSessionIds.add(record.oldSessionId.trim());
          }
        }
        if (
          record.postLaunchVerification?.ok === false ||
          record.blockReason === 'post_launch_settings_mismatch' ||
          record.blockReason === 'post_launch_settings_unverified' ||
          record.blockReason === 'bootstrap_unexpected_activity' ||
          record.rollbackReason === 'bootstrap_unexpected_activity'
        ) {
          if (typeof record.newSessionId === 'string' && record.newSessionId.trim()) {
            this.fencedMismatchedSessionIds.add(record.newSessionId.trim());
          }
          if (typeof record.newHandle === 'string' && record.newHandle.trim()) {
            this.fencedMismatchedSessionIds.add(record.newHandle.trim());
          }
          if (typeof record.bootstrapSessionId === 'string' && record.bootstrapSessionId.trim()) {
            this.fencedMismatchedSessionIds.add(record.bootstrapSessionId.trim());
          }
        }
        const prKey = makeCoordinatorBindingKey(record.projectId, record.oldRunId);
        const prevId = this.latestRotationByProjectRun.get(prKey);
        const prev = prevId ? this.rotations.get(prevId) : undefined;
        if (!prev || (record.createdAt ?? 0) >= (prev.createdAt ?? 0)) {
          this.latestRotationByProjectRun.set(prKey, rotationId);
        }
      }
    }

    const rawRetired = state['retiredRunIds'];
    if (Array.isArray(rawRetired)) {
      for (const id of rawRetired) {
        if (typeof id === 'string' && id.trim()) {
          this.retiredRunIds.add(id.trim());
        }
      }
    }

    const rawRetiredSessions = state['retiredSessionIds'];
    if (Array.isArray(rawRetiredSessions)) {
      for (const id of rawRetiredSessions) {
        if (typeof id === 'string' && id.trim()) {
          this.retiredSessionIds.add(id.trim());
        }
      }
    }

    // Replace switch origins / history only when explicitly supplied (same partial-hydration guard).
    const suppliedSwitchOrigins = state['switchOrigins'];
    if (isPlainRecord(suppliedSwitchOrigins)) {
      this.switchOrigins.clear();
      for (const [key, value] of Object.entries(suppliedSwitchOrigins)) {
        if (isValidSwitchOriginRecord(value)) {
          this.switchOrigins.set(key, value);
        }
      }
    }

    const suppliedSwitchHistory = state['switchHistory'];
    if (Array.isArray(suppliedSwitchHistory)) {
      const valid = suppliedSwitchHistory.filter(isValidSwitchHistoryEntry);
      this.switchHistory = trimSwitchHistory(valid);
    }
  }

  exportState(): GenerationRotationEngineState {
    const coordinatorGenerations: Record<string, CoordinatorGenerationBinding> = {};
    for (const [key, value] of this.bindings) {
      coordinatorGenerations[key] = value;
    }
    const activeRotations: Record<string, GenerationRotationRecord> = {};
    for (const [key, value] of this.rotations) {
      activeRotations[key] = value;
    }
    const switchOrigins: Record<string, SwitchOriginRecord> = {};
    for (const [key, value] of this.switchOrigins) {
      switchOrigins[key] = value;
    }
    return {
      coordinatorGenerations,
      activeRotations,
      retiredRunIds: [...this.retiredRunIds],
      retiredSessionIds: [...this.retiredSessionIds],
      switchOrigins,
      switchHistory: [...this.switchHistory],
    };
  }

  listSwitchOrigins(): readonly SwitchOriginRecord[] {
    return [...this.switchOrigins.values()];
  }

  getSwitchOrigin(projectId: string, worktreeId: string): SwitchOriginRecord | null {
    return this.switchOrigins.get(makeSwitchOriginKey(projectId, worktreeId)) ?? null;
  }

  listSwitchHistory(): readonly SwitchHistoryEntry[] {
    return [...this.switchHistory];
  }

  recordSwitchHistory(entry: SwitchHistoryEntry): void {
    this.switchHistory = trimSwitchHistory([...this.switchHistory, entry]);
  }

  getRetiredRunIds(): readonly string[] {
    return [...this.retiredRunIds];
  }

  isRunRetired(runId: string): boolean {
    return this.retiredRunIds.has(runId);
  }

  getRetiredSessionIds(): readonly string[] {
    return [...this.retiredSessionIds];
  }

  isSessionRetired(sessionId: string): boolean {
    return this.retiredSessionIds.has(sessionId);
  }

  getFencedMismatchedSessionIds(): readonly string[] {
    return [...this.fencedMismatchedSessionIds];
  }

  isSessionFencedForSettings(sessionId: string): boolean {
    return this.fencedMismatchedSessionIds.has(sessionId);
  }

  // --- Coordinator Registry ---

  private pruneShadowFallbackBindings(): void {
    const resolvedRunIds = new Set<string>();
    for (const b of this.bindings.values()) {
      if (b.projectId !== b.runId && b.worktreeId.trim().length > 0) {
        resolvedRunIds.add(b.runId);
      }
    }
    for (const [key, b] of this.bindings.entries()) {
      const isFallbackRunIdGhost =
        (b.projectId === b.runId || /^run_[a-f0-9]+$/i.test(b.projectId.trim())) &&
        b.worktreeId.trim().length === 0;
      if (isFallbackRunIdGhost && resolvedRunIds.has(b.runId)) {
        this.bindings.delete(key);
      }
    }
  }

  registerCoordinatorBinding(binding: CoordinatorGenerationBinding): CoordinatorGenerationBinding {
    const key = makeCoordinatorBindingKey(binding.projectId, binding.runId);
    this.bindings.set(key, binding);
    this.pruneShadowFallbackBindings();
    return binding;
  }

  /**
   * Prunes stale non-retired bindings whose Orca workspace is no longer open/present,
   * while strictly preserving active rotations, live session bindings, manually pinned paths,
   * and permanent `retiredRunIds` / `retiredSessionIds` safety fences.
   */
  pruneClosedWorkspaceBindings(
    openWorkspacePaths: ReadonlySet<string>,
    activeSessionIds: ReadonlySet<string>,
    manualPinnedPaths: ReadonlySet<string>,
  ): number {
    const extractPath = (raw: string): string => {
      const trimmed = raw.trim();
      const idx = trimmed.indexOf('::');
      const stripped = idx >= 0 ? trimmed.slice(idx + 2) : trimmed;
      return stripped.replace(/\/+$/, '');
    };
    const openRotKeys = new Set<string>();
    for (const rot of this.rotations.values()) {
      if (rot.phase !== 'committed' && rot.phase !== 'rolled_back') {
        openRotKeys.add(makeCoordinatorBindingKey(rot.projectId, rot.oldRunId));
        if (rot.newRunId) {
          openRotKeys.add(makeCoordinatorBindingKey(rot.projectId, rot.newRunId));
        }
      }
    }
    let removed = 0;
    for (const [key, b] of this.bindings.entries()) {
      if (b.status === 'retired') continue;
      if (openRotKeys.has(key)) continue;
      if (b.coordinatorSessionId && activeSessionIds.has(b.coordinatorSessionId)) continue;
      const wsPath = extractPath(b.worktreeId) || extractPath(b.projectId);
      if (!wsPath) continue;
      if (openWorkspacePaths.has(wsPath) || manualPinnedPaths.has(wsPath)) continue;
      this.bindings.delete(key);
      removed += 1;
    }
    return removed;
  }

  /**
   * Removes non-retired bindings matching a workspace path (used on `workspace.removed`
   * or manual hide), skipping any binding with an active in-progress rotation.
   */
  removeCoordinatorBindingsForWorkspace(targetPaths: ReadonlySet<string>): number {
    const extractPath = (raw: string): string => {
      const trimmed = raw.trim();
      const idx = trimmed.indexOf('::');
      const stripped = idx >= 0 ? trimmed.slice(idx + 2) : trimmed;
      return stripped.replace(/\/+$/, '');
    };
    const openRotKeys = new Set<string>();
    for (const rot of this.rotations.values()) {
      if (rot.phase !== 'committed' && rot.phase !== 'rolled_back') {
        openRotKeys.add(makeCoordinatorBindingKey(rot.projectId, rot.oldRunId));
        if (rot.newRunId) {
          openRotKeys.add(makeCoordinatorBindingKey(rot.projectId, rot.newRunId));
        }
      }
    }
    let removed = 0;
    for (const [key, b] of this.bindings.entries()) {
      if (b.status === 'retired') continue;
      if (openRotKeys.has(key)) continue;
      const wsPath = extractPath(b.worktreeId);
      const projPath = extractPath(b.projectId);
      if ((wsPath && targetPaths.has(wsPath)) || (projPath && targetPaths.has(projPath))) {
        this.bindings.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  getCoordinatorBinding(projectId: string, runId: string): CoordinatorGenerationBinding | null {
    return this.bindings.get(makeCoordinatorBindingKey(projectId, runId)) ?? null;
  }

  listCoordinatorBindings(): readonly CoordinatorGenerationBinding[] {
    return [...this.bindings.values()];
  }

  updateCoordinatorBindingStatus(
    projectId: string,
    runId: string,
    status: CoordinatorBindingStatus,
    now: number,
  ): CoordinatorGenerationBinding | null {
    const key = makeCoordinatorBindingKey(projectId, runId);
    const existing = this.bindings.get(key);
    if (!existing) return null;
    const updated: CoordinatorGenerationBinding = {
      ...existing,
      status,
      updatedAt: now,
    };
    this.bindings.set(key, updated);
    return updated;
  }

  getRotation(rotationId: string): GenerationRotationRecord | null {
    return this.rotations.get(rotationId) ?? null;
  }

  listRotations(): readonly GenerationRotationRecord[] {
    return [...this.rotations.values()];
  }

  // --- Dispatch Fences (for synchronous HookGuard lookups) ---

  getActiveDispatchFences(): readonly DispatchFenceEntry[] {
    const fences: DispatchFenceEntry[] = [];

    for (const record of this.rotations.values()) {
      const oldBinding = this.getCoordinatorBinding(record.projectId, record.oldRunId);
      const isRolledBackAndHeld =
        record.phase === 'rolled_back' && record.holdBothGenerations;

      if (!FENCED_ACTIVE_PHASES.has(record.phase) && !isRolledBackAndHeld) {
        continue;
      }

      if (record.launchOutcomeUncertain) {
        // Fence both old and potential duplicate candidate launch paths on uncertain outcome.
        fences.push({
          rotationId: record.rotationId,
          generation: record.fromGeneration,
          runId: record.oldRunId,
          sessionId: record.oldSessionId,
          terminalId: record.oldHandle,
          workspaceId: record.worktreeId,
          agent: oldBinding?.harness ?? record.candidate?.harness ?? null,
          scope: 'uncertain_launch',
          reason: record.blockReason ?? 'launch_outcome_uncertain_fenced',
        });
        continue;
      }

      if (record.holdBothGenerations) {
        const reason = record.holdReason ?? record.blockReason ?? 'safety_gate_hold';
        fences.push({
          rotationId: record.rotationId,
          generation: record.fromGeneration,
          runId: record.oldRunId,
          sessionId: record.oldSessionId,
          terminalId: record.oldHandle,
          workspaceId: record.worktreeId,
          agent: oldBinding?.harness ?? null,
          scope: 'both_generations',
          reason,
        });
        if (record.newRunId || record.newSessionId || record.newHandle) {
          fences.push({
            rotationId: record.rotationId,
            generation: record.toGeneration,
            runId: record.newRunId,
            sessionId: record.newSessionId,
            terminalId: record.newHandle,
            workspaceId: record.candidate?.worktreeId ?? record.worktreeId,
            agent: record.candidate?.harness ?? oldBinding?.harness ?? null,
            scope: 'both_generations',
            reason,
          });
        }
        continue;
      }

      // Standard active rotation fence: always blocks old generation from dispatching.
      fences.push({
        rotationId: record.rotationId,
        generation: record.fromGeneration,
        runId: record.oldRunId,
        sessionId: record.oldSessionId,
        terminalId: record.oldHandle,
        workspaceId: record.worktreeId,
        agent: oldBinding?.harness ?? null,
        scope: 'old_generation',
        reason: `rotation_${record.phase}:${record.rotationId}`,
      });
    }

    return fences;
  }

  /**
   * Synchronous zero-I/O fence lookup compatible with `HookGuardContext.getRotationFence`.
   */
  checkDispatchFence(
    target: RotationFenceCheckTarget,
  ): { readonly fenced: boolean; readonly reason: string } | null {
    // Newly launched sessions undergoing single-shot bootstrap verification remain strictly fenced.
    if (target.sessionId || target.terminalId) {
      for (const record of this.rotations.values()) {
        if (
          record.launchState === 'pending' &&
          record.bootstrapSessionId &&
          (target.sessionId === record.bootstrapSessionId ||
            target.terminalId === record.bootstrapSessionId)
        ) {
          return { fenced: true, reason: 'bootstrap_verification_fenced' };
        }
      }
    }
    // Newly launched sessions that failed post-launch settings verification remain fenced.
    if (target.sessionId && this.fencedMismatchedSessionIds.has(target.sessionId)) {
      return { fenced: true, reason: 'post_launch_settings_blocked' };
    }
    if (target.terminalId && this.fencedMismatchedSessionIds.has(target.terminalId)) {
      return { fenced: true, reason: 'post_launch_settings_blocked' };
    }
    // Retired old Runs remain permanently fenced even after rotation commit.
    if (target.runId && this.retiredRunIds.has(target.runId)) {
      return { fenced: true, reason: `retired_run_fenced:${target.runId}` };
    }
    // Retired old coordinator sessions (and their handles) stay permanently fenced too, so an old
    // chat tab left open can never dispatch, re-wake, or be resumed even after rotation commit.
    if (target.sessionId && this.retiredSessionIds.has(target.sessionId)) {
      return { fenced: true, reason: `retired_session_fenced:${target.sessionId}` };
    }
    if (target.terminalId && this.retiredSessionIds.has(target.terminalId)) {
      return { fenced: true, reason: `retired_session_fenced:${target.terminalId}` };
    }

    const fences = this.getActiveDispatchFences();
    // First pass: uncertain_launch and both_generations fences block the entire workspace
    // regardless of candidate runId so a different runId cannot evade an uncertain fence.
    for (const fence of fences) {
      if (fence.scope !== 'uncertain_launch' && fence.scope !== 'both_generations') {
        continue;
      }
      if (target.runId && fence.runId && fence.runId === target.runId) {
        return { fenced: true, reason: fence.reason };
      }
      if (
        target.terminalId &&
        ((fence.terminalId && fence.terminalId === target.terminalId) ||
          (fence.sessionId && fence.sessionId === target.terminalId))
      ) {
        return { fenced: true, reason: fence.reason };
      }
      if (
        target.sessionId &&
        ((fence.sessionId && fence.sessionId === target.sessionId) ||
          (fence.terminalId && fence.terminalId === target.sessionId))
      ) {
        return { fenced: true, reason: fence.reason };
      }
      if (target.workspaceId && fence.workspaceId && fence.workspaceId === target.workspaceId) {
        return { fenced: true, reason: fence.reason };
      }
    }

    // Second pass: standard old_generation fences.
    for (const fence of fences) {
      if (fence.scope !== 'old_generation') continue;
      if (target.runId) {
        if (fence.runId && fence.runId === target.runId) {
          return { fenced: true, reason: fence.reason };
        }
        continue;
      }
      if (target.terminalId) {
        if (
          (fence.terminalId && fence.terminalId === target.terminalId) ||
          (fence.sessionId && fence.sessionId === target.terminalId)
        ) {
          return { fenced: true, reason: fence.reason };
        }
        continue;
      }
      if (target.sessionId) {
        if (
          (fence.sessionId && fence.sessionId === target.sessionId) ||
          (fence.terminalId && fence.terminalId === target.sessionId)
        ) {
          return { fenced: true, reason: fence.reason };
        }
        continue;
      }
      if (target.workspaceId) {
        // Once the new generation is active, do not block workspace-only launches
        // (which lack runId/terminalId/sessionId) solely because the old generation is retiring.
        if (
          fence.reason.startsWith('rotation_new_active:') ||
          fence.reason.startsWith('rotation_cleanup_pending:')
        ) {
          continue;
        }
        if (fence.workspaceId === target.workspaceId) {
          if (
            !fence.agent ||
            !target.agent ||
            fence.agent.toLowerCase() === target.agent.toLowerCase()
          ) {
            return { fenced: true, reason: fence.reason };
          }
        }
      }
    }
    return null;
  }

  // --- Internal Guards ---

  private checkFreshness(
    rotationId: string,
    eventGeneration: number,
  ): { readonly ok: true; readonly record: GenerationRotationRecord } | { readonly ok: false; readonly reason: string; readonly record: GenerationRotationRecord | null } {
    const record = this.rotations.get(rotationId);
    if (!record) {
      return { ok: false, reason: 'stale_event_rejected:unknown_rotation_id', record: null };
    }
    const prKey = makeCoordinatorBindingKey(record.projectId, record.oldRunId);
    const latestId = this.latestRotationByProjectRun.get(prKey);
    if (latestId && latestId !== rotationId) {
      return { ok: false, reason: 'stale_event_rejected:superseded_rotation_id', record };
    }
    if (eventGeneration < record.fromGeneration) {
      return { ok: false, reason: 'stale_event_rejected:obsolete_generation', record };
    }
    const binding = this.getCoordinatorBinding(record.projectId, record.oldRunId);
    if (
      binding &&
      eventGeneration < binding.generation &&
      record.phase !== 'new_active' &&
      record.phase !== 'cleanup_pending' &&
      record.phase !== 'committed'
    ) {
      return { ok: false, reason: 'stale_event_rejected:behind_active_generation', record };
    }
    return { ok: true, record };
  }

  private applySafetyHold(
    record: GenerationRotationRecord,
    gate: SharedSafetyGateResult,
    now: number,
  ): GenerationRotationRecord {
    const prior =
      record.phase === 'blocked' ? record.priorPhaseBeforeBlock : record.phase;
    const updated: GenerationRotationRecord = {
      ...record,
      phase: 'blocked',
      priorPhaseBeforeBlock: prior,
      blockReason: gate.blockingReason ?? 'safety_gate_blocked',
      holdReason: gate.detail,
      holdBothGenerations: gate.holdBothGenerations,
      events: appendEvent(
        record,
        'blocked',
        'safety_gate_preempt',
        gate.detail,
        now,
      ),
      updatedAt: now,
    };
    this.rotations.set(record.rotationId, updated);
    return updated;
  }

  // --- Transitions ---

  requestRotation(input: RequestRotationInput): RotationTransitionResult {
    // Idempotency: exact rotationId replay returns existing record without creating duplicates.
    const existingById = this.rotations.get(input.rotationId);
    if (existingById) {
      return {
        ok: true,
        record: existingById,
        reason: 'idempotent_replay',
        idempotentReplay: true,
      };
    }

    // Prevent concurrent active rotations for the same project + oldRunId.
    const prKey = makeCoordinatorBindingKey(input.projectId, input.oldRunId);
    const activeId = this.latestRotationByProjectRun.get(prKey);
    if (activeId) {
      const prev = this.rotations.get(activeId);
      if (prev && prev.phase !== 'committed' && prev.phase !== 'rolled_back') {
        return {
          ok: false,
          record: prev,
          reason: 'rotation_already_in_progress',
        };
      }
    }

    // Validate generation against existing binding (reject stale request).
    const binding = this.getCoordinatorBinding(input.projectId, input.oldRunId);
    if (binding && input.fromGeneration < binding.generation) {
      return {
        ok: false,
        record: null,
        reason: 'stale_event_rejected:obsolete_generation',
      };
    }

    const base: GenerationRotationRecord = {
      rotationId: input.rotationId,
      projectId: input.projectId,
      worktreeId: input.worktreeId,
      role: input.role,
      fromGeneration: input.fromGeneration,
      toGeneration: input.fromGeneration + 1,
      oldRunId: input.oldRunId,
      oldSessionId: input.oldSessionId,
      oldHandle: input.oldHandle,
      newRunId: null,
      newSessionId: null,
      newHandle: null,
      phase: 'observing',
      priorPhaseBeforeBlock: null,
      blockReason: null,
      holdReason: null,
      holdBothGenerations: false,
      launchOperationId: input.launchOperationId,
      fenceRequestId: input.fenceRequestId,
      launchOutcomeUncertain: false,
      launchState: 'none',
      launchAttempted: false,
      requestedHandoffPath: normalizeHandoffReference(input.requestedHandoffPath, 260),
      requestedHandoffHash: normalizeHandoffReference(input.requestedHandoffHash, 128),
      ...(input.switchTriggerKind !== undefined
        ? { switchTriggerKind: input.switchTriggerKind }
        : {}),
      ...(input.switchRuleId !== undefined ? { switchRuleId: input.switchRuleId } : {}),
      ...(input.requestedTarget !== undefined ? { requestedTarget: input.requestedTarget } : {}),
      oldGenerationFenced: false,
      operatorFenceConfirmed: false,
      carriedBacklogTaskIds: [],
      completedTaskIds: [],
      carriedDependencies: {},
      candidate: null,
      events: [],
      createdAt: input.now,
      updatedAt: input.now,
    };

    const requested: GenerationRotationRecord = {
      ...base,
      phase: 'requested',
      events: appendEvent(base, 'requested', 'rotation_requested', 'Rotation requested', input.now),
    };

    this.rotations.set(requested.rotationId, requested);
    this.latestRotationByProjectRun.set(prKey, requested.rotationId);

    const gate = evaluateSharedSafetyGate(input.safetyGate);
    if (!gate.allowed) {
      const blocked = this.applySafetyHold(requested, gate, input.now);
      return { ok: false, record: blocked, reason: gate.detail };
    }

    return { ok: true, record: requested, reason: 'requested' };
  }

  startDrain(input: {
    readonly rotationId: string;
    readonly generation: number;
    readonly safetyGate: SharedSafetyGateInput;
    readonly now: number;
  }): RotationTransitionResult {
    const fresh = this.checkFreshness(input.rotationId, input.generation);
    if (!fresh.ok) {
      return { ok: false, record: fresh.record, reason: fresh.reason };
    }
    const record = fresh.record;

    const gate = evaluateSharedSafetyGate(input.safetyGate);
    if (!gate.allowed) {
      const blocked = this.applySafetyHold(record, gate, input.now);
      return { ok: false, record: blocked, reason: gate.detail };
    }

    if (record.phase === 'draining') {
      return { ok: true, record, reason: 'idempotent_replay', idempotentReplay: true };
    }
    if (record.phase !== 'requested') {
      return { ok: false, record, reason: `invalid_phase:${record.phase}` };
    }

    const updated: GenerationRotationRecord = {
      ...record,
      phase: 'draining',
      blockReason: null,
      holdReason: null,
      holdBothGenerations: false,
      events: appendEvent(
        record,
        'draining',
        'drain_started',
        'Old generation fenced for new dispatches; draining active workers and gates',
        input.now,
      ),
      updatedAt: input.now,
    };
    this.rotations.set(updated.rotationId, updated);
    this.updateCoordinatorBindingStatus(record.projectId, record.oldRunId, 'draining', input.now);

    return { ok: true, record: updated, reason: 'draining' };
  }

  evaluateDrain(input: DrainCheckInput): RotationTransitionResult {
    const fresh = this.checkFreshness(input.rotationId, input.generation);
    if (!fresh.ok) {
      return { ok: false, record: fresh.record, reason: fresh.reason };
    }
    const record = fresh.record;

    const gate = evaluateSharedSafetyGate(input.safetyGate);
    if (!gate.allowed) {
      const blocked = this.applySafetyHold(record, gate, input.now);
      return { ok: false, record: blocked, reason: gate.detail };
    }

    if (record.phase === 'checkpoint_verified') {
      return { ok: true, record, reason: 'idempotent_replay', idempotentReplay: true };
    }
    if (record.phase !== 'draining') {
      return { ok: false, record, reason: `invalid_phase:${record.phase}` };
    }

    // Gap #2: NEVER treat failed CLI list calls as empty lists / vanished coordinator.
    if (!input.workerListResult.ok) {
      return {
        ok: false,
        record,
        reason: `strict_list_failed:workers:${input.workerListResult.error}`,
      };
    }
    if (!input.sessionListResult.ok) {
      return {
        ok: false,
        record,
        reason: `strict_list_failed:sessions:${input.sessionListResult.error}`,
      };
    }
    if (!input.taskListResult.ok) {
      return {
        ok: false,
        record,
        reason: `strict_list_failed:tasks:${input.taskListResult.error}`,
      };
    }
    if (!input.gateListResult.ok) {
      return {
        ok: false,
        record,
        reason: `strict_list_failed:gates:${input.gateListResult.error}`,
      };
    }

    // Collect all workers belonging to oldRunId AND their parentDispatchId descendants.
    const scopedWorkers = collectRunAndDescendantWorkers(
      input.workerListResult.items,
      record.oldRunId,
    );
    const activeWorkers = scopedWorkers.filter(isWorkerActiveForDrain);
    const preservedKeepOpenDispatchIds = scopedWorkers
      .filter((w) => w.keepOpen === true && !isWorkerActiveForDrain(w))
      .map((w) => w.dispatchId);

    const openGates = input.gateListResult.items.filter((g) =>
      isGateOpenForDrain(g.status),
    );
    const pendingQuestions = input.pendingQuestionsCount ?? 0;

    if (
      activeWorkers.length > 0 ||
      openGates.length > 0 ||
      pendingQuestions > 0 ||
      input.inFlightVerification === true
    ) {
      return {
        ok: false,
        record,
        reason: 'drain_waiting',
        pendingWorkerDispatchIds: activeWorkers.map((w) => w.dispatchId),
        openGateIds: openGates.map((g) => g.id),
        preservedKeepOpenDispatchIds,
      };
    }

    // Classify backlog strictly without fabricating completion or re-dispatching completed tasks.
    const completedTaskIds: string[] = [];
    const carriedBacklogTaskIds: string[] = [];
    const carriedDependencies: Record<string, readonly string[]> = {};

    for (const task of input.taskListResult.items) {
      if (TERMINAL_TASK_STATUSES.has(task.status.toLowerCase())) {
        completedTaskIds.push(task.id);
      } else {
        carriedBacklogTaskIds.push(task.id);
        if (task.dependsOn && task.dependsOn.length > 0) {
          carriedDependencies[task.id] = [...task.dependsOn];
        }
      }
    }

    const updated: GenerationRotationRecord = {
      ...record,
      phase: 'checkpoint_verified',
      completedTaskIds,
      carriedBacklogTaskIds,
      carriedDependencies,
      events: appendEvent(
        record,
        'checkpoint_verified',
        'checkpoint_verified',
        `Drain settled (carried=${carriedBacklogTaskIds.length}, completed=${completedTaskIds.length}, keepOpen=${preservedKeepOpenDispatchIds.length})`,
        input.now,
      ),
      updatedAt: input.now,
    };
    this.rotations.set(updated.rotationId, updated);

    return {
      ok: true,
      record: updated,
      reason: 'checkpoint_verified',
      preservedKeepOpenDispatchIds,
    };
  }

  prepareCandidate(input: PrepareCandidateInput): RotationTransitionResult {
    const fresh = this.checkFreshness(input.rotationId, input.generation);
    if (!fresh.ok) {
      return { ok: false, record: fresh.record, reason: fresh.reason };
    }
    const record = fresh.record;

    const gate = evaluateSharedSafetyGate(input.safetyGate);
    if (!gate.allowed) {
      const blocked = this.applySafetyHold(record, gate, input.now);
      return { ok: false, record: blocked, reason: gate.detail };
    }

    if (record.phase === 'candidate_prepared') {
      return { ok: true, record, reason: 'idempotent_replay', idempotentReplay: true };
    }
    if (record.phase !== 'checkpoint_verified') {
      return { ok: false, record, reason: `invalid_phase:${record.phase}` };
    }

    const validationError = validateCandidateIntegrity(input.candidate);
    if (validationError !== null) {
      const blocked: GenerationRotationRecord = {
        ...record,
        phase: 'blocked',
        priorPhaseBeforeBlock: 'checkpoint_verified',
        blockReason: `candidate_integrity_check_failed:${validationError}`,
        holdReason: validationError,
        holdBothGenerations: false,
        events: appendEvent(
          record,
          'blocked',
          'candidate_validation_failed',
          validationError,
          input.now,
        ),
        updatedAt: input.now,
      };
      this.rotations.set(blocked.rotationId, blocked);
      return { ok: false, record: blocked, reason: blocked.blockReason ?? validationError };
    }

    const updated: GenerationRotationRecord = {
      ...record,
      phase: 'candidate_prepared',
      candidate: input.candidate,
      blockReason: null,
      holdReason: null,
      events: appendEvent(
        record,
        'candidate_prepared',
        'candidate_prepared',
        `Prepared ${input.candidate.harness}/${input.candidate.surface} candidate (fence=${input.candidate.safeRetirementFenceCapability})`,
        input.now,
      ),
      updatedAt: input.now,
    };
    this.rotations.set(updated.rotationId, updated);
    return { ok: true, record: updated, reason: 'candidate_prepared' };
  }

  fenceOldGeneration(input: FenceOldGenerationInput): RotationTransitionResult {
    const fresh = this.checkFreshness(input.rotationId, input.generation);
    if (!fresh.ok) {
      return { ok: false, record: fresh.record, reason: fresh.reason };
    }
    const record = fresh.record;

    const gate = evaluateSharedSafetyGate(input.safetyGate);
    if (!gate.allowed) {
      const blocked = this.applySafetyHold(record, gate, input.now);
      return { ok: false, record: blocked, reason: gate.detail };
    }

    if (record.phase === 'old_fenced') {
      return { ok: true, record, reason: 'idempotent_replay', idempotentReplay: true };
    }

    const canProceedFromBlocked =
      record.phase === 'blocked' &&
      record.blockReason === 'native_chat_hard_fence_unavailable';
    if (record.phase !== 'candidate_prepared' && !canProceedFromBlocked) {
      return { ok: false, record, reason: `invalid_phase:${record.phase}` };
    }

    const capability =
      record.candidate?.safeRetirementFenceCapability ?? 'unsupported';

    // Option B cooperative fence: the automatic path (no operator confirmation). It fences the old
    // generation ONLY from a verified non-working old-session state AND `fenceVerified === true`.
    // Anything else (`working`, `unknown`, unverified, unresolved old session id) falls back to
    // Option A so an operator must confirm the fence exactly once before any new launch. Once a
    // rotation has fallen back, it never re-enters the automatic path.
    const isCooperativeAutoPath =
      capability === 'cooperative_now_fence' &&
      input.operatorFenceConfirmed !== true &&
      !record.fallbackToManualReason;
    const cooperativeSessionState =
      typeof input.oldSessionState === 'string'
        ? input.oldSessionState.trim().toLowerCase()
        : null;
    const cooperativeFenceVerified =
      isCooperativeAutoPath &&
      input.fenceVerified === true &&
      cooperativeSessionState !== null &&
      VERIFIED_NON_WORKING_SESSION_STATES.has(cooperativeSessionState) &&
      typeof record.oldSessionId === 'string' &&
      record.oldSessionId.trim().length > 0;

    if (capability === 'verified_hard_fence') {
      if (!input.fenceVerified) {
        const blocked: GenerationRotationRecord = {
          ...record,
          phase: 'blocked',
          priorPhaseBeforeBlock: 'candidate_prepared',
          blockReason: 'old_fence_not_verified',
          holdReason: input.detail ?? 'Waiting for verified old generation exit/fence',
          holdBothGenerations: false,
          events: appendEvent(
            record,
            'blocked',
            'fence_verification_pending',
            input.detail ?? 'old_fence_not_verified',
            input.now,
          ),
          updatedAt: input.now,
        };
        this.rotations.set(blocked.rotationId, blocked);
        return { ok: false, record: blocked, reason: 'old_fence_not_verified' };
      }
    } else if (isCooperativeAutoPath && !cooperativeFenceVerified) {
      const fallbackReason: string =
        input.fallbackToManualReason ??
        (cooperativeSessionState === 'working'
          ? 'old_session_still_working_after_stop'
          : 'old_session_state_unverified');
      const blocked: GenerationRotationRecord = {
        ...record,
        phase: 'blocked',
        priorPhaseBeforeBlock: 'candidate_prepared',
        blockReason: 'native_chat_hard_fence_unavailable',
        fallbackToManualReason: fallbackReason,
        holdReason:
          input.detail ??
          `Cooperative retirement fence unverified (${fallbackReason}); explicit operator fence confirmation required before starting new generation`,
        holdBothGenerations: false,
        events: appendEvent(
          record,
          'blocked',
          'cooperative_fence_fallback_to_manual',
          `state=${cooperativeSessionState ?? 'unknown'} reason=${fallbackReason}`,
          input.now,
        ),
        updatedAt: input.now,
      };
      this.rotations.set(blocked.rotationId, blocked);
      return { ok: false, record: blocked, reason: 'native_chat_hard_fence_unavailable' };
    } else if (!cooperativeFenceVerified && input.operatorFenceConfirmed !== true) {
      // Fail closed for Orca 1.4.321 Native Chat lacking agent close / run-close API.
      const blocked: GenerationRotationRecord = {
        ...record,
        phase: 'blocked',
        priorPhaseBeforeBlock: 'candidate_prepared',
        blockReason: 'native_chat_hard_fence_unavailable',
        holdReason:
          input.detail ??
          'Native Chat hard fence is unavailable; explicit operator fence confirmation required before starting new generation',
        holdBothGenerations: false,
        events: appendEvent(
          record,
          'blocked',
          'native_chat_fence_blocked',
          `capability=${capability}`,
          input.now,
        ),
        updatedAt: input.now,
      };
      this.rotations.set(blocked.rotationId, blocked);
      return { ok: false, record: blocked, reason: 'native_chat_hard_fence_unavailable' };
    }

    const updated: GenerationRotationRecord = {
      ...record,
      phase: 'old_fenced',
      priorPhaseBeforeBlock: null,
      blockReason: null,
      holdReason: null,
      holdBothGenerations: false,
      oldGenerationFenced: true,
      operatorFenceConfirmed: input.operatorFenceConfirmed === true || record.operatorFenceConfirmed,
      events: appendEvent(
        record,
        'old_fenced',
        'old_generation_fenced',
        cooperativeFenceVerified
          ? `Cooperative fence verified (old session state=${cooperativeSessionState})`
          : input.operatorFenceConfirmed === true
            ? 'Operator confirmed old generation fenced'
            : (input.detail ?? 'Verified hard fence active'),
        input.now,
      ),
      updatedAt: input.now,
    };
    this.rotations.set(updated.rotationId, updated);

    // Keep oldRunId / oldSessionId reversibly fenced via the active rotation record while in
    // `old_fenced` / `launch_pending`; only permanently retire them when `activateNewGeneration`
    // confirms verification and enters `new_active`.
    this.updateCoordinatorBindingStatus(record.projectId, record.oldRunId, 'fenced', input.now);

    return { ok: true, record: updated, reason: 'old_fenced' };
  }

  /**
   * Option B pre-side-effect journal: records one `--now` retirement stop attempt BEFORE the
   * message is sent, so a crash can never re-send it in a tight loop. Enforces the attempt cap
   * and the minimum retry interval. Only valid for `cooperative_now_fence` at `candidate_prepared`.
   */
  recordRetirementStopAttempt(input: {
    readonly rotationId: string;
    readonly generation: number;
    readonly safetyGate: SharedSafetyGateInput;
    readonly now: number;
  }): RotationTransitionResult {
    const fresh = this.checkFreshness(input.rotationId, input.generation);
    if (!fresh.ok) {
      return { ok: false, record: fresh.record, reason: fresh.reason };
    }
    const record = fresh.record;

    const gate = evaluateSharedSafetyGate(input.safetyGate);
    if (!gate.allowed) {
      const blocked = this.applySafetyHold(record, gate, input.now);
      return { ok: false, record: blocked, reason: gate.detail };
    }

    if (record.candidate?.safeRetirementFenceCapability !== 'cooperative_now_fence') {
      return { ok: false, record, reason: 'cooperative_retirement_not_applicable' };
    }
    if (record.phase !== 'candidate_prepared') {
      return { ok: false, record, reason: `invalid_phase:${record.phase}` };
    }
    if (!record.oldSessionId || !record.oldSessionId.trim()) {
      return { ok: false, record, reason: 'old_session_id_unresolved' };
    }

    const attempts = record.retirementStopAttempts ?? 0;
    if (attempts >= COOPERATIVE_RETIREMENT_MAX_STOP_ATTEMPTS) {
      return { ok: false, record, reason: 'retirement_stop_attempts_exhausted' };
    }
    const lastAttemptAt = record.lastRetirementStopAttemptAt ?? null;
    if (
      lastAttemptAt !== null &&
      input.now - lastAttemptAt < COOPERATIVE_RETIREMENT_STOP_RETRY_INTERVAL_MS
    ) {
      return { ok: false, record, reason: 'retirement_stop_retry_too_soon' };
    }

    const updated: GenerationRotationRecord = {
      ...record,
      retirementStopSentAt: record.retirementStopSentAt ?? input.now,
      retirementStopAttempts: attempts + 1,
      lastRetirementStopAttemptAt: input.now,
      events: appendEvent(
        record,
        'candidate_prepared',
        'retirement_stop_attempt_journaled',
        `Journaled cooperative --now retirement stop attempt ${attempts + 1}/${COOPERATIVE_RETIREMENT_MAX_STOP_ATTEMPTS}`,
        input.now,
      ),
      updatedAt: input.now,
    };
    this.rotations.set(updated.rotationId, updated);
    return { ok: true, record: updated, reason: 'retirement_stop_journaled' };
  }

  /**
   * Reverts a `launchState === 'pending'` pre-launch journal that provably NEVER reached the launch
   * call (the safety gate flipped right after the pre-launch persist), then applies the safety hold
   * so the existing hold/resume path can re-journal and launch once safety is restored.
   *
   * The caller must invoke this synchronously before any launch side effect. A pending journal that
   * may have reached the launch call (crash / restart mid-launch) must never be reverted.
   */
  abortPendingLaunchForSafetyHold(input: {
    readonly rotationId: string;
    readonly generation: number;
    readonly safetyGate: SharedSafetyGateInput;
    readonly now: number;
  }): RotationTransitionResult {
    const fresh = this.checkFreshness(input.rotationId, input.generation);
    if (!fresh.ok) {
      return { ok: false, record: fresh.record, reason: fresh.reason };
    }
    const record = fresh.record;
    // Also allowed when a concurrent safety reconcile already moved the still-uninvoked launch
    // from `old_fenced` into a hard hold: the journal must not linger as a false "uncertain launch".
    const heldBeforeInvoke =
      record.phase === 'old_fenced' ||
      (record.phase === 'blocked' &&
        record.holdBothGenerations &&
        record.priorPhaseBeforeBlock === 'old_fenced');
    if (!heldBeforeInvoke || record.launchState !== 'pending') {
      return { ok: false, record, reason: 'launch_abort_not_allowed' };
    }
    const gate = evaluateSharedSafetyGate(input.safetyGate);
    if (gate.allowed) {
      return { ok: false, record, reason: 'safety_gate_allowed' };
    }

    const reverted: GenerationRotationRecord = {
      ...record,
      launchAttempted: false,
      launchOutcomeUncertain: false,
      launchState: 'none',
      events: appendEvent(
        record,
        record.phase === 'blocked' ? 'blocked' : 'old_fenced',
        'launch_aborted_before_invoke',
        `Pre-launch journal reverted before any launch side effect (${gate.detail})`,
        input.now,
      ),
      updatedAt: input.now,
    };
    this.rotations.set(reverted.rotationId, reverted);
    const blocked = this.applySafetyHold(reverted, gate, input.now);
    return { ok: true, record: blocked, reason: gate.detail };
  }

  /**
   * Clears a pre-invoke `markLaunchPending` journal when a pre-launch or post-createRun gate
   * blocks strictly BEFORE `launchFreshAgent` is invoked (so no uncertain launch lingers and
   * safe rollback can proceed cleanly).
   */
  abortPendingLaunchBeforeInvoke(input: {
    readonly rotationId: string;
    readonly generation: number;
    readonly reason: string;
    readonly now: number;
  }): RotationTransitionResult {
    const fresh = this.checkFreshness(input.rotationId, input.generation);
    if (!fresh.ok) {
      return { ok: false, record: fresh.record, reason: fresh.reason };
    }
    const record = fresh.record;
    if (record.phase !== 'old_fenced' || record.launchState !== 'pending') {
      return { ok: false, record, reason: 'launch_abort_not_allowed' };
    }
    const updated: GenerationRotationRecord = {
      ...record,
      launchAttempted: false,
      launchOutcomeUncertain: false,
      launchState: 'none',
      blockReason: input.reason,
      holdReason: input.reason,
      events: appendEvent(
        record,
        record.phase,
        'launch_aborted_before_invoke',
        `Aborted pending launch before invoke: ${input.reason}`,
        input.now,
      ),
      updatedAt: input.now,
    };
    this.rotations.set(updated.rotationId, updated);
    return { ok: true, record: updated, reason: 'pending_launch_aborted_before_invoke' };
  }

  confirmOldGenerationFenced(input: {
    readonly rotationId: string;
    readonly generation: number;
    readonly safetyGate: SharedSafetyGateInput;
    readonly oldSessionState?: string | null;
    readonly operatorId?: string;
    readonly now: number;
  }): RotationTransitionResult {
    const existing = this.rotations.get(input.rotationId);
    if (!existing) {
      return { ok: false, record: null, reason: 'stale_event_rejected:unknown_rotation_id' };
    }

    const normalizedState =
      typeof input.oldSessionState === 'string'
        ? input.oldSessionState.trim().toLowerCase()
        : null;

    if (normalizedState === 'working') {
      return { ok: false, record: existing, reason: 'old_session_still_working' };
    }
    if (normalizedState === 'unknown') {
      return { ok: false, record: existing, reason: 'old_session_state_unknown' };
    }
    const requiresVerifiedSessionState =
      existing.candidate?.surface === 'chat' ||
      existing.candidate?.safeRetirementFenceCapability !== 'verified_hard_fence';
    if (requiresVerifiedSessionState) {
      if (!normalizedState || !VERIFIED_NON_WORKING_SESSION_STATES.has(normalizedState)) {
        return { ok: false, record: existing, reason: 'old_session_state_unverified' };
      }
    }

    return this.fenceOldGeneration({
      rotationId: input.rotationId,
      generation: input.generation,
      safetyGate: input.safetyGate,
      fenceVerified: true,
      operatorFenceConfirmed: true,
      detail: input.operatorId
        ? `Operator ${input.operatorId} confirmed old generation fenced (state=${normalizedState ?? 'verified'})`
        : `Operator confirmed old generation fenced (state=${normalizedState ?? 'verified'})`,
      now: input.now,
    });
  }

  /**
   * Durable pre-launch journal: records `launchOutcomeUncertain: true` and `launchOperationId`
   * BEFORE any external launch side effect so a crash/timeout mid-launch fails closed.
   */
  markLaunchPending(
    rotationId: string,
    launchOperationId: string,
    now: number,
  ): RotationTransitionResult {
    const record = this.rotations.get(rotationId);
    if (!record) {
      return { ok: false, record: null, reason: 'stale_event_rejected:unknown_rotation_id' };
    }
    if (record.launchOutcomeUncertain && record.launchState === 'uncertain_failed') {
      return { ok: false, record, reason: 'launch_outcome_uncertain_fenced' };
    }
    if (record.phase !== 'old_fenced' || !record.oldGenerationFenced) {
      return { ok: false, record, reason: 'dual_execution_prevented:old_generation_not_fenced' };
    }
    if (record.launchOperationId !== launchOperationId) {
      return { ok: false, record, reason: 'mismatched_launch_operation_id' };
    }
    if (record.launchState === 'pending') {
      return { ok: true, record, reason: 'idempotent_replay', idempotentReplay: true };
    }

    const updated: GenerationRotationRecord = {
      ...record,
      launchAttempted: true,
      launchOutcomeUncertain: true,
      launchState: 'pending',
      launchOperationId,
      events: appendEvent(
        record,
        record.phase,
        'launch_pending_journaled',
        `Journaled pending launch operation ${launchOperationId}`,
        now,
      ),
      updatedAt: now,
    };
    this.rotations.set(updated.rotationId, updated);
    return { ok: true, record: updated, reason: 'launch_pending_journaled' };
  }

  /**
   * Evaluates per-(projectId, oldRunId) failure cooldown and same-reason circuit breaker derived
   * directly from persisted rotation records so autonomous rotation never loops or spawns
   * duplicate sessions on repeated failures.
   */
  canAttemptAutonomousRotation(
    projectId: string,
    oldRunId: string,
    now: number,
    options?: {
      readonly cooldownMs?: number;
      readonly circuitBreakerThreshold?: number;
    },
  ): {
    readonly allowed: boolean;
    readonly reason: string;
    readonly failureCount: number;
    readonly lastFailureReason: string | null;
    readonly cooldownRemainingMs: number;
  } {
    const cooldownMs = Math.max(0, options?.cooldownMs ?? DEFAULT_ROTATION_FAILURE_COOLDOWN_MS);
    const threshold = Math.max(
      1,
      Math.floor(options?.circuitBreakerThreshold ?? DEFAULT_ROTATION_CIRCUIT_BREAKER_THRESHOLD),
    );
    const history = [...this.rotations.values()]
      .filter((r) => r.projectId === projectId && r.oldRunId === oldRunId)
      .sort((a, b) => (b.updatedAt - a.updatedAt) || (b.createdAt - a.createdAt));

    const consecutiveFailures: GenerationRotationRecord[] = [];
    for (const rec of history) {
      if (rec.phase === 'rolled_back' || rec.phase === 'blocked') {
        consecutiveFailures.push(rec);
        continue;
      }
      break;
    }

    if (consecutiveFailures.length === 0) {
      return {
        allowed: true,
        reason: 'ok',
        failureCount: 0,
        lastFailureReason: null,
        cooldownRemainingMs: 0,
      };
    }

    const failureReasonOf = (rec: GenerationRotationRecord): string | null => {
      const raw = rec.rollbackReason ?? rec.blockReason ?? null;
      return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
    };

    const latest = consecutiveFailures[0]!;
    const latestReason = failureReasonOf(latest);

    if (latestReason !== null) {
      let sameReasonStreak = 0;
      for (const rec of consecutiveFailures) {
        if (failureReasonOf(rec) === latestReason) {
          sameReasonStreak += 1;
        } else {
          break;
        }
      }
      if (sameReasonStreak >= threshold) {
        return {
          allowed: false,
          reason: 'rotation_circuit_breaker_same_reason',
          failureCount: sameReasonStreak,
          lastFailureReason: latestReason,
          cooldownRemainingMs: 0,
        };
      }
    }

    const elapsedMs = now - latest.updatedAt;
    if (elapsedMs < cooldownMs) {
      return {
        allowed: false,
        reason: 'rotation_failure_cooldown_active',
        failureCount: consecutiveFailures.length,
        lastFailureReason: latestReason,
        cooldownRemainingMs: Math.max(0, cooldownMs - Math.max(0, elapsedMs)),
      };
    }

    return {
      allowed: true,
      reason: 'ok',
      failureCount: consecutiveFailures.length,
      lastFailureReason: latestReason,
      cooldownRemainingMs: 0,
    };
  }

  /**
   * Records that the single-shot verification bootstrap prompt is starting for `sessionId`,
   * keeping `sessionId` strictly fenced during the verification turn and preventing retries.
   */
  markBootstrapVerificationStarted(input: {
    readonly rotationId: string;
    readonly generation: number;
    readonly sessionId: string;
    readonly nonce: string;
    readonly now: number;
  }): RotationTransitionResult {
    const fresh = this.checkFreshness(input.rotationId, input.generation);
    if (!fresh.ok) {
      return { ok: false, record: fresh.record, reason: fresh.reason };
    }
    const record = fresh.record;
    if (record.phase !== 'old_fenced' || record.launchState !== 'pending') {
      return { ok: false, record, reason: `invalid_phase:${record.phase}` };
    }
    if (record.bootstrapAttempted) {
      return { ok: false, record, reason: 'bootstrap_already_attempted' };
    }
    const sessionId = input.sessionId.trim();
    const nonce = input.nonce.trim();
    if (!sessionId || !nonce) {
      return { ok: false, record, reason: 'invalid_bootstrap_params' };
    }
    const updated: GenerationRotationRecord = {
      ...record,
      bootstrapAttempted: true,
      bootstrapSessionId: sessionId,
      bootstrapNonce: nonce,
      events: appendEvent(
        record,
        record.phase,
        'bootstrap_verification_started',
        `Started single-shot verification bootstrap for ${sessionId} (nonce=${nonce})`,
        input.now,
        record.toGeneration,
      ),
      updatedAt: input.now,
    };
    this.rotations.set(updated.rotationId, updated);
    return { ok: true, record: updated, reason: 'bootstrap_verification_started' };
  }

  activateNewGeneration(input: ActivateNewGenerationInput): RotationTransitionResult {
    const fresh = this.checkFreshness(input.rotationId, input.generation);
    if (!fresh.ok) {
      return { ok: false, record: fresh.record, reason: fresh.reason };
    }
    const record = fresh.record;

    // Duplicate / mismatched launchOperationId protection.
    if (input.launchOperationId !== record.launchOperationId) {
      return { ok: false, record, reason: 'mismatched_launch_operation_id' };
    }

    // Crash / timeout safety: NEVER relaunch after uncertain launch outcome!
    // Only a pending pre-launch journal entry receiving a verified launch receipt may clear uncertainty.
    const isPendingReceipt = record.launchState === 'pending';
    if (record.launchOutcomeUncertain && !isPendingReceipt) {
      return { ok: false, record, reason: 'launch_outcome_uncertain_fenced' };
    }

    const gate = evaluateSharedSafetyGate(input.safetyGate);
    // A VERIFIED launch receipt is the one outcome recorded BEFORE a safety hold is applied: the
    // successor has already started, so its identity must land on record (and be fenced precisely,
    // then resumed) even when safety flipped while the launch call was in flight. Every other
    // outcome keeps the gate-first order: safety preempts and holds both generations.
    const deferHoldForVerifiedReceipt =
      !gate.allowed &&
      input.launchResult.kind === 'launched' &&
      record.phase === 'old_fenced' &&
      record.oldGenerationFenced &&
      this.validateLaunchReceipt(record, input) === null;
    if (!gate.allowed && !deferHoldForVerifiedReceipt) {
      const blocked = this.applySafetyHold(record, gate, input.now);
      return { ok: false, record: blocked, reason: gate.detail };
    }

    // Idempotent replay if already launched with same operation ID.
    if (record.phase === 'new_active' && record.newRunId !== null) {
      return { ok: true, record, reason: 'idempotent_replay', idempotentReplay: true };
    }

    // Strict Dual-Execution Invariant: NEVER activate new generation before old is fenced!
    if (record.phase !== 'old_fenced' || !record.oldGenerationFenced) {
      return { ok: false, record, reason: 'dual_execution_prevented:old_generation_not_fenced' };
    }

    if (input.launchResult.kind === 'uncertain') {
      const blocked: GenerationRotationRecord = {
        ...record,
        phase: 'blocked',
        priorPhaseBeforeBlock: 'old_fenced',
        blockReason: 'launch_outcome_uncertain_fenced',
        holdReason: input.launchResult.error,
        holdBothGenerations: true,
        launchAttempted: true,
        launchOutcomeUncertain: true,
        launchState: 'uncertain_failed',
        launchOperationId: input.launchResult.operationId ?? record.launchOperationId,
        events: appendEvent(
          record,
          'blocked',
          'launch_outcome_uncertain',
          input.launchResult.error,
          input.now,
        ),
        updatedAt: input.now,
      };
      this.rotations.set(blocked.rotationId, blocked);
      return { ok: false, record: blocked, reason: 'launch_outcome_uncertain_fenced' };
    }

    if (input.launchResult.kind === 'failed') {
      const rolled = this.rollbackRotation({
        rotationId: record.rotationId,
        generation: input.generation,
        reason: `candidate_launch_failed:${input.launchResult.error}`,
        now: input.now,
      });
      if (rolled.ok && rolled.record) {
        const cleared: GenerationRotationRecord = {
          ...rolled.record,
          launchOutcomeUncertain: false,
          launchState: 'none',
        };
        this.rotations.set(cleared.rotationId, cleared);
        return { ...rolled, record: cleared };
      }
      return rolled;
    }

    // Native Chat requires BOTH an authorized fence (operator confirmation, or the Option B
    // cooperative stop verified above) AND a verified launch receipt.
    const receiptError = this.validateLaunchReceipt(record, input);
    if (receiptError !== null) {
      return { ok: false, record, reason: receiptError };
    }

    // Fail closed if post-launch verification explicitly detected a mismatch or missing required field.
    if (input.postLaunchVerification && input.postLaunchVerification.ok === false) {
      const hasUnexpectedBootstrap = input.postLaunchVerification.mismatches.some(
        (m) =>
          m === 'bootstrap_unexpected_activity' ||
          m.startsWith('bootstrap_unexpected_activity:'),
      );
      const hasMismatches = input.postLaunchVerification.mismatches.length > 0;
      const hasMissing = input.postLaunchVerification.missingRequiredFields.length > 0;
      const inferredOnlyFields = input.postLaunchVerification.inferredOnlyFields ?? [];
      const configuredOnlyFields = input.postLaunchVerification.configuredOnlyFields ?? [];
      const hasInferredOnly = inferredOnlyFields.length > 0;
      const hasConfiguredOnly = configuredOnlyFields.length > 0;
      const blockReason = hasUnexpectedBootstrap
        ? 'bootstrap_unexpected_activity'
        : (hasMissing || hasInferredOnly || hasConfiguredOnly) && !hasMismatches
          ? 'post_launch_settings_unverified'
          : 'post_launch_settings_mismatch';
      const issueSummary =
        [
          ...input.postLaunchVerification.mismatches,
          ...input.postLaunchVerification.missingRequiredFields,
          ...inferredOnlyFields,
          ...configuredOnlyFields,
        ].join('; ') || blockReason;
      if (input.launchResult.newSessionId?.trim()) {
        this.fencedMismatchedSessionIds.add(input.launchResult.newSessionId.trim());
      }
      if (input.launchResult.newHandle?.trim()) {
        this.fencedMismatchedSessionIds.add(input.launchResult.newHandle.trim());
      }
      const blocked: GenerationRotationRecord = {
        ...record,
        phase: 'blocked',
        priorPhaseBeforeBlock: 'old_fenced',
        newRunId: input.launchResult.newRunId,
        newSessionId: input.launchResult.newSessionId,
        newHandle: input.launchResult.newHandle,
        launchAttempted: true,
        launchOutcomeUncertain: false,
        launchState: 'uncertain_failed',
        blockReason,
        holdReason: issueSummary,
        holdBothGenerations: true,
        postLaunchVerification: input.postLaunchVerification,
        events: appendEvent(
          record,
          'blocked',
          blockReason,
          issueSummary,
          input.now,
          record.toGeneration,
        ),
        updatedAt: input.now,
      };
      this.rotations.set(blocked.rotationId, blocked);
      return { ok: false, record: blocked, reason: blockReason };
    }

    const updated: GenerationRotationRecord = {
      ...record,
      phase: 'new_active',
      newRunId: input.launchResult.newRunId,
      newSessionId: input.launchResult.newSessionId,
      newHandle: input.launchResult.newHandle,
      launchAttempted: true,
      launchOutcomeUncertain: false,
      launchState: 'verified',
      ...(input.postLaunchVerification !== undefined
        ? { postLaunchVerification: input.postLaunchVerification }
        : {}),
      blockReason: null,
      holdReason: null,
      holdBothGenerations: false,
      events: appendEvent(
        record,
        'new_active',
        'new_generation_activated',
        input.postLaunchVerification
          ? `Activated generation ${record.toGeneration} on run ${input.launchResult.newRunId} (settings=${input.postLaunchVerification.verificationLevel})`
          : `Activated generation ${record.toGeneration} on run ${input.launchResult.newRunId}`,
        input.now,
        record.toGeneration,
      ),
      updatedAt: input.now,
    };
    this.rotations.set(updated.rotationId, updated);
    // Permanently retire the old generation ONLY once the new generation is verified and activated.
    if (record.oldRunId) {
      this.retiredRunIds.add(record.oldRunId);
    }
    if (record.oldSessionId) {
      this.retiredSessionIds.add(record.oldSessionId);
    }

    if (record.candidate) {
      this.registerCoordinatorBinding({
        projectId: record.candidate.projectId,
        ...(record.candidate.projectName !== undefined
          ? { projectName: record.candidate.projectName }
          : {}),
        ...(record.candidate.workspaceName !== undefined
          ? { workspaceName: record.candidate.workspaceName }
          : {}),
        worktreeId: record.candidate.worktreeId,
        runId: input.launchResult.newRunId,
        coordinatorSessionId: input.launchResult.newSessionId,
        coordinatorHandle: input.launchResult.newHandle,
        harness: record.candidate.harness,
        provider: record.candidate.provider,
        accountFingerprint: record.candidate.accountFingerprint,
        model: record.candidate.model,
        effort: record.candidate.effort,
        ...(record.candidate.effortSupport !== undefined
          ? { effortSupport: record.candidate.effortSupport }
          : {}),
        surface: record.candidate.surface,
        generation: record.toGeneration,
        status: 'active',
        updatedAt: input.now,
      });
    }

    if (!gate.allowed) {
      // Safety still wins: now that the successor is on record, hold BOTH generations until the
      // gate clears (`resumeFromSafetyHold` restores `new_active`; nothing is ever relaunched).
      const blocked = this.applySafetyHold(updated, gate, input.now);
      return { ok: false, record: blocked, reason: gate.detail };
    }

    return { ok: true, record: updated, reason: 'new_active' };
  }

  /**
   * Pure launch-receipt validation for `kind: 'launched'` (no state change). Returns the rejection
   * reason, or null when the receipt may be recorded.
   */
  private validateLaunchReceipt(
    record: GenerationRotationRecord,
    input: ActivateNewGenerationInput,
  ): string | null {
    if (input.launchResult.kind !== 'launched') return 'launch_receipt_unverified';
    const isNativeChat = record.candidate?.surface === 'chat';
    const fenceAuthorized =
      record.operatorFenceConfirmed ||
      (record.candidate?.safeRetirementFenceCapability === 'cooperative_now_fence' &&
        !record.fallbackToManualReason);
    if (isNativeChat && !fenceAuthorized) return 'native_chat_hard_fence_unavailable';
    const receipt = input.launchResult;
    if (
      isNativeChat &&
      (input.verifiedLaunchReceipt === false ||
        !receipt.newRunId.trim() ||
        (!receipt.newSessionId && !receipt.newHandle))
    ) {
      return 'launch_receipt_unverified';
    }
    if (record.launchState === 'pending' && input.verifiedLaunchReceipt === false) {
      return 'launch_receipt_unverified';
    }
    return null;
  }

  beginCleanup(input: {
    readonly rotationId: string;
    readonly generation: number;
    readonly now: number;
    readonly safetyGate?: SharedSafetyGateInput;
  }): RotationTransitionResult {
    const fresh = this.checkFreshness(input.rotationId, input.generation);
    if (!fresh.ok) {
      return { ok: false, record: fresh.record, reason: fresh.reason };
    }
    const record = fresh.record;

    if (input.generation !== record.toGeneration) {
      return { ok: false, record, reason: 'stale_event_rejected:obsolete_generation' };
    }

    if (input.safetyGate) {
      const gate = evaluateSharedSafetyGate(input.safetyGate);
      if (!gate.allowed) {
        const blocked = this.applySafetyHold(record, gate, input.now);
        return { ok: false, record: blocked, reason: gate.detail };
      }
    }

    if (record.phase === 'cleanup_pending') {
      return { ok: true, record, reason: 'idempotent_replay', idempotentReplay: true };
    }
    if (record.phase !== 'new_active') {
      return { ok: false, record, reason: `invalid_phase:${record.phase}` };
    }

    const updated: GenerationRotationRecord = {
      ...record,
      phase: 'cleanup_pending',
      events: appendEvent(
        record,
        'cleanup_pending',
        'cleanup_pending',
        'New generation active; retiring old generation and releasing settled workers',
        input.now,
        record.toGeneration,
      ),
      updatedAt: input.now,
    };
    this.rotations.set(updated.rotationId, updated);
    return { ok: true, record: updated, reason: 'cleanup_pending' };
  }

  commitRotation(input: {
    readonly rotationId: string;
    readonly generation: number;
    readonly now: number;
  }): RotationTransitionResult {
    const fresh = this.checkFreshness(input.rotationId, input.generation);
    if (!fresh.ok) {
      return { ok: false, record: fresh.record, reason: fresh.reason };
    }
    const record = fresh.record;

    if (input.generation !== record.toGeneration) {
      return { ok: false, record, reason: 'stale_event_rejected:obsolete_generation' };
    }

    if (record.phase === 'committed') {
      return { ok: true, record, reason: 'idempotent_replay', idempotentReplay: true };
    }
    if (record.phase !== 'cleanup_pending') {
      return { ok: false, record, reason: `invalid_phase:${record.phase}` };
    }

    const updated: GenerationRotationRecord = {
      ...record,
      phase: 'committed',
      blockReason: null,
      holdReason: null,
      holdBothGenerations: false,
      events: appendEvent(
        record,
        'committed',
        'rotation_committed',
        `Generation rotation committed (${record.fromGeneration} -> ${record.toGeneration})`,
        input.now,
        record.toGeneration,
      ),
      updatedAt: input.now,
    };
    this.rotations.set(updated.rotationId, updated);
    if (record.oldRunId) {
      this.retiredRunIds.add(record.oldRunId);
    }
    if (record.oldSessionId) {
      // The old coordinator session stays permanently retired even after commit, so a chat tab
      // left open can never be auto-resumed, re-woken, or used to dispatch.
      this.retiredSessionIds.add(record.oldSessionId);
    }

    const oldBinding = this.getCoordinatorBinding(record.projectId, record.oldRunId);

    // Ensure the committed successor binding carries the committed candidate target settings.
    if (record.newRunId && record.candidate) {
      this.registerCoordinatorBinding({
        projectId: record.candidate.projectId,
        ...(record.candidate.projectName !== undefined
          ? { projectName: record.candidate.projectName }
          : {}),
        ...(record.candidate.workspaceName !== undefined
          ? { workspaceName: record.candidate.workspaceName }
          : {}),
        worktreeId: record.candidate.worktreeId,
        runId: record.newRunId,
        coordinatorSessionId: record.newSessionId,
        coordinatorHandle: record.newHandle,
        harness: record.candidate.harness,
        provider: record.candidate.provider,
        accountFingerprint: record.candidate.accountFingerprint,
        model: record.candidate.model,
        effort: record.candidate.effort,
        ...(record.candidate.effortSupport !== undefined
          ? { effortSupport: record.candidate.effortSupport }
          : {}),
        surface: record.candidate.surface,
        generation: record.toGeneration,
        status: 'active',
        updatedAt: input.now,
      });
    }

    const isSwitch =
      record.switchTriggerKind !== undefined ||
      record.requestedTarget != null ||
      isTargetChanged(oldBinding, record.candidate);
    if (isSwitch) {
      const originKey = makeSwitchOriginKey(record.projectId, record.worktreeId);
      if (record.switchTriggerKind === 'quota_reset_return') {
        this.switchOrigins.delete(originKey);
      } else if (!this.switchOrigins.has(originKey) && oldBinding && oldBinding.model?.trim()) {
        const originCandidate: SwitchOriginRecord = {
          projectId: record.projectId,
          worktreeId: record.worktreeId,
          original: {
            harness: oldBinding.harness,
            provider: oldBinding.provider,
            accountFingerprint: oldBinding.accountFingerprint ?? '',
            model: oldBinding.model.trim(),
            effort: oldBinding.effort,
            ...(oldBinding.effortSupport !== undefined
              ? { effortSupport: oldBinding.effortSupport }
              : {}),
          },
          switchedByRuleId: record.switchRuleId ?? record.rotationId,
          switchedAt: input.now,
        };
        if (isValidSwitchOriginRecord(originCandidate)) {
          this.switchOrigins.set(originKey, originCandidate);
        }
      }

      this.recordSwitchHistory({
        at: input.now,
        projectId: record.projectId,
        fromRunId: record.oldRunId,
        toRunId: record.newRunId,
        triggerKind: record.switchTriggerKind ?? 'context_pressure',
        ruleId: record.switchRuleId ?? null,
        fromTarget: {
          harness: oldBinding?.harness ?? '',
          provider: oldBinding?.provider ?? '',
          model: oldBinding?.model ?? null,
          effort: oldBinding?.effort ?? null,
          accountFingerprint: oldBinding?.accountFingerprint ?? '',
        },
        toTarget: {
          harness: record.candidate?.harness ?? oldBinding?.harness ?? '',
          provider: record.candidate?.provider ?? oldBinding?.provider ?? '',
          model: record.candidate?.model ?? null,
          effort: record.candidate?.effort ?? null,
          accountFingerprint: record.candidate?.accountFingerprint ?? '',
        },
        outcome: 'committed',
        reason: `committed:${record.fromGeneration}->${record.toGeneration}`,
        ...(record.postLaunchVerification
          ? { verificationLevel: record.postLaunchVerification.verificationLevel }
          : {}),
      });
    }

    this.updateCoordinatorBindingStatus(record.projectId, record.oldRunId, 'retired', input.now);
    return { ok: true, record: updated, reason: 'committed' };
  }

  rollbackRotation(input: {
    readonly rotationId: string;
    readonly generation: number;
    readonly reason: string;
    readonly now: number;
  }): RotationTransitionResult {
    const fresh = this.checkFreshness(input.rotationId, input.generation);
    if (!fresh.ok) {
      return { ok: false, record: fresh.record, reason: fresh.reason };
    }
    const record = fresh.record;

    if (record.phase === 'committed') {
      return { ok: false, record, reason: 'cannot_rollback_committed' };
    }
    if (record.phase === 'rolled_back') {
      return { ok: true, record, reason: 'idempotent_replay', idempotentReplay: true };
    }

    const holdSafely = record.oldGenerationFenced;
    const updated: GenerationRotationRecord = {
      ...record,
      phase: 'rolled_back',
      blockReason: input.reason,
      holdReason: holdSafely ? 'rolled_back_old_still_fenced' : null,
      holdBothGenerations: holdSafely,
      events: appendEvent(
        record,
        'rolled_back',
        'rotation_rolled_back',
        holdSafely
          ? `${input.reason} (old already fenced; holding safely)`
          : `${input.reason} (old re-enabled)`,
        input.now,
      ),
      updatedAt: input.now,
    };
    this.rotations.set(updated.rotationId, updated);

    if (!holdSafely) {
      this.updateCoordinatorBindingStatus(record.projectId, record.oldRunId, 'active', input.now);
    } else {
      this.updateCoordinatorBindingStatus(record.projectId, record.oldRunId, 'fenced', input.now);
    }

    return { ok: true, record: updated, reason: 'rolled_back' };
  }

  /**
   * Keeps both generations fenced and marks the old coordinator binding as fenced when a failed
   * switch cannot safely resume the old coordinator (e.g., old provider is quota-latched,
   * schedule-stopped, or blocked by manual pause / stale safety / legacy conflict).
   */
  holdRotationBothGenerations(input: {
    readonly rotationId: string;
    readonly generation: number;
    readonly reason: string;
    readonly detail?: string;
    readonly now: number;
  }): RotationTransitionResult {
    const fresh = this.checkFreshness(input.rotationId, input.generation);
    if (!fresh.ok) {
      return { ok: false, record: fresh.record, reason: fresh.reason };
    }
    const record = fresh.record;
    if (record.phase === 'committed') {
      return { ok: false, record, reason: 'cannot_hold_committed' };
    }
    const updated: GenerationRotationRecord = {
      ...record,
      phase: 'blocked',
      blockReason: input.reason,
      holdReason: 'rollback_held_old_unsafe',
      holdBothGenerations: true,
      oldGenerationFenced: true,
      events: appendEvent(
        record,
        'blocked',
        'rotation_held_both_generations',
        input.detail
          ? `Held both generations safely (${input.detail}): ${input.reason}`
          : `Held both generations safely: ${input.reason}`,
        input.now,
      ),
      updatedAt: input.now,
    };
    this.rotations.set(updated.rotationId, updated);
    this.updateCoordinatorBindingStatus(record.projectId, record.oldRunId, 'fenced', input.now);
    return { ok: true, record: updated, reason: 'held_both_generations' };
  }

  /**
   * Safely rolls back a failed or post-launch-unverified rotation to the old coordinator when
   * (and ONLY when) launch outcome is definitive, the new session is confirmed inactive, and the
   * old generation has not been permanently retired. Keeps `fencedMismatchedSessionIds` intact so
   * any failed/mismatched new session stays permanently fenced.
   */
  rollbackFailedLaunchToOldCoordinator(input: {
    readonly rotationId: string;
    readonly generation: number;
    readonly reason: string;
    readonly newSessionConfirmedInactive: boolean;
    readonly now: number;
  }): RotationTransitionResult {
    const fresh = this.checkFreshness(input.rotationId, input.generation);
    if (!fresh.ok) {
      return { ok: false, record: fresh.record, reason: fresh.reason };
    }
    const record = fresh.record;

    if (record.phase === 'committed') {
      return { ok: false, record, reason: 'cannot_rollback_committed' };
    }
    if (record.phase === 'rolled_back' && !record.holdBothGenerations) {
      return { ok: true, record, reason: 'idempotent_replay', idempotentReplay: true };
    }
    if (record.launchOutcomeUncertain === true) {
      return { ok: false, record, reason: 'launch_outcome_uncertain_fenced' };
    }
    if (!input.newSessionConfirmedInactive) {
      return { ok: false, record, reason: 'new_session_not_confirmed_inactive' };
    }
    if (this.retiredRunIds.has(record.oldRunId)) {
      return { ok: false, record, reason: 'old_generation_already_retired' };
    }

    const isAllowedPhase =
      record.phase === 'blocked' ||
      record.phase === 'old_fenced' ||
      (record.phase === 'rolled_back' && record.holdBothGenerations);
    if (!isAllowedPhase) {
      return { ok: false, record, reason: `invalid_phase:${record.phase}` };
    }

    const updated: GenerationRotationRecord = {
      ...record,
      phase: 'rolled_back',
      holdBothGenerations: false,
      oldGenerationFenced: false,
      holdReason: null,
      rollbackReason: input.reason,
      events: appendEvent(
        record,
        'rolled_back',
        'rotation_rolled_back_to_old_coordinator',
        `Safely rolled back to old coordinator ${record.oldRunId}: ${input.reason}`,
        input.now,
      ),
      updatedAt: input.now,
    };
    this.rotations.set(updated.rotationId, updated);
    this.updateCoordinatorBindingStatus(record.projectId, record.oldRunId, 'active', input.now);
    return { ok: true, record: updated, reason: 'rolled_back' };
  }

  resumeFromSafetyHold(input: {
    readonly rotationId: string;
    readonly generation: number;
    readonly safetyGate: SharedSafetyGateInput;
    readonly now: number;
  }): RotationTransitionResult {
    const fresh = this.checkFreshness(input.rotationId, input.generation);
    if (!fresh.ok) {
      return { ok: false, record: fresh.record, reason: fresh.reason };
    }
    const record = fresh.record;

    if (record.phase !== 'blocked') {
      return { ok: false, record, reason: `invalid_phase:${record.phase}` };
    }

    // Never auto-clear uncertain launch fences, native chat hard-fence blocks, or post-launch mismatches.
    if (record.launchOutcomeUncertain) {
      return { ok: false, record, reason: 'launch_outcome_uncertain_fenced' };
    }
    if (record.blockReason === 'native_chat_hard_fence_unavailable') {
      return { ok: false, record, reason: 'native_chat_hard_fence_unavailable' };
    }
    if (
      record.blockReason === 'post_launch_settings_mismatch' ||
      record.blockReason === 'post_launch_settings_unverified' ||
      record.blockReason === 'bootstrap_unexpected_activity'
    ) {
      return { ok: false, record, reason: record.blockReason };
    }

    const gate = evaluateSharedSafetyGate(input.safetyGate);
    if (!gate.allowed) {
      const stillBlocked = this.applySafetyHold(record, gate, input.now);
      return { ok: false, record: stillBlocked, reason: gate.detail };
    }

    const restoredPhase = record.priorPhaseBeforeBlock ?? 'observing';
    const updated: GenerationRotationRecord = {
      ...record,
      phase: restoredPhase,
      priorPhaseBeforeBlock: null,
      blockReason: null,
      holdReason: null,
      holdBothGenerations: false,
      events: appendEvent(
        record,
        restoredPhase,
        'safety_hold_cleared',
        `Resumed phase ${restoredPhase} after safety gate cleared`,
        input.now,
      ),
      updatedAt: input.now,
    };
    this.rotations.set(updated.rotationId, updated);
    return { ok: true, record: updated, reason: restoredPhase };
  }
}

// ---------------------------------------------------------------------------
// 5. Worker Generation Policy
// ---------------------------------------------------------------------------

export type WorkerGenerationDecisionAction =
  | 'launch_fresh_worker'
  | 'reuse_existing_worker'
  | 'release_worker'
  | 'allow_compact_and_continue'
  | 'hold_safe';

export interface WorkerGenerationPolicyInput {
  readonly taskRelatedness: TaskRelatedness;
  readonly taskStatus: 'new' | 'in_progress' | 'settled_completed' | 'settled_failed' | 'unknown';
  readonly keepOpen: boolean;
  readonly inFlightVerification: boolean;
  readonly hasUncommittedChanges: boolean;
  readonly atSafeCheckpoint: boolean;
  readonly contextHealthy: boolean;
  readonly cacheBeneficial: boolean;
  readonly compactionCount: number;
  readonly maxCompactionsBeforeReeval?: number;
}

export interface WorkerGenerationDecision {
  readonly action: WorkerGenerationDecisionAction;
  /** Normal generation rotation NEVER uses `--retry-of`. */
  readonly useRetryOf: false;
  readonly reason: string;
}

/**
 * Deterministic worker generation policy:
 * - Independent new task -> `launch_fresh_worker` (NEVER `--retry-of`).
 * - Same-task / high-relatedness with healthy context & beneficial cache -> `reuse_existing_worker`.
 * - Settled completed task (not kept open & not mid-verification) -> `release_worker`.
 * - Large task mid-execution with repeated compactions -> `allow_compact_and_continue` or `hold_safe`
 *   when dirty / mid-verification / not at a safe checkpoint.
 */
export function evaluateWorkerGenerationDecision(
  input: WorkerGenerationPolicyInput,
): WorkerGenerationDecision {
  const maxCompactions = input.maxCompactionsBeforeReeval ?? 2;

  if (input.taskStatus === 'settled_completed') {
    if (input.keepOpen || input.inFlightVerification) {
      return {
        action: 'hold_safe',
        useRetryOf: false,
        reason: input.keepOpen
          ? 'settled_worker_kept_open_by_user'
          : 'settled_worker_mid_verification',
      };
    }
    return {
      action: 'release_worker',
      useRetryOf: false,
      reason: 'settled_completed_worker_eligible_for_release',
    };
  }

  if (input.taskStatus === 'unknown') {
    return {
      action: 'hold_safe',
      useRetryOf: false,
      reason: 'unknown_task_status_fail_safe',
    };
  }

  if (input.taskRelatedness === 'independent_task' || input.taskStatus === 'new') {
    return {
      action: 'launch_fresh_worker',
      useRetryOf: false,
      reason: 'independent_task_requires_fresh_worker_session',
    };
  }

  if (
    (input.taskRelatedness === 'same_task' || input.taskRelatedness === 'related_followup') &&
    input.contextHealthy &&
    input.cacheBeneficial &&
    input.taskStatus !== 'settled_failed'
  ) {
    return {
      action: 'reuse_existing_worker',
      useRetryOf: false,
      reason: 'same_task_healthy_context_and_beneficial_cache',
    };
  }

  if (
    input.compactionCount >= maxCompactions &&
    (input.hasUncommittedChanges || input.inFlightVerification || !input.atSafeCheckpoint)
  ) {
    return {
      action: 'allow_compact_and_continue',
      useRetryOf: false,
      reason: 'mid_execution_compaction_unsafe_to_rotate',
    };
  }

  if (
    input.atSafeCheckpoint &&
    !input.hasUncommittedChanges &&
    !input.inFlightVerification &&
    !input.contextHealthy
  ) {
    return {
      action: 'launch_fresh_worker',
      useRetryOf: false,
      reason: 'safe_checkpoint_unhealthy_context_rotate_fresh',
    };
  }

  return {
    action: 'hold_safe',
    useRetryOf: false,
    reason: 'awaiting_safe_checkpoint_or_context_signal',
  };
}
