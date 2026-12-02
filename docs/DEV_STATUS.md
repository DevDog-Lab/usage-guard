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
| Phase 2–3 Orchestration Adapter, Conflict Guard, Worker, Runners, i18n, Audit & Zero-Quota Live Validation (`T2.1`–`T2.4`) | **Done** | Verified TOKUZO Native Chat worker stop (`ctx_6122780f1339`) read-only; verified `agy usage --json` zero-token live output; implemented `OrchestrationExecutionAdapter`, `NativeChatExecutionAdapter`, `LegacySkillConflictGuard`, `OrcaCliUsageAdapter` & `AntigravityStandaloneAdapter` runners, EN/JA i18n, `AuditLogger`, `StatusBar`, and `src/worker.ts`. Passed 25/25 tests, `orca plugin validate .` (`ok`), and zero-quota live runner + legacy heartbeat detection checks. |
| Phase 4/5 Full Worker Integration, Persistent Store, Declarative UI, Clean `dist-pkg` & EN/JA READMEs | **Done** | Implemented `PersistentGuardStore`, `OrcaOrchestrationCliBridge`, 3-signal `LegacySkillConflictGuard`, 11-state `StatusBar`, 5-tab EN/JA `src/panel.tsx`, `scripts/build-package.mjs` (`dist-pkg/`), and full-parity `README.md` / `README.ja.md`. Passed `orca plugin validate/inspect/check dist-pkg` (zero warnings, 55 rendered elements) and dry-run `orca plugin dev load dist-pkg --environment local`. |
| Codex Independent Review (`ctx_16c7381380dd`) & Fixes | **Done** | All 16 findings tracked: #1–#7 (High), #8 (required bucket completeness + explicit CLI outage snapshots), #9 (pre-mutation conflict probe + hook disable), #10 (target-aggregated schedule preview), #11 (unified Antigravity quotaKey across CLI & passive fallback), #12 (redacted errors), #13 (dry-run status priority), #14 (explicit surface scope in UI/README), #15 (calendar date validation), #16 (clean `dist/` build). |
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
| **ADR-007** | **3 Independent Execution Adapters (`Orchestration`, `NativeChat`, `Terminal`) with Native Chat Orchestration Priority** | User develops exclusively in Orca Native Chat UI. Read-only verification of TOKUZO `ctx_6122780f1339` confirmed `orca orchestration worker-stop` directly stops Native Chat Workers (`structworker_*` → `stopped`/`exited`). Standalone/Coordinator Native Chat remains read-only until Orca adds official Chat interrupt API. |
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
  - Approve rebuilt dry-run dev load in Orca (new fingerprint printed by `orca plugin dev load dist-pkg --environment local`).
  - Review Codex Round 2 findings (`ctx_4887a1974b17`) when delivered.
  - Obtain explicit user approval before any isolated short-window schedule stop/resume live test or Run authority experiment.
  - Push to GitHub only upon explicit user instruction.
