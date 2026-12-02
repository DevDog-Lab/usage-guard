# Usage Guard v0.1.0 — User Manual & Troubleshooting Guide

## 1. Overview

**Usage Guard** is a local-only Orca plugin (`trusted-worker` + Declarative UI panel) that monitors AI provider usage quotas and weekly time schedules, directly stops supervised Orchestration Workers when stop conditions are met, and autonomously resumes them (without AI/Coordinator intervention) once a verified quota window reset or schedule end is confirmed.

- **Safe by Default:** Installs with `dryRun: true` and `autoResume: false`.
- **Legacy Coexistence:** Automatically detects `com.devdoglab.usage-guard.host` (read-only) and blocks live mutations whenever the legacy Skill is active.
- **Zero External Servers / Zero Secret Storage:** Runs 100% locally inside Orca.

---

## 2. Status Bar States & Display Modes

Click the **Usage Guard** item in Orca's bottom status bar at any time to open or focus the sidebar panel. Hovering always displays a detailed tooltip (`<= 250` chars).

| Status State | Meaning |
| --- | --- |
| `Normal` | Active monitoring; no stop conditions triggered. |
| `Dry Run` | Rules are evaluated and logged, but no live stop/resume commands are executed. |
| `Legacy Conflict` | Legacy `orca-usage-guard` LaunchAgent is active; live mutations are safely blocked. |
| `Stopped (Usage)` | One or more quota latches are active (`usedPercent >= stopThresholdPercent`). |
| `Stopped (Schedule)` | One or more weekly schedule stop windows are active. |
| `Stopped (Multiple)` | Both quota and schedule (or manual) stop conditions are active simultaneously. |
| `Manual Pause` | Target was manually paused by the user. |
| `Temp Override` | A time-boxed temporary override is waiving stop conditions. |
| `Stale Cache` | Underlying usage data (`sourceUpdatedAt`) exceeded `staleThresholdMinutes`; auto-resume is blocked. |
| `Error` | Usage fetch or orchestration CLI error occurred (fail-safe hold). |
| `Disabled` | Master switch (`enabled: false`) is turned off. |

**Display Modes (`statusBarMode`):** `icon_only` (icon only), `compact` (default, e.g. `Usage Guard · Dry Run`), or `detailed` (includes live usage percentages).

---

## 3. Panel Tabs Reference

1. **Overview (`概要`):**
   - Master toggles (`Enabled`, `Dry-Run Mode`, `Auto-Resume`), Legacy Conflict banner, live provider usage cards (active providers shown first; unsubscribed/unavailable providers collapsed), and active temporary overrides.
2. **Usage Rules (`利用枠ルール`):**
   - Per-window stop threshold (`stopThresholdPercent`), rule enable/disable toggles, `readIntervalSeconds`, `staleThresholdMinutes`, and `staleSafetyAction` (`warn_and_block_resume` vs `fail_safe_stop`).
3. **Schedule (`時間帯ルール`):**
   - Add/edit/delete weekly stop windows (`weekdays`, `startTime`, `endTime`, `timezone`, target providers). Supports overnight ranges (e.g. `22:00`–`06:00` anchored to start weekday) and exact next-transition preview.
4. **Workers & Support (`Worker・対応状況`):**
   - Lists discovered Orchestration Workers (`runId`, `taskId`, `agent`, `model`, state, `trackedByGuard`, `holdReason`), manual pause/resume overrides, and the dual-axis Provider/Surface Support Matrix.
5. **Logs (`操作履歴`):**
   - Redacted audit trail of stops (`stop_confirmed`, `stop_failed`), resumes (`resume_requested`, `resume_confirmed`, `task_already_finished`), conflict blocks, and dry-run evaluations.

---

## 4. Operational Best Practices

- **Always test new rules in Dry-Run first** and inspect the **Logs** tab before turning off Dry-Run.
- **Scope phased rollouts with `allowedRunIds`:** Set `allowedRunIds: ["<run_id>"]` to restrict live control to a single Run while keeping all other Runs untouched.
- **Bind `authorizedCallersByRun` for AI-free auto-resume:** See [MIGRATION_AND_ROLLBACK.md](./MIGRATION_AND_ROLLBACK.md) for the exact `run-use` setup.
- **Never delete uncommitted work:** `worker-stop` preserves the Git worktree and all uncommitted changes; `worker-start --retry-of` reuses the exact same worktree, `agent`, `model`, and `effort`.

---

## 5. Troubleshooting

| Symptom | Cause | Resolution |
| --- | --- | --- |
| Status bar shows **Legacy Conflict** | `com.devdoglab.usage-guard.host` LaunchAgent is running or its heartbeat is `< 150s` old. | Follow [MIGRATION_AND_ROLLBACK.md](./MIGRATION_AND_ROLLBACK.md) to unload the legacy LaunchAgent cleanly when ready to cut over. |
| Worker stopped, but **did not auto-resume after `resetsAt`** | (1) `autoResume` is `false`; (2) Orca's background cache (`sourceUpdatedAt`) has not refreshed past `resetsAt` yet; (3) another stop condition (schedule / weekly quota) is still active; (4) `authorizedCallersByRun` is missing for the Run; or (5) the Task was marked `completed`. | Check **Workers** `holdReason` and **Logs** tab. Focus Orca briefly if `sourceUpdatedAt` is stale. |
| Status bar shows **Stale Cache** | Orca desktop window was unfocused/minimized and paused internal rate-limit polling. | Focus Orca briefly or open Orca's usage view. Usage Guard intentionally blocks auto-resume until fresh data arrives. |
| Antigravity shows **unavailable** | `~/.local/bin/agy` is not installed or not signed in. | Run `agy usage --json` in a terminal to verify CLI sign-in. |
| Pre-launch stop did not block a `mode: "structured"` Native Chat Worker | Known Orca `1.4.286` (Host API `1.10`) constraint: `agent.launch.before` does not fire for structured orchestration launches. | Usage Guard's 15s reconcile loop detects and stops the worker immediately after launch (`stop_confirmed`). |
| Status bar click does not open panel | Stale plugin load after rebuild. | Run `pnpm run package && orca plugin dev reload --environment local`. |
