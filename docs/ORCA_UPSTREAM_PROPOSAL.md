# Orca Upstream Improvement Proposal: Native Chat Metadata, Pre-Execution Tool Blocking, and Hard Retirement

- **Target Repository:** `stablyai/orca`
- **Verified Environment:** Orca `1.4.322`, Host API `1.10` (macOS)
- **Status:** Draft for local review only (not posted externally)
- **Context:** Automated Native Chat coordinator rotation and failover in Usage Guard

---

## 1. Executive Summary

### 日本語サマリー

Usage Guard による Native Chat コーディネーターの安全な自動ローテーション（旧セッションの停止・新セッションの起動と設定検証・Run 引き継ぎ）を本番運用するにあたり、Orca `1.4.322`（Host API `1.10`）には以下の 2 つの上流ギャップが存在します。

1. **Gap 1 — 起動・参照 API における有効設定メタデータの欠落（ゼロプロンプト検証不可）:**
   `orca agent launch --surface chat --model <id> --effort <level> --json`（`--prompt` なし）および `orca agent show` / `orca agent read` / Host API `agents.list` / `agent.listSessions` は、`model`・`effort`・`provider`・`account` を返しません。一方、`orca orchestration worker-show --dispatch <id> --json` はすでに `settings: { configured, runtime }` を返す確立済みパターンを持っています。
2. **Gap 2 — Native Chat での実行前ツールブロック／読み取り専用起動モード、および確定的終了 API の欠落:**
   `orca agent launch` / `orca agent send` には `--no-tools` や read-only 相当のフラグがなく、`agent.tool.before` はターミナルエージェント限定かつ `{ deny }` が有効なのは Claude Code のみです（Codex / Antigravity は observe-only）。また、`orca agent close <id>` および `orca orchestration run-close <runId>` が存在せず、旧コーディネーターの確定的（ハード）な退役・フェンスができません。

**最小の解除条件:**
**Gap 1**（プロンプト送信前に設定を検証できる）または **Gap 2a/2b**（検証ターンでツール実行を事前拒否できる）のいずれか一方が解消されれば、本番環境での安全な Native Chat 自動切り替えが解除されます。**Gap 2c**（`agent close` / `run-close`）は、協調的退役（cooperative retirement）に依存しない確定的な旧コーディネーター停止を実現します。

---

### English Summary (Issue-Ready)

> **Title:** `[Feature]: Expose effective model/effort/account metadata on Native Chat launch/show, pre-execution tool blocking for chat sessions, and deterministic agent/run close APIs`
>
> We are automating safe Native Chat coordinator rotation across Claude Code, Codex, and Antigravity on Orca `1.4.322` (Host API `1.10`). Two upstream gaps currently force production automation to fail closed rather than risk unverified model/account routing or unintended tool execution:
>
> 1. **Zero-prompt settings metadata gap:** `orca agent launch --surface chat --model <id> --effort <level> --json` (without `--prompt`), `orca agent show`, `orca agent read`, and Host API `agents.list` / `agent.listSessions` omit `model`, `effort`, `provider`, and `account` — even though `orca orchestration worker-show --dispatch <id> --json` already exposes `settings: { configured, runtime }`.
> 2. **No pre-execution tool blocking or hard retirement for Native Chat:** `orca agent launch`/`send` have no `--no-tools` or read-only permission mode; `agent.tool.before` is documented as terminal-only (`orca-host/index.d.ts:335`) with `{ deny }` honored only for Claude Code; and there is no `orca agent close <id>` or `orca orchestration run-close <runId>` for deterministic hard retirement.
>
> Implementing **either Gap 1 or Gap 2a/2b** unblocks safe production Native Chat switching; **Gap 2c** removes reliance on cooperative retirement for old coordinators.

---

## 2. Gap 1: Zero-Prompt Effective Settings Metadata on `orca agent launch` / `orca agent show` / Host API `agents.list`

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
- Keep `configured` (what the caller requested) strictly distinct from `runtime` (what the host admitted or the harness actually reported).
- Never expose credentials, tokens, or emails — an opaque `accountId` or stable non-secret `accountFingerprint` is sufficient to detect unintended account drift.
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

**Actual output:** None of `launch`, `show`, `read`, or `list` include `settings.configured`, `settings.runtime`, `model`, `effort`, `provider`, or `account`. `show` returns `places: []` while dormant.

**Expected output:** `launch` returns `settings.configured`, `settings.runtime` (with `source: "admitted"` when admitted), `provider`, and `accountFingerprint` / `accountId` before any prompt is sent; `show` and `list` retain these fields both while dormant and after turns.

---

## 3. Gap 2: Pre-Execution Tool Blocking / Read-Only Launch Mode & Hard Retirement for Native Chat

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

## 4. Security & Reliability Impact

### Why Post-Hoc Detection Alone Is Unacceptable in Production

Without Gap 1 or Gap 2a/2b, verifying a newly launched Native Chat coordinator requires sending a 1-word bootstrap prompt and inspecting local JSONL logs (`hasToolUse`) plus `git status --porcelain` **after** the turn completes. That is fundamentally insufficient for unattended production automation:

- **Irreversible side effects happen before detection:** A model prompted to "reply OK" without pre-execution blocking can still invoke a shell command, edit files, trigger network calls, or mutate external state if a harness misroutes the prompt, ignores system framing, or suffers prompt injection from workspace instructions (`AGENTS.md` / `CLAUDE.md` / hooks).
- **Incomplete visibility:** `git status --porcelain` cannot detect out-of-repo writes, network requests, or destructive commands that leave the working tree clean.
- **Fail-closed operational lock-out:** In Usage Guard on Orca `1.4.322`, because `agent.tool.before` `{ deny }` is not enforced on Native Chat, production rotation defaults to `allowUnblockedBootstrapVerification = false` and aborts cleanly with `bootstrap_preblock_unavailable` rather than taking that risk.

### How Each Gap Unblocks Production Safety

| Gap Resolved | Effect on Production Native Chat Rotation |
| --- | --- |
| **Gap 1** (Zero-prompt effective settings metadata) | **Unblocks immediately.** Eliminates the bootstrap verification prompt completely; model, effort, provider, and account can be verified deterministically while dormant before any prompt is delivered. |
| **Gap 2a/2b** (Pre-execution tool blocking / `deny-all` mode on Native Chat) | **Unblocks immediately.** Makes a single verification turn strictly side-effect-free across Claude Code, Codex, and Antigravity, so reading harness telemetry becomes safe even in production repos. |
| **Gap 2c** (`agent close` / `run-close`) | **Hardens retirement.** Replaces cooperative retirement + plugin-level fencing with host-enforced deterministic termination and fencing of superseded Native Chat coordinators. |
