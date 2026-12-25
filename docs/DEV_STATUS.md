# Usage Guard — Development Status & Handoff Ledger

> **Purpose:** Single source of truth for current progress, key architectural decisions, open questions, and immediate next tasks so **Gemini Neon**, **Gemini Hydrogen**, **Codex**, or **Claude Code** can resume or take over cleanly at any moment.

- **Last Updated:** 2026-12-03
- **Current Coordinator:** Gemini Neon
- **Current Phase:** Isolated Native Chat Worker Live Schedule Control + Live Quota Threshold Stop, Real Quota Window Reset (`1%` Post-Reset Rollover), Multi-Condition Hold, Completed/Manual-Stop Exclusion, and AI-Free Auto-Resume All Verified on Orca `1.4.286` (Restored to `dryRun: true`, `autoResume: false`, Legacy LaunchAgent Active)
- **Target Orca Version:** `>= 1.4.260` (Verified on `1.4.286`, Host API `1.10`)
- **Remote Push Status:** Local commits only (push prohibited until explicit user request)

---

## 1. Completed Milestones

| Milestone | Status | Notes |
| --- | --- | --- |
| Phase 0 Feasibility & Expanded Provider Research | **Done** | Verified Orca `1.4.286` typings, CLI, `src/main/rate-limits` staleness, 10 Orca providers + other agents ([FEASIBILITY.md](./FEASIBILITY.md)). |
| Requirements Update (Team Structure & Staleness/Antigravity) | **Done** | Updated [USAGE_GUARD_REQUIREMENTS.md](../USAGE_GUARD_REQUIREMENTS.md) Section 3 & Section 8. |
| Architecture Design (`docs/ARCHITECTURE.md`) | **Done** | Covers Usage cache staleness, Antigravity standalone adapter & coexistence, self-hook exemption (`ControlTransactionRegistry`), dual-axis extensibility. |
| Implementation Plan & Handoff Guide (`docs/IMPLEMENTATION_PLAN.md`) | **Done** | Execution control verification prioritized ahead of full panel UI; task breakdown ready for Gemini Hydrogen. |
| Phase 1 Core Engines, Adapters & Mock Suite (`T1.1`–`T1.7`) | **Done** | Implemented pure core (`freshness`, `schedule`, `quota-latch`, `overrides`, `policy`, `identity`, `transactions`), adapters (`orca-cli`, `antigravity`, `bin/antigravity-statusline-receiver.mjs`), execution (`HookGuard`, `ExecutionController`), and 17/17 passing unit/mock tests (`pnpm run typecheck && pnpm run build && pnpm test`). |
| Phase 2–3 Orchestration Adapter, Conflict Guard, Worker, Runners, i18n, Audit & Zero-Quota Live Validation (`T2.1`–`T2.4`) | **Done** | Verified Orchestration Native Chat worker stop (`stopped` / `exited`) read-only; verified `agy usage --json` zero-token live output; implemented `OrchestrationExecutionAdapter`, `NativeChatExecutionAdapter`, `LegacySkillConflictGuard`, `OrcaCliUsageAdapter` & `AntigravityStandaloneAdapter` runners, EN/JA i18n, `AuditLogger`, `StatusBar`, and `src/worker.ts`. Passed 25/25 tests, `orca plugin validate .` (`ok`), and zero-quota live runner + legacy heartbeat detection checks. |
| Phase 4/5 Full Worker Integration, Persistent Store, Declarative UI, Clean `dist-pkg` & EN/JA READMEs | **Done** | Implemented `PersistentGuardStore`, `OrcaOrchestrationCliBridge`, 3-signal `LegacySkillConflictGuard`, 11-state `StatusBar`, 5-tab EN/JA `src/panel.tsx`, `scripts/build-package.mjs` (`dist-pkg/`), and full-parity `README.md` / `README.ja.md`. Passed `orca plugin validate/inspect/check dist-pkg` (zero warnings, 55 rendered elements) and dry-run `orca plugin dev load dist-pkg --environment local`. |
| Codex Independent Reviews (Rounds 1–2) & Fixes | **Done** | All findings tracked & fixed: rejected `--setup` flag, recursive stop scope, provider/account attribution, crash persistence, ambiguous retry fencing, quota freshness, config races, authority wiring, latch provenance, null-reset scoping, Antigravity sentinel, and transaction scoping. |
| 2026-12-02 Incident Hardening & 17 Regression Tests | **Done** | Replaced strict `0%`-only release with **verified quota window rollover** (handles 1%–4% post-reset shared quota while blocking same-window 0% and clock-only rollover); added pre-resume `task-list` (`completed`/`cancelled` exclusion), `run-show` coordinator authority checks (no usurpation / no unapproved terminal creation), `orca_unreachable` safe hold & reconnect, `--resume-only` legacy conflict granularity, updated UI/README wording, and added all 17 incident regression tests (45/45 passing). |

---

## 2. Key Architectural Decisions (ADRs)

| ID | Decision | Rationale |
| --- | --- | --- |
| **ADR-001** | **Zero runtime dependencies; Node 24 ESM + TypeScript (`tsc`) + `node --test`** | Keeps `trusted-worker` fast, auditable, and compatible with Orca's plugin loader without bundler bloat. |
| **ADR-002** | **Separate `readIntervalMs` from `sourceUpdatedAt` freshness + configurable `staleSafetyAction`** | Orca's `shouldBackgroundPoll()` pauses when desktop window is unfocused/minimized/hidden (`service-polling.ts`). Polling CLI every 60s does not refresh underlying data; stale snapshots must never trigger auto-resume and can optionally trigger fail-safe stop. |
| **ADR-003** | **Standalone Antigravity adapter using official `agy` Status Line (zero dependency on `ANTIGRAVITY_USAGE_PLUGIN`)** | Orca removed Antigravity usage tracking. Usage Guard writes to its own `~/.local/share/usage-guard/antigravity/quota.json`, chains existing `statusLine.command` cleanly, and uses separate backup/lock/env names so both plugins coexist safely. |
| **ADR-004** | **In-memory `ControlTransactionRegistry` for self-hook exemption** | Orca's `terminal.send` / `agent.prompt.before` / `agent.launch.before` hooks intercept plugin/CLI calls too. Short-lived, single-use, target-bound tokens exempt Usage Guard's own interrupt/resume/continue calls in `< 1ms` while blocking unrelated external sends. |
| **ADR-005** | **Strict 3-way split: Interrupt vs Session Restore vs Opt-in Task Continuation** | Interrupt is confirmed only when agent leaves `working`; `agent.resume` restores closed sessions without tokens; continuation prompts consume quota and require explicit user opt-in (`allowContinuationPrompt: true`). AI never decides stop/resume. |
| **ADR-006** | **Dual-axis capability tracking (Usage Acquisition vs Execution Control) + Verification Tier** | Prevents overclaiming support for unverified providers or native Chat sessions; surfaces exact status in both UI and README. |
| **ADR-007** | **3 Independent Execution Adapters (`Orchestration`, `NativeChat`, `Terminal`) with Native Chat Orchestration Priority** | User develops exclusively in Orca Native Chat UI. Live verification confirmed `orca orchestration worker-stop` and `worker-start --retry-of` directly stop and AI-free auto-resume Native Chat Workers (`structworker_*`). Standalone/Coordinator Native Chat remains read-only until Orca adds official Chat interrupt API. |
| **ADR-008** | **Read-Only `LegacySkillConflictGuard` for `com.devdoglab.usage-guard.host`** | Prevents dual-control races between Usage Guard and `~/.agents/skills/orca-usage-guard` without modifying, stopping, or deleting the legacy LaunchAgent or state files. Live orchestration mutations are blocked whenever the legacy heartbeat is active (`< 150s`). |
| **ADR-009** | **Antigravity Active Pull via official `agy usage --json` + Passive Status Line Receiver** | Live-verified `agy usage --json` returns all 4 buckets with `num_turns: 0, total_tokens: 0`, enabling fresh `0%` reset detection while paused/idle with zero dependency on `ANTIGRAVITY_USAGE_PLUGIN` or Python PTY scraping. |

---

## 3. Open Questions & Unverified Items (Blocked on Isolated Live Verification)

1. **Per-CLI Interrupt Behavior (Phase 2 — V2, needs pre-approval for minimal test prompt):** Verify `orca terminal send --terminal <id> --interrupt --json` on isolated `codex`, `claude` (Z.ai GLM), `antigravity`, and `zcode` terminal sessions.
2. **`terminal.sendText` Control Bytes & Unfocused Workspaces:** Verify whether Host API `terminal.sendText` supports control bytes or unfocused workspaces, or whether `orca terminal send` CLI should remain the sole interrupt transport.
3. **Native Chat Hook Coverage:** Verify whether `agent.launch.before` / `agent.prompt.before` fire for `kind: "chat"` sessions.
4. **Orca Upstream Usage Refresh API:** Monitor `stablyai/orca` Issues `#21746` and `#33138` for official `orca account usage --json` or Host API `usage.read`.
5. **Unverified Providers (Live Account):** `claude` (Anthropic), `opencode-go`, `kimi`, `minimax`, `grok`, `cursor`, `muse`, and Z.ai direct API endpoint remain `schema-verified` / `mock-verified` only until tested with live accounts.
6. **Orca Plugin Packaging with `node_modules` Symlinks:** `orca plugin validate .` passed (`ok`), while `orca plugin inspect .` flagged pnpm symlinks under `node_modules/.pnpm/`. Before running `orca plugin dev load`, use a clean built package directory (excluding `node_modules`, since Usage Guard has zero runtime dependencies) or `npm install --no-symlink` / `.orcaignore` verification.

---

## 4. Next Immediate Tasks

- [x] **T1.1–T1.7 (Phase 1):** Scaffolded project, implemented pure core engines, usage adapter parsers, standalone Antigravity receiver, execution controller + `HookGuard`, and verified 17/17 tests.
- [x] **T2.1–T2.4 (Phase 2–3):** Implemented `OrchestrationExecutionAdapter`, `NativeChatExecutionAdapter`, `LegacySkillConflictGuard`, `agy usage --json` + `orca account list --json` runners, EN/JA i18n, `AuditLogger`, `StatusBar`, and `src/worker.ts`; passed 25/25 tests, `orca plugin validate .`, and zero-quota live checks.
- [x] **2026-12-02 Incident Hardening & Correction:** Adopted verified quota window reset (1%–4% post-reset supported, same-window 0% blocked), pre-resume Task/Run/authority checks, `ControlTransactionRegistry` wiring for `OrchestrationExecutionAdapter` vs Coordinator relaunches, corrected AI-free autonomous auto-resume status to **Unverified live**, and added 17 incident regression tests (45/45 passing).
- [ ] **Next (Requires User Approval / Action):**
  - Approve production cutover from legacy `com.devdoglab.usage-guard.host` Skill to Usage Guard v0.1.0 ([MIGRATION_AND_ROLLBACK.md](./MIGRATION_AND_ROLLBACK.md)).
  - Push `v0.1.0` to GitHub only upon explicit user instruction.

---

## 5. Context Observation, Migration, Handoff & Generation Rotation Extension (v0.2, 2026-12-25)

- **Coordinator:** Orca Native Chat → Antigravity / Google, `gemini-4-neon` (Gemini Neon), Effort `high` (Session `b8226746-b5b4-47e0-846f-cc2fac502093`, fresh session; no active legacy Run on `usage-guard`).
- **Orca Run:** `run_991d282f1dac` (created 2026-12-25, baseline HEAD `e762508`, Orca `1.4.321`, `claude 2.1.358`, `codex-cli 0.180.0`, baseline tests 74/74 passing).
- **Phase 0 Verified Blockers & Constraints (Orca `1.4.321`):**
  - `local.usage-guard` is currently `running` (dev loaded) — do NOT hot-reload or self-interrupt during development; build/test locally and in isolated child worktrees.
  - Fresh Native Chat launch: supported via `orca agent launch --surface chat --model <id> --effort <level> --retry-launch <opId>`.
  - Worker fresh start & cleanup: supported via `orca orchestration worker-start` and `worker-release` (never use `--retry-of` for normal rotation).
  - **Hard Native Chat retirement/close & Run close gap:** Orca `1.4.321` CLI has no `orca agent close`/`stop` or `orca orchestration run-close`. Generation rotation MUST fail-closed (gate at `checkpoint_verified` / `old_fenced_pending`) whenever verifiable hard retirement/fence is unavailable for a Native Chat coordinator.
  - Verified local telemetry sources: Claude JSONL (`~/.claude/projects/*/*.jsonl`), Codex JSONL (`~/.codex/sessions/*/*/*/*.jsonl` `event_msg:token_count`), Antigravity statusline (`bin/antigravity-statusline-receiver.mjs` extendable per-session while preserving `quota.json`).
- **Active Execution Log (Section 0 Gate):**
  - **W1B (`task_af239abfba1c` / `ctx_6c93c086e2de`, Project Migration & Handoff Guard):** **Done & Integrated into `main`** (`antigravity` / `gemini-helium` Effort `medium`, `configured` verified). Created `src/core/project-migration.ts`, `src/core/handoff-guard.ts`, `test/migration-handoff.test.ts`; `tsc --noEmit` + 82/82 tests passing; worker released.
  - **W1A (`task_7186bef56947` / `ctx_528c0c3a98a4`, Context Telemetry, Cache Policy & Capability Matrix):** **Done & Integrated into `main`** (reassigned from `glm-5.4` after Z.ai 429 `[1302]` at 85%→90% 5h to `antigravity` / `gemini-helium` Effort `medium`, `configured` verified). Created `src/core/context-types.ts`, `src/adapters/context/telemetry.ts`, `src/core/cache-policy.ts`, `test/context-telemetry.test.ts`; updated `bin/antigravity-statusline-receiver.mjs` and `src/adapters/usage/types.ts`; combined `tsc --noEmit` + 97/97 tests passing; worker released.
  - **W2 (`task_bfd828475fe5` / `ctx_ba843aa10cae`, Generation Rotation, Priority Gates, HookGuard Fence, Store v1→v2, Strict CLI):** **Done** (`antigravity` / `gemini-helium` Effort `high`, `configured` verified). Created `src/core/generation-rotation.ts`, `test/generation-rotation.test.ts`; updated `src/adapters/execution/hook-guard.ts`, `src/adapters/execution/orchestration-cli.ts`, `src/core/store.ts`; `tsc --noEmit` + 113/113 tests passing; worker released.
  - **W3 (`task_c2ac7f451065` / `ctx_84ece1635f72`, Worker, Protocol, Declarative UI, EN/JA i18n & AC-A/AC-D Integration Tests):** **Done** (`antigravity` / `gemini-helium` Effort `high`, `configured` verified). Updated `src/protocol.ts`, `src/worker.ts`, `src/i18n/en.ts`, `src/i18n/ja.ts`, `src/panel.tsx`, added `test/worker-context-integration.test.ts`; `tsc --noEmit` + 122/122 tests passing; worker released.
  - **Live Real-Log Check Catch:** Reading a real >512MB `~/.claude/projects/*/*.jsonl` file hit `ERR_STRING_TOO_LONG` in `src/adapters/context/telemetry.ts:226` — will fix via bounded chunked streaming alongside any consolidated review findings.
  - **Consolidated High-Risk Review (`task_6da51db41da7` / `ctx_f193c91ff13b`):** **Done** (`codex` / `gpt-6.2-sol` Effort `high`, `configured` & `runtime(admitted)` verified; worker released). Identified 9 P1 High and 4 P2 Medium blockers across migration symlink/TOCTOU/rollback, telemetry >512MB streaming/replay/nulling, rotation fencing/Native Chat/store v2 validation, and worker authorization/post-await gate/allowlisted reason codes.
  - **H1 Hardening Pass (`task_c1de2a993671` / `ctx_2185b05d4ae4`):** **Done** (`antigravity` / `gemini-helium` Effort `high`, `configured` verified; worker released). Resolved all 9 P1 High and 4 P2 Medium review blockers + >512MB JSONL `ERR_STRING_TOO_LONG` bounded streaming; updated `scripts/build-package.mjs` for new TSX type imports.
- **Final Verification Evidence (2026-12-25):**
  - `pnpm run typecheck`: 0 errors.
  - `pnpm test`: **133/133 passed** (28 suites, 0 failures; 74 existing + 59 new tests across `context-telemetry`, `migration-handoff`, `generation-rotation`, `worker-context-integration`).
  - Isolated `tsc` build + `scripts/build-package.mjs` + `orca plugin validate` (`valid: true`, 0 errors) + `orca plugin check` (`ok: true`, 0 issues, 0 warnings) against `/tmp` staging without disturbing running `local.usage-guard`.
  - Live read-only local log check: parsed real `1,709.6 MB` (`15ms`), `153.3 MB` (`16ms`), and `430.8 MB` (`14ms`) Claude Code JSONL logs (`tailedFromOffset: true`) and real Codex session JSONL logs (`4–6ms`) with occupancy vs cumulative separation and zero secrets; read-only dry-run on `usage-guard` itself scanned 11 docs (`52,904` tokens, 0 warnings, 0 irreversible operations).
- **Remaining Open Constraints (Honest Unverified / Upstream Items):**
  - **Operational Audit Fixes 1..4 (2026-12-26):** Confirmed all 4 operational items on `24508f8` and resolved via G1 (`ctx_a51df382f50b`) & G2 (`ctx_b6e91283d601`, both `antigravity` / `gemini-helium` High, released): (1) unified canonical workspace path identity across migration, continuous handoff sync, autonomous rotation, and UI (zero same-name worktree bleed, backward-compatible exact fallback); (2) enforced strict pre-retirement inheritance gate (`harness`, `provider`, `account`, `worktree`, `model`, `effort` vs `unsupported_fixed`) plus post-launch settings verification via launch receipt & `orca agent show`; (3) persisted enriched `projectHandoffStates` in store v2 across restarts/rotations (deterministic doc/Run/Task extraction, no empty overwrite on list/git failures, `GENERATED_ARCHIVE_MARKER` owned-only archive protection, idle-workspace deferral for unattended first-time migration); (4) added global & per-project `semanticClassifier` config RPC & Context tab UI backed by dynamic `orca agent models` discovery (effort shown only when supported) and enforced read-only/no-tools CLI flags + ephemeral empty `cwd`. Verified `tsc --noEmit` (0 errors), **162/162 tests passed** (33 suites), isolated `/tmp` `orca plugin validate` (`valid: true`) & `check` (0 issues, 0 warnings).
  - **External Audit Gap Fixes 1-1..1-5 (2026-12-26):** Confirmed all 5 runtime/wiring gaps on `12408c9` and resolved via F1 (`ctx_a0fb81cc25d5`) & F2 (`ctx_060321eb764a`, both `antigravity` / `gemini-helium` High, released): (1-1) applied `compactedSource` & `deduplicate_reference` into real reversible per-file writes (`DEV_STATUS.md` 1,688→813 / `HANDOFF_OLD.md` 84→53 tokens in AC-B fixture, byte-for-byte rollback); (1-2) implemented & wired opt-in quota/safety-gated `createLightweightSemanticClassifier` (`src/adapters/context/semantic-classifier.ts`); (1-3) wired `HandoffSyncController` + `ingestSettledWorkerResults` + unattended opt-in migration into `runTick` (`reconcileProjectHandoffs`); (1-4) wired `evaluateRotationEconomics` into `reconcileRotations` for autonomous boundary-gated rotation initiation; (1-5) removed fabricated `pending:` hash & hardcoded `uncommittedStateVerified: true`, replacing with real no-follow disk SHA-256 + `git status --porcelain` checkpoint verification.
  - **Option B Cooperative Auto-Rotation (2026-12-25, User-Approved):** Implemented `cooperative_now_fence` (`COORDINATOR_RETIREMENT_PROMPT` via existing `agent send --now` + strict `done` verification + permanent `retiredRunIds` / `retiredSessionIds` fencing across `HookGuard`, `reconcileStandaloneChats`, `rateLimitRecovery`, `wakeRunCoordinator`, `healthMonitor`, and `forceRestartAndResume` + durable pre-launch journaling + `launchFreshAgent`, with automatic fail-closed fallback to Option A `manual_confirmation_required` when safety cannot be verified; closing the old tab is not required).
  - Z.ai GLM V1/V2 cache discount/TTL multipliers remain `unknown`; live end-to-end headless CLI invocation of `SemanticClassifier`, backend effort enforcement beyond Orca/CLI admission, and multi-day live canary A/B cost comparison remain pending post-reload live operation.
  - Live reload/production activation of `local.usage-guard` (`pnpm run package` / `orca plugin dev reload`) remains held pending separate user approval.
