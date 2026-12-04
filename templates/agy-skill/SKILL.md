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

## When to Use
- Implementing features, boilerplate, multi-file refactors, test suites, docs, or long code exploration.
- Skip for trivial 1-2 line edits or quick direct questions where delegating costs more than answering directly.

## Step-by-Step Procedure

### 1. Create Task & Initial Markdown Spec
Call `tunnel_create_task` with:
- `workspace`: absolute path of the active project workspace
- `title`: short task title
- `content`: concise structured brief using this template:

```markdown
### Mục tiêu
- <1–3 bullet points describing exact goal>
### File liên quan
- `<relative/path>` — <brief note>
### Tiêu chí nghiệm thu
- [ ] <verifiable criterion 1>
- [ ] <verifiable criterion 2>
### Ràng buộc
- <what NOT to touch or break>
```

### 2. Trigger DeepSeek in Background
Call `tunnel_send_ok(task_id, workspace, summary?)`.
- `mcp-tunnel` automatically runs `opencode run --auto` in the background, prioritizing `opencode/deepseek-v4.1-flash-free` and falling back to `deepseek/deepseek-flash` if rate-limited (429/quota).

### 3. Wait for DeepSeek's `ok` (Delta-Only)
Call `tunnel_wait_reply(task_id, workspace, timeout_sec=45)`:
- If `ready: false` and `pid_alive: true`, call `tunnel_wait_reply` again until `ready: true`.
- When `ready: true`, read `delta_markdown` (contains ONLY the newly appended DeepSeek report), `model_used`, and `fallback_reason`.

### 4. Review, Verify, and Either Iterate or Close
- Verify the files DeepSeek listed (read changed files / run key tests if needed).
- **If revisions needed**:
  1. Call `tunnel_append_md(task_id, workspace, content)` with concise, specific review feedback.
  2. Call `tunnel_send_ok(task_id, workspace)` to start the next round (reuses DeepSeek's OpenCode session automatically).
  3. Wait with `tunnel_wait_reply`.
- **If satisfied**:
  - Call `tunnel_manage_tasks(action="close", task_id=..., workspace=..., verdict="approved")`.

## Troubleshooting & Quota Checks
- Check active cooldowns: `tunnel_manage_tasks(action="quota_status")`.
- Reset free-model cooldown manually: `tunnel_manage_tasks(action="clear_cooldown")`.
- If `status: "error"`, inspect `error` and read `log_path` before retrying.
