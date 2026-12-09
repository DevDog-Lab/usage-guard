# Usage Guard

> **Control when and how much your AI agents run.**

An independent [Orca](https://github.com/stablyai/orca) plugin for deterministic AI agent usage limits, day-of-week & time-window schedule control, and safe automatic resumption — without relying on AI/LLM self-policing.

[日本語 README はこちら (README.ja.md)](./README.ja.md)

---

## 1. Overview & Background

Usage Guard originated from real-world operational experience running the local `orca-usage-guard` skill on macOS. Sending natural-language "please stop" prompts to AI agents proved unreliable — agents frequently ignored stop instructions and exhausted 100% of their quota.

Usage Guard generalizes the direct, deterministic Orca CLI control model into a standalone Orca plugin:

- **Zero AI decision-making:** All stop, latch, schedule, and resume decisions are computed deterministically by pure TypeScript engines.
- **Native Chat UI & Orchestration first:** Prioritizes Orca's **Orchestration-managed Native Chat Workers** (and Terminal Workers) via official `orca orchestration worker-stop` and `worker-start --retry-of`.
- **Completely standalone:** Requires **no dependency** on `orca-usage-guard`, `ANTIGRAVITY_USAGE_PLUGIN`, external servers, or paid APIs.
- **Safe by default:** Ships with `dryRun: true`, `autoResume: false`, and an automatic read-only conflict guard if the legacy `com.devdoglab.usage-guard.host` LaunchAgent is running.

---

## 2. Key Features

- **Deterministic Quota Latching:** Latches when usage hits `>= threshold` (e.g., 90% on a 5-hour window) and releases **only** after a **verified quota window rollover** (fresh data newer than latch time, same provider/account/bucket, `resetsAt` strictly advanced into the future, and current usage strictly below your stop threshold — e.g. `1%` or `4%` on a shared plan). Never releases on a same-window `0%`, a dip (`80% -> 79%`), merely passing the old reset clock, stale cache, error, or estimated token count.
- **Multi-Window Independence:** Evaluates 5-hour, daily, weekly, and monthly windows independently (`OR` to stop, `AND` to release).
- **Schedule Control (Usage-Independent):** Multi-weekday rules, multiple `[start, end)` half-open intervals, overnight spans anchored to the start weekday, specific dates (`YYYY-MM-DD`), explicit all-day stops, and full IANA timezone support (default `Asia/Tokyo`). Works even for agents without usage tracking.
- **Usage Cache Freshness & Stale Safety Stop:** Strictly separates CLI read interval (`readAt`) from actual provider data timestamp (`sourceUpdatedAt`). Stale caches never trigger auto-resume, and optional fail-safe stop can halt workers if Orca's background polling pauses while unfocused.
- **Official Antigravity Support (Standalone):** Uses official `agy usage --json` (live-verified `0` tokens consumed, detects `0%` resets even while paused/idle) plus a standalone Status Line receiver (`bin/antigravity-statusline-receiver.mjs`) that chains existing commands without conflicting with `ANTIGRAVITY_USAGE_PLUGIN`.
- **11-State Status Bar & 5-Tab Declarative Panel UI:** Full English & Japanese localization matching Orca's UI theme and locale.
- **Persistent State & Redacted Audit Log:** Survives Orca restarts and OS sleep/wake via `storage:own` with secret/email redaction.

---

## 3. Installation

### Prerequisites
- **macOS** (initial verified target)
- **Orca `>= 1.4.260`** (verified on `1.4.286`, Host API `1.10`)
- **Node.js `>= 24.0.0`** and `pnpm` (for building from source)

### Build & Load in Dry-Run Mode
Usage Guard builds a clean, symlink-free, `node_modules`-free package at `dist-pkg/`:

```sh
pnpm install
pnpm run package
orca plugin validate dist-pkg
orca plugin inspect dist-pkg
orca plugin check dist-pkg
orca plugin dev load dist-pkg --environment local
```

Review the permissions and fingerprint printed by Orca, then re-run `orca plugin dev load dist-pkg --environment local --approve <fingerprint>` to enable it.

> **Safety Note:** `dryRun` defaults to `true` and `autoResume` defaults to `false`. Loading the plugin will not interrupt or restart any running agents.

---

## 4. Initial Setup

1. Click the **Usage Guard** status bar item (or open the Usage Guard sidebar panel).
2. Confirm **Dry-Run Mode** is ON and check the **Legacy Skill Coexistence** banner in the Overview / Support Matrix tabs.
3. Review your **Usage Rules** (thresholds & stale cache policy) and add any **Schedule Rules**.
4. Observe dry-run logs in the **Audit Log** tab before ever disabling Dry-Run Mode.

---

## 5. Configuration Reference

| Setting / Section | Default | Description |
| --- | --- | --- |
| `enabled` | `true` | Master toggle for Usage Guard evaluation. |
| `dryRun` | `true` | Evaluates rules and records audit logs without stopping or restarting agents. |
| `autoResume` | `false` | Automatically resume after a verified quota reset, provided all execution conditions are satisfied. |
| `allowContinuationPrompt` | `false` | Opt-in fixed continuation prompt for standalone terminal turns (consumes normal LLM inference quota). |
| `readIntervalSeconds` | `60` | How often Usage Guard reads usage sources (distinct from `sourceUpdatedAt`). |
| `staleThresholdMinutes` | `15` | Data older than this is marked `stale` and strictly blocked from auto-resume. |
| `staleSafetyAction` | `warn_and_block_resume` | Choose `warn_and_block_resume` or `fail_safe_stop` when usage data goes stale. |
| `statusBarMode` | `compact` | Status bar display density: `icon_only` (colored icon only), `compact` (`Usage Guard · Dry Run`, `Usage Guard · Conflict`, `Usage Guard · 2`), or `detailed` (includes live usage summary). Detailed info always appears on hover tooltip. |
| `locale` | `auto` | `auto` (matches Orca), `en`, or `ja`. |

---

## 6. Usage Control Example

- **Goal:** Stop Codex and Z.ai GLM orchestration workers at `90%` of their 5-hour window, and automatically resume after a verified quota reset, provided all execution conditions are satisfied.
- **Behavior:**
  1. Usage reaches `90%` → quota latch activates (`latched: true`) and records the current window's `resetsAt`.
  2. Usage dips to `89%`, observes `0%` in the same window, or the clock passes the old `resetsAt` without a new window → stays stopped.
  3. A fresh snapshot arrives with a newer future `resetsAt` and usage `1%` or `4%` (strictly `< 90%`), while weekly window is still latched → stays stopped.
  4. Both 5-hour and weekly latches clear with verified fresh data, Task is still active (not `completed`/`cancelled`), and Run authority is verified → eligible for auto-resume (if `autoResume: true`).

---

## 7. Schedule Control Example

- **Weekday Time Window:** Mon–Fri `15:00`–`19:00` (`Asia/Tokyo`) for `zai-glm` (user-configured example; Usage Guard does not assume provider peak hours).
  - Mon `14:59` → allowed; Mon `15:00` → stopped; Mon `18:59` → stopped; Mon `19:00` → cleared.
- **Overnight Window:** Fri `22:00`–`06:00` (`Asia/Tokyo`) → stops from Friday `22:00` until Saturday `06:00` (anchored to start weekday).
- **Specific Date / All-Day:** `2026-12-25` with `allDay: true` (`start === end` is rejected as ambiguous).

---

## 8. Combined Multi-Condition Example

- Stop reasons are combined with **OR**; release requires **AND** (every active stop reason cleared).
- Example: At Mon `17:00`, if the 5-hour quota resets to `0%` while the Mon `15:00`–`19:00` schedule rule is active, workers remain stopped until `19:00`.
- **Temporary Override:** A time-boxed override (e.g., 30 minutes, target-scoped, logged in Audit Log) can temporarily waive schedule/quota stops; once it expires, all rules re-evaluate immediately.

---

## 9. Supported Providers & Verification Status

| Provider | Usage Source | Verification Status | Notes |
| --- | --- | --- | --- |
| **Codex (OpenAI)** | `orca account list --json` (`rateLimits.codex`) | **Live-verified** (usage read) | 5h + weekly windows. Subject to Orca unfocused polling staleness. |
| **Z.ai GLM / ZCode** | `orca account list --json` (`rateLimits.zcode`) | **Live-verified** (usage read) | 5h + monthly windows. Shared by ZCode and Claude Code + Z.ai GLM. |
| **Antigravity (`agy`)** | `agy usage --json` (primary) + Status Line receiver (secondary) | **Live-verified** (`agy usage --json`, 0 tokens) | Works while paused/idle; zero dependency on `ANTIGRAVITY_USAGE_PLUGIN`. |
| **Claude Code (Anthropic)** | `orca account list --json` (`rateLimits.claude`) | **Schema-verified / Unverified live** | No live Anthropic account tested yet. |
| **OpenCode Go / Kimi / MiniMax / Grok / Cursor** | `orca account list --json` | **Schema-verified / Unverified live** | Parsed & unit-tested with mock payloads. |
| **Muse Code** | `orca account list --json` (`rateLimits.muse`) | **Schema-verified / Unverified live** | Local token estimate only (`estimatedOnly: true`); never triggers auto-resume. |
| **Other Orca Agents** (`pi`, `droid`, `devin`, `copilot`, `kiro`, etc.) | Unsupported (pluggable) | **Schedule-only** | Schedule control works independently of usage tracking. |

---

## 10. Supported Agents & Native Chat vs Terminal Scope

Usage Guard strictly separates five execution targets:

| Target Class | Execution Adapter | Stop / Resume Mechanism | Status |
| --- | --- | --- | --- |
| **1. Orchestration Native Chat Worker** (`structworker_*`, local owned) | `OrchestrationExecutionAdapter` | `orca orchestration worker-stop` + `worker-start --retry-of` (**Task Re-Execution**, preserves worktree/model/effort) | **Live-verified on Orca `1.4.286`**: Codex & Z.ai GLM schedule/quota direct stop, real quota window reset (`1%` post-reset rollover), multi-condition hold, completed-task & manual-stop exclusion, cross-provider isolation, and AI-free autonomous auto-resume via authorized `run-use` handle; Antigravity live quota stop verified (Antigravity real reset auto-resume unit/integration verified only); **pre-launch `agent.launch.before` blocking does not fire for `mode: "structured"` launches (Orca API gap; post-launch stop via reconcile tick works)** |
| **2. Orchestration Terminal Worker** (local owned) | `OrchestrationExecutionAdapter` | Same official `worker-stop` / `worker-start --retry-of` | **Implemented / Mock-verified** |
| **3. Coordinator Native Chat** | `NativeChatExecutionAdapter` | Read-only visibility (`agents.list`) | **Unsupported (Orca API Gap)** — no private RPC or GUI click workaround |
| **4. Standalone Native Chat** | `NativeChatExecutionAdapter` | Read-only visibility (`agents.list`) | **Unsupported (Orca API Gap)** |
| **5. Standalone Terminal Session** | `TerminalExecutionAdapter` | Preventive hooks + `orca terminal send --interrupt` / `agent.resume` / opt-in continuation | **Implemented / Mock-verified** (live CLI test deferred) |

### Recommended Coordinator Operating Model: Do's and Don'ts

Because **Coordinator Native Chats are read-only under the current Orca API and cannot be directly interrupted by Usage Guard**, clearly separating Coordinator responsibilities from Worker responsibilities is essential so quota limits and schedule windows work reliably.

#### What to Assign to a Coordinator (Do)
- **Planning & delegation:** Requirements analysis, architecture decisions, task decomposition, and dispatching implementation work to supervised Workers (`worker-start`).
- **Review & orchestration:** Answering Worker `ask` questions, reviewing `worker_done` deliverables, and deciding the next task.
- **Event-driven idle waiting:** End the turn cleanly after dispatching Workers and let Orca wake the Coordinator on `worker_done`, `ask`, or Usage Guard `handoff` notifications.
- **Model switching on quota handoff:** When receiving `Usage Guard: quota_stopped (<quotaKey>)`, optionally relaunch the named task on an alternate model pool (e.g., Antigravity Gemini → Antigravity 3P / Sonnet) if headroom is available.

#### What NOT to Assign to a Coordinator (Don't)
- **Do not have the Coordinator perform direct implementation work:** Heavy coding, refactors, long test runs, or deep investigations executed directly inside the Coordinator chat cannot be stopped by Usage Guard during schedule windows or quota thresholds, causing continued quota burn. Always delegate execution to supervised Workers.
- **Do not run polling or background wait loops in the Coordinator:** Using `sleep` or periodic polling to wait for Workers or quota resets wastes quota during idle periods and triggers 429 errors.
- **Do not let the Coordinator assume or encode Usage Guard's schedule windows:** Avoid both inventing local pre-stop rules (such as "do not launch workers after 16:45") and storing or reporting Usage Guard's stop hours as Coordinator assumptions/forecasts. Keep all schedule and quota control centralized in Usage Guard so Coordinators remain schedule-agnostic.

---

## 11. How Stop & Resume Work

- **Orchestration Task Re-Execution (`OrchestrationExecutionAdapter`):** `worker-stop` fences the dispatch and terminates the supervised worker while preserving its Git worktree. Before re-executing, Usage Guard verifies the latest Task status (`completed`/`cancelled` tasks are excluded from standby), Run status, and coordinator authority (existing coordinators are never usurped; vacant Runs without an approved caller handle are safely held with an explicit UI/audit reason). Once all conditions are satisfied, `worker-start --retry-of` launches a replacement worker preserving worktree, agent, model, and reasoning effort — using `--retry-request` reconciliation and an `uncertain` fence to prevent duplicate launches.
- **Standalone Session Control (`TerminalExecutionAdapter`):** Strictly separates **Interrupt** (confirmed only after agent leaves `working`), **Session Restore** (`agent.resume`, zero tokens), and **Opt-In Task Continuation** (fixed prompt, consumes quota, disabled by default). Uses an in-memory `ControlTransactionRegistry` so Usage Guard's own hooks never deny its own interrupt or resume commands.
- **Manual Precedence:** Sessions or workers stopped manually by the user are never auto-resumed.

---

## 12. Required Permissions & Rationale

| Capability | Why Usage Guard Needs It |
| --- | --- |
| `workspace:read` | Enumerate workspaces to reconcile active sessions and detect deleted worktrees. |
| `agent:read` | Observe agent states (`working`/`waiting`/`done`) to confirm stop transitions. |
| `storage:own` | Persist rules, quota latches, tracked workers, overrides, and redacted audit logs. |
| `settings:own` | Expose global toggles (`dryRun`, `autoResume`, intervals, locale) in Orca Settings. |
| `notifications:show` | Surface pause, resume, conflict, and error notifications. |
| `terminal:send` | Guarded preventive/interrupt control for standalone terminal sessions. |
| `agent:launch` | Opt-in session restoration via `agent.resume`. |

---

## 13. Privacy & Security

- **No secrets persisted:** API keys, OAuth tokens, raw environment variables, prompt bodies, and email addresses are never written to `storage:own` or audit logs.
- **Redacted Audit Log:** Strips emails, `Bearer` tokens, `sk-*` keys, and `key=value` secret patterns before saving.
- **Antigravity Receiver:** Strips `email` (retaining only a one-way SHA-256 prefix) and `transcript_path`, writing atomically with `0600` permissions inside a `0700` directory.
- **Zero telemetry / zero external servers:** All logic runs locally inside Orca's `trusted-worker`.

---

## 14. Known Limitations

1. **Orca Unfocused Usage Polling:** Orca's `RateLimitServicePolling.shouldBackgroundPoll()` pauses background polling when the desktop window is unfocused, minimized, or hidden (`service-polling.ts`). Configure `staleSafetyAction: "fail_safe_stop"` if running unattended.
2. **Coordinator & Standalone Native Chat + Structured Pre-Launch Hook Gap:** Orca `1.4.286` (Host API `1.10`) has no official API to interrupt or continue non-orchestration Native Chat sessions, and `agent.launch.before` does not fire for `mode: "structured"` orchestration `worker-start` launches (post-launch stop via reconcile tick still applies).
3. **Unverified Live Accounts:** Providers not signed in on the development Mac remain `schema-verified` / `mock-verified` only.
4. **Sleep / App Closed:** No control runs while macOS is asleep or Orca is closed; full reconciliation runs automatically upon wake/restart.

---

## 15. Troubleshooting

- **Status bar shows "Legacy Skill Active":** `com.devdoglab.usage-guard.host` is still active. Usage Guard intentionally disables live orchestration mutations to prevent racing. Follow Section 16 to migrate safely.
- **Status bar shows "Stale Cache":** Focus Orca briefly or open Orca's usage view so Orca refreshes its cache; auto-resume stays safely blocked until fresh data arrives.
- **Antigravity shows `unavailable`:** Verify `agy` is installed (`~/.local/bin/agy`) and signed in (`agy usage --json`).

---

## 16. Safe Migration from Legacy `orca-usage-guard` Skill

See [docs/MIGRATION_AND_ROLLBACK.md](./docs/MIGRATION_AND_ROLLBACK.md) for the complete Production Run Authority (`authorizedCallersByRun`), Migration, and <1-Minute Rollback guide, and [docs/USER_MANUAL.md](./docs/USER_MANUAL.md) for the full User Manual.

Usage Guard never modifies, stops, or deletes `~/.agents/skills/orca-usage-guard/` or `com.devdoglab.usage-guard.host`.

1. **Parallel Dry-Run Comparison:** Load Usage Guard with `dryRun: true` while `com.devdoglab.usage-guard.host` continues running. Compare Usage Guard's Audit Log decisions against `~/Library/Logs/usage-guard-host.launchd.log`.
2. **Wait for Clean State:** Wait until no pending `tracked` dispatches or `account_holds` remain in the legacy skill (`usage_guard.py host-status`).
3. **Unload Legacy LaunchAgent (User Action):** Run `launchctl bootout gui/$(id -u)/com.devdoglab.usage-guard.host` when ready to cut over.
4. **Verify Conflict Guard Cleared:** Confirm Usage Guard's Support Matrix tab shows `com.devdoglab.usage-guard.host: Inactive`, then disable `dryRun` in Usage Guard Settings.

---

## 17. Developer Guide

```sh
pnpm run typecheck   # Strict TypeScript check
pnpm run build       # Compile worker & core modules to dist/
pnpm run package     # Build clean, symlink-free dist-pkg/
pnpm test            # Run Node 24 native test suite
orca plugin validate dist-pkg
orca plugin inspect dist-pkg
orca plugin check dist-pkg
```

See [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md), [docs/IMPLEMENTATION_PLAN.md](./docs/IMPLEMENTATION_PLAN.md), and [docs/DEV_STATUS.md](./docs/DEV_STATUS.md) for full architecture and handoff details.

---

## 18. License

MIT License — Copyright (c) 2026 Takaping. See [LICENSE](./LICENSE).
