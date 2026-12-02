# Usage Guard v0.1.0 — Production Authority, Migration & Rollback Guide

> **Scope:** Safe transition from the legacy `orca-usage-guard` Skill (`com.devdoglab.usage-guard.host`) to the official Orca plugin **Usage Guard v0.1.0**, production Run authority binding, new-Run workflow, and rapid rollback.

---

## 1. Production Run Authority Design (`authorizedCallersByRun`)

Orca's orchestration security model requires `orca orchestration worker-start --retry-of` to be invoked by a **legitimate coordinator handle** for the target Run. Usage Guard **never** usurps an existing Run's coordinator and **never** creates hidden terminals without your consent.

### 1.1 Binding an Existing Production Run (Safe Opt-In)

If a Run is currently coordinated by an interactive AI session, you have two safe options:

1. **Recommended for Unattended Auto-Resume (Dedicated Monitoring Terminal per Run):**
   - Create a lightweight shell terminal in the Run's workspace (e.g., via Orca UI or CLI):
     ```sh
     orca terminal create --worktree <worktree_selector> --environment local --json
     ```
   - Inspect the Run first to confirm whether an active coordinator exists:
     ```sh
     orca orchestration run-show --id <run_id> --json
     ```
   - Only when you explicitly decide to hand Run authority to the monitoring terminal (never mid-turn while another coordinator is actively driving the Run), bind it:
     ```sh
     orca orchestration run-use --id <run_id> --from <term_handle> --json
     ```
   - Register the Run → Terminal Handle mapping in Usage Guard:
     ```sh
     orca plugin dev request local.usage-guard --name config.patch --environment local \
       --data '{"authorizedCallersByRun":{"<run_id>":"<term_handle>"}}'
     ```
2. **Stop-Only Mode (Keep Existing AI Coordinator):**
   - If you do **not** bind `authorizedCallersByRun` for a Run, Usage Guard can still **directly stop** supervised Workers when quota/schedule rules trigger (`orca orchestration worker-stop` does not require `--from`), and will safely **hold auto-resume** with an explicit `missing_run_authority` / `coordinator_authority_conflict` reason in the UI and Audit Log until you resume manually or bind an authorized handle.

### 1.2 New Run Creation Workflow (Recommended Standard)

Whenever you start a new long-running Orchestration Run that you want Usage Guard to stop and auto-resume autonomously (AI-free):

1. Open/create a dedicated monitoring terminal in the project's worktree (`<term_handle>`).
2. Create the Run with that terminal handle (or run `orca orchestration run-use --id <run_id> --from <term_handle>` immediately after creation):
   ```sh
   orca orchestration run-create --from <term_handle> --objective "<goal>" --json
   ```
3. Register `<run_id> -> <term_handle>` in Usage Guard's `authorizedCallersByRun` (and optionally restrict `allowedRunIds` during phased rollout):
   ```sh
   orca plugin dev request local.usage-guard --name config.patch --environment local \
     --data '{"authorizedCallersByRun":{"<run_id>":"<term_handle>"}}'
   ```
4. Keep the monitoring terminal open for the lifetime of the Run. If closed, Usage Guard detects the unavailable handle and safely holds auto-resume instead of forcing a takeover.

---

## 2. Background Usage Update Delay Policy

Orca's internal `RateLimitServicePolling.shouldBackgroundPoll()` pauses or slows background polling when the Orca desktop window is unfocused, minimized, or hidden. During live testing on Orca `1.4.286`, `orca-cli` snapshots (`codex`, `zai-glm`) updated every ~5–10 minutes in the background, whereas `antigravity` (`agy usage --json`) updated on every read.

- **Never resumes on wall-clock `resetsAt` alone:** Even after `resetsAt` passes, Usage Guard holds the quota latch until a fresh post-reset snapshot arrives with an advanced `resetsAt` and `usedPercent < stopThresholdPercent`.
- **Recommended settings for unattended runs:**
  - `readIntervalSeconds`: `60` (default; zero external API cost for `orca-cli` reads)
  - `staleThresholdMinutes`: `15` (default; blocks auto-resume if `sourceUpdatedAt` is older than 15 minutes)
  - `staleSafetyAction`: `"warn_and_block_resume"` (default) or `"fail_safe_stop"` for strict overnight runs where you prefer pausing over running blind when Orca is unfocused for >15 minutes.

---

## 3. Migration Procedure: Legacy `orca-usage-guard` Skill → Usage Guard v0.1.0

> **Prerequisite:** Obtain explicit user approval before unloading the legacy LaunchAgent in production. Never delete legacy files during initial cutover so rollback remains instant.

### Step 1 — Pre-Cutover Checks (Read-Only)
1. Confirm Usage Guard v0.1.0 is loaded, healthy, and in **Dry-Run** (`dryRun: true`, `autoResume: false`):
   ```sh
   orca plugin list --environment local --json
   orca plugin dev request local.usage-guard --name dashboard.get --environment local
   ```
2. Verify `legacyConflict.pendingLegacyHolds` is empty (`[]`) — do **not** cut over while the legacy Skill is actively holding a stopped worker awaiting resume.
3. Back up the legacy LaunchAgent plist to a safe local location:
   ```sh
   cp ~/Library/LaunchAgents/com.devdoglab.usage-guard.host.plist \
      ~/Library/LaunchAgents/com.devdoglab.usage-guard.host.plist.bak
   ```
4. Verify your Usage Guard rules (`quotaRules`, `scheduleRules`, `authorizedCallersByRun`, optional `allowedRunIds` for canary rollout).

### Step 2 — Stop Legacy LaunchAgent & Wait for Conflict Guard Clearance
1. Unload the legacy LaunchAgent (do **not** delete the plist or `~/.agents/skills/orca-usage-guard/`):
   ```sh
   /bin/launchctl bootout "gui/$(id -u)" ~/Library/LaunchAgents/com.devdoglab.usage-guard.host.plist
   ```
2. Wait ~150 seconds for the legacy heartbeat TTL to expire naturally, then refresh Usage Guard and confirm `legacyConflict.active === false`:
   ```sh
   orca plugin dev request local.usage-guard --name refresh.now --environment local
   orca plugin dev request local.usage-guard --name dashboard.get --environment local
   ```
   Confirm `legacyConflict.active` is `false` and `legacyConflict.reason` is `"legacy_heartbeat_expired"`.

### Step 3 — Enable Live Control (Phased Canary Recommended)
1. **Canary phase (recommended):** Set `allowedRunIds` to a single target Run first, then enable `dryRun: false` (and `autoResume: true` if desired):
   ```sh
   orca plugin dev request local.usage-guard --name config.patch --environment local \
     --data '{"dryRun":false,"autoResume":true,"allowedRunIds":["<canary_run_id>"]}'
   ```
2. Observe 1–2 polling cycles in the **Usage Guard** panel (**Overview** & **Audit Log** tabs) and verify the status bar leaves `Dry Run` / `Conflict` and enters `Normal` (or active protection state).
3. **Full production phase:** Clear `allowedRunIds` (`[]`) to protect all local owned Runs:
   ```sh
   orca plugin dev request local.usage-guard --name config.patch --environment local \
     --data '{"allowedRunIds":[]}'
   ```

---

## 4. Rollback Procedure (< 1 Minute)

If any unexpected behavior occurs after cutover, revert safely without losing data or worktrees:

1. **Immediately return Usage Guard to Dry-Run + Auto-Resume OFF:**
   ```sh
   orca plugin dev request local.usage-guard --name config.patch --environment local \
     --data '{"dryRun":true,"autoResume":false,"allowedRunIds":[],"authorizedCallersByRun":{}}'
   ```
2. **Reload the legacy LaunchAgent from its original plist:**
   ```sh
   /bin/launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/com.devdoglab.usage-guard.host.plist
   /bin/launchctl print "gui/$(id -u)/com.devdoglab.usage-guard.host" | head -n 15
   ```
3. **Verify Usage Guard's Conflict Guard re-engages automatically:**
   ```sh
   orca plugin dev request local.usage-guard --name refresh.now --environment local
   orca plugin dev request local.usage-guard --name dashboard.get --environment local
   ```
   Confirm `statusKind === "legacy_conflict"`, `legacyConflict.active === true`, `config.dryRun === true`, and `config.autoResume === false`.
4. **Inspect any workers stopped during the incident** via `orca orchestration worker-list --full --json` and resume manually if needed.
