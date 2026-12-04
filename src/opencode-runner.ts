import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import {
  appendMarkdownTurn,
  formatTurnBlock,
  getFileSize,
} from "./markdown.js";
import type { TunnelStore } from "./store.js";
import type { TaskState, TunnelConfig } from "./types.js";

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
  sessionId?: string;
  assistantText: string;
  errorMessages: string[];
  stderr: string;
}

export function extractJsonEventInfo(line: string): {
  sessionId?: string;
  textChunk?: string;
  errorMessage?: string;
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

    return { sessionId, textChunk, errorMessage };
  } catch {
    return {};
  }
}

export function buildDeepseekPrompt(task: TaskState, note?: string): string {
  const noteLine = note?.trim() ? `\nGhi chú thêm từ Neon: ${note.trim()}\n` : "";
  return [
    `Bạn đang làm việc ở vai trò Support (DeepSeek) trong mcp-tunnel cho task "${task.taskId}" (Round ${task.round}).`,
    `Workspace: ${task.workspace}`,
    `File Markdown trao đổi: ${task.mdPath}`,
    noteLine,
    `Quy trình BẮT BUỘC (làm đúng thứ tự):`,
    `1. Gọi MCP tool \`tunnel_read_task\` với task_id="${task.taskId}", workspace="${task.workspace}" (hoặc đọc trực tiếp file ${task.mdPath}) để xem yêu cầu Round ${task.round} từ Neon.`,
    `2. Thực hiện đúng yêu cầu trong workspace và chạy kiểm chứng (build/test/lint nếu có).`,
    `3. Gọi MCP tool \`tunnel_append_md\` với task_id="${task.taskId}", workspace="${task.workspace}" để viết nối báo cáo ngắn gọn (ưu tiên bằng chứng) theo 4 mục:`,
    `   - ### Tóm tắt kết quả`,
    `   - ### File đã thay đổi`,
    `   - ### Kiểm chứng đã chạy`,
    `   - ### Điểm cần Neon kiểm tra`,
    `4. Sau khi viết nối xong, BẮT BUỘC gọi MCP tool \`tunnel_send_ok\` với task_id="${task.taskId}", workspace="${task.workspace}", summary="<tóm tắt 1 dòng>" để báo Neon kiểm tra.`,
    `Không sửa nội dung các vòng trước trong file .md; chỉ viết nối phần của bạn.`,
  ]
    .filter(Boolean)
    .join("\n");
}

export class OpencodeRunner {
  constructor(
    private readonly config: TunnelConfig,
    private readonly store: TunnelStore
  ) {}

  public async selectCandidateModels(
    overrideModel?: string
  ): Promise<{ models: string[]; skippedCooldowns: Record<string, string> }> {
    if (overrideModel?.trim()) {
      return { models: [overrideModel.trim()], skippedCooldowns: {} };
    }

    const chain = this.config.allowPaidFallback
      ? this.config.modelChain
      : [this.config.modelChain[0]];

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

  public async dispatchInBackground(params: {
    taskId: string;
    workspace?: string;
    note?: string;
    overrideModel?: string;
    freshSession?: boolean;
  }): Promise<{
    task: TaskState;
    plannedModels: string[];
    skippedCooldowns: Record<string, string>;
  }> {
    const current = await this.store.getTask(params.taskId, params.workspace);

    if (current.status === "closed") {
      throw new Error(`Task "${current.taskId}" is already closed.`);
    }

    if (
      current.status === "running_support" &&
      isPidAlive(current.activeRun?.pid)
    ) {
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

    const prompt = buildDeepseekPrompt(task, note);
    let lastFailure = "Unknown error running OpenCode";

    for (let i = 0; i < models.length; i++) {
      const model = models[i];
      const hasNextModel = i + 1 < models.length;

      // Only resume session if same model and not explicitly fresh
      const shouldResumeSession =
        !params.freshSession &&
        Boolean(task.sessionId) &&
        (!task.lastModelUsed || task.lastModelUsed === model);

      const sessionToUse = shouldResumeSession ? task.sessionId : undefined;

      await this.appendLog(
        task.logPath,
        `\n=== [Round ${task.round}] Starting OpenCode | model=${model} | session=${sessionToUse ?? "new"} | at=${new Date().toISOString()} ===\n`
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

      if (ackedByDeepseek) {
        await this.store.updateTask(task.taskId, task.workspace, (s) => ({
          ...s,
          sessionId: result.sessionId ?? s.sessionId,
          lastModelUsed: model,
          fallbackReason,
          activeRun: undefined,
          lastAck: s.lastAck
            ? {
                ...s.lastAck,
                modelUsed: model,
                fallbackReason,
              }
            : s.lastAck,
        }));
        return;
      }

      if (finalQuotaHit) {
        await this.store.setModelCooldown(
          model,
          this.config.freeCooldownMinutes,
          finalQuotaHit
        );
        lastFailure = `Model "${model}" hit quota/rate limit (${finalQuotaHit})`;
        await this.appendLog(task.logPath, `\n[FALLBACK] ${lastFailure}\n`);

        if (hasNextModel) {
          fallbackReason = `${model} hit ${finalQuotaHit}`;
          continue;
        }
      } else if (result.timedOut) {
        lastFailure = `OpenCode timed out after ${this.config.turnTimeoutSec}s on model "${model}".`;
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
            body: `_Lưu ý: DeepSeek không gọi \`tunnel_append_md\`, nội dung dưới đây được mcp-tunnel tự ghi nối từ phản hồi cuối._\n\n${result.assistantText.trim()}`,
          });
          await appendMarkdownTurn(task.mdPath, autoBlock);
        }

        await this.store.updateTask(task.taskId, task.workspace, (s) => ({
          ...s,
          status: "waiting_review",
          sessionId: result.sessionId ?? s.sessionId,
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
          },
        }));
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
      const env = {
        ...process.env,
        PATH: [
          path.dirname(this.config.opencodeBin),
          path.dirname(process.execPath),
          process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
        ]
          .filter(Boolean)
          .join(":"),
      };

      const child = spawn(this.config.opencodeBin, args, {
        cwd: params.task.workspace,
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });

      // Record PID and active model in state
      void this.store
        .updateTask(params.task.taskId, params.task.workspace, (s) => ({
          ...s,
          activeRun: s.activeRun
            ? {
                ...s.activeRun,
                pid: child.pid,
                model: params.model,
              }
            : undefined,
        }))
        .catch(() => {});

      let stdoutBuffer = "";
      let stderrText = "";
      let capturedSessionId: string | undefined;
      const textChunks: string[] = [];
      const errorMessages: string[] = [];
      let timedOut = false;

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
      };

      child.stdout.on("data", (chunk: Buffer) => {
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
        const str = chunk.toString("utf8");
        logStream.write(`[stderr] ${str}`);
        stderrText += str;
      });

      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
        setTimeout(() => {
          if (isPidAlive(child.pid)) {
            child.kill("SIGKILL");
          }
        }, 5000);
      }, this.config.turnTimeoutSec * 1000);

      child.on("error", (err) => {
        clearTimeout(timer);
        logStream.write(`[spawn-error] ${err.message}\n`);
        logStream.end();
        resolve({
          exitCode: -1,
          timedOut,
          sessionId: capturedSessionId,
          assistantText: textChunks.join(""),
          errorMessages: [...errorMessages, err.message],
          stderr: stderrText,
        });
      });

      child.on("close", (code) => {
        clearTimeout(timer);
        if (stdoutBuffer.trim()) {
          processLine(stdoutBuffer);
        }
        logStream.end();
        resolve({
          exitCode: code,
          timedOut,
          sessionId: capturedSessionId,
          assistantText: textChunks.join(""),
          errorMessages,
          stderr: stderrText,
        });
      });
    });
  }

  private async appendLog(logPath: string, text: string): Promise<void> {
    await fsp.mkdir(path.dirname(logPath), { recursive: true });
    await fsp.appendFile(logPath, text, "utf8");
  }
}
