# Usage Guard — Architecture Design

- **Document Status:** v1.0 (Post-Phase 0 + Additional Requirements Reflected)
- **Last Updated:** 2026-12-02
- **Target Orca Version:** `>= 1.4.260` (Verified on `1.4.286`, Host API `1.10`, Manifest v2, `trusted-worker`)
- **Primary Reference:** [USAGE_GUARD_REQUIREMENTS.md](../USAGE_GUARD_REQUIREMENTS.md), [FEASIBILITY.md](./FEASIBILITY.md)

---

## 1. Architectural Principles

1. **Deterministic Control Only (Zero AI Decision-Making):** All stop, latch, release, schedule, and resume decisions are computed by pure, deterministic TypeScript engines. No LLM, bot, or natural-language self-policing prompt is ever used to decide whether to stop or resume.
2. **Strict Separation of Concerns:** Usage acquisition, agent/session identity resolution, policy/schedule evaluation, execution control, and UI presentation are isolated into independent modules behind explicit interfaces.
3. **Two-Axis Capability Model:** Support for **Usage Acquisition** and support for **Execution Control** are tracked independently per provider/agent and surfaced explicitly in both UI and README, along with verification tier (`live-verified`, `mock-verified`, `schema-only`, `unsupported`).
4. **Fail-Closed & Non-Destructive Defaults:**
   - Automatic execution control defaults to `dryRun: true` and `autoResume: false`.
   - Unknown identity, stale/error usage snapshots, or estimated token counts NEVER trigger auto-resume.
   - A session is never marked `paused` unless the interruption succeeded AND the agent transitioned out of `working`.
5. **Official Surfaces First, Zero Hidden Dependencies:** Use Orca Plugin Host API `1.10` and official `orca` CLI commands. Never touch internal Orca databases, private daemon RPCs (`accounts.list`/`accounts.subscribe`), or other plugins as required dependencies.
6. **Self-Hook Exemption:** Usage Guard's own outbound interrupt/resume/continue operations must never be denied by Usage Guard's own preventive hooks (`terminal.send`, `agent.prompt.before`, `agent.launch.before`).

---

## 2. High-Level System Architecture

```mermaid
flowchart TB
  subgraph UsageLayer["1. Usage Acquisition Layer (UsageProviderAdapter)"]
    OrcaCli["OrcaCliUsageAdapter\n(orca account list --json)"]
    AgyAdapter["AntigravityStandaloneAdapter\n(Official agy Status Line + opt-in refresh)"]
    FallbackAdapters["Optional Direct Fallback Adapters\n(Z.ai API, OpenCode Go, Claude statusLine)"]
    FutureHost["Future: OrcaHostUsageAdapter\n(usage.read / orca account usage)"]
  end

  subgraph IdentityLayer["2. Agent & Session Identity Layer"]
    IdResolver["SessionIdentityResolver\n(harness, provider, accountFingerprint, model, surface)"]
  end

  subgraph PolicyLayer["3. Pure Policy & Schedule Engine (Zero I/O)"]
    Freshness["CacheFreshnessEvaluator\n(read interval vs source updatedAt)"]
    Schedule["ScheduleEngine\n(weekday, [start,end), overnight, IANA TZ)"]
    Latch["QuotaLatchEngine\n(OR-stop, latch >= threshold, fresh reset release)"]
    Overrides["OverrideManager\n(time-boxed, target-scoped, audited)"]
    Policy["PolicyEvaluator\n(combines schedule + quotas + freshness + overrides)"]
  end

  subgraph ExecLayer["4. Execution Control Layer (3 Independent Adapters)"]
    TxReg["ControlTransactionRegistry\n(in-memory self-hook exemption tokens)"]
    Hooks["Preventive HookGuard\n(agent.launch.before, agent.prompt.before, terminal.send, agent.tool.before)"]
    OrchAdapter["OrchestrationExecutionAdapter (Priority 1)\n(worker-stop / worker-start --retry-of\nNative Chat & Terminal Workers)"]
    ChatAdapter["NativeChatExecutionAdapter (Priority 2)\n(Read-only visibility for Coordinator &\nStandalone Chat; future Host API)"]
    TermAdapter["TerminalExecutionAdapter (Priority 3)\n(orca terminal send --interrupt / agent.resume)"]
    ConflictGuard["LegacySkillConflictGuard\n(read-only heartbeat check of\ncom.devdoglab.usage-guard.host)"]
    Ledger["SessionLedger & Reconciler\n(storage:own, sleep/restart recovery)"]
  end

  subgraph UILayer["5. Orca Worker & Presentation Layer"]
    Worker["Orca Trusted Worker\n(tick loop, events, panels.handle)"]
    StatusBar["StatusBarPresenter\n(statusBar.update)"]
    Panel["Declarative TSX Panel\n(rules, dry-run, support matrix, logs)"]
    I18n["I18n (EN default / JA parity)"]
    Audit["AuditLogger\n(redacted non-secret log)"]
  end

  OrcaCli --> Freshness
  AgyAdapter --> Freshness
  FallbackAdapters --> Freshness
  FutureHost -.-> Freshness

  IdResolver --> Policy
  Freshness --> Latch
  Latch --> Policy
  Schedule --> Policy
  Overrides --> Policy

  Policy --> Hooks
  Policy --> OrchAdapter
  Policy --> ChatAdapter
  Policy --> TermAdapter
  ConflictGuard --> OrchAdapter
  TxReg --> Hooks
  TermAdapter --> TxReg
  OrchAdapter --> Ledger
  ChatAdapter --> Ledger
  TermAdapter --> Ledger
  Ledger --> Reconciler["Reconciler"]
  Reconciler --> Policy

  Worker --> UsageLayer
  Worker --> IdentityLayer
  Worker --> Policy
  Worker --> OrchAdapter
  Worker --> StatusBar
  Worker --> Panel
  I18n --> StatusBar
  I18n --> Panel
  OrchAdapter --> Audit
  TermAdapter --> Audit
  Hooks --> Audit
```

---

## 3. Usage Cache Freshness & Staleness Architecture

### 3.1 Root Technical Problem (Source-Code Basis vs. Empirical Observation)

We explicitly separate what is established from upstream source code versus what was observed empirically:

| Fact Category | Evidence | What It Proves / Does Not Prove |
| --- | --- | --- |
| **Upstream Source Code** (`stablyai/orca` `src/main/rate-limits/service/service-polling.ts`, commit `c7e5be695bf7`) | `shouldBackgroundPoll()` returns `false` when `usageViewers === 0` AND the Orca desktop window is unfocused, minimized, or hidden. `STALE_THRESHOLD_MS = 30 min`, `LONG_STALE_THRESHOLD_MS = 24 h`. Issue `#33138` notes `orca account list` skips usage refresh and returns the host's last snapshot. | **Proves:** Orca intentionally suspends background rate-limit polling when the desktop window is inactive and no usage viewer is open. |
| **Empirical Measurement** (`orca account list --json` on Orca `1.4.286`, 2 calls spaced 2s apart) | Latency ~155–192 ms; all 9 provider `updatedAt` fields stayed identical (`updatedAt_changed = false`). | **Proves:** Repeated CLI calls return quickly from host state without advancing `updatedAt`. **Does NOT by itself prove** that zero external network traffic ever occurs under all conditions (e.g., token refresh or future CLI changes). |

### 3.2 Distinction Between Read Interval and Data Freshness

Usage Guard strictly separates two independent clocks:

1. **`readIntervalMs` (Polling / CLI Read Interval):** How often Usage Guard reads the adapter (default `60_000` ms, configurable). Advancing `readAt` does **NOT** make stale provider data fresh.
2. **`sourceUpdatedAt` (Actual Usage Data Timestamp):** The timestamp when the provider usage snapshot was actually updated (`rateLimits.<provider>.updatedAt`, or `receivedAt` for Antigravity Status Line with `serverTimestampAvailable: false`).
   - `dataAgeMs = now - sourceUpdatedAt` (if `sourceUpdatedAt` is absent or invalid, freshness is `unknown`).

### 3.3 Freshness Classification & Risk Mitigation

| Freshness State | Condition | Risk if Treated as Valid | Usage Guard Policy |
| --- | --- | --- | --- |
| `fresh` | `dataAgeMs <= freshThresholdMs` (default `5 min`) | Low (subject to normal polling lag) | Eligible for both threshold latching and verified reset release. |
| `aging` | `freshThresholdMs < dataAgeMs <= staleThresholdMs` (default `5–15 min`) | Moderate (quota could rise faster than Orca polls) | Still triggers stop if `usedPercent >= threshold`; **blocks auto-resume** unless a verified fresh reset is observed. Shows warning badge. |
| `stale` | `dataAgeMs > staleThresholdMs` (default `15 min`, configurable) | **High:** Active agents may exhaust real quota unnoticed while Orca is unfocused, OR stale `0%` could trigger false auto-resume. | **Strictly prohibits auto-resume.** Optionally triggers **Stale Safety Stop** (`staleSafetyAction: "fail_safe_stop"`) when `dataAgeMs > staleStopThresholdMs` (default disabled / `warn_and_block_resume`, configurable to `fail_safe_stop` for unattended runs). |
| `unknown` | Missing/invalid `sourceUpdatedAt`, `status !== 'ok'`, parse error, or `unavailable` | **Critical:** Could be confused with `0%`. | Never coerced to `0%`. Strictly prohibits auto-resume. Configurable fail-closed option for unattended environments. |

### 3.4 Orca Refresh Options & Provider Fallback Chain

- **Orca CLI `1.4.286`:** `orca account` exposes only `add`, `list`, `select`, `rm`. There is currently **no official CLI command or Host API** to force a background usage refresh when Orca is unfocused (tracked upstream in `#21746` and `#33138`). Usage Guard will **not** call private daemon RPCs or focus-steal the Orca window to force polling.
- **Adapter Priority & Fallback Chain (Zero-LLM Paths Only):**
  Each provider can configure a primary + optional fallback adapter:
  1. **Primary:** `OrcaCliUsageAdapter` (`orca account list --json`) for all 9 Orca-tracked providers (`codex`, `zcode`, `claude`, `opencode-go`, `kimi`, `minimax`, `grok`, `cursor`, `muse`).
  2. **Provider-Specific Official Fallbacks (Opt-in, when Orca cache goes `stale` or is unsupported):**
     - **Antigravity:** `AntigravityStandaloneAdapter` (primary, since Orca dropped Antigravity usage).
     - **Z.ai / GLM Coding Plan:** Optional `ZaiDirectApiAdapter` (`GET https://api.z.ai/api/monitor/usage/quota/limit`, API key stored via `secrets:own` in OS keyring).
     - **OpenCode Go:** Optional `OpenCodeGoDirectAdapter` (`GET https://opencode.ai/zen/go/v1/usage`, schema-only / unverified).
     - **Claude Code:** Optional `ClaudeStatusLineAdapter` (reads user-configured Claude Code `statusLine` `rate_limits` file; unverified).
     - **Codex:** Local Codex session logs provide only lower bounds (Issue `#21746`), so they may trigger a **stop** if `>= threshold`, but are **never** accepted as proof of `0%` for auto-resume.
  3. **Future Drop-In Replacement:** When Orca ships `orca account usage --json` or Host API `usage.read`, a new `OrcaHostUsageAdapter` replaces `OrcaCliUsageAdapter` without touching policy, ledger, or UI modules.

---

## 4. Antigravity Standalone Official Adapter

Usage Guard formally supports Antigravity usage monitoring **independently** without waiting for Orca built-in support and **without requiring `DevDog-Lab/ANTIGRAVITY_USAGE_PLUGIN` to be installed**.

### 4.1 Dual Official Ingestion Paths (Idle/Paused 0% Detection Solved)

| Path | Mechanism | Works While Paused / Idle? | Coexistence with `ANTIGRAVITY_USAGE_PLUGIN` |
| --- | --- | --- | --- |
| **Primary: Active Pull (`agy usage --json`)** | Executes official `agy usage --json` directly from the `trusted-worker` (`execFile`, zero shell). **Live-verified on macOS:** returns `command.data.groups[].buckets[]` (`gemini-5h`, `gemini-weekly`, `3p-5h`, `3p-weekly`) with `num_turns: 0` and `total_tokens: 0` (zero LLM quota consumption). | **Yes** — detects fresh `0%` resets even when all Antigravity agents are stopped or idle, without requiring Python PTY `/usage` scraping. | **Zero config touch:** does not touch `settings.json` or `~/.local/share/antigravity-usage/`. |
| **Secondary: Passive Push (Official Status Line)** | Usage Guard's standalone receiver (`bin/antigravity-statusline-receiver.mjs`) writing atomically (`0700`/`0600`) to `~/.local/share/usage-guard/antigravity/quota.json`, optionally chaining any existing `statusLine.command`. | Only when interactive `agy` emits updates | **Non-conflicting:** forwards `stdin` verbatim, preserves `stdout`/`stderr`/exit code, uses separate backup (`usage-guard-statusline-backup.json`) and env var (`USAGE_GUARD_AGY_REFRESH_DIR`). |

> **Epoch-Zero Reset Normalization:** When an Antigravity bucket is at `100%` remaining (`0%` used), `agy usage --json` reports `"reset_time": "1970-01-01T00:00:00Z"`. The adapter explicitly normalizes `reset_time <= 0` (`1970-01-01T00:00:00Z`) to `resetsAt: null`.

### 4.2 Normalization & Safety Semantics

- **Input source:** Official Antigravity CLI Status Line JSON (`https://antigravity.google/docs/cli/statusline/`).
- **Privacy redaction:** `email` and `transcript_path` are stripped immediately inside the receiver before disk write. If account distinction is needed, only a non-reversible local salted SHA-256 hash (`accountFingerprint`) is retained.
- **Bucket mapping:**
  - `gemini-5h` → window `session` (`windowMinutes: 300`, `quotaKey: "antigravity:gemini:5h"`)
  - `gemini-weekly` → window `weekly` (`windowMinutes: 10080`, `quotaKey: "antigravity:gemini:weekly"`)
  - `3p-5h` → window `session` (`windowMinutes: 300`, `quotaKey: "antigravity:3p:5h"`)
  - `3p-weekly` → window `weekly` (`windowMinutes: 10080`, `quotaKey: "antigravity:3p:weekly"`)
- **Percentage conversion:** `usedPercent = round((1 - remaining_fraction) * 1000) / 10` when `0 <= remaining_fraction <= 1`. Buckets with only `remaining_amount` (unknown unit) or `disabled: true` or invalid numbers are marked `unknown`/`disabled` and **never** converted to `0%`.
- **Freshness caveat:** Antigravity's Status Line payload omits a server fetch timestamp (`serverTimestampAvailable: false`). Usage Guard records `receivedAt` and applies the configured staleness rules conservatively.
- **Optional Active Refresh (macOS, Opt-In):** Uses an isolated temp directory via `USAGE_GUARD_AGY_REFRESH_DIR` (never colliding with `ANTIGRAVITY_USAGE_REFRESH_DIRECTORY`) and a file lock `~/.local/share/usage-guard/antigravity/.refresh.lock` to prevent concurrent PTY collisions. Disabled by default until explicitly enabled by the user.
- **Known Limitation:** `agy acp` non-interactive sessions may not emit Status Line snapshots; this is surfaced in the UI and README.

---

## 5. Agent & Session Identity Model

Usage Guard separates five orthogonal dimensions so rules never mis-target a session:

```ts
export interface SessionIdentity {
  /** Orca harness / CLI identifier (e.g., 'claude', 'codex', 'zcode', 'antigravity', 'opencode') */
  harness: string;
  /** Execution surface ('terminal' | 'chat' | 'unknown') */
  surface: 'terminal' | 'chat' | 'unknown';
  /** Billing / quota provider (e.g., 'anthropic', 'zai-glm', 'openai-codex', 'antigravity-gemini', 'unknown') */
  provider: string;
  /** Non-secret account identifier or one-way hash (never raw tokens/emails) */
  accountFingerprint: string | null;
  /** Model identifier if observed from launch command/flags, else null */
  model: string | null;
  /** Provenance confidence ('verified' | 'inferred' | 'unknown') */
  confidence: 'verified' | 'inferred' | 'unknown';
}
```

### Identification Rules
1. **Launch-time capture (`agent.launch.before`):** Inspects `agent`, `command`, and non-secret routing env vars (`ANTHROPIC_BASE_URL` hostname only, hashed `CLAUDE_CONFIG_DIR` / `CODEX_HOME`, `--model` CLI flag). Never persists API keys, tokens, or raw env maps.
   - `harness: "claude"` + `ANTHROPIC_BASE_URL` host `api.z.ai` → `provider: "zai-glm"` (`confidence: "verified"`).
   - `harness: "claude"` + default/Anthropic host → `provider: "anthropic"` (`confidence: "verified"`).
2. **Pre-existing / restored sessions:** If a session started before Usage Guard activated (or was restored from saved sessions without firing `agent.launch.before`), `provider` / `accountFingerprint` is set to `unknown` (`confidence: "unknown"`).
   - **Safety Rule:** Provider-specific usage rules and auto-resume **NEVER** execute on `confidence: "unknown"` sessions. Harness-level schedule rules only apply if the user explicitly opts into harness-wide schedule control.

---

## 6. Pure Policy, Schedule & Quota Latch Engines

All policy modules live under `src/core/` with **zero Node I/O, zero Orca runtime imports, and deterministic clock injection (`now: number`)**.

### 6.1 Schedule Engine (`src/core/schedule.ts`)
- Multi-weekday rules (`0=Sun..6=Sat`), `[start, end)` half-open intervals, overnight spans (`start > end`) anchored to the start weekday, specific date rules (`YYYY-MM-DD`), explicit `allDay: true` flag.
- Validation rejects `start === end` (ambiguous) and invalid IANA timezones. Default timezone: `Asia/Tokyo`.
- Uses Node's built-in `Intl.DateTimeFormat` for DST-safe wall-clock decomposition.
- Computes both `isBlockedNow` and `nextTransitionAt` (for status bar display and sleep-wake reconciliation).

### 6.2 Quota Latch Engine (`src/core/quota-latch.ts`)
- Keyed by shared `quotaKey` (e.g., `codex:<account>:session`, `codex:<account>:weekly`, `zai-glm:<account>:session`, `antigravity:default:gemini-5h`) so multiple sessions sharing one plan quota share a single latch state.
- **Latching rule:** When `freshness !== 'unknown'` and `usedPercent >= stopThresholdPercent`, latch transitions to `latched = true` recording `provider`, `accountFingerprint`, `latchedAt`, `latchedObservedAt` (`sourceUpdatedAt`), `latchedPercent`, and `expectedResetsAt` (old window reset timestamp).
- **Anti-flapping rule:** A mere drop (`80%` → `79%`), a same-window `0%` without window rollover, or the wall clock merely passing `expectedResetsAt` **keeps `latched = true`**.
- **Verified Window Rollover Release Rule (Updated 2026-12-02):** Exact `0%` is NOT required (shared plans often show `1%`–`4%` immediately after reset). `latched` clears ONLY when ALL hold:
  1. `freshness === 'fresh'` (non-stale, non-error, non-estimated) and `sourceUpdatedAt > latchedObservedAt` (`<= now`).
  2. Same `provider` & `accountFingerprint`, and adapter declares `resetDetectionCapability === 'reset_timestamp_advance'`.
  3. `reading.resetsAt > prev.expectedResetsAt && reading.resetsAt > now && sourceUpdatedAt >= prev.expectedResetsAt` (or unused-window `usedPercent === 0 && resetsAt === null && sourceUpdatedAt >= prev.expectedResetsAt`).
  4. `reading.usedPercent < rule.stopThresholdPercent` (if the new window already hit `>= threshold`, latch rolls forward onto the new window).
- **Never release on:** `stale`, `unknown`, `error`, `unavailable`, `null`, missing required bucket, or estimated-token-only readings (e.g., `muse`).

### 6.3 Policy Evaluator (`src/core/policy.ts`)
- **Stop reasons are OR-combined** into a deterministic `Set<StopReason>`:
  - `schedule:<ruleId>`
  - `quota:<quotaKey>`
  - `stale_safety:<provider>` (only when user enables `staleSafetyAction === 'fail_safe_stop'`)
  - `manual_pause:<targetId>`
- **Release requires AND (empty active stop-reason set)** after subtracting any active, non-expired, target-matching temporary override (`OverrideManager`).
- When a temporary override expires, full policy re-evaluation runs immediately.

---

## 7. Execution Control Architecture (3 Independent Adapters & 5 Target Classes)

Because the user conducts development primarily in **Orca's Native Chat UI**, execution control prioritizes **Orchestration-managed Native Chat & Terminal Workers** first, clearly distinguishes all five target classes, and separates **Task Re-Execution** (`worker-stop` / `worker-start --retry-of`) from **In-Place Session Interruption / Continuation**:

### 7.1 Five Target Classes & Three Independent Execution Adapters

| Target Class | Execution Adapter | Official Control Mechanism | Operation Semantics | Current Status |
| --- | --- | --- | --- | --- |
| **1. Orchestration Native Chat Worker** (`kind: "chat"` / `structworker_*` owned by Run) | `OrchestrationExecutionAdapter` | `orca orchestration worker-stop` + `worker-start --retry-of` | **Direct Stop + Task Re-Execution** (preserves worktree, model, effort; follows user's Chat/CLI setting automatically) | **Priority 1 — Live-verified stop & AI-free auto-resume** (`stopped` / `exited` → `ready` / `live`) |
| **2. Orchestration Terminal Worker** (`kind: "terminal"` owned by Run) | `OrchestrationExecutionAdapter` | `orca orchestration worker-stop` + `worker-start --retry-of` | **Direct Stop + Task Re-Execution** | **Priority 1 — Supported** |
| **3. Coordinator Native Chat** (司令塔) | `NativeChatExecutionAdapter` | Read-only visibility (`agents.list` / `orca agent list --json`) | In-place interrupt/continue **unavailable** in Orca `1.4.286` API (`useNativeChatInteractiveSend().cancel` is renderer-only; no private RPC or unapproved GUI click) | **Priority 2 — Read-only / Orca API Gap** |
| **4. Standalone Native Chat** (独立 Chat) | `NativeChatExecutionAdapter` | Read-only visibility (`agents.list` / `orca agent list --json`) | Same as above; warns about potential overlap with Orca's built-in *"Continue chats automatically when a usage limit resets"* | **Priority 2 — Read-only / Orca API Gap** |
| **5. Standalone Terminal Session** | `TerminalExecutionAdapter` | `orca terminal send --interrupt`, `agent.resume`, opt-in continuation | **In-Place Interrupt / Session Restore / Opt-in Continue** | **Priority 3 — Deferred live verification** (mock-verified) |

### 7.2 `OrchestrationExecutionAdapter` Safety Engineering (Inherited from `orca-usage-guard`)

1. **Strict Custody Filter (`canStopWorker`):** Only stops workers satisfying `owned === true && host === 'local' && liveness === 'live' && outcome === 'in_progress' && role === 'worker' && (tracked || activity in ['working', 'starting'])`. Never touches remote workers, coordinators, or unsupervised terminals.
2. **Launch Option Preservation:** Before stopping, reads `orca orchestration worker-show --full --json` to capture `startOptions.launch.effective.effort` alongside `task`, `worktree`, `agent`, and `model`.
3. **Receipt Confirmation:** Marks `stopConfirmed` ONLY when `worker-stop` returns `state === 'stopped'` AND `processAction === 'closed_agent_terminal'`.
4. **Idempotent Request Reconciliation (`orchestrationRequestId`):** Persists `stopRequestId` / `resumeRequestId` from `error.data.orchestrationRequestId` and replays with `--retry-request <id>` so ambiguous timeouts never double-stop or double-start.
5. **Uncertain Resume Fence:** If `worker-start` times out without an `orchestrationRequestId`, sets `resumeUncertain = true` and halts automatic retries until operator inspection.
6. **Two-Phase Resume Confirmation, Pre-Resume Task/Authority Verification, Coordinator Relaunch Guard & Duplicate Task Guard:**
   - Before invoking `worker-start --retry-of`, Usage Guard verifies: (a) no other `in_progress` worker runs the same `taskId`, (b) `orca orchestration task-list` confirms the Task is not `completed`/`cancelled`, (c) `orca orchestration run-show` confirms the Run is active and checks `coordinator_handle` — **never usurping an existing coordinator** (`authority_coordinator_present`) and **never creating/binding a monitoring terminal on a vacant Run without explicit user approval** (`authority_missing_vacant_run`), and (d) Orca connectivity failures hold safely (`orca_unreachable`).
   - **Preventing Coordinator Relaunch Loops:** While a stop condition is active, `agent.launch.before` denies new or retried launches sharing the stopped provider/quota across Tasks and Runs, while exempting Usage Guard's own authorized `worker-start --retry-of` via `ControlTransactionRegistry` and honoring explicit user `TemporaryOverride`. Coverage of `agent.launch.before` for Native Chat (`structworker_*`) orchestration launches is currently **Unverified** on Orca `1.4.286`; if unhooked, Usage Guard surfaces an audit warning and proposes an official `orchestration.worker.start.before` hook upstream.
   - **Verification Status:** AI-free autonomous auto-resume is **Mock-verified / Unverified live** until proven in an isolated live test without any Coordinator AI intervention. Sending resume requests to a Coordinator AI is explicitly prohibited as a substitute.

### 7.3 Legacy Skill Coexistence & Conflict Guard (`com.devdoglab.usage-guard.host`)

Usage Guard is completely independent of `~/.agents/skills/orca-usage-guard/` and **never modifies, stops, or deletes** the legacy skill's code, LaunchAgent plist, or state files.

- **Read-Only Conflict Detection:** On each tick (and before any live `OrchestrationExecutionAdapter` mutation), `LegacySkillConflictGuard` reads `~/Library/Application Support/devdoglab/usage-guard/_host/state.json` (read-only).
- **Automatic Safety Fence:** If the legacy LaunchAgent's `heartbeat` is recent (`< 150s` old), Usage Guard flags `legacySkillActive = true` and **automatically blocks live orchestration stop/start mutations** (falling back to read-only monitoring / dry-run) with a clear status bar warning so both controllers can never race on the same worker.
- **Safe Migration Procedure (User-Executed):**
  1. Verify Usage Guard in `dryRun: true` mode alongside the legacy LaunchAgent.
  2. When ready to cut over, the user waits until no `tracked` dispatches remain pending in the legacy skill, then unloads `com.devdoglab.usage-guard.host` via `launchctl bootout`.
  3. Once `LegacySkillConflictGuard` confirms the legacy heartbeat is inactive, the user disables `dryRun` in Usage Guard Settings.

### 7.4 Strict Separation of Interrupt, Restore, and Continue (Standalone Sessions)

| Operation | Mechanism | Success Criterion | Quota Impact | Default |
| --- | --- | --- | --- | --- |
| **1. Interrupt (中断)** | Terminal: `orca terminal send --terminal <id> --interrupt --json` (primary candidate) + `agent.tool.before` `{ deny }` (Claude Code defense-in-depth). Orchestration: `orca orchestration worker-stop --dispatch <id>`. Native Chat: **Unsupported**. | Command returns accepted AND observed `agents.list` / `agent.status.changed` transitions out of `working` within `interruptTimeoutMs`. If not confirmed → state becomes `error` (never `paused`). | Zero | Dry-run only until verified & enabled |
| **2. Session Restore (セッション復元)** | `agent.resume({ workspaceId, agent, sessionId })` (closed terminal session only). | `started === true` (or already running verified), workspace still exists, active account verified to match ledger's `accountFingerprint`. | Zero | Disabled (`autoResume: false`) |
| **3. Task Continue (作業継続)** | Fixed, non-AI continuation prompt sent via `orca terminal send --enter --wait-submit <sec>` (or `terminal.sendText` if verified). | User explicitly enabled `allowContinuationPrompt: true` (acknowledging token consumption), all stop reasons cleared, ledger proves Usage Guard interrupted the session, no manual user intervention occurred. Timeout returns receipt without resending. | Consumes normal LLM inference quota | Disabled (`allowContinuationPrompt: false`) |

### 7.2 Self-Hook Exemption (`ControlTransactionRegistry`)

Because Orca's `terminal.send`, `agent.prompt.before`, and `agent.launch.before` hooks intercept calls made by **plugins and the `orca` CLI** as well as other launchers, naive hook denial would block Usage Guard's own interrupt or resume commands.

```mermaid
sequenceDiagram
  participant EC as ExecutionController
  participant TX as ControlTransactionRegistry
  participant Orca as Orca Host / CLI
  participant HK as Usage Guard HookGuard

  EC->>TX: register({ op: "interrupt", terminalId, payloadMatcher, ttlMs: 5000 })
  TX-->>EC: txId
  EC->>Orca: orca terminal send --terminal T1 --interrupt
  Orca->>HK: hook "terminal.send" (terminalId=T1, ...)
  HK->>TX: matchAndConsume("terminal.send", event)
  TX-->>HK: MATCHED (self-origin interrupt)
  HK-->>Orca: next(event) [ALLOWED]
  Orca-->>EC: { accepted: true }
  EC->>TX: release(txId) [in finally]
```

**Invariants of `ControlTransactionRegistry`:**
- Strictly in-memory inside the `trusted-worker` process (zero I/O, `< 1 ms` lookup, well within Orca's 2-second hook timeout).
- **Single-use & short-TTL** (e.g., 5s for `interrupt`/`continue`, 15s for `agent.resume`), always cleaned up in `try ... finally`.
- **Target-bound:** Matches exact `terminalId` (or `workspaceId + agent` for `agent.launch.before`) and payload signature (`interrupt` control bytes or exact SHA-256 of the approved continuation prompt) so unrelated external sends to the same terminal during the window are still blocked!

### 7.3 Session Control State Machine

```mermaid
stateDiagram-v2
  [*] --> idle
  idle --> running: agent state = working
  running --> stopping: stop reasons non-empty (not dry-run)
  stopping --> paused: interrupt confirmed & state != working
  stopping --> error: timeout or command failed
  paused --> resuming: all stop reasons cleared & autoResume allowed & verified
  paused --> running: user manually resumed (clears plugin ownership)
  paused --> idle: workspace/session closed
  resuming --> running: restore/continue confirmed
  resuming --> error: account mismatch / workspace missing / send failed
  error --> running: user intervenes or recovery succeeds
  error --> idle: session closed
```

### 7.4 Sleep-Wake, Clock-Jump & Restart Reconciliation
- Worker tick (every 15s for schedule/reconcile, configurable `readIntervalMs` for usage) compares `Date.now() - lastWallClock` against `performance.now() - lastMonotonic`. A drift `> 5s` flags a sleep/wake or clock jump and forces an immediate full reconciliation.
- On startup (after Orca restart), `Reconciler` loads `SessionLedger` from `storage:own` and cross-checks every `paused` entry against live `workspace.list` + `agents.list`:
  - Deleted workspace or vanished session → archive entry as `stale_closed` (never auto-resume).
  - Session already `working` → mark `user_resumed` (plugin relinquishes ownership).
  - Unknown account provenance → block auto-resume and surface reason.

---

## 8. Extensibility Across All Orca Agents (Dual-Axis Support Matrix)

The four core contracts (`UsageProviderAdapter`, `SessionIdentityResolver`, `ExecutionDriver`, `PolicyEngine`) are completely decoupled from any specific vendor. Adding a new Orca agent requires only registering a descriptor and (optionally) a `UsageProviderAdapter`:

| Agent / Provider | Usage Acquisition Support | Usage Verification Tier | Schedule Control | Preventive Hooks | Active Interrupt (Terminal) | Session Restore (`agent.resume`) | Control Verification Tier |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **Codex (OpenAI)** | `OrcaCliUsageAdapter` (`rateLimits.codex`: 5h, weekly) | Live-verified (macOS) | Yes | Yes | Candidate (`--interrupt`) | Yes (`codex`) | Priority PoC pending |
| **Claude Code + Z.ai GLM** | `OrcaCliUsageAdapter` (`rateLimits.zcode`: 5h, monthly) + optional `ZaiDirectApiAdapter` | Live-verified (`zcode`); Direct API unverified | Yes | Yes (+ `agent.tool.before`) | Candidate (`--interrupt`) | Conditional (verified provenance) | Priority PoC pending |
| **ZCode (Z.ai GLM)** | `OrcaCliUsageAdapter` (`rateLimits.zcode`: 5h, monthly) | Live-verified (macOS) | Yes | Yes | Candidate (`--interrupt`) | Yes (`zcode`) | Priority PoC pending |
| **Antigravity (`agy`)** | `AntigravityStandaloneAdapter` (Official Status Line + opt-in refresh) | Mock-verified (live pending) | Yes | Yes | Candidate (`--interrupt`) | Yes (`antigravity`) | Priority PoC pending |
| **Claude Code (Anthropic)** | `OrcaCliUsageAdapter` (`rateLimits.claude`: 5h, weekly) + optional `statusLine` | Schema-verified / Live unverified | Yes | Yes (+ `agent.tool.before`) | Candidate (`--interrupt`) | Yes (`claude`) | Pending |
| **OpenCode Go** | `OrcaCliUsageAdapter` (`rateLimits.opencodeGo`) + optional API | Schema-verified / Live unverified | Yes | Yes | Candidate | Yes (`opencode`) | Pending |
| **Kimi / MiniMax / Grok / Cursor** | `OrcaCliUsageAdapter` (`rateLimits.<id>`) | Schema-verified / Live unverified | Yes | Yes | Candidate | Where in `agent.resume` enum | Pending |
| **Muse Code** | `OrcaCliUsageAdapter` (`rateLimits.muse`, token estimate only — no auto-resume) | Schema-verified / Live unverified | Yes | Yes | Candidate | Yes (`muse`) | Pending |
| **Other Orca Agents** (`pi`, `droid`, `devin`, `copilot`, `qwen-code`, `qoder`, `kiro`, `hermes`, etc.) | Unsupported (pluggable) | Unsupported | **Yes (Independent)** | Yes (Terminal) | Candidate | Where in `agent.resume` enum | Pending |
| **Native Orca Chat (`kind: "chat"`)** | Same as provider | Same as provider | Read-only visibility | Unverified | **Unsupported (Orca API Gap)** | **Unsupported** | Blocked on Orca API |

---

## 9. Storage, Security, Privacy, Manifest & i18n

### 9.1 Manifest & Minimum Capabilities (`orca-plugin.json`)
- `manifestVersion: 2`, `execution: "trusted-worker"`, `engines.orca: ">=1.4.260"`.
- Core capabilities: `workspace:read`, `agent:read`, `storage:own`, `settings:own`, `notifications:show`.
- Control capabilities (explicitly documented in README & consent prompt): `terminal:send`, `agent:launch`.
- Optional capabilities: `history:read`, `secrets:own` (`os-keyring` only; refused if `secrets.protection` returns `unavailable`).

### 9.2 Storage & Audit Log Redaction (`storage:own`)
- Versioned schema (`schemaVersion: 1`) with keys: `config.rules`, `state.latches`, `state.ledger`, `state.overrides`, `state.identities`, `audit.entries`.
- **Audit Log Policy:** Records `{ timestamp, eventKind, targetRef (non-secret workspace/terminal/harness/provider), reasonCodes[], action, outcome, dryRun }`. **Never** records prompt bodies, raw environment variables, API keys, OAuth tokens, or email addresses. Configurable retention (default 14 days / max 500 entries) + one-click clear.

### 9.3 Internationalization (EN Default / JA Full Parity)
- All user-visible strings (status bar, tooltips, panel UI, notifications, denial reasons, audit labels) are keyed in `src/i18n/en.ts` and `src/i18n/ja.ts` with compile-time key parity.
- Automatically follows `orca.locale` with optional manual override in `settings:own` (`auto | en | ja`).
- Status bar tooltips are capped at `<= 250` characters (known Orca `1.4.284+` tooltip length constraint).

---

## 10. Directory Structure (Target Layout)

```text
usage-guard/
├── docs/
│   ├── FEASIBILITY.md              # Phase 0 feasibility findings
│   ├── ARCHITECTURE.md             # This document
│   ├── IMPLEMENTATION_PLAN.md      # Phased plan & agent handoff guide
│   ├── DEV_STATUS.md               # Living status, decisions, open items, next tasks
│   └── EXECUTION_VERIFICATION.md   # Isolated execution-control test plan & results
├── src/
│   ├── core/                       # Pure deterministic logic (Zero I/O, 100% unit-tested)
│   │   ├── types.ts                # Domain types (SessionIdentity, UsageSnapshot, Policy, Ledger)
│   │   ├── freshness.ts            # Read interval vs sourceUpdatedAt freshness evaluator
│   │   ├── schedule.ts             # Multi-weekday, overnight, IANA TZ schedule engine
│   │   ├── quota-latch.ts          # Quota-key latching & fresh-reset release engine
│   │   ├── overrides.ts            # Time-boxed temporary override manager
│   │   ├── policy.ts               # Combined OR-stop / AND-release policy evaluator
│   │   ├── identity.ts             # Non-secret session identity resolver
│   │   └── transactions.ts         # In-memory ControlTransactionRegistry (self-hook exemption)
│   ├── adapters/
│   │   ├── usage/
│   │   │   ├── types.ts            # UsageProviderAdapter contract & registry
│   │   │   ├── orca-cli.ts         # OrcaCliUsageAdapter (orca account list --json parser + runner)
│   │   │   └── antigravity.ts      # AntigravityStandaloneAdapter (official Status Line parser + reader)
│   │   └── execution/
│   │       ├── types.ts            # ExecutionDriver & HostBridge interfaces (mockable)
│   │       ├── hook-guard.ts       # Synchronous HookGuard with self-hook exemption
│   │       └── controller.ts       # Interrupt / Restore / Opt-in Continue state machine + Reconciler
│   ├── i18n/
│   │   ├── en.ts
│   │   └── ja.ts
│   └── worker.ts                   # Orca trusted-worker entrypoint (Phase 2+)
├── bin/
│   └── antigravity-statusline-receiver.mjs  # Standalone official Status Line receiver (chaining)
├── test/                           # Node native test suite (pure unit + mock host integration)
├── orca-plugin.json                # Orca Manifest v2
├── package.json
├── tsconfig.json
├── README.md                       # English (primary)
└── README.ja.md                    # Japanese (full parity)
```
