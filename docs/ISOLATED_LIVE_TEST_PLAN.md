# Usage Guard — Operational Ergonomics, Audits & Isolated Native Chat Live Test Plan

- **Document Status:** Ready for User Review (NO live stop/resume tests executed without explicit approval)
- **Baseline Commit:** `520e0af` + dry-run live verification on Orca `1.4.286`
- **Last Updated:** 2026-12-02

---

## 1. Resume Authority Ergonomics (`authorizedCallersByRun`)

### 1.1 Current State & Operational Friction
Currently, `PersistedUserConfig.authorizedCallersByRun` (`Record<runId, terminalHandle>`) defaults to `{}` (fail-safe: Usage Guard never creates terminals or binds coordinator authority without explicit user approval).
- **When a Run has an existing coordinator (`coordinator_handle !== null`):** Usage Guard **never** replaces or usurps it (`holdReason: "authority_coordinator_present"`).
- **When a new Run is auto-detected with a vacant coordinator (`coordinator_handle === null`):** Usage Guard holds auto-resume (`holdReason: "authority_missing_vacant_run"`) and surfaces the reason in the panel and audit log.
- **Orca restart validity:** Terminal handles created before a full Orca restart become stale (`terminal_handle_stale`), so any saved handle must be validated via `orca terminal show --terminal <handle> --json` before reuse.

### 1.2 Proposed Low-Friction, Zero-Usurpation UX (Next UI Enhancement)
To avoid forcing users to manually look up Run IDs and terminal handles for every new Run while strictly respecting Orca's authority model:
1. **Per-Run One-Click Approval (Vacant Runs Only):** In the Overview table, whenever a tracked worker has `holdReason === "authority_missing_vacant_run"`, show a single explicit button: **"Authorize Resume for This Run"**. Clicking it asks for confirmation, creates one dedicated `--title "Usage Guard" --keep-open` terminal in that Run's worktree, binds it via `orca orchestration run-use --id <runId> --from <handle>` (ONLY if `coordinator_handle` is still vacant!), and saves the handle in `authorizedCallersByRun`.
2. **Optional Workspace/Global Opt-In Policy (Vacant Runs Only):** An explicit, opt-in setting (`allowGuardBindingOnVacantRuns: false` by default) that only ever binds Runs whose `coordinator_handle` is empty — **never** touching Runs with an existing coordinator.
3. **Existing Coordinator Notification:** When `coordinator_handle` is held by a live coordinator, Usage Guard never attempts takeover; it displays `authority_coordinator_present` and notifies the user that the existing coordinator owns the Run.

---

## 2. Antigravity Quota Reset Audit (`reset_timestamp_or_unused_null`)

Usage Guard distinguishes all six Antigravity states strictly (never assuming `usedPercent: 0` + `resetsAt: null` alone proves a safe reset):

| State | Signal from `agy usage --json` / Receiver | Latch Release Allowed? |
| --- | --- | --- |
| **1. Verified unused new window** | `status === "SUCCESS"`, `remaining_fraction === 1`, **explicit sentinel** `reset_time === "1970-01-01T00:00:00Z"` (`unusedWindowSentinel: true`), `freshness === "fresh"`, `observedAt >= old expectedResetsAt` & `observedAt > latchedObservedAt` | **Yes** (only when all other stop conditions clear) |
| **2. Missing / unparseable `reset_time`** | `reset_time` omitted, `null`, `""`, or invalid ISO string (`unusedWindowSentinel` is NOT set) | **No** (held safely) |
| **3. Auth error / unauthenticated** | `status !== "SUCCESS"` or `agent_state === "authenticating"` or `email === null` (`status: "error" | "unavailable"`) | **No** (`freshness === "unknown"`) |
| **4. Stale data** | `now - sourceUpdatedAt > freshThresholdMs` | **No** |
| **5. Uninitialized / partial bucket** | `remaining_fraction` missing or `remaining_amount` only (`usedPercent: null`) | **No** |
| **6. Different Antigravity account** | **Known CLI Limitation:** `agy usage --json` omits `email`/`accountId`, so account switches behind `agy` cannot be detected from `agy usage --json` alone. | **Caveat documented:** Users must not switch Antigravity accounts mid-hold; passive Status Line receiver hashes `email` when available. |

---

## 3. Native Chat Worker Launch Blocking Verification Plan (`agent.launch.before`)

We strictly separate **Hook Invocation** (*did Orca invoke `agent.launch.before`?*) from **Launch Denial** (*did returning `{ deny }` actually prevent the worker from starting?*):

| Scenario | Expected Behavior | Token Scoping Check |
| --- | --- | --- |
| **A. Same-Task `worker-start --retry-of` by Coordinator AI** | Denied during active stop window | Must NOT match any Usage Guard `ControlTransactionRegistry` token |
| **B. New Task `worker-start` in same Run** | Denied when sharing stopped provider/quota | Blocked by shared `providerPolicyCache` |
| **C. New Task `worker-start` in a different Run** | Denied when sharing stopped provider/quota | Blocked by shared `providerPolicyCache` |
| **D. Sibling worker sharing same quota** | Denied | Blocked by shared `providerPolicyCache` |
| **E. Usage Guard's own authorized `worker-start --retry-of`** | **Allowed** via short-lived `ControlTransactionRegistry` token | Bound to `{ kind: 'resume', workspaceId, agent, runId, taskId, dispatchId }` — cannot leak to concurrent launch for a different Task/Run |
| **F. Explicit user `TemporaryOverride`** | Allowed until override expires | Audited in `AuditLogger` |

> **API Gap Contingency:** If isolated testing confirms Orca `1.4.286` does NOT fire `agent.launch.before` for `mode: "structured"` (`structworker_*`) Native Chat workers, we record that exact finding in `FEASIBILITY.md` & `README`, keep anti-thrash audit warnings active, and propose an upstream `orchestration.worker.start.before` hook to Orca.

---

## 4. Isolated Native Chat Worker Live Stop/Resume Test Plan (Awaiting User Approval)

> **GATE:** Do **NOT** execute until the user explicitly approves this test plan.

### 4.1 Isolation & Minimal-Cost Design
- **Strategy:** Use a **2-minute weekday schedule stop window** (e.g., `HH:MM` to `HH:MM+2m`, `Asia/Tokyo`) instead of exhausting real API quota.
- **Disposable Environment:** Create a dedicated temporary test worktree and a brand-new isolated Run (`run_test_*`) completely separate from all active user projects.
- **Estimated Quota Spend:** Minimal (1 short benign test task prompt that sleeps/waits or edits a dummy scratch file inside the disposable test worktree, plus 1 retry turn after the 2-minute window ends).
- **Zero Impact on Existing Systems:** Does NOT touch `com.devdoglab.usage-guard.host`, `~/.agents/skills/orca-usage-guard/`, `devdog-lab.antigravity-usage`, or any active user Runs.

### 4.2 Exact Verification Checklist (13 Required Items)
1. **Direct Stop by Usage Guard:** Schedule window activates → Usage Guard invokes `orca orchestration worker-stop` directly (verified in `orca plugin logs` and audit log).
2. **Stop Receipt Confirmation:** Verify `receipt.state === "stopped"` & `receipt.processAction === "closed_agent_terminal"` and `worker-show` shows `outcome: "stopped"`, `liveness: "exited"`.
3. **Worktree & Uncommitted Diff Preservation:** Verify a dummy uncommitted file created in the disposable worktree survives `worker-stop` untouched.
4. **Launch Blocking During Active Stop:** Attempt a test `worker-start` for the same provider during the 2-minute stop window → record whether `agent.launch.before` fired and whether launch was denied.
5. **No AI/Bot Intervention Proof:** Run the entire stop → wait → resume cycle with **NO Coordinator AI chat open or interacting**; verify from `orca plugin logs`, `worker-show`, and `auditEntries` that Usage Guard's worker process was the sole actor.
6. **Authorized Resume Authority:** Test both (a) vacant Run without approved handle → held with `authority_missing_vacant_run`, and (b) explicitly approved test handle → `worker-start --retry-of` succeeds.
7. **Model & Effort Preservation:** Verify replacement worker's `startOptions.launch.effective.{model, effort}` match the stopped worker.
8. **Completed Task Exclusion:** Mark a second test Task `completed` before window end → verify Usage Guard drops it (`task_already_finished`) and does NOT re-run it.
9. **Duplicate Launch Prevention:** Verify only 1 replacement Dispatch is created across multiple ticks.
10. **Manual Pause Precedence:** Manually pause a stopped test target → verify it does NOT auto-resume when the schedule window ends.
11. **Multi-Condition Independence:** Keep a second stop condition active while the first clears → verify worker remains stopped until BOTH clear.
12. **Legacy Skill Conflict Guard:** Confirm live mutations remain blocked while `com.devdoglab.usage-guard.host` is active (test only runs in an isolated scope or after user-approved temporary pause of legacy conflict check for the disposable test Run).
13. **Cleanup:** Run `orca orchestration worker-stop` on any remaining test worker, remove the disposable test worktree (`orca worktree rm`), delete the temporary test schedule rule, and restore `dryRun: true` and `autoResume: false`.

---

## 6. Live Execution Summary (2026-12-02, Orca `1.4.286`)

An isolated live test was executed against a disposable test worktree, a dedicated monitoring terminal bound via `run-use` on an isolated test Run (`allowedRunIds` scoped to that Run only), and a 2-minute Codex schedule stop window (`dryRun: false`, `autoResume: true`, legacy LaunchAgent temporarily unloaded during the test and reloaded immediately afterward).

| Verification Item | Live Result | Notes |
| --- | --- | --- |
| Schedule-based auto-stop (`scheduleRules`) | **PASSED (Live)** | Usage Guard detected the active schedule window and triggered direct stop on the isolated Native Chat Worker. |
| Direct stop via Orca (`worker-stop` + receipt) | **PASSED (Live)** | Orca confirmed `worker.state = stopped` and `liveness.verdict = exited`; uncommitted worktree diff remained intact. |
| Pre-launch blocking during active stop window (`agent.launch.before`) | **FAILED / API Gap (Live)** | Confirmed empirically on Orca `1.4.286` that `agent.launch.before` does **not** fire for `mode: "structured"` Native Chat `worker-start` launches (reconcile tick still detects and stops unauthorized workers afterward). |
| AI-free autonomous auto-resume after window end | **PASSED (Live)** | Within ~6–8s after window end, Usage Guard's own trusted-worker process invoked `worker-start --retry-of` with the authorized monitoring terminal handle — zero Coordinator AI involvement. |
| Legitimate resume authority (`run-use` binding) | **PASSED (Live)** | Resume succeeded via `--from <authorizedTerminalHandle>` without coordinator usurpation. |
| Model / Effort / Worktree / Task preservation | **PASSED (Live)** | Replacement worker preserved `agent`, `model`, `effort`, `taskId`, `worktreeId` (`worktree: reused`), and uncommitted worktree diff. |
| Duplicate launch prevention | **PASSED (Live)** | Exactly one replacement worker launched; manually stopped sibling dispatch was not touched. |
| Audit log recording | **PASSED (Live)** | `stop_confirmed`, `resume_requested`, and `resume_confirmed` recorded with timestamps (fixed minor `dry_run_skip` `eventKind` classification bug discovered during the test). |
| Scope isolation (`allowedRunIds`) | **PASSED (Live)** | Unrelated active production workers in other Runs remained completely untouched. |
| Completed task exclusion & multi-condition hold | **Unit/Integration Verified Only** | Covered by automated tests (`test/orchestration.test.ts`); not re-run live to minimize quota spend. |

Full restoration (`dryRun: true`, `autoResume: false`, `allowedRunIds: []`, `authorizedCallersByRun: {}`, test schedule deleted, test worker stopped, test terminal closed, test worktree removed, legacy LaunchAgent reloaded and heartbeat confirmed active) was verified immediately after the test. Total Codex 5h quota delta: `+1%` (weekly `+0%`).

---

## 7. Live Quota Control & Real Window Reset Verification (2026-12-02 – 2026-12-03, Orca `1.4.286`)

A second isolated live test was executed on `codex:default:session` (5-hour window) using a temporary low threshold (`40%` vs live `53%`) ahead of a real scheduled quota reset, combined with a 5-minute secondary schedule rule (`00:00`–`00:05`), a pre-completed Task, and a manually stopped Task:

| Verification Item | Live Result | Notes |
| --- | --- | --- |
| Live usage retrieval & `readAt` vs `sourceUpdatedAt` freshness | **PASSED (Live)** | Confirmed `readAt` updates on every tick while `sourceUpdatedAt` reflects Orca's ~10-minute background polling interval (Antigravity `agy usage --json` updates on every read). |
| Quota threshold latch & direct stop (`40%` vs `53%`) | **PASSED (Live)** | Activated `codex:default:session` latch (`statusKind: stopped_usage`), retried transient `cannot stop from starting` automatically, and confirmed `worker.state = stopped` / `liveness = exited` (`stop_confirmed`). |
| Refusal to release latch on wall-clock `resetsAt` passage alone | **PASSED (Live)** | After `resetsAt` passed while Orca's cached `sourceUpdatedAt` was still pre-reset, Usage Guard kept `latched: true` and refused premature resume. |
| Multi-condition hold (`quota` + `schedule`) | **PASSED (Live)** | Displayed `statusKind: stopped_multiple` with both reasons, transitioned to `stopped_usage` when the schedule ended, and held until the real quota reset was observed. |
| Real quota window reset detection (non-zero `1%` post-reset) | **PASSED (Live)** | When Orca refreshed into the new 5-hour window (`resetsAt` advanced +5h, `usedPercent: 1%`), Usage Guard released the latch with `lastReleaseReason: verified_new_quota_window` — confirming the 2026-12-02 `1%` incident cannot recur. |
| AI-free autonomous auto-resume & work preservation | **PASSED (Live)** | Usage Guard autonomously invoked `worker-start --retry-of` via the authorized `run-use` handle, preserving `agent`, `model`, `effort`, `taskId`, `worktree` (`reused`), and uncommitted diff. |
| Completed Task exclusion (`completed`) | **PASSED (Live)** | Task marked `completed` before reset was dropped (`reasonCodes: ["task_already_finished"]`) and never resumed. |
| Manual stop preservation & duplicate launch prevention | **PASSED (Live)** | Manually stopped Task remained stopped; exactly one replacement worker launched (`active: 1`). |
| Scope isolation (`allowedRunIds`) | **PASSED (Live)** | Unrelated active worker in another Run remained completely untouched. |
| Error/outage/auth-failure/account-switch/estimated-only safety | **Unit/Integration Verified Only** | Verified via automated suites (`test/incident-regressions.test.ts`, `test/core.test.ts`, `test/codex-review-fixes.test.ts`); not fault-injected against live accounts. |

Full restoration (`dryRun: true`, `autoResume: false`, `codex-5h: 90%`, `scheduleRules: []`, `allowedRunIds: []`, `authorizedCallersByRun: {}`, test worker stopped, test terminal closed, test worktree removed, legacy LaunchAgent reloaded and heartbeat confirmed active) was verified immediately after the test. Total Codex quota impact: `+2%` in the expiring window before reset, `1%` in the new window, weekly `+0%`.

---

## 8. Live Z.ai GLM Reset & Antigravity Stop Verification (2026-12-03, Orca `1.4.286`)

A third isolated live test verified **Z.ai GLM (`zai-glm:default:session`)** across a real 5-hour quota reset and **Antigravity (`antigravity:default:gemini-5h`)** threshold stop on a disposable Run (`allowedRunIds` scoped strictly to the test Run):

| Provider / Item | Live Result | Notes |
| --- | --- | --- |
| **Z.ai GLM (`claude` + `glm-5.4[1m]`) — Threshold Stop (`70%` vs `83%`)** | **PASSED (Live)** | Attributed `claude` + `glm-5.4[1m]` to `zai-glm` (not `anthropic`), latched `zai-glm:default:session`, and directly stopped the worker (`stop_confirmed`, `stopped` / `exited`). |
| **Z.ai GLM — Real Quota Window Reset (`1%` Post-Reset) & AI-Free Auto-Resume** | **PASSED (Live)** | Refused premature resume while cached `sourceUpdatedAt` preceded `resetsAt`. Within 16s after Orca refreshed into the new 5-hour window (`usedPercent: 1%`, `resetsAt` +5h), released latch (`verified_new_quota_window`) and autonomously resumed via `worker-start --retry-of` preserving `claude`, `glm-5.4[1m]`, `effort: max`, `worktree: reused`, and uncommitted diff — directly confirming non-recurrence of the 2026-12-02 `1%` Z.ai GLM incident. |
| **Antigravity (`antigravity` + `gemini-4-neon`) — Threshold Stop (`5%` vs `15.4%`)** | **PASSED (Live)** | Latched `antigravity:default:gemini-5h` from live `agy usage --json` and directly stopped the worker (`stop_confirmed`, `stopped` / `exited`). |
| **Cross-Provider Isolation** | **PASSED (Live)** | When Z.ai GLM reset and auto-resumed, the Antigravity worker remained safely held (`holdReason: quota:antigravity:default:gemini-5h`). |
| **Antigravity — Real Quota Reset & Auto-Resume** | **Unverified Live (Unit/Integration Verified)** | Next `gemini-5h` reset was ~3.5 hours away; not waited live to avoid pausing the legacy LaunchAgent for hours. |

Full restoration (`dryRun: true`, `autoResume: false`, `zai-glm-5h: 90%`, `antigravity-gemini-5h: 90%`, `allowedRunIds: []`, `authorizedCallersByRun: {}`, test terminal closed, test worktree removed, legacy LaunchAgent reloaded) was verified immediately afterward.
