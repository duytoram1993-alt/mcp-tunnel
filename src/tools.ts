import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  appendMarkdownTurn,
  formatTurnBlock,
  getFileSize,
  readMarkdownSlice,
} from "./markdown.js";
import { isPidAlive, OpencodeRunner } from "./opencode-runner.js";
import { TunnelStore } from "./store.js";
import type { TunnelConfig, TunnelRole } from "./types.js";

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
    },
    async (args) => {
      try {
        const task = await store.createTask({
          workspace: args.workspace,
          title: args.title,
          content: args.content,
          taskId: args.task_id,
          maxRounds: args.max_rounds,
        });
        return okJson({
          task_id: task.taskId,
          status: task.status,
          round: task.round,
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
            });

          return okJson({
            ok: true,
            task_id: task.taskId,
            status: task.status,
            round: task.round,
            planned_models: plannedModels,
            skipped_cooldowns: skippedCooldowns,
            md_path: task.mdPath,
            log_path: task.logPath,
            next_step: `Call tunnel_wait_reply(task_id="${task.taskId}", workspace="${task.workspace}") to wait for DeepSeek's ok and get only the new Markdown delta.`,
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

        return okJson({
          ready: true,
          status: state.status,
          round: state.round,
          model_used: state.lastAck?.modelUsed ?? state.lastModelUsed,
          fallback_reason:
            state.lastAck?.fallbackReason ?? state.fallbackReason,
          auto_ack: state.lastAck?.autoAck ?? false,
          summary: state.lastAck?.summary,
          session_id: state.sessionId,
          session_reused:
            state.lastAck?.sessionReused ?? state.sessionReused,
          context_tokens: state.lastContextTokens,
          context_limit: config.contextLimit,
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
    "Manage tunnel tasks and quota state: list tasks, inspect status, close a task, compact a task session, view/reset workspace sticky sessions, view quota cooldowns, or clear cooldowns.",
    {
      action: z
        .enum([
          "list",
          "status",
          "close",
          "compact",
          "session_status",
          "reset_session",
          "quota_status",
          "clear_cooldown",
        ])
        .describe("Management action to perform."),
      task_id: z
        .string()
        .optional()
        .describe("Required for 'status', 'close', and 'compact'."),
      workspace: z.string().optional().describe("Optional workspace filter/path."),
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
        .describe("Specific model to clear when action='clear_cooldown'."),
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
            });
          }
          case "reset_session": {
            if (!args.workspace) {
              return errText("workspace is required for action='reset_session'");
            }
            const sessions = await store.clearWorkspaceSession(
              args.workspace,
              args.model
            );
            return okJson({
              workspace: args.workspace,
              cleared: args.model ?? "all",
              sessions: sessions.byModel,
            });
          }
          case "quota_status": {
            const quota = await store.getQuotaState();
            return okJson({
              model_chain: config.modelChain,
              allow_paid_fallback: config.allowPaidFallback,
              free_cooldown_minutes: config.freeCooldownMinutes,
              context_limit: config.contextLimit,
              compact_threshold: config.compactThreshold,
              turn_timeout_sec: config.turnTimeoutSec,
              idle_timeout_sec: config.idleTimeoutSec,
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
