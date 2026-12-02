# Usage Guard — Implementation Plan & Agent Handoff Guide

- **Document Status:** v1.0
- **Last Updated:** 2026-12-02
- **Current Coordinator:** Gemini Neon
- **Primary Implementation / Test / Docs Delegate:** Gemini Hydrogen
- **Continuity / Handoff Target:** Codex, Claude Code, or any subsequent agent (see [DEV_STATUS.md](./DEV_STATUS.md))
- **Architecture Reference:** [ARCHITECTURE.md](./ARCHITECTURE.md)

---

## 1. Strategic Sequencing (Native Chat & Orchestration First, Terminal Later, Full UI Last)

Per updated project priorities (all user development runs in **Orca Native Chat UI**), **Orchestration-managed Native Chat Workers** and **always-on monitoring/usage/audit foundations** take priority over standalone Terminal live tests and full declarative panel UI:

```mermaid
flowchart LR
  P1["Phase 1: Pure Core & Mock Suite\n(Done — 17/17 tests)"] --> P2["Phase 2: OrchestrationExecutionAdapter\n& Legacy Conflict Guard\n(Native Chat & Terminal Workers)"]
  P2 --> P3["Phase 3: Live Worker, Usage Runners\n(Orca CLI + agy usage --json),\nEN/JA i18n & Audit Log"]
  P3 --> P4["Phase 4: Zero-Quota Live Validation\n(orca plugin validate, dry-run,\nread-only coexistence check)"]
  P4 --> P5["Phase 5: Declarative Panel UI\n(EN/JA parity, 5-target matrix, logs)"]
  P5 --> P6["Phase 6: Standalone Terminal & Future\nNative Chat API Verification +\nRelease Prep"]
```

---

## 2. Phase-by-Phase Roadmap & Concrete Task Breakdown

Each task below is scoped so **Gemini Hydrogen** (or a replacement agent) can execute it independently with unambiguous inputs, deliverables, and acceptance criteria.

### Phase 1 — Pure Core Engines, Adapters Skeleton & Mock Test Suite (Safe Local Execution — Active Now)

> **Quota / Risk Profile:** Zero external API calls, zero live agent disruption, zero LLM token consumption. Safe to implement and test immediately.

| Task ID | Title | Owner | Deliverables | Acceptance Criteria |
| --- | --- | --- | --- | --- |
| **T1.1** | Project Scaffold & Toolchain | Neon / Hydrogen | `package.json` (ESM, Node `>=24`, zero runtime deps), `tsconfig.json` (strict), `.gitignore`, `orca-plugin.json` (Manifest v2 skeleton) | `npm run typecheck` and `npm test` succeed cleanly; no secrets or `.DS_Store` tracked. |
| **T1.2** | Domain Types & Freshness Evaluator | Neon / Hydrogen | `src/core/types.ts`, `src/core/freshness.ts`, `test/freshness.test.ts` | Separates `readAt` from `sourceUpdatedAt`; classifies `fresh`/`aging`/`stale`/`unknown`; enforces `staleSafetyAction` (`warn_and_block_resume` vs `fail_safe_stop`); never coerces `unknown`/`stale` to `0%`. |
| **T1.3** | Schedule Engine | Neon / Hydrogen | `src/core/schedule.ts`, `test/schedule.test.ts` | Multi-weekday, `[start, end)` half-open, overnight anchored to start weekday, specific dates, `allDay`, rejects `start === end`, IANA TZ (default `Asia/Tokyo`), DST & next-transition tests pass. |
| **T1.4** | Quota Latch & Override & Policy Engine | Neon / Hydrogen | `src/core/quota-latch.ts`, `src/core/overrides.ts`, `src/core/policy.ts`, `test/policy.test.ts` | Passes all 14 minimum acceptance matrix cases from `USAGE_GUARD_REQUIREMENTS.md` Section 6: latch at `>= threshold`, no release on dip `80% -> 79%`, independent windows (5h reset while weekly latched stays stopped), OR-stop / AND-release, stale/null/error never auto-resume, time-boxed override expiry triggers re-evaluation. |
| **T1.5** | Session Identity & Self-Hook Transaction Registry | Neon / Hydrogen | `src/core/identity.ts`, `src/core/transactions.ts`, `test/control.test.ts` | Distinguishes `claude` + `api.z.ai` (`zai-glm`) vs `claude` + Anthropic without storing secrets; pre-existing sessions marked `confidence: "unknown"`; `ControlTransactionRegistry` exempts self-origin `interrupt`/`resume`/`continue` in `< 1ms` while still denying unrelated external sends. |
| **T1.6** | Usage Adapter Parsers (Orca CLI + Antigravity Standalone) | Neon / Hydrogen | `src/adapters/usage/types.ts`, `src/adapters/usage/orca-cli.ts`, `src/adapters/usage/antigravity.ts`, `bin/antigravity-statusline-receiver.mjs`, `test/adapters.test.ts` | Strict runtime validation for all 9 Orca providers (`codex`, `zcode`, `claude`, `opencodeGo`, `kimi`, `minimax`, `grok`, `cursor`, `muse`, noting `muse` is token-estimate-only); Antigravity parser converts `remaining_fraction` to `usedPercent`, strips `email`/`transcript_path`, marks unknown `remaining_amount` units as `unknown`, sets `serverTimestampAvailable: false`. |
| **T1.7** | Execution Controller, HookGuard & Mock Host Integration | Neon / Hydrogen | `src/adapters/execution/types.ts`, `src/adapters/execution/hook-guard.ts`, `src/adapters/execution/controller.ts`, `test/mock-host.test.ts` | End-to-end mock tests verifying: (1) dry-run default blocks no live commands, (2) interrupt succeeds only after state leaves `working`, (3) interrupt failure marks `error` (never `paused`), (4) Usage Guard's own hooks never deny its own interrupt/resume/continue, (5) manual user stop/resume suppresses auto-resume, (6) restart/sleep reconciliation prevents duplicate sessions. |

---

### Phase 2 — `OrchestrationExecutionAdapter`, Legacy Conflict Guard & Antigravity `agy usage --json` (Active Now — Zero Quota)

> **Quota / Risk Profile:** Zero LLM inference cost, zero live worker mutations, zero modification to legacy `orca-usage-guard`.

| Task ID | Title | Owner | Deliverables | Acceptance Criteria |
| --- | --- | --- | --- | --- |
| **T2.1** | `OrchestrationExecutionAdapter` & `NativeChatExecutionAdapter` | Neon / Hydrogen | `src/adapters/execution/orchestration.ts`, `src/adapters/execution/native-chat.ts`, `test/orchestration.test.ts` | Implements `canStopWorker` custody filter, `worker-show` effort capture, `worker-stop` receipt confirmation (`stopped` + `closed_agent_terminal`), `orchestrationRequestId` `--retry-request` replay, `resumeUncertain` fence, two-phase `replacement` confirmation, duplicate-task guard, bounded retries, and `LegacySkillConflictGuard` blocking mutations when `com.devdoglab.usage-guard.host` heartbeat is active. |
| **T2.2** | `agy usage --json` Active Pull Parser + Runner | Neon / Hydrogen | Extend `src/adapters/usage/antigravity.ts`, `src/adapters/usage/runners.ts`, `test/adapters.test.ts` | Parses official `agy usage --json` (`command.data.groups[].buckets[]`), normalizes `1970-01-01T00:00:00Z` to `resetsAt: null`, detects fresh `0%` while paused/idle, keeps Status Line receiver as secondary passive path. |
| **T2.3** | Always-On Worker, Live Usage Runners, EN/JA i18n & Redacted Audit Log | Neon / Hydrogen | `src/worker.ts`, `src/i18n/en.ts`, `src/i18n/ja.ts`, `src/core/audit.ts`, `src/ui/status-bar.ts`, `test/worker.test.ts` | `orca plugin validate .` passes; worker runs dry-run tick loop with sleep-wake drift detection, reads `orca account list --json` & `agy usage --json`, enforces `LegacySkillConflictGuard`, renders EN/JA status bar (`<= 250` char tooltip), and logs redacted non-secret audit entries. |
| **T2.4** | Zero-Quota Live Validation | Neon | `pnpm run typecheck && pnpm run build && pnpm test`, `orca plugin validate .`, read-only `orca account list --json` & `agy usage --json` & legacy heartbeat detection check | All tests green, manifest valid, zero live workers touched, zero tokens consumed. |

> **Deferred to Live Approval Gate (Isolated Native Chat Worker Stop/Resume Plan):**
> Before enabling live stop/resume in production, run a **short-window schedule control test** (e.g., 2-minute weekday window, zero quota exhaustion needed) on an **isolated, disposable test Native Chat Worker** (never touching active user Runs), verifying:
> 1. `worker-stop` clean stop + receipt confirmation + durable persistence.
> 2. **Coordinator relaunch blocking:** Verify whether `agent.launch.before` blocks a Coordinator AI from relaunching a stopped Native Chat (`structworker_*`) worker or starting a new Dispatch sharing the stopped quota during the stop window (while allowing Usage Guard's own authorized resume via `ControlTransactionRegistry` and explicit user `TemporaryOverride`).
> 3. Pre-resume Task status verification (`completed` task excluded vs active task retained).
> 4. **AI-free autonomous auto-resume & authority verification:** Verify whether Usage Guard itself can resume a worker **without any Coordinator AI intervention** under official Orca authority (preserving existing coordinators without takeover; holding vacant Runs unless the user explicitly approves a dedicated monitoring terminal binding). Until proven live, auto-resume remains **Mock-verified / Unverified live**.
> 5. Standalone Terminal CLI live interrupt tests remain deferred to Phase 6.
> **Requires explicit user approval before execution.**

---

### Phase 3 — Usage Adapters, Fallback & Freshness Enforcement

| Task ID | Title | Owner | Deliverables | Acceptance Criteria |
| --- | --- | --- | --- | --- |
| **T3.1** | Live `OrcaCliUsageAdapter` Runner | Hydrogen | Subprocess runner (`execFile` with timeout, no shell injection) for `orca account list --json`, tracking `readAt` vs `sourceUpdatedAt` | Handles CLI errors/timeouts gracefully without throwing uncaught exceptions; marks `unknown` on schema mismatch. |
| **T3.2** | Antigravity Standalone Config Helper (`preview`/`install`/`restore`) | Hydrogen | Safe opt-in CLI/script managing `~/.gemini/antigravity-cli/settings.json` with separate backup (`usage-guard-statusline-backup.json`) + unit tests using temp `$HOME` | Never modifies `antigravity-usage-command-backup.json`; refuses `restore` if user manually edited `settings.json` after install. |
| **T3.3** | Optional Provider Fallback Adapters (Z.ai Direct API, OpenCode Go, Claude `statusLine`) | Hydrogen | Pluggable adapters behind `UsageProviderAdapter`; `secrets:own` (`os-keyring` check); unit tests with mocked HTTP/files | Zero LLM calls; live-unverified adapters explicitly tagged `mock-verified` / `unverified` in capability registry. |

---

### Phase 4 — Orca Trusted Worker, Persistence & Status Bar

| Task ID | Title | Owner | Deliverables | Acceptance Criteria |
| --- | --- | --- | --- | --- |
| **T4.1** | Worker Entrypoint & Tick/Reconcile Loop | Hydrogen | `src/worker.ts` (default export `activate(orca)` + `deactivate()`), sleep-wake drift detector, `storage:own` persistence | `orca plugin validate .` passes; worker survives sleep/wake and restart without duplicate resume. |
| **T4.2** | Status Bar Presenter & i18n (EN/JA) | Hydrogen | `src/i18n/en.ts`, `src/i18n/ja.ts`, `src/ui/status-bar.ts` | Tooltip strictly `<= 250` chars; shows state, stop reasons, staleness warning, next transition, usage summary; switches cleanly with `orca.locale`. |
| **T4.3** | Audit Logger & Redaction Tests | Hydrogen | `src/core/audit.ts`, `test/audit.test.ts` | Verified by test that prompts, tokens, API keys, emails, and raw env values are rejected/redacted; retention & clear work. |

---

### Phase 5 — Declarative Panel UI (After Phase 2 Verification Passes)

| Task ID | Title | Owner | Deliverables | Acceptance Criteria |
| --- | --- | --- | --- | --- |
| **T5.1** | Declarative TSX Panel (`components`) | Hydrogen | Rules editor (schedule + quota thresholds + stale safety stop), dry-run & opt-in auto-resume toggles, manual pause/resume, time-boxed temporary override, dual-axis support matrix, audit log viewer | Passes `orca plugin check .`; follows Orca native theme; no external network calls (`connect-src 'none'`); full EN/JA parity. |

---

### Phase 6 — Documentation, Security Audit & Release Readiness

| Task ID | Title | Owner | Deliverables | Acceptance Criteria |
| --- | --- | --- | --- | --- |
| **T6.1** | Bilingual Documentation (`README.md` & `README.ja.md`) | Hydrogen + Neon review | Full-parity EN/JA READMEs with dual-axis support matrix (Usage vs Execution Control, Live-verified vs Mock-verified vs Unsupported), privacy, permissions, coexistence with `ANTIGRAVITY_USAGE_PLUGIN`, troubleshooting | Zero unimplemented features described as live; cross-linked EN/JA; `CHANGELOG.md`, `CONTRIBUTING.md`, `SECURITY.md` present. |
| **T6.2** | Security & Secret Scan + Final Validation | Neon | Diff audit, `.gitignore` check, `orca plugin validate .`, `orca plugin inspect .`, `npm test` | Zero secrets, zero unintended files, all unit & mock tests green. **No `git push` or catalog publish without explicit user approval.** |

---

## 3. Handoff Protocol (Gemini Neon ↔ Gemini Hydrogen ↔ Codex / Claude Code)

### 3.1 Role Boundaries
- **Coordinator (Currently Gemini Neon):**
  - Owns requirements, architecture, interface contracts, safety invariants, code review, live verification approval requests, and final acceptance.
  - Updates `docs/DEV_STATUS.md` after every milestone.
- **Implementation Delegate (Gemini Hydrogen):**
  - Picks up scoped Task IDs (`T1.x`–`T6.x`) strictly following `docs/ARCHITECTURE.md` interfaces.
  - Must NOT weaken safety defaults (`dryRun: true`, `autoResume: false`, fail-closed on stale/unknown), add unapproved runtime dependencies, touch external repos (e.g., `ANTIGRAVITY_USAGE_PLUGIN`), run quota-consuming live tests without approval, or execute `git push`.
  - Reports: files changed, tests added/passed, unverified items, and any discovered spec/API discrepancies.

### 3.2 Mid-Project Coordinator / Agent Takeover Checklist
If **Codex**, **Claude Code**, or another agent takes over mid-project, read these four files in order:
1. [USAGE_GUARD_REQUIREMENTS.md](../USAGE_GUARD_REQUIREMENTS.md) — non-negotiable policies & acceptance table
2. [docs/FEASIBILITY.md](./FEASIBILITY.md) — verified Orca `1.4.286` API facts & gaps
3. [docs/ARCHITECTURE.md](./ARCHITECTURE.md) — module boundaries, contracts, self-hook exemption, staleness model
4. [docs/DEV_STATUS.md](./DEV_STATUS.md) — exact current commit, completed tasks, decisions, open questions, and next actionable step

---

## 4. Approval Gates (Always Require Explicit User Confirmation)

1. Any test that submits a prompt consuming real LLM inference quota (Phase 2 tests `V2`, `V4`).
2. Modifying user config outside this repo (e.g., running `configure install` on `~/.gemini/antigravity-cli/settings.json`).
3. Changing safety defaults (`dryRun`, `autoResume`, `allowContinuationPrompt`) or adding new Orca capabilities not listed in `ARCHITECTURE.md`.
4. `git push`, GitHub Actions manual dispatch, release publication, or Orca catalog registration.
