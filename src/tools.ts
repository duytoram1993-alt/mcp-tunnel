import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { loadLiveConfig } from "./config.js";
import {
  appendMarkdownTurn,
  formatTurnBlock,
  getFileSize,
  readMarkdownSlice,
} from "./markdown.js";
import { isPidAlive, OpencodeRunner } from "./opencode-runner.js";
import { TunnelStore } from "./store.js";
import type { TunnelConfig, TunnelRole, TunnelSlot } from "./types.js";
import {
  applySlotToWorkspace,
  discardSlotChanges,
  getWorktreeStatus,
} from "./worktree.js";

function okJson(data: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(data, null, 2),
      },
    ],
  };
}

function errText(message: string) {
  return {
    isError: true,
    content: [{ type: "text" as const, text: message }],
  };
}

export function registerTunnelTools(
  server: McpServer,
  config: TunnelConfig,
  store: TunnelStore,
  runner: OpencodeRunner
): void {
  const defaultRole: TunnelRole = config.role;

  // 1. tunnel_create_task
  server.tool(
    "tunnel_create_task",
    "Create a new tunnel task and initial Markdown spec in <workspace>/.tunnel/<task_id>.md.",
    {
      workspace: z
        .string()
        .describe("Absolute path to the project workspace directory."),
      title: z.string().min(1).describe("Short task title."),
      content: z
        .string()
        .min(1)
        .describe("Initial Round 1 Markdown instructions for DeepSeek."),
      task_id: z
        .string()
        .optional()
        .describe("Optional custom task ID (auto-generated if omitted)."),
      max_rounds: z
        .number()
        .int()
        .min(1)
        .max(20)
        .optional()
        .describe("Max handoff rounds (default from config, 5)."),
      slot: z
        .enum(["auto", "s1", "s2"])
        .optional()
        .describe("Execution slot (default 'auto': always uses s1 when idle, opens s2 only when s1 is busy)."),
      isolation: z
        .enum(["auto", "shared", "worktree"])
        .optional()
        .describe("Workspace isolation (default 'auto': s1 shared, s2 read-only shared, s2 write persistent worktree in Git repos)."),
      read_only: z
        .boolean()
        .optional()
        .describe("Set true for read-only audit/research tasks (allows s2 shared without worktree)."),
      owned_paths: z
        .array(z.string())
        .optional()
        .describe("Relative paths owned by this task (enforced for concurrent shared-mode writes)."),
    },
    async (args) => {
      try {
        const live = loadLiveConfig(config);
        if (defaultRole === "neon" && !live.enabled) {
          return errText(
            "mcp-tunnel is currently PAUSED by the user in the MCP-Tunnel Dashboard UI. Handle this task directly on Neon."
          );
        }
        const task = await store.createTask({
          workspace: args.workspace,
          title: args.title,
          content: args.content,
          taskId: args.task_id,
          maxRounds: args.max_rounds,
          slot: args.slot,
          isolation: args.isolation,
          readOnly: args.read_only,
          ownedPaths: args.owned_paths,
        });
        return okJson({
          task_id: task.taskId,
          status: task.status,
          round: task.round,
          requested_slot: task.requestedSlot,
          isolation: task.isolation,
          read_only: task.readOnly,
          md_path: task.mdPath,
          next_step: `Call tunnel_send_ok(task_id="${task.taskId}", workspace="${task.workspace}") to dispatch to DeepSeek.`,
        });
      } catch (err) {
        return errText(`tunnel_create_task failed: ${(err as Error).message}`);
      }
    }
  );

  // 2. tunnel_append_md
  server.tool(
    "tunnel_append_md",
    "Safely append a structured turn section to the task Markdown file (locked, append-only).",
    {
      task_id: z.string().min(1).describe("Tunnel task ID."),
      content: z.string().min(1).describe("Markdown body to append."),
      workspace: z.string().optional().describe("Project workspace path."),
      heading: z.string().optional().describe("Optional custom section heading."),
      role: z
        .enum(["neon", "deepseek"])
        .optional()
        .describe("Sender role (defaults to server TUNNEL_ROLE)."),
    },
    async (args) => {
      try {
        const sender: TunnelRole = args.role ?? defaultRole;
        const receiver: TunnelRole = sender === "neon" ? "deepseek" : "neon";
        const task = await store.getTask(args.task_id, args.workspace);

        const nextRound =
          sender === "neon" && task.status === "waiting_review"
            ? task.round + 1
            : task.round;

        const block = formatTurnBlock({
          round: nextRound,
          from: sender,
          to: receiver,
          status: "appended",
          heading: args.heading,
          body: args.content,
          modelUsed: sender === "deepseek" ? task.activeRun?.model : undefined,
        });

        const { oldSize, newSize } = await appendMarkdownTurn(
          task.mdPath,
          block
        );

        await store.updateTask(task.taskId, task.workspace, (s) => ({
          ...s,
          lastReadOffsetByRole: {
            ...s.lastReadOffsetByRole,
            [sender]: newSize,
          },
        }));

        return okJson({
          task_id: task.taskId,
          md_path: task.mdPath,
          round: nextRound,
          appended_bytes: newSize - oldSize,
          total_bytes: newSize,
        });
      } catch (err) {
        return errText(`tunnel_append_md failed: ${(err as Error).message}`);
      }
    }
  );

  // 3. tunnel_send_ok
  server.tool(
    "tunnel_send_ok",
    "Send 'ok' handoff signal. As Neon: spawns OpenCode (DeepSeek) in background with auto quota fallback. As DeepSeek: notifies Neon that work is ready for review.",
    {
      task_id: z.string().min(1).describe("Tunnel task ID."),
      workspace: z.string().optional().describe("Project workspace path."),
      summary: z
        .string()
        .optional()
        .describe("Short 1-line summary or note for the other agent."),
      role: z
        .enum(["neon", "deepseek"])
        .optional()
        .describe("Sender role (defaults to server TUNNEL_ROLE)."),
      model: z
        .string()
        .optional()
        .describe("Optional model override (Neon side only)."),
      fresh_session: z
        .boolean()
        .optional()
        .describe("Start a fresh OpenCode session instead of resuming."),
      slot: z
        .enum(["auto", "s1", "s2"])
        .optional()
        .describe("Optional slot override (Neon side only)."),
      isolation: z
        .enum(["auto", "shared", "worktree"])
        .optional()
        .describe("Optional isolation override (Neon side only)."),
      read_only: z
        .boolean()
        .optional()
        .describe("Optional read-only flag override (Neon side only)."),
      owned_paths: z
        .array(z.string())
        .optional()
        .describe("Optional owned_paths override (Neon side only)."),
    },
    async (args) => {
      try {
        const sender: TunnelRole = args.role ?? defaultRole;

        if (sender === "neon") {
          const { task, plannedModels, skippedCooldowns } =
            await runner.dispatchInBackground({
              taskId: args.task_id,
              workspace: args.workspace,
              note: args.summary,
              overrideModel: args.model,
              freshSession: args.fresh_session,
              slot: args.slot,
              isolation: args.isolation,
              readOnly: args.read_only,
              ownedPaths: args.owned_paths,
            });

          return okJson({
            ok: true,
            task_id: task.taskId,
            status: task.status,
            round: task.round,
            slot: task.slot,
            resolved_isolation: task.resolvedIsolation,
            execution_cwd: task.executionCwd,
            worktree_branch: task.worktreeBranch,
            planned_models: plannedModels,
            skipped_cooldowns: skippedCooldowns,
            md_path: task.mdPath,
            log_path: task.logPath,
            next_step: `Launch background --wait for task_id="${task.taskId}" (or call tunnel_wait_reply) to receive the new Markdown delta.`,
          });
        }

        // sender === "deepseek"
        const current = await store.getTask(args.task_id, args.workspace);
        const mdSize = await getFileSize(current.mdPath);
        const modelUsed =
          current.activeRun?.model ?? current.lastModelUsed ?? config.modelChain[0];

        const updated = await store.updateTask(
          current.taskId,
          current.workspace,
          (s) => ({
            ...s,
            status: "waiting_review",
            lastModelUsed: modelUsed,
            lastReadOffsetByRole: {
              ...s.lastReadOffsetByRole,
              deepseek: mdSize,
            },
            lastAck: {
              by: "deepseek",
              at: new Date().toISOString(),
              round: s.round,
              summary: args.summary?.trim() || "ok",
              autoAck: false,
              modelUsed,
              fallbackReason: s.fallbackReason,
            },
          })
        );

        return okJson({
          ok: true,
          task_id: updated.taskId,
          status: updated.status,
          round: updated.round,
          notified: "neon",
          md_path: updated.mdPath,
        });
      } catch (err) {
        return errText(`tunnel_send_ok failed: ${(err as Error).message}`);
      }
    }
  );

  // 4. tunnel_wait_reply
  server.tool(
    "tunnel_wait_reply",
    "Wait (short window, default 45s) for DeepSeek's 'ok' signal and return ONLY the newly appended Markdown delta.",
    {
      task_id: z.string().min(1).describe("Tunnel task ID."),
      workspace: z.string().optional().describe("Project workspace path."),
      timeout_sec: z
        .number()
        .int()
        .min(5)
        .max(120)
        .optional()
        .describe("Wait window in seconds (default 45 to avoid MCP timeout)."),
    },
    async (args) => {
      try {
        const timeoutMs = (args.timeout_sec ?? 45) * 1000;
        const { matched, state } = await store.waitForState(
          args.task_id,
          args.workspace,
          (s) => s.status !== "running_support",
          timeoutMs
        );

        if (!matched && state.status === "running_support") {
          const alive = isPidAlive(state.activeRun?.pid);
          return okJson({
            ready: false,
            status: state.status,
            round: state.round,
            model: state.activeRun?.model,
            pid_alive: alive,
            started_at: state.activeRun?.startedAt,
            log_path: state.logPath,
            hint: alive
              ? "DeepSeek is still running. Call tunnel_wait_reply again to keep waiting."
              : "Process appears inactive; check log_path or call tunnel_wait_reply once more.",
          });
        }

        if (state.status === "error") {
          return okJson({
            ready: true,
            status: "error",
            round: state.round,
            error: state.lastError,
            fallback_reason: state.fallbackReason,
            log_path: state.logPath,
            md_path: state.mdPath,
          });
        }

        // waiting_review / closed / draft -> return delta since Neon's last read offset
        const startOffset = state.lastReadOffsetByRole.neon ?? 0;
        const { content, totalBytes, truncated } = await readMarkdownSlice(
          state.mdPath,
          startOffset
        );

        await store.updateTask(state.taskId, state.workspace, (s) => ({
          ...s,
          lastReadOffsetByRole: {
            ...s.lastReadOffsetByRole,
            neon: totalBytes,
          },
        }));

        let worktreeChangedFiles: string[] | undefined;
        if (state.resolvedIsolation === "worktree" && state.executionCwd) {
          try {
            const wtStatus = await getWorktreeStatus(state.executionCwd);
            worktreeChangedFiles = wtStatus.changedFiles;
          } catch {
            // Best-effort status inspection
          }
        }

        const live = loadLiveConfig(config);
        return okJson({
          ready: true,
          status: state.status,
          round: state.round,
          slot: state.slot ?? "s1",
          resolved_isolation: state.resolvedIsolation ?? "shared",
          execution_cwd: state.executionCwd ?? state.workspace,
          worktree_branch: state.worktreeBranch,
          worktree_changed_files: worktreeChangedFiles,
          model_used: state.lastAck?.modelUsed ?? state.lastModelUsed,
          fallback_reason:
            state.lastAck?.fallbackReason ?? state.fallbackReason,
          auto_ack: state.lastAck?.autoAck ?? false,
          summary: state.lastAck?.summary,
          session_id: state.sessionId,
          session_reused:
            state.lastAck?.sessionReused ?? state.sessionReused,
          context_tokens: state.lastContextTokens,
          context_limit: live.contextLimit,
          context_usage_pct: state.lastContextUsagePct,
          compaction_triggered:
            state.lastAck?.compactionTriggered ?? state.compactionTriggered,
          md_path: state.mdPath,
          delta_truncated: truncated,
          delta_markdown: content,
        });
      } catch (err) {
        return errText(`tunnel_wait_reply failed: ${(err as Error).message}`);
      }
    }
  );

  // 5. tunnel_read_task
  server.tool(
    "tunnel_read_task",
    "Read the task Markdown (default: only new delta since your role's last read, or full file when only_new=false).",
    {
      task_id: z.string().min(1).describe("Tunnel task ID."),
      workspace: z.string().optional().describe("Project workspace path."),
      only_new: z
        .boolean()
        .optional()
        .describe("If true (default), return only content added since last read."),
      role: z
        .enum(["neon", "deepseek"])
        .optional()
        .describe("Reader role (defaults to server TUNNEL_ROLE)."),
    },
    async (args) => {
      try {
        const reader: TunnelRole = args.role ?? defaultRole;
        const onlyNew = args.only_new ?? true;
        const task = await store.getTask(args.task_id, args.workspace);
        const fromOffset = onlyNew ? (task.lastReadOffsetByRole[reader] ?? 0) : 0;

        const { content, totalBytes, truncated } = await readMarkdownSlice(
          task.mdPath,
          fromOffset
        );

        await store.updateTask(task.taskId, task.workspace, (s) => ({
          ...s,
          lastReadOffsetByRole: {
            ...s.lastReadOffsetByRole,
            [reader]: totalBytes,
          },
        }));

        return okJson({
          task_id: task.taskId,
          title: task.title,
          workspace: task.workspace,
          md_path: task.mdPath,
          status: task.status,
          round: task.round,
          only_new: onlyNew,
          truncated,
          markdown: content,
        });
      } catch (err) {
        return errText(`tunnel_read_task failed: ${(err as Error).message}`);
      }
    }
  );

  // 6. tunnel_manage_tasks
  server.tool(
    "tunnel_manage_tasks",
    "Manage tunnel tasks, parallel worktree slots, sessions, and quota state.",
    {
      action: z
        .enum([
          "list",
          "status",
          "close",
          "compact",
          "session_status",
          "reset_session",
          "apply_slot",
          "discard_slot",
          "quota_status",
          "clear_cooldown",
        ])
        .describe("Management action to perform."),
      task_id: z
        .string()
        .optional()
        .describe("Required for 'status', 'close', and 'compact'."),
      workspace: z.string().optional().describe("Workspace path (required for session/slot actions)."),
      slot: z
        .enum(["s1", "s2"])
        .optional()
        .describe("Target slot for 'reset_session', 'apply_slot', or 'discard_slot' (defaults to 's2' for worktree actions)."),
      status_filter: z
        .enum(["draft", "running_support", "waiting_review", "closed", "error"])
        .optional()
        .describe("Optional filter for 'list'."),
      verdict: z
        .string()
        .optional()
        .describe("Final verdict note when action='close' (e.g., 'approved')."),
      model: z
        .string()
        .optional()
        .describe("Specific model to clear when action='clear_cooldown' or 'reset_session'."),
    },
    async (args) => {
      try {
        switch (args.action) {
          case "list": {
            const tasks = await store.listTasks({
              workspace: args.workspace,
              status: args.status_filter,
            });
            return okJson({ count: tasks.length, tasks });
          }
          case "status": {
            if (!args.task_id) {
              return errText("task_id is required for action='status'");
            }
            const task = await store.getTask(args.task_id, args.workspace);
            return okJson({
              ...task,
              active_pid_alive: isPidAlive(task.activeRun?.pid),
            });
          }
          case "close": {
            if (!args.task_id) {
              return errText("task_id is required for action='close'");
            }
            const verdict = args.verdict?.trim() || "approved";
            const task = await store.getTask(args.task_id, args.workspace);
            const block = formatTurnBlock({
              round: task.round,
              from: defaultRole,
              to: defaultRole === "neon" ? "deepseek" : "neon",
              status: "closed",
              heading: `Task Closed — ${verdict}`,
              body: `Verdict: **${verdict}**`,
            });
            await appendMarkdownTurn(task.mdPath, block);
            const updated = await store.updateTask(
              task.taskId,
              task.workspace,
              (s) => ({
                ...s,
                status: "closed",
                verdict,
                activeRun: undefined,
              })
            );
            return okJson({
              task_id: updated.taskId,
              status: updated.status,
              verdict: updated.verdict,
              md_path: updated.mdPath,
            });
          }
          case "compact": {
            if (!args.task_id) {
              return errText("task_id is required for action='compact'");
            }
            const task = await store.getTask(args.task_id, args.workspace);
            if (!task.sessionId) {
              return errText(
                `Task "${task.taskId}" has no sessionId to compact yet.`
              );
            }
            const compacted = await runner.triggerSessionCompact(
              task.sessionId,
              task.logPath
            );
            if (!compacted) {
              return errText(
                `Session compact failed for "${task.sessionId}"; see ${task.logPath}`
              );
            }
            const updated = await store.updateTask(
              task.taskId,
              task.workspace,
              (s) => ({
                ...s,
                lastCompactedAt: new Date().toISOString(),
                compactionTriggered: true,
              })
            );
            return okJson({
              task_id: updated.taskId,
              session_id: task.sessionId,
              compacted: true,
              last_compacted_at: updated.lastCompactedAt,
            });
          }
          case "session_status": {
            if (!args.workspace) {
              return errText("workspace is required for action='session_status'");
            }
            const sessions = await store.getWorkspaceSessions(args.workspace);
            return okJson({
              workspace: args.workspace,
              sessions: sessions.byModel,
              sessions_by_slot: sessions.bySlotModel ?? {},
            });
          }
          case "reset_session": {
            if (!args.workspace) {
              return errText("workspace is required for action='reset_session'");
            }
            const sessions = await store.clearWorkspaceSession(
              args.workspace,
              args.model,
              args.slot
            );
            return okJson({
              workspace: args.workspace,
              cleared_slot: args.slot ?? "all",
              cleared_model: args.model ?? "all",
              sessions: sessions.byModel,
              sessions_by_slot: sessions.bySlotModel ?? {},
            });
          }
          case "apply_slot": {
            if (!args.workspace) {
              return errText("workspace is required for action='apply_slot'");
            }
            const targetSlot: TunnelSlot = args.slot ?? "s2";
            const result = await applySlotToWorkspace(args.workspace, targetSlot);
            return okJson({
              workspace: args.workspace,
              slot: targetSlot,
              ...result,
            });
          }
          case "discard_slot": {
            if (!args.workspace) {
              return errText("workspace is required for action='discard_slot'");
            }
            const targetSlot: TunnelSlot = args.slot ?? "s2";
            const result = await discardSlotChanges(args.workspace, targetSlot);
            return okJson({
              workspace: args.workspace,
              slot: targetSlot,
              ...result,
            });
          }
          case "quota_status": {
            const live = loadLiveConfig(config);
            const quota = await store.getQuotaState();
            const slotInfo = await runner.getEffectiveMaxSlots();
            return okJson({
              enabled: live.enabled,
              model_chain: live.modelChain,
              allow_paid_fallback: live.allowPaidFallback,
              free_cooldown_minutes: live.freeCooldownMinutes,
              context_limit: live.contextLimit,
              compact_threshold: live.compactThreshold,
              turn_timeout_sec: live.turnTimeoutSec,
              idle_timeout_sec: live.idleTimeoutSec,
              max_slots: slotInfo.maxSlots,
              effective_max_slots: slotInfo.effectiveMaxSlots,
              slot_throttled_reason: slotInfo.throttledReason,
              cooldowns: quota.cooldowns,
            });
          }
          case "clear_cooldown": {
            const quota = await store.clearCooldown(args.model);
            return okJson({
              cleared: args.model ?? "all",
              cooldowns: quota.cooldowns,
            });
          }
        }
      } catch (err) {
        return errText(`tunnel_manage_tasks failed: ${(err as Error).message}`);
      }
    }
  );
}
