---
name: deepseek-tunnel
description: >-
  Delegate scoped light-to-medium implementation, unit tests, localized refactoring,
  or bounded subtasks to DeepSeek on OpenCode via mcp-tunnel to save Neon tokens
  while Neon remains lead architect, triager, and reviewer. Always evaluate task
  weight first and decompose heavy work into small independent rounds to avoid
  300s timeouts or inaccurate output.
---

# DeepSeek Tunnel Workflow (Neon Lead ⇄ DeepSeek Support)

Use `mcp-tunnel` (MCP server `mcp-tunnel_hub` — eager tools `tunnel_create_task`, `tunnel_append_md`, `tunnel_send_ok`, `tunnel_manage_tasks`) to offload **well-scoped light-to-medium** coding, test writing, SQL/VBA/UI/scripts, and localized analysis to OpenCode (default `opencode/deepseek-v4.1-flash-free` with automatic fallback to `deepseek/deepseek-flash` on quota/rate-limit) while keeping Neon in charge of architecture, task triage/decomposition, complex debugging, verification, and final approval.

> **Enforcement Hook (`v1.4.0`)**: When `mcp-tunnel` is `ACTIVE` on the Dashboard, a `PreToolUse` hook soft-blocks the first direct `write_file` (≥ 50 lines) or `edit_file` (≥ 60 lines) on code files so bulk code is routed here by default. If a file genuinely qualifies for one of the 6 Never-Delegate exceptions, state the exception in 1 line and retry — attempt #2 is allowed automatically.

## Step 0: Mandatory Pre-Flight Evaluation & Scope Gate
**NEVER send a task blindly to `mcp-tunnel`.** For multi-step/multi-module tasks, activate **`tunnel-planner`** first to decompose into atomic slices and choose the model/slot route. For single bounded tasks, verify the **4 Gates** (`Bulk`, `Decided`, `Verifiable`, `Contained` ≤ 3 files):

| Task Weight | Characteristics | Action |
|---|---|---|
| **Trivial** | Short Q&A, <~40 lines, quick lookup | **Neon handles directly** (faster, no tunnel overhead). |
| **Light → Medium** | Passes all 4 gates: clear single goal, 1–3 files, exact signatures/paths decided, concrete verification command | **Delegate via `mcp-tunnel`** with exact file paths and concise English spec. |
| **Heavy / Complex** | Multi-module refactor, ambiguous architecture, deep debugging, security/auth core, or high accuracy risk | **Use `tunnel-planner`**: split into small independent Light/Medium slices, OR **Neon handles the complex core directly**. |

### Hard Per-Round Scope Limits
- Target **1 focused objective** and **≤ 3 files** (or a single self-contained module) per round.
- Always list **exact relative file paths**, **decided signatures/interfaces**, and **concrete verification commands** — never send open-ended "inspect the whole repo and refactor everything" prompts.
- **If `mcp-tunnel` returns PAUSED**: immediately handle the task directly on Neon without retrying tunnel tools.
- **On timeout (`180s idle / 600s max`) or low-accuracy output:** NEVER resend the same heavy spec unchanged. Immediately narrow scope, split into smaller slices, or take over directly on Neon.

### Parallel Slot Gate (Default = 1 Slot `s1`; Max 2 Slots `s1` + `s2`)
- **Default is ALWAYS 1 slot (`s1`, main workspace).** Never open `s2` when `s1` is idle.
- Only dispatch a 2nd parallel task (`slot="auto"`, which assigns `s2`) when **ALL 3** hold:
  1. **100% independent**: Task 2 does not depend on Task 1's output/interfaces/files.
  2. **Worth parallelizing**: Each task is medium-sized (estimated ≥1–2 min); never split a trivial 30s task across 2 slots.
  3. **`s1` is actively running** and the free model is not in 429 cooldown (`mcp-tunnel` auto-throttles to 1 slot during cooldown).
- **Zero-step automatic isolation (`isolation="auto"`, default)**:
  - `s1` runs in the main workspace (`shared`).
  - `s2` with `read_only=true` runs in `shared` (no worktree/merge needed).
  - `s2` with file edits in a Git repo **automatically runs in persistent worktree** `<workspace>/.tunnel/worktrees/s2` (branch `tunnel/s2`, auto-symlinked `node_modules`, auto-synced to `HEAD`, separate sticky session `s2::<model>`).
  - After reviewing `s2`, merge cleanly via `tunnel_manage_tasks(action="apply_slot", workspace=..., slot="s2")` (or `action="discard_slot"` to drop).
  - In non-Git workspaces, pass disjoint `owned_paths` on both tasks for `shared` writes.

## Mandatory Language & Cache-Hit Rules (Token Savings)
- **Always communicate with DeepSeek strictly in concise English** across `tunnel_create_task`, `tunnel_append_md`, and `tunnel_send_ok` (even when chatting with the user in Vietnamese).
- **Preserve Prompt Cache (No Unnecessary New Sessions)**:
  - For closely related follow-ups or sequential slices of the same feature, prefer appending the next small slice to the **same open task** (`tunnel_append_md` → `tunnel_send_ok`) instead of opening new tasks.
  - When creating a new task in the same workspace, `mcp-tunnel` **automatically reuses the warm sticky OpenCode session** per `(workspace, model)` (`<workspace>/.tunnel/.state/sessions.json`) and sends a shorter continuation prompt so KV cache stays warm and avoids 429 rate-limit spikes.
  - **Do NOT set `fresh_session: true`** unless explicitly resetting an unrelated context or recovering from a corrupted session.

## Step-by-Step Procedure

### 1. Create Task & Initial Markdown Spec (Concise English, Scoped to 1 Slice)
Only after passing Step 0, call `tunnel_create_task` with:
- `workspace`: absolute path of the active project workspace
- `title`: short English task title
- `content`: concise English brief using this template:

```markdown
### Goal
- <1–2 bullet points describing ONE bounded goal>
### Relevant Files
- `<relative/path>` — <brief note (aim for ≤ 3 files per round)>
### Acceptance Criteria
- [ ] <verifiable criterion 1>
- [ ] <verifiable criterion 2>
### Constraints
- <what NOT to touch or break>
```

**Contract-Only & Round 2+ Delta Brief (Concise without any token cap):**
- **Never impose a hard token limit** — always write full detail for what the worker cannot guess (exact IDs/exports, exact UI/Vietnamese strings, math/edge cases, obscure schemas, or brand-new UI translated from a user screenshot).
- **Do NOT paste redundant boilerplate/pseudo-code** when the target file already has an equivalent pattern: point to it as `Mirror <exactElementId/functionName>` (e.g., `mirror chkAllDo markup/style`). **Anchor Guard (Risk)**: NEVER write a vague *"mirror existing style"* without naming the exact element ID or function name — files with mixed patterns will cause the worker to copy the wrong block.
- **Round 2 / Round 3 on the same open task** (warm sticky session already knows Round 1 context & constraints): skip repeating Round 1 background/unchanged constraints and use the compact **Delta Brief**:

```markdown
### Delta (Round N)
- `<relative/path>` (`<anchor/fn>`): <contract, exact IDs/labels/edge cases; use `Mirror <exactAnchor>` instead of pasting code>
### Verify
- `<cmd>`: <exact new assertions>
### Constraints (omit if unchanged from Round 1)
```

### 2. Trigger DeepSeek in Background
Call `tunnel_send_ok(task_id, workspace, summary?)` (English summary).
- `mcp-tunnel` automatically runs `opencode run --auto` in the background, prioritizing `opencode/deepseek-v4.1-flash-free` and falling back to `deepseek/deepseek-flash` if rate-limited (429/quota).
- **Proactive Auto-Compact**: After each turn completes, if DeepSeek's session context reaches **>= 75%** of `TUNNEL_CONTEXT_LIMIT` (default 150k / 200k tokens), `mcp-tunnel` automatically triggers `opencode api session.compact` in the background so the next round stays fast and never stalls at the 200k limit.

### 3. Background Wait & Parallel Work Decision (DO NOT Sit Idle Polling)
Immediately after `tunnel_send_ok`, launch the zero-polling background watcher via `run_command` (`WaitMsBeforeAsync: 500`, `NotificationTimeoutSeconds: 300`):

```bash
/home/khanhduy102/.local/bin/node /home/khanhduy102/ai-data/mcp-tunnel/dist/index.js --wait "<task_id>" --workspace "<workspace>" --timeout 360
```

Then **autonomously decide** whether there is independent work Neon can do right now:
- **If YES** (e.g., planning the next slice, designing interfaces/architecture for upcoming steps, reading unrelated modules, drafting review test cases or next-step specs):
  - **Do that work immediately in parallel** while `--wait` runs in the background — do NOT waste minutes waiting!
  - **Strict conflict guard**: NEVER edit files currently assigned to DeepSeek; limit parallel work to read-only exploration, planning, docs, or completely disjoint files.
- **If NO** (nothing else can move forward until DeepSeek finishes):
  - Let the background `--wait` task run and **stop calling tools** (do NOT loop `tunnel_wait_reply`!). Antigravity will reactively wake Neon up the moment `--wait` exits with DeepSeek's JSON delta — spending **zero polling tokens**.
- *(Fallback only if `run_command` is unavailable: call `tunnel_wait_reply(task_id, workspace, timeout_sec=60)`.)*

### 4. Two-Stage Review, Fresh Verification, and Close
When the background `--wait` notification arrives, inspect the returned JSON (`delta_markdown`, `slot`, `resolved_isolation`, `worktree_changed_files`, `model_used`, `fallback_reason`, `session_id`, `session_reused`, `context_tokens`, `context_usage_pct`, `compaction_triggered`).

**Iron Law**: A worker's "done" summary is NEVER sufficient evidence on its own. Always run a **2-Stage Review**:
1. **Stage 1 — Spec Compliance**: Check `git diff` / changed files against every acceptance criterion and constraint (no missing items, no out-of-scope edits), and read `### Review Notes` (`Skipped:` and `Risks:`): every real non-boilerplate `Risks:` item MUST either be verified/fixed by Neon right away OR relayed in 1 concise closing line to the user (never silently swallow behavior/default/edge-case risks).
2. **Stage 2 — Code Quality & Fresh Verification**: Inspect edge cases/type safety, and confirm fresh passing build/test output (for `s2` worktree tasks, run `apply_slot` first, then run the full test suite on the main workspace to verify integration).
3. **Mandatory Fallback Alert to User**: Whenever `fallback_reason` is non-empty (or `model_used` fell back from the free primary model), ALWAYS include a clear 1-line warning in your visible reply to the user stating the fallback `model_used` and the cooldown reason/expiry (so the user never gets surprised by paid fallback usage).

- **If `summary` starts with `CHECKPOINT:`** (60s graceful wrap-up before `turnTimeoutSec`): inspect the partial progress in `delta_markdown` and `git diff`; either append Round N+1 (`tunnel_append_md` → `tunnel_send_ok`) for the remaining items on the same warm session, or finish the small remainder directly on Neon and `close` without wasting work.
- **If timed out or inaccurate**: do NOT retry the same broad brief — split into smaller slices or finish the tricky part directly on Neon.
- **If small revisions needed**:
  1. Call `tunnel_append_md(task_id, workspace, content)` with concise English review feedback.
  2. Call `tunnel_send_ok(task_id, workspace)` to start the next round (reuses the warm OpenCode session automatically) and repeat Step 3.
- **If satisfied**:
  - For `s2` worktree tasks: apply via `tunnel_manage_tasks(action="apply_slot", workspace=..., slot="s2")` (or `discard_slot` if rejected) and verify integrated tests.
  - Call `tunnel_manage_tasks(action="close", task_id=..., workspace=..., verdict="approved")` and move directly into the next planned slice!

## Troubleshooting, Quota, Sessions & Manual Compaction
- Check active cooldowns, timeouts & effective slot cap: `tunnel_manage_tasks(action="quota_status")`.
- Reset free-model cooldown manually: `tunnel_manage_tasks(action="clear_cooldown")`.
- Inspect/reset sticky workspace sessions (all or per `slot`): `tunnel_manage_tasks(action="session_status" | "reset_session", workspace=..., slot?)`.
- Apply or discard `s2` persistent worktree edits: `tunnel_manage_tasks(action="apply_slot" | "discard_slot", workspace=..., slot="s2")`.
- Trigger manual session compaction anytime: `tunnel_manage_tasks(action="compact", task_id=..., workspace=...)`.
- If `status: "error"`, inspect `error` and read `log_path` before retrying.
