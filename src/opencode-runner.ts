import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadLiveConfig } from "./config.js";
import {
  appendMarkdownTurn,
  formatTurnBlock,
  getFileSize,
} from "./markdown.js";
import { pathsOverlap, type TunnelStore } from "./store.js";
import type {
  IsolationMode,
  ResolvedIsolation,
  SlotInput,
  TaskState,
  TunnelConfig,
  TunnelSlot,
} from "./types.js";
import { ensurePersistentWorktree, isGitRepo } from "./worktree.js";

const QUOTA_ERROR_PATTERNS: Array<{ name: string; regex: RegExp }> = [
  { name: "http_429", regex: /\b429\b|status[=:\s]+429|too many requests/i },
  { name: "rate_limit", regex: /rate[\s_-]*limit/i },
  {
    name: "quota_exceeded",
    regex: /quota[\s_-]*(exceeded|limit|exhausted|reached)|insufficient[\s_-]*quota|exceeded.*quota/i,
  },
  {
    name: "usage_limit",
    regex: /(daily|hourly|monthly|usage|free|credit|request)[\s_-]*limit[\s_-]*(exceeded|reached)?|limit[\s_-]*exceeded/i,
  },
  {
    name: "free_tier_exhausted",
    regex: /free[\s_-]*(tier|quota|usage).*?(limit|exceeded|exhausted)|out of credits|credits?\s*exhausted/i,
  },
];

export function detectQuotaError(text: string): string | undefined {
  if (!text) return undefined;
  for (const { name, regex } of QUOTA_ERROR_PATTERNS) {
    if (regex.test(text)) {
      return name;
    }
  }
  return undefined;
}

export function isPidAlive(pid?: number): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export interface ParsedOpencodeRun {
  exitCode: number | null;
  timedOut: boolean;
  timeoutReason?: "idle" | "total";
  sessionId?: string;
  assistantText: string;
  errorMessages: string[];
  stderr: string;
  lastContextTokens?: number;
}

function buildSpawnEnv(opencodeBin: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PATH: [
      path.dirname(opencodeBin),
      path.dirname(process.execPath),
      process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
    ]
      .filter(Boolean)
      .join(":"),
  };
}

type SqliteDbCtor = new (
  dbPath: string,
  opts?: { readOnly?: boolean; timeout?: number }
) => {
  prepare(sql: string): {
    get(...args: unknown[]): Record<string, unknown> | undefined;
  };
  close(): void;
};

let sqliteDbCtorPromise: Promise<SqliteDbCtor | null> | undefined;

function loadSqliteDbCtor(): Promise<SqliteDbCtor | null> {
  if (!sqliteDbCtorPromise) {
    sqliteDbCtorPromise = import("node:sqlite")
      .then(
        (mod) =>
          (mod as unknown as { DatabaseSync?: SqliteDbCtor }).DatabaseSync ??
          null
      )
      .catch(() => null);
  }
  return sqliteDbCtorPromise;
}

// Latest DB activity for a session; undefined when DB/sqlite is unavailable (fail open).
export async function getOpencodeSessionLastUpdatedMs(
  sessionId?: string
): Promise<number | undefined> {
  const sid = sessionId?.trim();
  if (!sid) return undefined;

  const dbPath =
    process.env.OPENCODE_DB_PATH ||
    path.join(os.homedir(), ".local", "share", "opencode", "opencode.db");
  if (!fs.existsSync(dbPath)) return undefined;

  const DatabaseSync = await loadSqliteDbCtor();
  if (!DatabaseSync) return undefined;

  let db: InstanceType<SqliteDbCtor> | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1000 });
    const row = db
      .prepare(
        `SELECT MAX(t) AS last_ts FROM (
          SELECT time_updated AS t FROM session_v2 WHERE id = ?
          UNION ALL
          SELECT MAX(time_updated) AS t FROM session_part WHERE session_id = ?
        )`
      )
      .get(sid, sid);
    const raw = row?.last_ts;
    const ts =
      typeof raw === "number"
        ? raw
        : typeof raw === "bigint"
          ? Number(raw)
          : typeof raw === "string"
            ? Number(raw)
            : NaN;
    if (!Number.isFinite(ts) || ts <= 0) return undefined;
    return ts < 1e12 ? ts * 1000 : ts;
  } catch {
    return undefined;
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

export function extractJsonEventInfo(line: string): {
  sessionId?: string;
  textChunk?: string;
  errorMessage?: string;
  contextTokens?: number;
} {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return {};

  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    const part =
      obj.part && typeof obj.part === "object"
        ? (obj.part as Record<string, unknown>)
        : undefined;
    const info =
      obj.info && typeof obj.info === "object"
        ? (obj.info as Record<string, unknown>)
        : undefined;

    const sessionId =
      (typeof obj.sessionID === "string" && obj.sessionID) ||
      (typeof obj.sessionId === "string" && obj.sessionId) ||
      (typeof obj.session_id === "string" && obj.session_id) ||
      (part && typeof part.sessionID === "string" && part.sessionID) ||
      (part && typeof part.sessionId === "string" && part.sessionId) ||
      (info && typeof info.sessionID === "string" && info.sessionID) ||
      undefined;

    let textChunk: string | undefined;
    if (obj.type === "text" && part && typeof part.text === "string") {
      textChunk = part.text;
    } else if (typeof obj.text === "string" && obj.type === "text") {
      textChunk = obj.text;
    }

    let errorMessage: string | undefined;
    if (obj.type === "error" || obj.error) {
      const err = obj.error as Record<string, unknown> | string | undefined;
      if (typeof err === "string") {
        errorMessage = err;
      } else if (err && typeof err === "object") {
        const data =
          err.data && typeof err.data === "object"
            ? (err.data as Record<string, unknown>)
            : undefined;
        errorMessage =
          (typeof data?.message === "string" && data.message) ||
          (typeof err.message === "string" && err.message) ||
          (typeof err.name === "string" && err.name) ||
          JSON.stringify(err);
      } else if (typeof obj.message === "string") {
        errorMessage = obj.message;
      }
    }

    let contextTokens: number | undefined;
    if (obj.type === "step_finish" && part) {
      const tokens =
        part.tokens && typeof part.tokens === "object"
          ? (part.tokens as Record<string, unknown>)
          : undefined;
      if (tokens) {
        const cache =
          tokens.cache && typeof tokens.cache === "object"
            ? (tokens.cache as Record<string, unknown>)
            : undefined;
        const num = (value: unknown) =>
          typeof value === "number" && Number.isFinite(value) ? value : 0;
        contextTokens =
          num(tokens.input) +
          num(tokens.output) +
          num(tokens.reasoning) +
          num(cache?.read) +
          num(cache?.write);
      }
    }

    return { sessionId, textChunk, errorMessage, contextTokens };
  } catch {
    return {};
  }
}

export function buildWrapUpSteerText(
  task: Pick<TaskState, "taskId" | "round">,
  remainingSec: number
): string {
  return (
    `[TIME LIMIT WARNING: ~${remainingSec}s remaining before hard timeout for task "${task.taskId}" Round ${task.round}] ` +
    `STOP starting new work immediately. Leave files in a clean, syntactically valid state, then call \`tunnel_append_md\` with a concise English checkpoint report ` +
    `(### Summary, ### Changed Files, ### Verification, ### Review Notes — stating what is done, what remains for the next round, "- Skipped: ...", and "- Risks: ...") ` +
    `and call \`tunnel_send_ok\` with summary starting with "CHECKPOINT:" so Neon can continue in the next round or finish directly without losing progress.`
  );
}

export function buildDeepseekPrompt(
  task: TaskState,
  note?: string,
  isWarmSession = false
): string {
  const noteLine = note?.trim() ? `\nAdditional note from Neon: ${note.trim()}\n` : "";
  const cwd = task.executionCwd ?? task.workspace;
  const isWorktree = task.resolvedIsolation === "worktree" && cwd !== task.workspace;
  const cwdLine = isWorktree
    ? `Execution worktree (edit & verify files HERE, branch ${task.worktreeBranch ?? "tunnel/s2"}): ${cwd}`
    : "";
  const modeLines: string[] = [];
  if (task.readOnly) {
    modeLines.push(`Mode: READ-ONLY. Do NOT create, edit, or delete any repository files.`);
  } else if (task.ownedPaths && task.ownedPaths.length > 0 && !isWorktree) {
    modeLines.push(
      `Parallel shared-workspace scope — ONLY edit inside: ${task.ownedPaths.join(", ")}. Avoid running full builds that overwrite shared dist/.`
    );
  }

  if (isWarmSession) {
    return [
      `Continue as the Support agent (DeepSeek) on slot ${task.slot ?? "s1"} for task "${task.taskId}" (Round ${task.round}).`,
      `Workspace (pass to tunnel MCP tools): ${task.workspace}`,
      cwdLine,
      `Markdown handoff file: ${task.mdPath}`,
      ...modeLines,
      noteLine,
      `Reminder: \`tunnel_read_task\` -> implement and verify -> \`tunnel_append_md\` with the 4 sections (### Summary, ### Changed Files, ### Verification, ### Review Notes — must include "- Skipped: <concrete gaps, or none>" and "- Risks: <real new behavior/edge/regression risks only, no env boilerplate, or none>") in concise English -> \`tunnel_send_ok\` with a one-line summary.`,
      `Batch edits per file (prefer 1-3 larger edits or full-file write over many tiny single-line edits) to stay fast.`,
      `Do not modify earlier rounds in the .md file; append your own section only.`,
    ]
      .filter(Boolean)
      .join("\n");
  }
  return [
    `You are the Support agent (DeepSeek) in mcp-tunnel (slot ${task.slot ?? "s1"}) for task "${task.taskId}" (Round ${task.round}).`,
    `Workspace (pass to tunnel MCP tools): ${task.workspace}`,
    cwdLine,
    `Markdown handoff file: ${task.mdPath}`,
    ...modeLines,
    noteLine,
    `MANDATORY procedure (in order):`,
    `1. Call MCP tool \`tunnel_read_task\` with task_id="${task.taskId}", workspace="${task.workspace}" (or read ${task.mdPath} directly) to see Neon's Round ${task.round} request.`,
    `2. Implement the request in ${isWorktree ? "the execution worktree" : "the workspace"} and run verification (build/test/lint where available). Batch edits per file (prefer 1-3 larger edits or full-file write over many tiny single-line edits) to stay fast.`,
    `3. Call MCP tool \`tunnel_append_md\` with task_id="${task.taskId}", workspace="${task.workspace}" to append a concise, evidence-first report using exactly these 4 sections:`,
    `   - ### Summary`,
    `   - ### Changed Files`,
    `   - ### Verification`,
    `   - ### Review Notes (MUST include concise "- Skipped: <concrete untested/out-of-scope gaps, or none>" and "- Risks: <real new behavior, edge-case, or regression risks only — skip env boilerplate — or none>" bullets)`,
    `4. After appending, you MUST call MCP tool \`tunnel_send_ok\` with task_id="${task.taskId}", workspace="${task.workspace}", summary="<one-line summary>" so Neon can review.`,
    `Write all Markdown reports and \`summary\` values strictly in concise English.`,
    `Do not modify earlier rounds in the .md file; append your own section only.`,
  ]
    .filter(Boolean)
    .join("\n");
}

export class OpencodeRunner {
  constructor(
    private readonly config: TunnelConfig,
    private readonly store: TunnelStore
  ) {}

  public getLiveConfig(): TunnelConfig {
    return loadLiveConfig(this.config);
  }

  public async selectCandidateModels(
    overrideModel?: string
  ): Promise<{ models: string[]; skippedCooldowns: Record<string, string> }> {
    const live = this.getLiveConfig();
    if (overrideModel?.trim()) {
      return { models: [overrideModel.trim()], skippedCooldowns: {} };
    }

    const chain = live.allowPaidFallback
      ? live.modelChain
      : [live.modelChain[0]];

    const available: string[] = [];
    const skippedCooldowns: Record<string, string> = {};

    for (const model of chain) {
      const cd = await this.store.getActiveCooldown(model);
      if (cd) {
        skippedCooldowns[model] = `cooldown until ${cd.until} (${cd.reason})`;
      } else {
        available.push(model);
      }
    }

    // If every model happens to be in cooldown, still try the last model as last resort
    if (available.length === 0 && chain.length > 0) {
      available.push(chain[chain.length - 1]);
    }

    return { models: available, skippedCooldowns };
  }

  private isTaskActivelyRunning(t: TaskState): boolean {
    if (t.status !== "running_support") return false;
    if (t.activeRun?.pid) {
      return isPidAlive(t.activeRun.pid);
    }
    const startedMs = Date.parse(t.activeRun?.startedAt ?? "");
    return Number.isFinite(startedMs) && Date.now() - startedMs < 15_000;
  }

  public async getEffectiveMaxSlots(): Promise<{
    maxSlots: number;
    effectiveMaxSlots: number;
    throttledReason?: string;
  }> {
    const live = this.getLiveConfig();
    const primaryModel = live.modelChain[0];
    if (primaryModel) {
      const cd = await this.store.getActiveCooldown(primaryModel);
      if (cd) {
        return {
          maxSlots: live.maxSlots,
          effectiveMaxSlots: 1,
          throttledReason: `${primaryModel} in cooldown until ${cd.until} (${cd.reason})`,
        };
      }
    }
    return {
      maxSlots: live.maxSlots,
      effectiveMaxSlots: live.maxSlots,
    };
  }

  public async dispatchInBackground(params: {
    taskId: string;
    workspace?: string;
    note?: string;
    overrideModel?: string;
    freshSession?: boolean;
    slot?: SlotInput;
    isolation?: IsolationMode;
    readOnly?: boolean;
    ownedPaths?: string[];
  }): Promise<{
    task: TaskState;
    plannedModels: string[];
    skippedCooldowns: Record<string, string>;
  }> {
    const live = this.getLiveConfig();
    if (!live.enabled) {
      throw new Error(
        "mcp-tunnel is currently PAUSED by the user in the MCP-Tunnel Dashboard UI. Handle this task directly on Neon."
      );
    }

    const current = await this.store.getTask(params.taskId, params.workspace);

    if (current.status === "closed") {
      throw new Error(`Task "${current.taskId}" is already closed.`);
    }

    if (this.isTaskActivelyRunning(current)) {
      throw new Error(
        `Task "${current.taskId}" already has an active OpenCode run (pid=${current.activeRun?.pid}).`
      );
    }

    const nextRound =
      current.status === "draft" ? current.round : current.round + 1;

    if (nextRound > current.maxRounds) {
      throw new Error(
        `Task "${current.taskId}" exceeded max_rounds (${current.maxRounds}). Close the task or create a new one.`
      );
    }

    const otherRunning = (
      await this.store.getRunningTasksInWorkspace(current.workspace, current.taskId)
    ).filter((t) => this.isTaskActivelyRunning(t));

    const busySlots = new Set<TunnelSlot>(
      otherRunning.map((t) => t.slot ?? t.activeRun?.slot ?? "s1")
    );

    const { effectiveMaxSlots, throttledReason } =
      await this.getEffectiveMaxSlots();

    const readOnly = params.readOnly ?? current.readOnly ?? false;
    const ownedPaths = params.ownedPaths ?? current.ownedPaths;
    const reqIsolation: IsolationMode =
      params.isolation ?? current.isolation ?? "auto";
    const reqSlot: SlotInput =
      params.slot ??
      (current.status !== "draft" && current.slot
        ? current.slot
        : current.requestedSlot ?? "auto");

    // Deterministic slot selection: default always prefers s1 when idle; s2 only opens when s1 is busy (or explicit worktree).
    let slot: TunnelSlot;
    if (reqSlot === "auto") {
      if (!busySlots.has("s1")) {
        slot = "s1";
      } else if (effectiveMaxSlots >= 2 && !busySlots.has("s2")) {
        slot = "s2";
      } else if (effectiveMaxSlots < 2 && throttledReason) {
        throw new Error(
          `Slot "s1" is busy and parallel slot "s2" is auto-throttled to 1 slot (${throttledReason}). Wait for s1 to finish.`
        );
      } else {
        throw new Error(
          `All tunnel slots (${effectiveMaxSlots}) are currently busy in "${current.workspace}". Wait for a running task to complete.`
        );
      }
    } else if (reqSlot === "s1") {
      if (busySlots.has("s1")) {
        throw new Error(
          `Slot "s1" is already busy in "${current.workspace}". Use slot="auto" or wait for s1.`
        );
      }
      slot = "s1";
    } else {
      // reqSlot === "s2"
      if (effectiveMaxSlots < 2) {
        throw new Error(
          throttledReason
            ? `Slot "s2" is disabled while free model is in cooldown (${throttledReason}).`
            : `Slot "s2" is disabled because maxSlots=${live.maxSlots}.`
        );
      }
      if (busySlots.has("s2")) {
        throw new Error(`Slot "s2" is already busy in "${current.workspace}".`);
      }
      // Prevent opening cold s2 when s1 is idle unless continuing an existing s2 task or explicitly forcing worktree
      if (
        !busySlots.has("s1") &&
        current.slot !== "s2" &&
        reqIsolation !== "worktree"
      ) {
        slot = "s1";
      } else {
        slot = "s2";
      }
    }

    // Deterministic zero-step isolation selection:
    // - s1 always runs in main workspace ("shared")
    // - s2 read-only runs in main workspace ("shared")
    // - s2 write in Git repo automatically uses persistent worktree (<ws>/.tunnel/worktrees/s2)
    // - s2 write in non-Git repo (or explicit shared) requires disjoint owned_paths vs any running shared write task
    let resolvedIsolation: ResolvedIsolation = "shared";
    let executionCwd = current.workspace;
    let worktreeBranch: string | undefined = current.worktreeBranch;
    let worktreeBaseCommit: string | undefined = current.worktreeBaseCommit;

    if (slot === "s2") {
      if (readOnly && reqIsolation !== "worktree") {
        resolvedIsolation = "shared";
        executionCwd = current.workspace;
      } else if (
        reqIsolation === "worktree" ||
        (reqIsolation === "auto" && (await isGitRepo(current.workspace)))
      ) {
        resolvedIsolation = "worktree";
        if (
          current.status === "waiting_review" &&
          current.resolvedIsolation === "worktree" &&
          current.executionCwd &&
          fs.existsSync(current.executionCwd)
        ) {
          // Multi-round continuation on the same s2 worktree task: keep existing uncommitted edits
          executionCwd = current.executionCwd;
        } else {
          const wt = await ensurePersistentWorktree(current.workspace, "s2");
          executionCwd = wt.worktreePath;
          worktreeBranch = wt.branch;
          worktreeBaseCommit = wt.baseCommit;
        }
      } else {
        // Shared write mode on s2: guard against overlapping paths with running shared write tasks
        const runningSharedWriters = otherRunning.filter(
          (t) => !t.readOnly && t.resolvedIsolation !== "worktree"
        );
        if (runningSharedWriters.length > 0) {
          if (!ownedPaths || ownedPaths.length === 0) {
            throw new Error(
              `Cannot run slot "s2" in shared write mode alongside active task "${runningSharedWriters[0].taskId}" without non-overlapping owned_paths (or initialize Git to use automatic worktree isolation).`
            );
          }
          for (const other of runningSharedWriters) {
            if (!other.ownedPaths || other.ownedPaths.length === 0) {
              throw new Error(
                `Cannot run slot "s2" in shared write mode because active task "${other.taskId}" has unrestricted workspace scope (missing owned_paths).`
              );
            }
            const overlap = pathsOverlap(ownedPaths, other.ownedPaths);
            if (overlap) {
              throw new Error(
                `Refusing concurrent shared write on slot "s2": owned_paths overlap with active task "${other.taskId}" (${overlap}).`
              );
            }
          }
        }
        resolvedIsolation = "shared";
        executionCwd = current.workspace;
      }
    }

    const { models, skippedCooldowns } = await this.selectCandidateModels(
      params.overrideModel
    );
    const mdSizeBeforeRun = await getFileSize(current.mdPath);

    const updated = await this.store.updateTask(
      current.taskId,
      current.workspace,
      (s) => ({
        ...s,
        status: "running_support",
        round: nextRound,
        requestedSlot: reqSlot,
        slot,
        isolation: reqIsolation,
        resolvedIsolation,
        executionCwd,
        worktreeBranch,
        worktreeBaseCommit,
        readOnly,
        ...(ownedPaths && ownedPaths.length > 0 ? { ownedPaths } : {}),
        lastError: undefined,
        lastReadOffsetByRole: {
          ...s.lastReadOffsetByRole,
          neon: mdSizeBeforeRun,
        },
        activeRun: {
          startedAt: new Date().toISOString(),
          model: models[0],
          round: nextRound,
          mdSizeBeforeRun,
          slot,
          executionCwd,
        },
      })
    );

    // Fire-and-forget execution loop with fallback + auto-ack safety
    void this.runWithFallback({
      task: updated,
      models,
      skippedCooldowns,
      note: params.note,
      freshSession: params.freshSession,
    });

    return {
      task: updated,
      plannedModels: models,
      skippedCooldowns,
    };
  }

  private async runWithFallback(params: {
    task: TaskState;
    models: string[];
    skippedCooldowns: Record<string, string>;
    note?: string;
    freshSession?: boolean;
  }): Promise<void> {
    const { task, models, skippedCooldowns, note } = params;
    let fallbackReason: string | undefined;

    if (Object.keys(skippedCooldowns).length > 0) {
      const skippedSummary = Object.entries(skippedCooldowns)
        .map(([m, reason]) => `${m}: ${reason}`)
        .join("; ");
      fallbackReason = `free model skipped (${skippedSummary})`;
    }

    let lastFailure = "Unknown error running OpenCode";

    for (let i = 0; i < models.length; i++) {
      const model = models[i];
      const hasNextModel = i + 1 < models.length;

      const taskSlot: TunnelSlot = task.slot ?? "s1";
      // Priority: this task's session for the same model, then the sticky workspace+slot session.
      let sessionToUse: string | undefined;
      if (!params.freshSession) {
        if (
          task.sessionId &&
          (!task.lastModelUsed || task.lastModelUsed === model)
        ) {
          sessionToUse = task.sessionId;
        } else {
          sessionToUse = (
            await this.store.getWorkspaceSession(task.workspace, model, taskSlot)
          )?.sessionId;
        }
      }
      let sessionReused = Boolean(sessionToUse);
      let prompt = buildDeepseekPrompt(task, note, sessionReused);

      await this.appendLog(
        task.logPath,
        `\n=== [Round ${task.round}] Starting OpenCode | slot=${taskSlot} | isolation=${task.resolvedIsolation ?? "shared"} | cwd=${task.executionCwd ?? task.workspace} | model=${model} | session=${sessionToUse ?? "new"} | at=${new Date().toISOString()} ===\n`
      );

      let result = await this.spawnSingleRun({
        task,
        model,
        prompt,
        sessionId: sessionToUse,
      });

      // If resuming an old session failed due to session/model mismatch (not quota), retry once with fresh session
      const combinedError = [
        ...result.errorMessages,
        result.stderr,
      ].join("\n");
      const quotaHit = detectQuotaError(combinedError);

      if (
        !quotaHit &&
        sessionToUse &&
        result.exitCode !== 0 &&
        /session|not found|model/i.test(combinedError)
      ) {
        await this.appendLog(
          task.logPath,
          `\n=== Retrying with fresh session for model=${model} ===\n`
        );
        sessionReused = false;
        prompt = buildDeepseekPrompt(task, note, false);
        result = await this.spawnSingleRun({
          task,
          model,
          prompt,
          sessionId: undefined,
        });
      }

      const finalCombinedError = [
        ...result.errorMessages,
        result.stderr,
      ].join("\n");
      const finalQuotaHit = detectQuotaError(finalCombinedError);

      // Check if DeepSeek already sent `ok` via MCP during the run
      const liveState = await this.store.getTask(task.taskId, task.workspace);
      const ackedByDeepseek =
        liveState.status === "waiting_review" &&
        liveState.lastAck?.by === "deepseek" &&
        liveState.lastAck?.round === task.round;

      const live = this.getLiveConfig();
      const contextTokens = result.lastContextTokens;
      const contextUsagePct =
        contextTokens !== undefined
          ? Math.round((contextTokens / live.contextLimit) * 1000) / 10
          : undefined;
      const finalSessionId =
        result.sessionId ?? sessionToUse ?? liveState.sessionId;
      const shouldCompact =
        contextTokens !== undefined &&
        Boolean(finalSessionId) &&
        contextTokens >=
          Math.floor(live.contextLimit * live.compactThreshold);
      const compactedAt = shouldCompact ? new Date().toISOString() : undefined;

      const contextFields =
        contextTokens !== undefined
          ? {
              lastContextTokens: contextTokens,
              lastContextUsagePct: contextUsagePct,
              compactionTriggered: shouldCompact,
              ...(shouldCompact ? { lastCompactedAt: compactedAt } : {}),
            }
          : {};
      const ackContextFields =
        contextTokens !== undefined
          ? {
              contextTokens,
              contextUsagePct,
              compactionTriggered: shouldCompact,
            }
          : {};

      if (ackedByDeepseek) {
        if (finalSessionId) {
          await this.store.setWorkspaceSession(
            task.workspace,
            model,
            {
              sessionId: finalSessionId,
              lastTaskId: task.taskId,
              lastCompactedAt: compactedAt,
            },
            taskSlot
          );
        }
        await this.store.updateTask(task.taskId, task.workspace, (s) => ({
          ...s,
          ...contextFields,
          sessionId: finalSessionId ?? s.sessionId,
          sessionReused,
          lastModelUsed: model,
          fallbackReason,
          activeRun: undefined,
          lastAck: s.lastAck
            ? {
                ...s.lastAck,
                modelUsed: model,
                fallbackReason,
                sessionReused,
                ...ackContextFields,
              }
            : s.lastAck,
        }));
        if (shouldCompact && finalSessionId) {
          void this.triggerSessionCompact(finalSessionId, task.logPath);
        }
        return;
      }

      if (finalQuotaHit) {
        await this.store.setModelCooldown(
          model,
          live.freeCooldownMinutes,
          finalQuotaHit
        );
        lastFailure = `Model "${model}" hit quota/rate limit (${finalQuotaHit})`;
        await this.appendLog(task.logPath, `\n[FALLBACK] ${lastFailure}\n`);

        if (hasNextModel) {
          fallbackReason = `${model} hit ${finalQuotaHit}`;
          continue;
        }
      } else if (result.timedOut) {
        lastFailure =
          result.timeoutReason === "idle"
            ? `OpenCode stalled (no output for ${live.idleTimeoutSec}s) on model "${model}".`
            : `OpenCode exceeded max turn timeout (${live.turnTimeoutSec}s) on model "${model}".`;
        await this.appendLog(task.logPath, `\n[TIMEOUT] ${lastFailure}\n`);
        break;
      } else if (result.exitCode === 0) {
        // Process succeeded, but DeepSeek forgot to call `tunnel_send_ok` -> Auto-Ack Fallback!
        const mdSizeAfter = await getFileSize(task.mdPath);
        const mdGrew = mdSizeAfter > (liveState.activeRun?.mdSizeBeforeRun ?? 0);

        if (!mdGrew && result.assistantText.trim()) {
          const autoBlock = formatTurnBlock({
            round: task.round,
            from: "deepseek",
            to: "neon",
            status: "ok_auto_captured",
            modelUsed: model,
            fallbackReason,
            body: `_Note: DeepSeek did not call \`tunnel_append_md\`; the content below was auto-captured by mcp-tunnel from the final response._\n\n${result.assistantText.trim()}`,
          });
          await appendMarkdownTurn(task.mdPath, autoBlock);
        }

        if (finalSessionId) {
          await this.store.setWorkspaceSession(
            task.workspace,
            model,
            {
              sessionId: finalSessionId,
              lastTaskId: task.taskId,
              lastCompactedAt: compactedAt,
            },
            taskSlot
          );
        }
        await this.store.updateTask(task.taskId, task.workspace, (s) => ({
          ...s,
          ...contextFields,
          status: "waiting_review",
          sessionId: finalSessionId ?? s.sessionId,
          sessionReused,
          lastModelUsed: model,
          fallbackReason,
          activeRun: undefined,
          lastAck: {
            by: "deepseek",
            at: new Date().toISOString(),
            round: task.round,
            summary: mdGrew
              ? "Auto-ack: DeepSeek updated Markdown and exited cleanly."
              : "Auto-ack: Captured DeepSeek final output into Markdown.",
            autoAck: true,
            modelUsed: model,
            fallbackReason,
            sessionReused,
            ...ackContextFields,
          },
        }));
        if (shouldCompact && finalSessionId) {
          void this.triggerSessionCompact(finalSessionId, task.logPath);
        }
        return;
      } else {
        lastFailure =
          finalCombinedError.trim().slice(0, 600) ||
          `OpenCode exited with code ${result.exitCode} on model "${model}"`;
        await this.appendLog(task.logPath, `\n[ERROR] ${lastFailure}\n`);
        break;
      }
    }

    // All attempts failed -> wake up waiting Neon with explicit error state
    await this.store.updateTask(task.taskId, task.workspace, (s) => ({
      ...s,
      status: "error",
      activeRun: undefined,
      lastError: lastFailure,
      fallbackReason,
    }));
  }

  private async spawnSingleRun(params: {
    task: TaskState;
    model: string;
    prompt: string;
    sessionId?: string;
  }): Promise<ParsedOpencodeRun> {
    const args = [
      "run",
      "--model",
      params.model,
      "--format",
      "json",
      "--auto",
    ];
    if (params.sessionId) {
      args.push("--session", params.sessionId);
    }
    args.push(params.prompt);

    await fsp.mkdir(path.dirname(params.task.logPath), { recursive: true });
    const logStream = fs.createWriteStream(params.task.logPath, { flags: "a" });

    return new Promise((resolve) => {
      const live = this.getLiveConfig();
      const child = spawn(live.opencodeBin, args, {
        cwd: params.task.executionCwd ?? params.task.workspace,
        env: buildSpawnEnv(live.opencodeBin),
        stdio: ["ignore", "pipe", "pipe"],
      });
      const runStartedAt = Date.now();

      // Record PID and active model in state
      void this.store
        .updateTask(params.task.taskId, params.task.workspace, (s) => ({
          ...s,
          activeRun: s.activeRun
            ? {
                ...s.activeRun,
                pid: child.pid,
                model: params.model,
                deadlineAt: new Date(
                  runStartedAt + live.turnTimeoutSec * 1000
                ).toISOString(),
              }
            : undefined,
        }))
        .catch(() => {});

      let stdoutBuffer = "";
      let stderrText = "";
      let capturedSessionId: string | undefined;
      let lastContextTokens: number | undefined;
      let closed = false;
      const textChunks: string[] = [];
      const errorMessages: string[] = [];
      let timedOut = false;
      let timeoutReason: "idle" | "total" | undefined;
      let idleTimer: NodeJS.Timeout | undefined;
      let totalTimer: NodeJS.Timeout | undefined;
      let wrapUpTimer: NodeJS.Timeout | undefined;
      let forceKillTimer: NodeJS.Timeout | undefined;

      const clearAllTimers = () => {
        if (idleTimer) clearTimeout(idleTimer);
        if (totalTimer) clearTimeout(totalTimer);
        if (wrapUpTimer) clearTimeout(wrapUpTimer);
        if (forceKillTimer) clearTimeout(forceKillTimer);
        idleTimer = undefined;
        totalTimer = undefined;
        wrapUpTimer = undefined;
        forceKillTimer = undefined;
      };

      const triggerTimeout = (reason: "idle" | "total") => {
        if (timedOut) return;
        timedOut = true;
        timeoutReason = reason;
        if (idleTimer) clearTimeout(idleTimer);
        if (totalTimer) clearTimeout(totalTimer);
        if (wrapUpTimer) clearTimeout(wrapUpTimer);
        idleTimer = undefined;
        totalTimer = undefined;
        wrapUpTimer = undefined;
        child.kill("SIGTERM");
        forceKillTimer = setTimeout(() => {
          if (isPidAlive(child.pid)) {
            child.kill("SIGKILL");
          }
        }, 5000);
      };

      const checkIdleTimeout = async () => {
        if (timedOut) return;
        const idleMs = live.idleTimeoutSec * 1000;
        const activeSessionId = capturedSessionId ?? params.sessionId;
        const dbLastTs = await getOpencodeSessionLastUpdatedMs(activeSessionId);
        if (timedOut || closed) return;
        const now = Date.now();
        if (
          dbLastTs !== undefined &&
          dbLastTs >= runStartedAt &&
          now - dbLastTs < idleMs
        ) {
          const remainingMs = Math.max(
            500,
            Math.min(idleMs, idleMs - (now - dbLastTs))
          );
          if (!closed) {
            logStream.write(
              `[watchdog] stdout quiet, but opencode.db session ${activeSessionId} updated ${Math.round((now - dbLastTs) / 1000)}s ago — extending idle timer.\n`
            );
          }
          scheduleIdleTimer(remainingMs);
          return;
        }
        triggerTimeout("idle");
      };

      const scheduleIdleTimer = (delayMs = live.idleTimeoutSec * 1000) => {
        if (timedOut) return;
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          void checkIdleTimeout();
        }, delayMs);
      };

      const resetIdleTimer = () => {
        scheduleIdleTimer();
      };

      const processLine = (line: string) => {
        const parsed = extractJsonEventInfo(line);
        if (parsed.sessionId && !capturedSessionId) {
          capturedSessionId = parsed.sessionId;
        }
        if (parsed.textChunk) {
          textChunks.push(parsed.textChunk);
        }
        if (parsed.errorMessage) {
          errorMessages.push(parsed.errorMessage);
        }
        if (parsed.contextTokens !== undefined) {
          lastContextTokens = parsed.contextTokens;
        }
      };

      child.stdout.on("data", (chunk: Buffer) => {
        resetIdleTimer();
        const str = chunk.toString("utf8");
        logStream.write(str);
        stdoutBuffer += str;
        const lines = stdoutBuffer.split(/\r?\n/);
        stdoutBuffer = lines.pop() ?? "";
        for (const line of lines) {
          processLine(line);
        }
      });

      child.stderr.on("data", (chunk: Buffer) => {
        resetIdleTimer();
        const str = chunk.toString("utf8");
        logStream.write(`[stderr] ${str}`);
        stderrText += str;
      });

      resetIdleTimer();
      totalTimer = setTimeout(
        () => triggerTimeout("total"),
        live.turnTimeoutSec * 1000
      );

      const triggerWrapUp = async () => {
        if (timedOut || closed) return;
        const activeSessionId = capturedSessionId ?? params.sessionId;
        if (!activeSessionId) {
          if (!closed) {
            logStream.write(
              `[watchdog] ${live.wrapUpLeadSec}s remaining before turnTimeoutSec, but no sessionId captured yet — skipping wrap-up steer.\n`
            );
          }
          return;
        }
        if (!closed) {
          logStream.write(
            `[watchdog] ${live.wrapUpLeadSec}s remaining before turnTimeoutSec — sending wrap-up steer to session ${activeSessionId}.\n`
          );
        }
        void this.store
          .updateTask(params.task.taskId, params.task.workspace, (s) => ({
            ...s,
            activeRun: s.activeRun
              ? { ...s.activeRun, wrapUpSentAt: new Date().toISOString() }
              : undefined,
          }))
          .catch(() => {});
        await this.sendWrapUpSteer(
          activeSessionId,
          live.wrapUpLeadSec,
          params.task,
          params.task.logPath
        );
      };

      if (live.wrapUpLeadSec > 0 && live.turnTimeoutSec > live.wrapUpLeadSec) {
        const wrapUpDelayMs =
          (live.turnTimeoutSec - live.wrapUpLeadSec) * 1000;
        wrapUpTimer = setTimeout(() => {
          void triggerWrapUp();
        }, wrapUpDelayMs);
      }

      child.on("error", (err) => {
        clearAllTimers();
        closed = true;
        logStream.write(`[spawn-error] ${err.message}\n`);
        logStream.end();
        resolve({
          exitCode: -1,
          timedOut,
          timeoutReason,
          sessionId: capturedSessionId,
          assistantText: textChunks.join(""),
          errorMessages: [...errorMessages, err.message],
          stderr: stderrText,
          lastContextTokens,
        });
      });

      child.on("close", (code) => {
        clearAllTimers();
        if (stdoutBuffer.trim()) {
          processLine(stdoutBuffer);
        }
        closed = true;
        logStream.end();
        resolve({
          exitCode: code,
          timedOut,
          timeoutReason,
          sessionId: capturedSessionId,
          assistantText: textChunks.join(""),
          errorMessages,
          stderr: stderrText,
          lastContextTokens,
        });
      });
    });
  }

  public async sendWrapUpSteer(
    sessionId: string,
    remainingSec: number,
    task: TaskState,
    logPath?: string
  ): Promise<boolean> {
    if (!sessionId?.trim()) return false;

    const args = [
      "api",
      "session.synthetic",
      "--param",
      `sessionID=${sessionId}`,
      "-d",
      JSON.stringify({
        text: buildWrapUpSteerText(task, remainingSec),
        description: `mcp-tunnel ${remainingSec}s wrap-up warning`,
        delivery: "steer",
        resume: false,
      }),
    ];

    return new Promise<boolean>((resolve) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      let stderr = "";

      const finish = (ok: boolean, detail: string) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (logPath) {
          const line = `\n[WRAPUP] session=${sessionId} remaining=${remainingSec}s ok=${ok} at=${new Date().toISOString()} ${detail}\n`;
          void this.appendLog(logPath, line).catch(() => {});
        }
        resolve(ok);
      };

      let child: ChildProcess;
      try {
        const bin = this.getLiveConfig().opencodeBin;
        child = spawn(bin, args, {
          env: buildSpawnEnv(bin),
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err) {
        finish(false, `spawn-error: ${(err as Error).message}`);
        return;
      }

      child.stdout?.resume();
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });

      timer = setTimeout(() => {
        child.kill("SIGTERM");
        finish(false, "timeout after 15s");
      }, 15_000);

      child.on("error", (err) => {
        finish(false, `spawn-error: ${err.message}`);
      });

      child.on("close", (code) => {
        const trimmed = stderr.trim();
        finish(
          code === 0,
          `exit=${code}${trimmed ? ` stderr=${trimmed.slice(0, 300)}` : ""}`
        );
      });
    });
  }

  public async triggerSessionCompact(
    sessionId: string,
    logPath?: string
  ): Promise<boolean> {
    if (!sessionId?.trim()) return false;

    const args = [
      "api",
      "session.compact",
      "--param",
      `sessionID=${sessionId}`,
      "-d",
      "{}",
    ];

    return new Promise<boolean>((resolve) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      let stderr = "";

      const finish = (ok: boolean, detail: string) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (logPath) {
          const line = `\n[COMPACT] session=${sessionId} ok=${ok} at=${new Date().toISOString()} ${detail}\n`;
          void this.appendLog(logPath, line).catch(() => {});
        }
        resolve(ok);
      };

      let child: ChildProcess;
      try {
        child = spawn(this.config.opencodeBin, args, {
          env: buildSpawnEnv(this.config.opencodeBin),
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err) {
        finish(false, `spawn-error: ${(err as Error).message}`);
        return;
      }

      child.stdout?.resume();
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });

      timer = setTimeout(() => {
        child.kill("SIGTERM");
        finish(false, "timeout after 15s");
      }, 15_000);

      child.on("error", (err) => {
        finish(false, `spawn-error: ${err.message}`);
      });

      child.on("close", (code) => {
        const trimmed = stderr.trim();
        finish(
          code === 0,
          `exit=${code}${trimmed ? ` stderr=${trimmed.slice(0, 300)}` : ""}`
        );
      });
    });
  }

  private async appendLog(logPath: string, text: string): Promise<void> {
    await fsp.mkdir(path.dirname(logPath), { recursive: true });
    await fsp.appendFile(logPath, text, "utf8");
  }
}
