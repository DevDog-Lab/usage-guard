# Usage Guard — Implementation Plan & Agent Handoff Guide

- **Document Status:** v1.0
- **Last Updated:** 2026-12-02
- **Current Coordinator:** Gemini Neon
- **Primary Implementation / Test / Docs Delegate:** Gemini Hydrogen
- **Continuity / Handoff Target:** Codex, Claude Code, or any subsequent agent (see [DEV_STATUS.md](./DEV_STATUS.md))
- **Architecture Reference:** [ARCHITECTURE.md](./ARCHITECTURE.md)

---

## 1. Strategic Sequencing (Execution Control Before Full UI)

Per project requirements, **core execution control safety and deterministic policy engines are built and verified BEFORE full declarative panel UI implementation**:

```mermaid
flowchart LR
  P1["Phase 1: Pure Core & Mock Suite\n(Zero quota cost, safe now)"] --> P2["Phase 2: Execution Control PoC\n(Isolated terminal verification;\npre-approval for quota-consuming tests)"]
  P2 --> P3["Phase 3: Usage Adapters & Freshness\n(Orca CLI + Antigravity Standalone\n+ Stale Safety Stop)"]
  P3 --> P4["Phase 4: Worker Runtime & Status Bar\n(Hooks, Reconciler, storage:own)"]
  P4 --> P5["Phase 5: Declarative Panel UI & i18n\n(EN/JA parity, support matrix, logs)"]
  P5 --> P6["Phase 6: Hardening, Docs & Release Prep\n(README EN/JA, CHANGELOG, validate)"]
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

### Phase 2 — Priority Execution Control Live Verification (Requires User Pre-Approval for Quota-Consuming Tests)

> **Gate:** Must be completed BEFORE Phase 5 (full UI). Every test runs in a **disposable, isolated test workspace** so user work is never disrupted. Any test that submits a prompt consuming real LLM inference quota **requires explicit user approval before running**.

#### Priority Targets
1. **Codex** (`codex`, terminal)
2. **Claude Code + Z.ai GLM** (`claude` with `ANTHROPIC_BASE_URL` pointing to Z.ai, terminal)
3. **Antigravity** (`antigravity` / `agy`, terminal)
4. **ZCode** (`zcode`, terminal)
5. **Other locally verifiable Orca terminal agents** (as available on host)

#### Verification Matrix (Recorded in `docs/EXECUTION_VERIFICATION.md`)

| Test Case | Operation Under Test | Consumes Quota? | Success Criterion |
| --- | --- | --- | --- |
| **V1 — Hook Self-Exemption** | Trigger `orca plugin dev hook` for `terminal.send`, `agent.prompt.before`, `agent.launch.before` with and without an active `ControlTransactionRegistry` token | **No** | External send denied when stopped; Usage Guard's own transaction allowed; decision latency `< 50 ms` (well under 2s limit). |
| **V2 — Active Interrupt (Per CLI)** | Start an isolated test session; while `state === "working"`, send `orca terminal send --terminal <id> --interrupt --json` (and compare `terminal.sendText`) | **Yes (minimal test prompt — requires pre-approval)** | Turn cancels cleanly without killing CLI process or corrupting session; `agents.list` transitions out of `working`; Usage Guard's own hook does not block `--interrupt`. |
| **V3 — Session Restoration (`agent.resume`)** | Close an isolated idle test session; invoke `agent.resume({ workspaceId, agent, sessionId })` | **No** (restore only, no prompt) | Returns `{ started: true }`, restores same `sessionId`, preserves verified account/provider, does not duplicate if already open (`started: false`). |
| **V4 — Opt-In Task Continuation** | With `allowContinuationPrompt: true` explicitly enabled in test harness, send fixed continuation prompt via `orca terminal send --enter --wait-submit` | **Yes (minimal test prompt — requires pre-approval)** | Confirmed turn start; timeout returns receipt without resending; never triggered automatically unless user opted in and all stop reasons cleared. |
| **V5 — Antigravity Standalone Receiver & Coexistence** | Test `bin/antigravity-statusline-receiver.mjs` standalone and chained with an existing `statusLine.command` via piped mock JSON (and optionally live `agy` with user approval) | **No** | Atomic write to `~/.local/share/usage-guard/antigravity/quota.json` (`0600`), `email`/`transcript_path` stripped, chained command receives identical `stdin` and preserves `stdout`/`stderr`/exit code. |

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
