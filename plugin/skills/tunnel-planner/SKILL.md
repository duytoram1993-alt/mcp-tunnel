---
name: tunnel-planner
description: >-
  Decompose multi-step or ambiguous engineering requests into atomic, testable
  slices and decide the optimal execution route (Neon direct vs OpenCode Free
  vs stronger OpenCode model vs 2-slot parallel s1+s2) before delegating via
  mcp-tunnel. Use before coding whenever a task spans multiple files, modules,
  or phases, or when deciding whether to delegate or run 2 slots in parallel.
---

# Tunnel Planner (Task Decomposition & Model Routing)

Distilled from **Superpowers** (`writing-plans`, `dispatching-parallel-agents`) and **delegate-router** ("One agent thinks, another types") — adapted specifically for `mcp-tunnel`'s sticky-session cache (~98% hit rate) and 2-slot worktree architecture.

## 1. The Four Delegation Gates (Pass ALL 4 to Delegate)

Before routing any slice to OpenCode via `mcp-tunnel`, verify all 4 gates:
1. **Bulk**: Worth offloading (≥ ~40 lines changed, multiple test cases, or ≥ 1–2 min of work). Never delegate 1–2 line edits or quick lookups.
2. **Decided**: Architecture, interfaces, function signatures, and exact file paths are ALREADY decided by Neon. Workers execute decisions; Neon makes them.
3. **Verifiable**: Has a concrete checkable command (`npm test`, `tsc --noEmit`, targeted test file, or exact diff assertions).
4. **Contained**: Scoped to **1–3 files** (or 1 isolated module) with clear boundaries so the worker finishes fast without sprawling exploration.

### Never-Delegate List (Keep on Neon — 6 Exceptions)
1. Unknown-root-cause / multi-layer debugging or race conditions
2. Architecture design, API contract design, or ambiguous requirements
3. Security-critical code (auth, credentials, permissions, payment/billing logic)
4. Destructive git / deployment / infra operations
5. Trivial changes under ~40 lines (or pure docs/configs) where handoff overhead exceeds direct work
6. Dashboard is `PAUSED`, MCP server is unavailable, or OpenCode timed out / returned inaccurate output on this slice

## 2. Model Routing Rubric (3 Tiers)

| Tier | Route | Best For |
| :--- | :--- | :--- |
| **Tier 0 — Host** | **Neon Direct** | Planning, architecture, debugging, security/auth, trivial edits, final review/integration |
| **Tier 1 — Default Support** | **Dashboard Primary** (default `opencode/deepseek-v4.1-flash-free`, auto-fallback on 429) | Decided CRUD, unit tests, localized refactors (1–3 files), i18n, boilerplate, schemas, docs, read-only bounded audits |
| **Tier 2 — Stronger Support** | **Explicit `model` override** (e.g. `deepseek/deepseek-v4-pro` or `deepseek/deepseek-flash`, only when user allows paid OpenCode) | Medium-complex stateful/algorithmic implementation that still passes all 4 gates when Tier 1 struggled or failed accuracy |

> Respect the user's live Dashboard settings (`~/.mcp-tunnel/config.json`). Only pass an explicit `model` override on `tunnel_send_ok` when a specific slice truly needs a different tier than the Dashboard Primary.

## 3. Atomic Slice Decomposition (Before Touching Code)

For any medium-to-large task, break work into **Atomic Slices**:
- **Right-sizing**: Smallest unit that has its own verification command and can be approved/rejected independently by Neon. Fold tiny config/helper tweaks into the slice that needs them.
- **Specify what the worker cannot guess (Contract-Only, NO hard token cap)**:
  - Exact relative file paths (`src/foo.ts`, `src/test/foo.test.ts`)
  - Exact exported names, IDs, types, function signatures, UI strings, formulas, and edge-case expectations (write as much detail as needed for brand-new UI from screenshots or tricky algorithms)
  - Exact verification command (`npm test`, `npx tsc --noEmit`, etc.)
  - Explicit "Do NOT touch" constraints (in Round 2+ on the same task, omit constraints unchanged from Round 1)
  - Avoid pasting boilerplate HTML/CSS/JS that already exists in the file: use `Mirror <exactElementId/functionName>` instead — **always name the exact anchor** (never vague *"mirror existing style"*, which risks mimicking the wrong pattern in mixed files)

### Slice Plan Format (Keep Concise)
```text
Slice 1 [s1 | Tier 1 | shared]: <1-line goal> — Files: a.ts, a.test.ts — Verify: <cmd>
Slice 2 [s1 seq -> after Slice 1]: <depends on Slice 1 interface> — Files: b.ts — Verify: <cmd>
Slice 3 [s2 parallel with Slice 1 | worktree]: <100% independent module> — Files: c.ts — Verify: <cmd>
```

## 4. Parallel Slot Decision Gate (`s1` vs `s1 + s2`)

**Default is ALWAYS 1 slot (`s1`)** to preserve single-session context continuity and minimize 429 RPM risk. Open `s2` ONLY when **ALL 3** hold:
1. **Zero dependency**: Slice B does not read or depend on Slice A's uncommitted code/types/interfaces, and touches disjoint files.
2. **Worth parallelizing**: Both slices are ≥ 1–2 min of work (do not split a 30s task across worktrees).
3. **`s1` is actively running** and the free model is not in 429 cooldown (`mcp-tunnel` auto-throttles to 1 slot on cooldown).

**Execution mapping (`isolation="auto"`, zero extra step)**:
- `s1` → main workspace (`shared`).
- `s2` read-only (`read_only=true`) → `shared` (no worktree/merge).
- `s2` write in Git repo → automatic persistent worktree (`tunnel/s2`), integrated via `apply_slot` after Neon verifies.

## 5. Handoff to Execution
Once the slice plan is ready, execute each slice using the `deepseek-tunnel` skill (English-only briefs, `--wait` background watcher, 2-stage verification before closing).
