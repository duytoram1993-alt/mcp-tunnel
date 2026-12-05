#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { readMarkdownSlice } from "./markdown.js";
import { isPidAlive, OpencodeRunner } from "./opencode-runner.js";
import { TunnelStore } from "./store.js";
import { registerTunnelTools } from "./tools.js";
import { getWorktreeStatus } from "./worktree.js";

function argValue(argv: string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < argv.length) {
    return argv[idx + 1];
  }
  const prefix = `${flag}=`;
  const hit = argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : undefined;
}

function printJson(data: unknown): void {
  process.stdout.write(`${JSON.stringify(data)}\n`);
}

async function runWaitMode(argv: string[]): Promise<number> {
  const taskId = argValue(argv, "--wait");
  if (!taskId) {
    process.stderr.write("[mcp-tunnel] --wait requires a task_id\n");
    return 1;
  }

  const workspace = argValue(argv, "--workspace");
  const rawTimeout = Number(argValue(argv, "--timeout") ?? 600);
  const timeoutSec = Number.isFinite(rawTimeout)
    ? Math.min(3600, Math.max(5, rawTimeout))
    : 600;

  const config = loadConfig(argv);
  const store = new TunnelStore(config);

  try {
    const { matched, state } = await store.waitForState(
      taskId,
      workspace,
      (s) => s.status !== "running_support",
      timeoutSec * 1000
    );

    if (!matched && state.status === "running_support") {
      printJson({
        ready: false,
        status: "running_support",
        task_id: state.taskId,
        round: state.round,
        model: state.activeRun?.model,
        pid_alive: isPidAlive(state.activeRun?.pid),
        log_path: state.logPath,
      });
      return 2;
    }

    if (state.status === "error") {
      printJson({
        ready: true,
        status: "error",
        task_id: state.taskId,
        round: state.round,
        error: state.lastError,
        fallback_reason: state.fallbackReason,
        log_path: state.logPath,
        md_path: state.mdPath,
      });
      return 1;
    }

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

    printJson({
      ready: true,
      status: state.status,
      task_id: state.taskId,
      round: state.round,
      slot: state.slot ?? "s1",
      resolved_isolation: state.resolvedIsolation ?? "shared",
      execution_cwd: state.executionCwd ?? state.workspace,
      worktree_branch: state.worktreeBranch,
      worktree_changed_files: worktreeChangedFiles,
      model_used: state.lastAck?.modelUsed ?? state.lastModelUsed,
      fallback_reason: state.lastAck?.fallbackReason ?? state.fallbackReason,
      auto_ack: state.lastAck?.autoAck ?? false,
      summary: state.lastAck?.summary,
      session_id: state.sessionId,
      session_reused: state.lastAck?.sessionReused ?? state.sessionReused,
      context_tokens: state.lastContextTokens,
      context_limit: config.contextLimit,
      context_usage_pct: state.lastContextUsagePct,
      compaction_triggered:
        state.lastAck?.compactionTriggered ?? state.compactionTriggered,
      md_path: state.mdPath,
      delta_truncated: truncated,
      delta_markdown: content,
    });
    return 0;
  } catch (err) {
    process.stderr.write(
      `[mcp-tunnel] --wait failed: ${(err as Error).message}\n`
    );
    return 1;
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes("--wait") || argv.some((a) => a.startsWith("--wait="))) {
    process.exit(await runWaitMode(argv));
  }

  const config = loadConfig(argv);
  const store = new TunnelStore(config);
  const runner = new OpencodeRunner(config, store);

  const server = new McpServer({
    name: "mcp-tunnel",
    version: "1.0.0",
  });

  registerTunnelTools(server, config, store, runner);

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(`[mcp-tunnel] fatal error: ${(err as Error).stack || err}\n`);
  process.exit(1);
});
