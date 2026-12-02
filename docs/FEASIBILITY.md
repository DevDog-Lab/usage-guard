# Usage Guard — Phase 0 Feasibility Report

- **Verification Date:** 2026-12-02
- **Target Project:** Usage Guard (`DevDog-Lab/usage-guard`)
- **Installed Orca Version Verified:** `1.4.286` (build `1.4.286-400428cb4d842ea3ff70677a219d1742cfb009c1-arm64`, macOS arm64, `daemonProtocolVersion: 66`)
- **Upstream Official Docs Verified:** `stablyai/orca@main` commit `c7e5be695bf7` (2026-12-02)
- **Plugin Host API Version Verified:** `1.10` (`"pluginApi": 1`, Manifest Format `2`)
- **Overall Phase 0 Decision:** **Conditional GO (Phased Release — Native Chat Orchestration Priority)** — Core schedule control, preventive hook guards, Orca-backed usage monitoring, **Antigravity standalone `agy usage --json` monitoring (zero-token, live-verified)**, and **direct stop & task re-execution of Orchestration-managed Native Chat Workers (`kind: "chat"` / `structworker_*`) via official `orca orchestration worker-stop` / `worker-start --retry-of` (live-verified via read-only inspection of TOKUZO `ctx_6122780f1339`)** are feasible and verified. Remaining Orca API gaps affect **standalone / coordinator Native Chat** direct interruption (`useNativeChatInteractiveSend().cancel` is renderer-only; no CLI/Host API), pre-existing session identity, saved-session restore hooks, and zero-token in-place turn continuation. These gaps are documented explicitly and never worked around via private RPCs or unapproved GUI automation.

---

## 1. Official References & Local Verification Sources

| Source | Version / Commit | URL / Path |
| --- | --- | --- |
| Orca Plugin Authoring Skill | `main` (`c7e5be695bf7`) & bundled `1.4.286` | `https://github.com/stablyai/orca/blob/main/skill-guides/orca-plugin-authoring.md` |
| Plugin Host API Reference | Host API `1.10` | `https://github.com/stablyai/orca/blob/main/docs/reference/plugin-host-api.md` |
| Plugin Manifest Reference | Manifest v2 | `https://github.com/stablyai/orca/blob/main/docs/reference/plugin-manifest.md` |
| Plugin Authoring Guide | `main` (`c7e5be695bf7`) | `https://github.com/stablyai/orca/blob/main/docs/reference/plugin-authoring.md` |
| Declarative UI (`components`) | `main` (`c7e5be695bf7`) | `https://github.com/stablyai/orca/blob/main/docs/reference/plugin-declarative-ui.md` |
| Official Worker+Panel Example | `hello-worker-panel` | `https://github.com/stablyai/orca/tree/main/examples/plugins/hello-worker-panel` |
| Orca Usage Tracking Docs | Live docs | `https://orca.dev/docs/agents/usage-tracking` |
| Orca Rate-Limits Source | `main` (`c7e5be695bf7`) | `https://github.com/stablyai/orca/tree/main/src/main/rate-limits` |
| Orca Issue #21746 (CLI/RPC usage JSON) | Open | `https://github.com/stablyai/orca/issues/21746` |
| Orca Issue #33138 (`orca account usage`) | Open | `https://github.com/stablyai/orca/issues/33138` |
| Orca Issue #25727 (Web client rate-limits RPC) | Closed | `https://github.com/stablyai/orca/issues/25727` |
| Orca Issue #23580 (Usage provider contract) | Open | `https://github.com/stablyai/orca/issues/23580` |
| Antigravity Reference (non-dependency) | `main` | `https://github.com/DevDog-Lab/ANTIGRAVITY_USAGE_PLUGIN` |
| Installed Orca Typings | `1.4.286` | `/Applications/Orca.app/Contents/Resources/plugins/types/orca-host.d.ts`, `orca-worker.d.ts` |
| Installed Orca CLI | `1.4.286` | `/Applications/Orca.app/Contents/Resources/bin/orca` |

### Installed Orca vs `stablyai/orca@main` Drift Check
- **Result:** **Zero API drift.** All 41 `HostMethods`, 5 `PluginEvents`, 8 `PluginHooks`, and 15 `PluginCapability` kinds in `/Applications/Orca.app/Contents/Resources/plugins/types/orca-host.d.ts` match `docs/reference/plugin-host-api.md` (`Host API 1.10`).
- **Minimum `engines.orca`:**
  - `>=1.4.260` is required for Host API `1.10` (`agents.list({ workspaceId })` for multi-workspace enumeration).
  - `>=1.4.274` if using a custom inline SVG path icon in `orca-plugin.json`.
  - Leaving out deprecated `publisher` is supported (`>=1.4.246`).
  - Existing repository `LICENSE` is MIT (`Copyright (c) 2026 Takaping`).

---

## 2. Capability & API Verification Summary

### 2.1 Execution Profile & Required Capabilities
Usage Guard requires `"execution": "trusted-worker"` because background scheduling, hooks, `statusBar.update`, and multi-workspace/agent monitoring are worker-only.

| Capability | Purpose in Usage Guard | Required From |
| --- | --- | --- |
| `workspace:read` | Enumerate all workspaces (`workspace.list`), read focused context (`workspace.readContext`), subscribe to `workspace.created` / `workspace.removed` / `workspace.changed` | v0.1.0 |
| `agent:read` | Enumerate agents per workspace (`agents.list({ workspaceId })`), subscribe to `agent.status.changed` | v0.1.0 |
| `storage:own` | Persist rules, latched quota states, interrupted session ledger, audit logs | v0.1.0 |
| `settings:own` | Expose global toggles (dry-run, locale override, polling interval) in Orca Settings | v0.1.0 |
| `notifications:show` | Notify user on pause/resume/error transitions | v0.1.0 |
| `terminal:send` | Send interrupt / opt-in continuation input to terminal agents (`terminal.sendText`) | v0.1.0+ (guarded, opt-in) |
| `agent:launch` | Restore closed sessions via `agent.resume` when auto-resume is enabled | v0.1.0+ (opt-in) |
| `history:read` | Cross-check session metadata via `agent.listSessions` (optional) | v0.2.0+ |
| `secrets:own` | Optional direct provider API keys (e.g., Z.ai GLM Coding Plan) stored in OS keyring (`os-keyring`) | v0.2.0+ (optional) |

> **Hooks (`contributes.hooks`)** require `trusted-worker` and `main` (no extra capability). `onError: "deny"` is supported for fail-closed guards; handlers have a strict **2-second** timeout and must decide synchronously from in-memory state without awaited host calls ahead of `{ deny }`.

---

## 3. Detailed Technical Verification (Items 3–7)

### 3.1 Usage Retrieval Methods (Item 3)

#### Finding A: Plugin Host API 1.10 has NO Usage/Quota Method
- Inspected all 41 methods in `orca-host.d.ts`. None return provider quota percentages, windows, or reset times.
- `agent.listSessions` (`history:read`) returns only per-session `messageCount` and `totalTokens`, which cannot determine 5-hour / weekly / monthly plan limits.

#### Finding B: Official `orca account list --json` & Orca Internal Rate-Limit Architecture (Verified on `1.4.286` & `src/main/rate-limits`)
- **Live Verification (`orca account list --json` on Orca `1.4.286`):**
  - Execution latency: **~155–192 ms** across two consecutive calls spaced 2 seconds apart.
  - **Caching & Zero Side Effects:** All 9 provider `updatedAt` timestamps remained identical across consecutive calls (`updatedAt_changed = false`). This confirms Issue #33138 (*"`orca account list` explicitly skips the usage refresh; it reads the host's last snapshot"*): polling `orca account list --json` triggers **no external provider API requests** and incurs **no rate-limit or LLM cost**.
  - **Critical Staleness Finding (`src/main/rate-limits/service/service-polling.ts`):**
    - Orca's `RateLimitServicePolling.shouldBackgroundPoll()` returns `false` when `this.usageViewers === 0` AND the desktop window is unfocused, minimized, or hidden (*"UI-only polling pauses while inactive to save CLI/API budget; activation refreshes it"*).
    - `STALE_THRESHOLD_MS` in Orca is **30 minutes** (`30 * 60 * 1000`), and `LONG_STALE_THRESHOLD_MS` is **24 hours**.
    - **Implication for Usage Guard:** During unattended or background runs when Orca is not focused, `orca account list --json` may return a snapshot whose `updatedAt` stops advancing. Usage Guard MUST check `updatedAt` freshness against a configurable staleness window and NEVER treat a stale snapshot as fresh `0%` for auto-resume.
  - **Internal RPCs (`accounts.list`, `accounts.subscribe`) vs Official Public Support:**
    - `accounts.list` and `accounts.subscribe` are **Orca internal daemon/runtime RPCs** used by the desktop renderer, web client (Issue #25727), mobile companion, and the `orca` CLI.
    - They are **NOT** exposed in Plugin Host API `1.10` (`orca.host.call` rejects them with `unknown_method`). Usage Guard MUST NOT connect directly to Orca's internal daemon socket or call private RPCs.
    - `orca account list --json` is an **official CLI command** (and `plugin-authoring.md` documents that `trusted-worker` inherits `ORCA_USER_DATA_PATH` so the `orca` CLI reaches the running app), but `result.rateLimits` is **not** covered by the frozen Host API 1.x contract. Usage Guard will isolate it behind `OrcaCliUsageAdapter` with strict runtime schema validation, ready to swap to official `orca account usage --json` (Issues #21746 / #33138) or Host API `usage.read` once shipped.
- **Exact `ProviderRateLimits` / `RateLimitWindow` Schema (`src/shared/agent-usage/rate-limits/rate-limit-types.ts`):**
  - `RateLimitWindow`: `{ usedPercent: number (0–100), windowMinutes: number (e.g. 300=5h, 10080=7d), resetsAt: number | null, resetDescription: string | null }`.
  - `ProviderRateLimitStatus`: `'idle' | 'fetching' | 'ok' | 'error' | 'unavailable'`.
  - `UsageRateLimitFailureKind`: `'missing-credentials' | 'stale-token' | 'refreshable-credentials-without-token' | 'delegated-refresh-required' | 'deferred-by-live-session' | 'keychain-unavailable' | 'missing-scope' | 'no-subscription' | 'network' | 'server' | 'parse' | 'rate-limited' | 'cli-unavailable' | 'usage-unavailable' | 'unknown'`.
  - `UsageReadingAccount`: `{ accountId: string | null, runtime: 'host' | 'wsl', wslDistro: string | null }` (carried in `usageMetadata.readingAccount` / `attemptedAccount` / `authFailureAccount` for Claude/Codex account attribution).
  - Multi-account arrays: `inactiveClaudeAccounts`, `inactiveCodexAccounts` in `result.rateLimits`.

#### Finding C: Expanded Provider Coverage (All Orca-Tracked Providers + Other Agents)
Usage Guard uses a provider-agnostic `UsageProviderAdapter` interface decoupled from execution control, prioritizing Orca's built-in `rateLimits` (10 providers in `src/main/rate-limits/providers/`) and adding standalone adapters only where Orca cannot supply usage.

| Provider / Agent | In Orca `src/main/rate-limits` | Primary Usage Source | Fallback / Reference Source | Verification Status (2026-12-02) |
| --- | --- | --- | --- | --- |
| **Codex (OpenAI)** | Yes (`codex`) | `orca account list --json` (`rateLimits.codex`: `session`, `weekly`, `planType`, `rateLimitResetCredits`) | Local Codex session `rate_limits` (lower bound only; Issue #21746) | **Live-verified** on this Mac (`session` + `weekly` `ok`) |
| **ZCode / GLM Coding Plan (Z.ai / Zhipu)** | Yes (`zcode`) | `orca account list --json` (`rateLimits.zcode`: `session`, `monthly`, `planType`) | Optional direct `GET https://api.z.ai/api/monitor/usage/quota/limit` (`secrets:own`) | **Live-verified** on this Mac (`session` + `monthly` `ok`); direct API **Unverified** |
| **Claude Code (Anthropic)** | Yes (`claude`) | `orca account list --json` (`rateLimits.claude`: `session`, `weekly`, `readingAccount`) | Claude Code `statusLine` `rate_limits` (requires user shell setup) | **Schema-verified** via Orca source & CLI (`status: unavailable` locally); **Live-account Unverified** |
| **OpenCode Go** | Yes (`opencode-go`) | `orca account list --json` (`rateLimits.opencodeGo`: `session`, `weekly`, `monthly`) | `GET https://opencode.ai/zen/go/v1/usage` (Issue #21746) | **Schema-verified** via Orca source & CLI; **Live-account Unverified** |
| **Kimi Code** | Yes (`kimi`) | `orca account list --json` (`rateLimits.kimi`) | Orca source / mock tests | **Schema-verified**; **Live-account Unverified** |
| **MiniMax** | Yes (`minimax`) | `orca account list --json` (`rateLimits.minimax`) | Orca source / mock tests | **Schema-verified**; **Live-account Unverified** |
| **Grok** | Yes (`grok`) | `orca account list --json` (`rateLimits.grok`) | Orca source / mock tests | **Schema-verified**; **Live-account Unverified** |
| **Cursor** | Yes (`cursor`) | `orca account list --json` (`rateLimits.cursor`, monthly plan) | Orca source / mock tests | **Schema-verified**; **Live-account Unverified** |
| **Muse Code** | Yes (`muse`) | `orca account list --json` (`rateLimits.muse`, local token accounting — no price estimate; do NOT auto-resume from estimated tokens alone) | Orca source / mock tests | **Schema-verified**; **Live-account Unverified** |
| **Antigravity / Gemini** | Directory exists (`antigravity`), but **disabled in Orca** (`orca.dev/docs/agents/usage-tracking`: *"Orca no longer reads Antigravity usage or displays its quota"*) | Standalone adapter via official `agy usage --json` (`num_turns: 0`, `total_tokens: 0`, works while paused/idle) | Official `agy` Status Line receiver (`bin/antigravity-statusline-receiver.mjs`, zero dependency on `ANTIGRAVITY_USAGE_PLUGIN`) | **Live-verified** on this Mac (`agy usage --json` returned `gemini-5h`, `gemini-weekly`, `3p-5h`, `3p-weekly` with `total_tokens: 0`) |
| **Other Orca Agents** (`pi`, `droid`, `devin`, `copilot`, `qwen-code`, `qoder`, `kiro`, `hermes`, etc.) | No | None (Usage `unsupported`) | **Schedule control still available** (for terminal sessions); pluggable `UsageProviderAdapter` ready when official CLI/API or Orca support arrives | **Schedule-only / Usage Unsupported** |

> **Network Constraint:** Sandboxed UI panels have `connect-src 'none'`. All CLI invocations and optional direct HTTP polling must execute exclusively inside the `trusted-worker` Node process.

---

### 3.2 Agent, Provider, Account, and Model Identification (Item 4)

| Source | Available Fields | Missing Fields | Coverage Gaps |
| --- | --- | --- | --- |
| `agents.list({ workspaceId })` (Host API 1.10) | `terminalId`, `title`, `agent` (harness ID), `state`, `stateStartedAt`, `sessionId`, `task` | `provider`, `accountId`, `model`, `kind` (`chat` vs `terminal` inferred only by `terminalId === null`) | Cannot distinguish Claude Code + Z.ai GLM vs Claude Code + Anthropic |
| `agent.status.changed` (Event) | `workspaceId`, `workspaceListId`, `paneKey`, `terminalId`, `title`, `state`, `receivedAt`, `mainAgent`, `sessionId` | `agent`, `provider`, `accountId`, `model` | Must correlate with `agents.list` |
| `agent.launch.before` (Hook) | `agent`, `workspaceId`, `workspaceKind`, `terminalId`, `command`, `env` | Explicit `accountId` (must be inferred from non-secret routing vars like `ANTHROPIC_BASE_URL` host, `CLAUDE_CONFIG_DIR` hash, `CODEX_HOME` hash, or `--model` flag in `command`) | **Not fired** for: (1) sessions already running before plugin start, (2) restored saved sessions, (3) **`mode: "structured"` Native Chat orchestration `worker-start` launches (confirmed live on Orca `1.4.286` — requires upstream `orchestration.worker.start.before` hook for pre-launch denial; post-launch stop via reconcile tick works live)** |
| `orca agent list --json` (CLI) | `orcaSessionId`, `kind` (`chat` \| `terminal`), `agent`, `state`, `worktreeId`, `workspace`, `repo`, `hostId`, `paneKey`, `title`, `updatedAt` | `provider`, `accountId`, `model` | Lists both `chat` and `terminal` agents across workspaces |
| `orca account list --json` (CLI) | `activeAccountId`, `activeAccountIdsByRuntime` per harness (`claude`, `codex`, `opencode`, `devin`, `antigravity`) | Per-session binding | Reflects *current* default account, not necessarily an older running session's account if switched |

#### Identification Policy (Mandatory Safety Rule)
1. **Newly launched terminal sessions** observed via `agent.launch.before` are tagged with a non-secret identity tuple `{ harness, providerHost, accountFingerprint, model }` persisted in `storage:own` (never storing API keys, tokens, or raw env values).
   - Example: `agent === "claude"` with `ANTHROPIC_BASE_URL` host `api.z.ai` → `provider: "zai-glm"`; default/Anthropic host → `provider: "anthropic"`.
2. **Pre-existing or restored sessions** whose provider/account cannot be proven MUST be classified as `identity: "unknown"`. Per requirements: **do not guess** provider-specific rules and **do not auto-resume** sessions with unknown account provenance.

---

### 3.3 Safe Interruption of Running Agents (Item 5)

#### Critical Finding: Two Distinct Agent Surfaces in Orca 1.4.286
Live `orca agent list --json` on this machine confirmed agents run on two surfaces:
- **`kind: "terminal"`** (TUI agent CLI inside an Orca terminal PTY)
- **`kind: "chat"`** (Orca native Chat UI — no terminal PTY; `terminalId: null`)

#### Interruption Mechanisms Evaluated

| Mechanism | Type | Target Scope | Verified Behavior & Limitations | Verdict |
| --- | --- | --- | --- | --- |
| `agent.launch.before` | Host Hook | New launches (new tab, workspace create, CLI, automation, orchestration) | Can return `{ deny: reason }`. **Gap:** Saved session restores are NOT hooked. | **Supported (Preventive)** |
| `agent.prompt.before` | Host Hook | Programmatic prompts (launch prompt, orchestration dispatch, issue/task prompt, `orca terminal send`) | Can return `{ deny: reason }`. **Gap:** Direct human prompt submission is NEVER hooked. | **Supported (Preventive)** |
| `terminal.send` | Host Hook | Programmatic terminal input | Can return `{ deny: reason }`. **Gap:** Direct human typing is NEVER hooked. | **Supported (Preventive)** |
| `agent.tool.before` | Host Hook | Tool calls in local Orca terminals | **Claude Code ONLY** waits for `{ deny }` and blocks the tool call; other agents ignore return values; SSH/WSL not hooked. Does not cancel the LLM turn by itself. | **Partial (Defense-in-depth, Claude Code only)** |
| `orca terminal send --terminal <handle> --interrupt --json` | Official Orca CLI | Any live `terminal` agent across workspaces | Officially documented `--interrupt` flag (*"Send as an interrupt-style input when supported"*), plus verbatim control bytes without `--enter` (`\x1b` Escape, `\x03` Ctrl+C). **Requires isolated live test per CLI (`claude`, `codex`, `zcode`) before enabling.** | **Primary Candidate (Terminal agents only; live test pending)** |
| `terminal.sendText` | Host API `1.0` | Live terminal by `terminalId` | Docs describe it as typing text; whether control bytes (`\x1b`/`\x03`) pass through safely and whether unfocused workspaces are permitted is **unverified** in Phase 0. | **Unverified (Do not assume; test in isolated terminal)** |
| `orca orchestration worker-stop --dispatch <id>` | Official Orca CLI | Supervised orchestration workers (**both Native Chat `structworker_*` and Terminal workers**) | Officially fences dispatch and stops worker + helpers without deleting worktree. **Live-verified (read-only)** on TOKUZO Native Chat worker `ctx_6122780f1339`: `worker.state = "stopped"`, `projection.outcome = "stopped"`, `projection.liveness.verdict = "exited"`, `terminalResource.ownershipState = "released"`, and `tokuzo/state.json` recorded `stop_confirmed` (which requires `receipt.processAction === "closed_agent_terminal"`). Re-execution uses `orca orchestration worker-start --retry-of` preserving worktree, model, and reasoning effort. | **Primary Supported (Orchestration Native Chat & Terminal Workers — Live-verified)** |
| `terminal.close` | Host API `1.7` | Focused workspace or plugin-opened terminals only | Refuses other workspaces with `action_failed` and destroys the terminal pane. Violates non-destructive preference. | **Not Recommended (Avoid)** |
| Coordinator & Standalone Native Chat (`kind: "chat"`) interruption | — | Non-orchestration Native Chat sessions & Coordinator Chat | **No Host API and no `orca` CLI command exists** (`orca chat` only provides `chat rename`). Orca's desktop Stop button (`useNativeChatInteractiveSend().cancel`) and auto-continue-on-limit-reset feature are internal to the renderer/runtime. Private RPCs and GUI automation (`orca computer click`) are **NOT** adopted without explicit user approval. | **Unsupported (API Gap — Read-Only Visibility)** |

> **Important:** Per requirements, Usage Guard must never report an agent as `paused` unless the interruption action succeeded and the observed agent state transitioned out of `working`.

---

### 3.4 Resuming Interrupted Work in the Same Session (Item 6)

We strictly separate **Session Restoration** from **Task Continuation**:

| Operation | Mechanism | Verified Behavior & Limitations |
| --- | --- | --- |
| **Session Restoration** (closed terminal session) | `agent.resume({ workspaceId, agent, sessionId })` (Host API `1.8`/`1.9`, `agent:launch`) | Opens a new background terminal running the agent's resume command for `sessionId`. Returns `{ terminalId, started }`; `started: false` if an Orca terminal already runs it (prevents duplicates). **Limitations:** (1) No `accountId` parameter — uses *"the agent account Orca would pick"*, so plugin must verify active account matches recorded account before calling; (2) No `prompt` parameter; (3) Terminal sessions only. |
| **In-Place Continuation** (interrupted terminal still open) | `terminal.sendText` / `orca terminal send --enter` | If a terminal was interrupted via `--interrupt` / Esc without closing, `agent.resume` returns `started: false`. Continuing the interrupted turn requires submitting a continuation prompt, which **consumes normal LLM inference quota**. |
| **Zero-Token Native Continue** | None | **Does not exist** in Host API `1.10` or `orca` CLI. |

#### Safe Auto-Resume Contract
- **Disabled by default** (`autoResume: false`).
- When explicitly enabled by the user (with clear notice that continuation prompts consume inference quota), auto-resume executes ONLY if ALL conditions hold:
  1. Usage Guard itself interrupted the session (recorded in `storage:own` ledger with timestamp and reason).
  2. All stop reasons (schedule + all applicable quota windows) have cleared (`0%` fresh reset or verified reset timestamp advancement).
  3. Workspace still exists (`workspace.list`) and session was not manually resumed, cancelled, or closed by the user.
  4. Verified account matches the recorded session account (`accountId` / `providerHost`).
  5. Idempotent lock prevents duplicate resume across concurrent ticks, sleep wake, or Orca restart.

---

### 3.5 Day-of-Week & Time-Window Schedule Control (Item 7)

- **Worker Lifetime (Verified):** A `trusted-worker` plugin declaring `contributes.statusBarItems` or `contributes.hooks` is started automatically when enabled and **kept running while enabled** (`plugin-host-api.md` `statusBar.update` & `hooks`).
- **Scheduler Implementation:**
  - Pure TypeScript module with zero external dependencies using Node's built-in `Intl.DateTimeFormat` for full IANA timezone support (default `Asia/Tokyo`).
  - Supports: multi-weekday selection, `[start, end)` half-open intervals, overnight spans bound to start weekday, specific dates, explicit all-day flag, validation rejecting `start === end`.
  - **Sleep / Clock-Jump / Restart Resilience:**
    - Timer tick (e.g., 15–30s) compares monotonic elapsed vs wall-clock delta to detect OS sleep/wake or clock shifts and immediately triggers full policy re-evaluation.
    - On worker startup (including Orca restart), loads persisted ledger from `storage:own` and reconciles against live `workspace.list` + `agents.list` before taking any action.
- **UI & i18n:**
  - `contributes.statusBarItems` + `statusBar.update` displays live status, active stop reasons, next transition, and usage summary.
  - `contributes.panels` (`ui: "components"`, TSX) provides rule editing, dry-run toggle, manual pause/resume, temporary override, support matrix, and audit log viewer.
  - `orca.locale` enables full English (default) and Japanese localization matching Orca's UI language.

---

## 4. Capability Support Matrix (Orca 1.4.286)

| Target / Capability | Schedule Eval & Status Bar | Preventive Block (New Launch / Programmatic Prompt) | Active Interruption (Mid-Turn) | Session Restore (`agent.resume`) | Auto-Continue (Opt-in Prompt) | Usage Monitoring |
| --- | --- | --- | --- | --- | --- | --- |
| **Claude Code (Anthropic) — Terminal** | Yes | Yes (Hooks; human typing & saved restore excluded) | Candidate (`orca terminal send --interrupt` + `agent.tool.before` deny; **live test pending**) | Yes (if closed & account verified) | Opt-in (consumes quota; **live test pending**) | Schema verified via `orca account list --json` (live reading unverified locally) |
| **Claude Code (Z.ai GLM) — Terminal** | Yes | Yes (Hooks; provider distinguished via `agent.launch.before` `ANTHROPIC_BASE_URL`) | Candidate (`orca terminal send --interrupt`; **live test pending**) | Yes (only if launch provenance & active env verified) | Opt-in (consumes quota; **live test pending**) | **Yes** (`rateLimits.zcode` verified live; optional Z.ai API adapter candidate) |
| **ZCode (GLM) — Terminal** | Yes | Yes (Hooks) | Candidate (`orca terminal send --interrupt`; **live test pending**) | Yes (`zcode` in `agent.resume` enum) | Opt-in (**live test pending**) | **Yes** (`rateLimits.zcode` verified live) |
| **Codex (OpenAI) — Terminal** | Yes | Yes (Hooks) | Candidate (`orca terminal send --interrupt`; **live test pending**) | Yes (`codex` in `agent.resume` enum) | Opt-in (**live test pending**) | **Yes** (`rateLimits.codex` verified live) |
| **Native Orca Chat (`kind: "chat"`)** | Yes (Read-only visibility) | **Unverified / Partial** (`agent.launch.before` / `agent.prompt.before` scope for Chat needs live test) | **No** (No API) | **No** (No API) | **No** (No API) | Same as provider above |
| **Gemini / Antigravity** | Yes (Schedule only) | Yes for Terminal (Hooks) | Candidate for Terminal only | `antigravity` in `agent.resume` enum | Opt-in for Terminal only | **No** (Explicitly removed from Orca) |
| **SSH / WSL Remote Agents** | Yes (Local evaluation) | Partial (`agent.tool.before` not hooked; WSL account defaults) | Unverified | Partial (WSL uses default account) | Not recommended initially | Host-dependent |

---

## 5. Unverified Items (Require Isolated Live Test Before Enabling Active Control)

Per Phase 0 rules, no live user sessions were interrupted and no real credentials were tested. The following must be verified in an **isolated disposable test workspace** before turning off dry-run defaults:

1. `orca terminal send --terminal <handle> --interrupt --json` behavior on live `claude`, `codex`, and `zcode` terminal sessions (confirm clean turn cancellation without killing the CLI process or corrupting state).
2. `terminal.sendText` Host API behavior with control characters (`\x1b`, `\x03`) and on unfocused workspaces.
3. Whether `agent.launch.before` and `agent.prompt.before` fire for native Orca Chat (`kind: "chat"`) launches/prompts.
4. `agent.resume` end-to-end behavior on a closed test session, confirming session ID continuity and account preservation.
5. `rateLimits.claude` live payload shape when a Claude account is signed in and reporting quota.
6. Direct Z.ai endpoint (`https://api.z.ai/api/monitor/usage/quota/limit`) response schema (only if implementing the optional direct adapter).

---

## 6. Upstream Orca Plugin Host API Proposals

Because Usage Guard will not bypass Orca boundaries or touch internal databases, the following official Host API additions would close the remaining gaps cleanly:

1. **`usage.read` (`usage:read` capability)** — Expose Orca's existing rate-limit tracking (`provider`, `accountId`, `windows[]` with `usedPercent`, `windowMinutes`, `resetsAt`, `updatedAt`, `status`, `error`) under the frozen Host API 1.x contract, removing reliance on `orca account list --json`.
2. **`agent.interrupt` (`agent:control` capability)** — Cleanly cancel an active turn on both `terminal` and native `chat` agents without closing panes or sending raw PTY bytes.
3. **Rich Session Identity on `agents.list` & `agent.status.changed`** — Include `kind` (`chat` | `terminal`), non-secret `provider`, `accountId`, and `model` so plugins can distinguish e.g. Claude Code + Z.ai GLM vs Claude Code + Anthropic even after Orca restarts or saved-session restores.
4. **Account-pinned `agent.resume` & `agent.restore.before` hook** — Allow passing expected `accountId` to `agent.resume` (fail closed on mismatch) and hooking saved-session restores.

---

## 7. Go / No-Go Decision & Recommended Implementation Plan

### Decision: **Conditional GO (Phased)**

- **Phase 1 (`v0.1.0` — Schedule Control, Dry-Run Default, Status Bar & Panel UI):** **GO.**
  - Build pure, fully unit-tested TypeScript modules: `schedule-engine`, `policy-engine`, `state-store`, `i18n` (EN/JA).
  - Implement Orca `trusted-worker` + `components` TSX panel + `statusBarItems`.
  - Implement preventive hooks (`agent.launch.before`, `agent.prompt.before`, `terminal.send`) with **dry-run enabled by default**.
  - Run isolated terminal tests for `orca terminal send --interrupt` before enabling active terminal interruption behind an explicit opt-in toggle.
- **Phase 2 (`v0.2.0` — Usage Adapters & Verified Window-Rollover Latching):** **GO (with CLI schema guard).**
  - Implement `OrcaCliUsageAdapter` (`orca account list --json` with strict validation and fail-safe `unknown`/`error` handling) and `AntigravityStandaloneAdapter` (`agy usage --json` primary + Status Line secondary).
  - Implement quota-key latching releasing only on **verified quota window rollover** (fresh data newer than latch time, same provider/account/bucket, `resetsAt` strictly advanced into the future, and current usage strictly below user stop threshold — never on same-window `0%`, dip, clock-past-reset alone, or stale/error data).
  - **2026-12-02 Operational Finding (Generalized & Corrected):**
    - **Verified:** Shared quotas frequently report `1%`–`4%` on the first fresh observation after reset; `worker-start --retry-of` enforces Orca caller & Run coordinator authority checks (`run-show` `coordinator_handle`); `task-list` must exclude `completed`/`cancelled` tasks before resuming.
    - **Unverified (Important Correction):** Earlier worker restarts during the incident involved an interactive Coordinator AI rather than a fully autonomous, AI-free external resume. Therefore, **AI-free autonomous auto-resume** (via external monitor, plugin worker, or dedicated monitoring terminal) remains **Mock-verified / Unverified live**. Recovery after complete Orca process exit also remains **Unverified**.
    - **Coordinator Relaunch Guard (`agent.launch.before`):** Officially documented to hook Terminal orchestration launches across Tasks/Runs sharing a stopped quota (distinguishing Usage Guard's own resume via `ControlTransactionRegistry`). Whether `agent.launch.before` also fires for Native Chat (`structworker_*`) orchestration launches on Orca `1.4.286` is **Unverified**; if not hooked, Usage Guard proposes an upstream `orchestration.worker.start.before` hook rather than silently looping stop/start.
- **Phase 3 (`v0.3.0` — Multi-Condition Rules, Per-Target Overrides, Opt-In Resume):** **GO (scoped to verified Terminal agents).**
  - Combine OR-stop / AND-release across schedule + multiple quota windows, temporary time-boxed overrides with audit log, and guarded opt-in session restore/resume for verified terminal sessions only.
- **Native Chat active control & Antigravity Usage:** **DEFERRED (Blocked on Orca Host API / Provider support)** — explicitly marked as unsupported in UI and README until official support exists.
