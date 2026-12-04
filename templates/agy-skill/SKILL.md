---
name: deepseek-tunnel
description: >-
  Delegate implementation, multi-file edits, tests, refactoring, or heavy analysis
  to DeepSeek on OpenCode via mcp-tunnel to save Neon tokens while Neon remains
  lead architect and reviewer. Use when handing off work to DeepSeek, iterating
  on a tunnel Markdown spec, or checking DeepSeek's status/quota fallback.
---

# DeepSeek Tunnel Workflow (Neon Lead ⇄ DeepSeek Support)

Use `mcp-tunnel` to offload heavy coding/analysis to DeepSeek (`opencode/deepseek-v4.1-flash-free` with automatic fallback to `deepseek/deepseek-flash` on quota/rate-limit) while keeping Neon focused on architecture, verification, and final approval.

## Mandatory Language & Cache-Hit Rules (Token Savings)
- **Always communicate with DeepSeek strictly in concise English** across `tunnel_create_task`, `tunnel_append_md`, and `tunnel_send_ok` (even when chatting with the user in Vietnamese).
- **Preserve Prompt Cache (No Unnecessary New Sessions)**:
  - For closely related follow-ups in the same conversation, prefer appending another round to the **same open task** (`tunnel_append_md` → `tunnel_send_ok`) instead of opening new tasks.
  - When creating a new task in the same workspace, `mcp-tunnel` **automatically reuses the warm sticky OpenCode session** per `(workspace, model)` (`<workspace>/.tunnel/.state/sessions.json`) and sends a shorter continuation prompt so KV cache stays warm and avoids 429 rate-limit spikes.
  - **Do NOT set `fresh_session: true`** unless explicitly resetting an unrelated context or recovering from a corrupted session.

## When to Use
- Implementing features, boilerplate, multi-file refactors, test suites, docs, or long code exploration.
- Skip for trivial 1-2 line edits or quick direct questions where delegating costs more than answering directly.

## Step-by-Step Procedure

### 1. Create Task & Initial Markdown Spec (Concise English)
Call `tunnel_create_task` with:
- `workspace`: absolute path of the active project workspace
- `title`: short English task title
- `content`: concise English brief using this template:

```markdown
### Goal
- <1–3 bullet points describing exact goal>
### Relevant Files
- `<relative/path>` — <brief note>
### Acceptance Criteria
- [ ] <verifiable criterion 1>
- [ ] <verifiable criterion 2>
### Constraints
- <what NOT to touch or break>
```

### 2. Trigger DeepSeek in Background
Call `tunnel_send_ok(task_id, workspace, summary?)` (English summary).
- `mcp-tunnel` automatically runs `opencode run --auto` in the background, prioritizing `opencode/deepseek-v4.1-flash-free` and falling back to `deepseek/deepseek-flash` if rate-limited (429/quota).
- **Proactive Auto-Compact**: After each turn completes, if DeepSeek's session context reaches **>= 75%** of `TUNNEL_CONTEXT_LIMIT` (default 150k / 200k tokens), `mcp-tunnel` automatically triggers `opencode api session.compact` in the background so the next round stays fast and never stalls at the 200k limit.

### 3. Wait for DeepSeek's `ok` (Delta-Only)
Call `tunnel_wait_reply(task_id, workspace, timeout_sec=45)`:
- If `ready: false` and `pid_alive: true`, call `tunnel_wait_reply` again until `ready: true`.
- When `ready: true`, inspect `delta_markdown` (contains ONLY the newly appended English report), `model_used`, `fallback_reason`, `context_tokens`, `context_usage_pct`, and `compaction_triggered`.

### 4. Review, Verify, and Either Iterate or Close
- Verify the files DeepSeek listed (read changed files / run key tests if needed).
- **If revisions needed**:
  1. Call `tunnel_append_md(task_id, workspace, content)` with concise English review feedback.
  2. Call `tunnel_send_ok(task_id, workspace)` to start the next round (reuses DeepSeek's OpenCode session automatically).
  3. Wait with `tunnel_wait_reply`.
- **If satisfied**:
  - Call `tunnel_manage_tasks(action="close", task_id=..., workspace=..., verdict="approved")`.

## Troubleshooting, Quota, Sessions & Manual Compaction
- Check active cooldowns & context settings: `tunnel_manage_tasks(action="quota_status")`.
- Reset free-model cooldown manually: `tunnel_manage_tasks(action="clear_cooldown")`.
- Inspect/reset sticky workspace sessions: `tunnel_manage_tasks(action="session_status" | "reset_session", workspace=...)`.
- Trigger manual session compaction anytime: `tunnel_manage_tasks(action="compact", task_id=..., workspace=...)`.
- If `status: "error"`, inspect `error` and read `log_path` before retrying.
