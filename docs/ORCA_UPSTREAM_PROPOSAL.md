# Orca Upstream Improvement Proposal: Native Chat Metadata, Explicit Provider/Account Routing, Pre-Execution Tool Blocking, and Hard Retirement

- **Target Repository:** `stablyai/orca`
- **Verified Environment:** Orca `1.4.322`, Host API `1.10` (macOS)
- **Status:** Submitted to `stablyai/orca` as [#83801](https://github.com/stablyai/orca/issues/83801) (consolidated with `#60746`, `#62738`, `#58123`, `#57404`, `#58611`, `#56022`)
- **Context:** Automated Native Chat coordinator rotation and failover in Usage Guard

---

## 1. Executive Summary

### 日本語サマリー

Usage Guard による Native Chat コーディネーターの安全な自動ローテーション（旧セッションの停止・新セッションの起動と設定検証・Run 引き継ぎ）を本番運用するにあたり、Orca `1.4.322`（Host API `1.10`）には以下の 3 つの上流ギャップが存在します。

1. **Gap 1 — 起動・参照 API における有効設定・課金経路メタデータの欠落、および `configured` と `runtime` の明確な分離（ゼロプロンプト検証不可）:**
   `orca agent launch --surface chat --model <id> --effort <level> --json`（`--prompt` なし）および `orca agent show` / `orca agent read` / `orca agent list --json` / Host API `agents.list` / `agent.listSessions` は、`model`・`effort`・`billingRoute` / `provider`・非 PII の `accountId` / `accountFingerprint` を返しません。一方、`orca orchestration worker-show --dispatch <id> --json` はすでに `settings: { configured, runtime }` を返す確立済みパターンを持っています。起動時の要求値（`settings.configured`）とバックエンドで実際に受理・実行された値（`settings.runtime`）を明確に分離することで、プラグインが設定意図や Usage スナップショットからの推測を実行時の証明と混同することを防ぎます。
2. **Gap 2 — Native Chat での実行前ツールブロック／読み取り専用起動モード、および確定的終了 API の欠落:**
   `orca agent launch` / `orca agent send` には `--no-tools` や read-only 相当のフラグがなく、`agent.tool.before` はターミナルエージェント限定かつ `{ deny }` が有効なのは Claude Code のみです（Codex / Antigravity は observe-only）。また、`orca agent close <id>` および `orca orchestration run-close <runId>` が存在せず、旧コーディネーターの確定的（ハード）な退役・フェンスができません。
3. **Gap 3 — 起動単位での明示的な provider / account 指定、利用不可時の厳格拒否、および意図しないフォールバックの禁止:**
   `orca agent launch`（および Host API `agent.launch`）には `--provider <id>` や `--account <id|system>` を起動単位で指定する口がなく、ホスト全体を変更する `orca account select` に依存すると他ワークスペースとの競合（cross-workspace race）を引き起こします。明示指定されたアカウントが利用できない場合は別アカウントで起動せず、構造化エラーコード（例: `account_unavailable` / `account_not_found`）で即座に失敗（fail fast）させ、別アカウント・既定の `system` サインイン・従量課金 API（pay-as-you-go API）経路への暗黙のフォールバックを禁止する必要があります。また、起動レシート（`agent launch --json`）や `agent show --json` / `agent list --json` / Host API `agents.list` で実際に使用された `billingRoute` / `provider` と非 PII の `accountId` / `accountFingerprint` を返す契約が必要です。

**最小の解除条件:**
**Gap 1**（プロンプト送信前に設定と実アカウント・課金経路を検証できる）または **Gap 2a/2b**（検証ターンでツール実行を事前拒否できる）のいずれか一方が解消されれば、本番環境での安全な Native Chat 自動切り替えが解除されます。**Gap 2c**（`agent close` / `run-close`）は協調的退役（cooperative retirement）に依存しない確定的な旧コーディネーター停止を実現し、**Gap 3** は複数ワークスペース並行稼働時のアカウント競合と意図しない課金経路へのフォールバックを防ぎます。

---

### English Summary (Issue-Ready)

> **Title:** `[Feature]: Per-launch provider/account routing with strict no-fallback, effective billing/settings metadata (`configured` vs `runtime`), pre-execution tool blocking for Native Chat, and deterministic close APIs`
>
> We are automating safe Native Chat coordinator rotation across Claude Code, Codex, and Antigravity on Orca `1.4.322` (Host API `1.10`). Three upstream gaps currently force production automation to fail closed rather than risk unverified model/account routing, unintended billing fallback, or unblocked tool execution:
>
> 1. **Zero-prompt effective settings & billing-route metadata gap (`configured` vs `runtime`):** `orca agent launch --surface chat --model <id> --effort <level> --json` (without `--prompt`), `orca agent show`, `orca agent read`, `orca agent list --json`, and Host API `agents.list` / `agent.listSessions` omit `billingRoute`, `provider`, non-PII `accountId` / `accountFingerprint`, and `settings` — even though `orca orchestration worker-show --dispatch <id> --json` already exposes `settings: { configured, runtime }`. Keeping `settings.configured` (requested/configured at launch) strictly separate from `settings.runtime` (actually admitted/executed by the backend) prevents plugins from conflating launch intent or Usage-snapshot inference with runtime proof.
> 2. **No pre-execution tool blocking or hard retirement for Native Chat:** `orca agent launch`/`send` have no `--no-tools` or read-only permission mode; `agent.tool.before` is documented as terminal-only (`orca-host/index.d.ts:335`) with `{ deny }` honored only for Claude Code; and there is no `orca agent close <id>` or `orca orchestration run-close <runId>` for deterministic hard retirement.
> 3. **No per-launch explicit provider/account selection, strict rejection, or no-fallback guarantee:** `orca agent launch` (and Host API `agent.launch`) lack `--provider <id>` and `--account <id|system>`, forcing callers to mutate host-global `orca account select` and risking cross-workspace races. When an explicit `--provider` / `--account` is requested, Orca should fail fast with a structured error code (e.g., `account_unavailable` / `account_not_found`) instead of launching with another account, and must never silently fall back to a different account, default `system` sign-in, or pay-as-you-go API billing route. Launch receipts (`agent launch --json`), `agent show --json`, `agent list --json`, and Host API `agents.list` should return the actual `billingRoute` / `provider` and non-PII `accountId` / `accountFingerprint` used.
>
> Implementing **either Gap 1 or Gap 2a/2b** unblocks safe production Native Chat switching; **Gap 2c** removes reliance on cooperative retirement for old coordinators; and **Gap 3** eliminates cross-workspace account races and unintended billing-route fallback.
>
> **Related existing issues for consolidation:** `#60746`, `#62738`, `#58123`, `#57404`, `#58611`, `#56022`.

---

## 2. Related Existing Issues in `stablyai/orca`

Rather than duplicating overlapping proposals, this document consolidates and extends the following existing issues in `stablyai/orca`:

| Issue | Title | Relation to This Proposal |
| --- | --- | --- |
| `#60746` | `agent list --json: show each agent's model and effort` | **Gap 1:** Extends `model`/`effort` exposure beyond `agent list --json` to `agent launch --json`, `agent show --json`, `agent read --json`, and Host API `agents.list`, adding `settings: { configured, runtime }`, `billingRoute` / `provider`, and non-PII `accountId` / `accountFingerprint`. |
| `#62738` | `Support per-launch --account selection and automatic account switching when AI agents invoke Antigravity models` | **Gap 3:** Generalizes per-launch `--account <id\|system>` (plus `--provider <id>`) across agents without mutating host-global `orca account select`, and adds strict rejection (`account_unavailable` / `account_not_found`) with an explicit prohibition on unintended fallback (to another account, `system`, or pay-as-you-go API). |
| `#58123` | `A plugin host API for the installed agents and their launch capabilities, and model/effort/surface on agent.launch` | **Gap 1 & Gap 3:** Builds on `agent.launch` capability/parameter work by adding `--provider` / `--account` / `--tool-policy` options and returning the launch receipt's effective `billingRoute`, account identity, and `settings: { configured, runtime }`. |
| `#57404` | `Support deny-only PreToolUse plugin hooks for Codex` | **Gap 2b:** Aligns with extending `{ deny }` enforcement in pre-execution hooks beyond Claude Code terminal sessions to Codex (and Antigravity). |
| `#58611` | `Run plugin agent hooks for bot chat sessions` | **Gap 2b:** Aligns with running plugin agent hooks (including `agent.tool.before`) for non-terminal chat sessions. |
| `#56022` | `Let an agent close a finished chat tab (orca chat close + chat:write plugin method)` | **Gap 2c:** Related to closing chat tabs; this proposal additionally requests deterministic hard retirement and fencing for agent sessions (`orca agent close <id>`) and orchestration Runs (`orca orchestration run-close <runId>`). |

---

## 3. Gap 1: Zero-Prompt Effective Settings & Billing-Route Metadata (`configured` vs `runtime`)

### Current Behavior (Orca `1.4.322`, Host API `1.10`)

- `orca agent launch --agent claude|codex|antigravity --surface chat --model <id> --effort <level> --json` (without `--prompt`) returns only:
  ```json
  {
    "outcome": {
      "kind": "structured",
      "sessionId": "orca_session_id:<uuid>",
      "handle": "<handle>"
    },
    "worktreeId": "<worktree-id>",
    "operationId": "<op-id>"
  }
  ```
  It omits `model`, `effort`, `provider`, and `account` / account fingerprint.
- `orca agent show <id> --json` returns `places: []` while the session is dormant, and continues to omit `model`, `effort`, `provider`, and `account` even after turns have run.
- `orca agent read <id> --json` and Host API `agents.list` / `agent.listSessions` also omit these fields.
- Consequently, callers cannot verify that `--model`, `--effort`, provider routing, or account selection actually took effect without sending a prompt and scraping harness-specific local log files (`~/.claude/projects/*/*.jsonl`, `~/.codex/sessions/.../rollout-*.jsonl`, or Antigravity `transcript.jsonl`).

### Contrast with Existing Orca Pattern

`orca orchestration worker-show --dispatch <id> --json` **already** exposes a structured `settings` object:

```json
{
  "settings": {
    "configured": {
      "model": "<model-id>",
      "effort": "<effort-level>"
    },
    "runtime": {
      "source": "admitted",
      "model": "<model-id>",
      "effort": "<effort-level>"
    }
  }
}
```

Extending the same contract to Native Chat launch/show/list APIs reuses an established Orca convention.

### Proposed CLI / Host API JSON Schema

Add the following optional-when-unknown fields to:
- `orca agent launch --json` response
- `orca agent show <id> --json` response
- `orca agent list --json` / Host API `agents.list` / `agent.listSessions` session records

```json
{
  "outcome": {
    "kind": "structured",
    "sessionId": "orca_session_id:<uuid>",
    "handle": "<handle>"
  },
  "worktreeId": "<worktree-id>",
  "operationId": "<op-id>",
  "billingRoute": "subscription | api | system | custom-provider | ...",
  "provider": "anthropic | zai | openai | google | ...",
  "accountFingerprint": "<non-secret stable hash or opaque account id>",
  "accountId": "<optional opaque account id>",
  "settings": {
    "configured": {
      "model": "<requested-model-id>",
      "effort": "<requested-effort-level>"
    },
    "runtime": {
      "source": "admitted | observed | unknown",
      "model": "<effective-model-id-or-null>",
      "effort": "<effective-effort-level-or-null>"
    }
  }
}
```

Design notes:
- **Strict separation of `settings.configured` vs `settings.runtime`:** `settings.configured` records only what was requested/configured at launch, while `settings.runtime` records what the backend actually admitted or executed (matching `orchestration worker-show`). This ensures plugins never conflate configuration intent or Usage-snapshot inference with runtime proof.
- **Actual billing route & non-PII account identity:** Return the actual `billingRoute` / `provider` and non-PII `accountId` / `accountFingerprint` actually used on the launch receipt (`agent launch --json`), `agent show --json`, `agent list --json`, and Host API `agents.list`. Never expose credentials, tokens, or emails.
- Populate `settings.configured` and `settings.runtime` (`source: "admitted"` at minimum) even while the Native Chat session is dormant (before the first prompt).

### Minimal Reproduction (Orca `1.4.322`)

```bash
# 1. Launch a dormant Native Chat session (no --prompt)
orca agent launch \
  --agent codex \
  --surface chat \
  --model gpt-6.2-sol \
  --effort low \
  --worktree path:/path/to/disposable-worktree \
  --json

# 2. Inspect immediately while dormant
orca agent show orca_session_id:<returned-id> --json

# 3. Inspect after a turn (and via agent read / list)
orca agent read orca_session_id:<returned-id> --json
orca agent list --json
```

**Actual output:** None of `launch`, `show`, `read`, or `list` include `settings.configured`, `settings.runtime`, `model`, `effort`, `billingRoute`, `provider`, or `accountId` / `accountFingerprint`. `show` returns `places: []` while dormant.

**Expected output:** `launch` returns `settings.configured`, `settings.runtime` (with `source: "admitted"` when admitted), `billingRoute`, `provider`, and non-PII `accountId` / `accountFingerprint` before any prompt is sent; `show` and `list` retain these fields both while dormant and after turns.

---

## 4. Gap 2: Pre-Execution Tool Blocking / Read-Only Launch Mode & Hard Retirement for Native Chat

### Current Behavior (Orca `1.4.322`, Host API `1.10`)

1. **No tool-policy flags on CLI:** Neither `orca agent launch` nor `orca agent send` exposes `--no-tools`, `--permission-mode no-tools|read-only`, or `--tool-policy`.
2. **Terminal-only & Claude-only `{ deny }` enforcement in hooks:**
   - `orca-host/index.d.ts:335` scopes `agent.tool.before` to terminal agents only.
   - `{ deny }` return values are honored only for Claude Code terminal sessions (`Other agents only report the call, so their results are ignored`).
   - `codex-hook.sh` and `antigravity-hook.sh` are observe-only.
   - Native Chat Antigravity sessions do not receive `ORCA_AGENT_HOOK_PORT` or `ORCA_PANE_KEY`.
3. **No hard retirement CLI / Host API:**
   - `orca agent` has no `close` / `stop` subcommand.
   - `orca orchestration` has `worker-stop` and `worker-abandon` for supervised workers, but no `run-close` command to deterministically close/retire an orchestration Run and fence its Native Chat coordinator.

### Proposed CLI / Host API / Hook Specification

#### (a) Native Chat Tool-Policy Launch Flag (Recommended Primary Option)

Add a tool-policy option to `orca agent launch` (and matching Host API launch options), optionally switchable after verification:

```bash
orca agent launch \
  --agent claude|codex|antigravity \
  --surface chat \
  --model <id> \
  --effort <level> \
  --tool-policy deny-all|read-only|default \
  --json
```

Requirements:
- When `--tool-policy deny-all` (or `read-only`) is requested on an agent/surface that cannot enforce it **prior to tool execution**, the command must **fail closed** (return an explicit unsupported error) rather than silently launching with full tool access.
- Optionally support updating a session's policy later (e.g., `orca agent set-policy <id> --tool-policy default --json`) so a caller can run a strictly read-only/no-tool verification turn and then promote the session without relaunching.

#### (b) Extend `agent.tool.before` `{ deny }` Enforcement to Native Chat

If hook-based enforcement is preferred or added alongside (a):
- Emit `agent.tool.before` for Native Chat (`surface: "chat"`) sessions across Claude Code, Codex, and Antigravity.
- Include the structured session identifier (`sessionId`: `orca_session_id:...`) in the `agent.tool.before` event payload alongside `terminalId` (when present) and `workspaceId`.
- Enforce `{ deny }` responses **before** tool execution across all three harnesses (not Claude Code terminal only).
- Ensure Native Chat sessions either do not rely on terminal-only env vars (`ORCA_AGENT_HOOK_PORT` / `ORCA_PANE_KEY`) or run the pre-execution gate directly inside the Orca host.

#### (c) Deterministic Hard Retirement (`agent close` / `run-close`)

Add explicit hard-retirement commands and matching Host API methods:

```bash
# Close and fence a Native Chat session (terminating/cancelling any in-flight turn)
orca agent close <orca_session_id> --json

# Close/retire a lightweight orchestration Run and reject future coordinator actions against it
orca orchestration run-close <runId> --json
```

Expected semantics:
- Idempotent when called on an already-closed session or Run.
- Returns structured confirmation (e.g., `{ closed: true, alreadyClosed: boolean, previousState: "working" | "idle" | "dormant" }`).
- Once closed, subsequent `orca agent send` or `orchestration` mutations targeting that session/Run fail deterministically instead of silently resuming an outdated coordinator.

### Minimal Reproduction Steps

1. **No tool-policy flags:** Run `orca agent launch --help` and `orca agent send --help` on Orca `1.4.322` — no `--no-tools`, `--permission-mode`, or `--tool-policy` flag exists.
2. **Hook enforcement gap:** Register an `orca.hooks.on('agent.tool.before', ...)` plugin hook returning `{ deny: true }`, launch a Native Chat session for Claude Code, Codex, or Antigravity, and send a prompt that attempts a benign tool call. Observe that `agent.tool.before` either does not fire for Native Chat or its `{ deny }` decision is ignored outside Claude Code terminal sessions.
3. **Hard retirement gap:** Run `orca agent --help` and `orca orchestration --help` — neither `orca agent close` nor `orca orchestration run-close` exists.

**Expected behavior:** Pre-execution tool blocking reliably prevents tool calls during verification turns across Claude Code, Codex, and Antigravity Native Chat sessions, and `agent close` / `run-close` deterministically retire an old coordinator session and its Run.

---

## 5. Gap 3: Per-Launch Explicit Provider/Account Selection, Strict Rejection, and Prohibition of Unintended Fallback

### Current Behavior (Orca `1.4.322`, Host API `1.10`)

- `orca agent launch` and Host API `agent.launch` do not accept `--provider <id>` or `--account <id|system>` per launch.
- Selecting an account currently relies on host-global state (`orca account select`), which risks cross-workspace races when multiple workspaces or agents launch concurrently.
- There is no host-enforced contract guaranteeing strict rejection when a requested account is unavailable, nor guaranteeing that Orca will not silently fall back to another account, default `system` sign-in, or pay-as-you-go API billing route.

### Proposed CLI / Host API Contract

```bash
orca agent launch \
  --agent claude|codex|antigravity \
  --surface chat \
  --provider <id> \
  --account <id|system> \
  --model <id> \
  --effort <level> \
  --json
```

Requirements:
1. **Per-launch scoping without global mutation:** Honor `--provider <id>` and `--account <id|system>` on `orca agent launch` (and Host API `agent.launch`) for that launch only, **without** mutating host-global `orca account select` (preventing cross-workspace races).
2. **Strict rejection when unavailable (fail fast):** If the specified `--provider` / `--account` does not exist, is signed out, or is otherwise unavailable, fail fast with a structured error code (e.g., `account_not_found`, `account_unavailable`, or `provider_unavailable`) instead of launching with another account.
3. **Prohibition of unintended fallback:** When an explicit `--provider` / `--account` is requested, never silently fall back to:
   - a different account,
   - the default `system` sign-in, or
   - a pay-as-you-go API billing route.
4. **Launch receipt & inspection parity:** Return the actual `billingRoute` / `provider` and non-PII `accountId` / `accountFingerprint` actually used on the launch receipt (`agent launch --json`), `agent show --json`, `agent list --json`, and Host API `agents.list` (see Gap 1).

Example structured error response:

```json
{
  "error": {
    "code": "account_unavailable",
    "message": "Requested account could not be used for this launch; refusing fallback.",
    "requested": {
      "provider": "<provider-id>",
      "account": "<opaque-account-id>"
    }
  }
}
```

### Minimal Reproduction Steps

1. Inspect `orca agent launch --help` on Orca `1.4.322` — no `--provider` or `--account` flag exists.
2. Attempting to switch accounts concurrently for two workspaces via host-global `orca account select` introduces a race condition between `select` and `launch`.

**Expected behavior:** Per-launch `--provider <id>` and `--account <id|system>` isolate account routing to that launch, fail fast with structured error codes when unavailable, never fall back silently, and report the actual `billingRoute` / `provider` and non-PII `accountId` / `accountFingerprint` in the launch receipt and inspection APIs.

---

## 6. Security & Reliability Impact

### Why Post-Hoc Detection Alone Is Unacceptable in Production

Without Gap 1 or Gap 2a/2b, verifying a newly launched Native Chat coordinator requires sending a 1-word bootstrap prompt and inspecting local JSONL logs (`hasToolUse`) plus `git status --porcelain` **after** the turn completes. That is fundamentally insufficient for unattended production automation:

- **Irreversible side effects happen before detection:** A model prompted to "reply OK" without pre-execution blocking can still invoke a shell command, edit files, trigger network calls, or mutate external state if a harness misroutes the prompt, ignores system framing, or suffers prompt injection from workspace instructions (`AGENTS.md` / `CLAUDE.md` / hooks).
- **Incomplete visibility:** `git status --porcelain` cannot detect out-of-repo writes, network requests, or destructive commands that leave the working tree clean.
- **Fail-closed operational lock-out:** In Usage Guard on Orca `1.4.322`, because `agent.tool.before` `{ deny }` is not enforced on Native Chat, production rotation defaults to `allowUnblockedBootstrapVerification = false` and aborts cleanly with `bootstrap_preblock_unavailable` rather than taking that risk.

### How Each Gap Unblocks Production Safety

| Gap Resolved | Effect on Production Native Chat Rotation |
| --- | --- |
| **Gap 1** (Zero-prompt effective settings & billing-route metadata; `configured` vs `runtime`) | **Unblocks immediately.** Eliminates the bootstrap verification prompt completely; model, effort, `billingRoute` / `provider`, and non-PII account identity can be verified deterministically while dormant without conflating launch intent or Usage-snapshot inference with runtime proof. |
| **Gap 2a/2b** (Pre-execution tool blocking / `deny-all` mode on Native Chat) | **Unblocks immediately.** Makes a single verification turn strictly side-effect-free across Claude Code, Codex, and Antigravity, so reading harness telemetry becomes safe even in production repos. |
| **Gap 2c** (`agent close` / `run-close`) | **Hardens retirement.** Replaces cooperative retirement + plugin-level fencing with host-enforced deterministic termination and fencing of superseded Native Chat coordinators. |
| **Gap 3** (Per-launch `--provider` / `--account`, strict rejection, no fallback) | **Prevents misrouting & surprise billing.** Eliminates cross-workspace `orca account select` races, rejects unavailable accounts fast with structured error codes, and forbids silent fallback to another account, `system` sign-in, or pay-as-you-go API billing. |
