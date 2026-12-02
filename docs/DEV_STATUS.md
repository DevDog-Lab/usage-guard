# Usage Guard — Development Status & Handoff Ledger

> **Purpose:** Single source of truth for current progress, key architectural decisions, open questions, and immediate next tasks so **Gemini Neon**, **Gemini Hydrogen**, **Codex**, or **Claude Code** can resume or take over cleanly at any moment.

- **Last Updated:** 2026-12-02
- **Current Coordinator:** Gemini Neon
- **Current Phase:** Phase 2 (Native Chat Orchestration Adapter, Legacy Skill Coexistence, Always-On Worker, Live Usage Runners, EN/JA i18n & Audit Log)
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

---

## 4. Next Immediate Tasks

- [x] **T1.1–T1.7 (Phase 1):** Scaffolded project (`package.json`, `tsconfig.json`, `.gitignore`, `orca-plugin.json`), implemented pure core engines, usage adapter parsers, standalone Antigravity receiver, execution controller + `HookGuard`, and verified 17/17 tests.
- [ ] **Phase 2 (Priority Execution Control Live Verification):** Request explicit user approval before running minimal quota-consuming tests (`V2` Active Interrupt, `V4` Opt-In Continuation) on isolated `codex`, `claude` (Z.ai GLM), `antigravity`, and `zcode` terminal sessions; non-quota tests (`V1` Hook Self-Exemption, `V3` Session Restore) can run in an isolated workspace without quota spend.
- [ ] **Phase 3/4 (Hydrogen Handoff Candidates):** `T3.1` (`OrcaCliUsageAdapter` subprocess runner), `T3.2` (Antigravity `configure` helper with isolated temp `$HOME` tests), `T4.1` (`src/worker.ts` entrypoint + `storage:own` + sleep/wake reconciler), `T4.2` (Status Bar & EN/JA i18n), `T4.3` (Redacted `AuditLogger`).
