# Changelog

All notable changes to **Usage Guard** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-12-03

### Added
- **Core Control Engines (`src/core/`):**
  - Freshness evaluator distinguishing CLI `readAt` from provider `sourceUpdatedAt`, with configurable `staleThresholdMinutes` and `staleSafetyAction` (`warn_and_block_resume` / `fail_safe_stop`).
  - Timezone-aware weekly schedule engine (`Asia/Tokyo`, DST-safe, overnight ranges, calendar validation).
  - Provenance-locked `QuotaLatch` engine with **verified quota window rollover** (handles post-reset non-zero `1%`–`4%` shared quota while rejecting same-window dips and wall-clock-only `resetsAt` passage).
  - Time-boxed temporary overrides, `ControlTransactionRegistry` (self-hook exemption scoped by `runId`/`taskId`/`dispatchId`), redacted `AuditLogger`, and atomic `PersistentGuardStore`.
- **Usage Adapters (`src/adapters/`):**
  - `OrcaCliUsageAdapter` reading official `orca account list --json` (live-verified for Codex & Z.ai GLM; schema-verified for 8 additional Orca providers).
  - Standalone `AntigravityStandaloneAdapter` using zero-token `agy usage --json` (with explicit `1970-01-01T00:00:00Z` unused-window sentinel) and optional passive `statusLine` receiver (`bin/antigravity-statusline-receiver.mjs`) with zero dependency on `ANTIGRAVITY_USAGE_PLUGIN`.
- **Execution Adapters & Safety Guards (`src/execution/`):**
  - `OrchestrationExecutionAdapter` + `OrcaOrchestrationCliBridge` for direct stop (`worker-stop`) and AI-free autonomous auto-resume (`worker-start --retry-of`) preserving `agent`, `model`, `effort`, `taskId`, `worktree`, and uncommitted diffs, with pre-resume Task completion checks, Run authority verification, `allowedRunIds` scoping, and `resumeUncertain` duplicate-launch fencing.
  - Read-only multi-signal `LegacySkillConflictGuard` for safe coexistence with `com.devdoglab.usage-guard.host`.
  - `TerminalExecutionAdapter` & `HookGuard` (implemented & mock-verified) and `NativeChatExecutionAdapter` (read-only visibility for standalone/coordinator Native Chat).
- **UI & Packaging (`src/panel.tsx`, `src/status-bar.ts`, `src/i18n.ts`, `scripts/build-package.mjs`):**
  - 11-state, 3-mode (`icon_only` / `compact` / `detailed`) clickable Status Bar item opening the right-sidebar panel.
  - Narrow-sidebar responsive 5-tab Declarative UI panel with full English / Japanese parity.
  - Clean, zero-dependency, symlink-free `dist-pkg/` build validated with `orca plugin validate/inspect/check`.
- **Documentation & Verification:**
  - Full EN/JA READMEs (`README.md`, `README.ja.md`), User Manual (`docs/USER_MANUAL.md`), Production Authority / Migration / Rollback Guide (`docs/MIGRATION_AND_ROLLBACK.md`), Feasibility Report (`docs/FEASIBILITY.md`), and Isolated Live Test Plan & Results (`docs/ISOLATED_LIVE_TEST_PLAN.md`).
  - 50 automated unit/integration/regression tests (including all 17 cases from the 2026-12-02 quota reset incident and all 3 rounds of Codex independent review regressions).
  - Live-verified on Orca `1.4.286`: Codex & Z.ai GLM schedule/quota direct stop, real `1%` post-reset window rollover, multi-condition hold, completed-task & manual-stop exclusion, cross-provider isolation, and AI-free autonomous auto-resume; Antigravity live quota direct stop verified (Antigravity real reset auto-resume unit/integration verified only).

### Known Limitations
- Orca `1.4.286` (Host API `1.10`) provides no official API to interrupt or continue standalone/coordinator Native Chat sessions (read-only visibility only).
- `agent.launch.before` does not fire for `mode: "structured"` orchestration `worker-start` launches on Orca `1.4.286` (post-launch stop via 15s reconcile loop applies instead).
- Orca pauses background rate-limit polling when unfocused/minimized; `staleSafetyAction` protects against premature resume during polling delays.
