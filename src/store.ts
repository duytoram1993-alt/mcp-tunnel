import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { withFileLock, writeFileAtomic } from "./lock.js";
import { buildInitialMarkdown, getFileSize } from "./markdown.js";
import type {
  ModelCooldown,
  QuotaState,
  TaskIndexEntry,
  TaskIndexFile,
  TaskState,
  TaskStatus,
  TunnelConfig,
  WorkspaceSessionRecord,
  WorkspaceSessionsFile,
} from "./types.js";

function sanitizeSlug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 28);
}

export function generateTaskId(title: string): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  const h = String(now.getHours()).padStart(2, "0");
  const min = String(now.getMinutes()).padStart(2, "0");
  const rand = crypto.randomBytes(2).toString("hex");
  const slug = sanitizeSlug(title) || "task";
  return `${y}${m}${d}-${h}${min}-${slug}-${rand}`;
}

export class TunnelStore {
  constructor(private readonly config: TunnelConfig) {}

  private get indexPath(): string {
    return path.join(this.config.globalStateDir, "index.json");
  }

  private get quotaPath(): string {
    return path.join(this.config.globalStateDir, "quota-state.json");
  }

  private getSessionsPath(workspace: string): string {
    return path.join(path.resolve(workspace), ".tunnel", ".state", "sessions.json");
  }

  public getTunnelPaths(workspace: string, taskId: string): {
    tunnelDir: string;
    stateDir: string;
    mdPath: string;
    statePath: string;
    logPath: string;
  } {
    const absWorkspace = path.resolve(workspace);
    const tunnelDir = path.join(absWorkspace, ".tunnel");
    const stateDir = path.join(tunnelDir, ".state");
    return {
      tunnelDir,
      stateDir,
      mdPath: path.join(tunnelDir, `${taskId}.md`),
      statePath: path.join(stateDir, `${taskId}.json`),
      logPath: path.join(stateDir, `${taskId}.log`),
    };
  }

  public async createTask(params: {
    workspace: string;
    title: string;
    content: string;
    taskId?: string;
    maxRounds?: number;
  }): Promise<TaskState> {
    const taskId = params.taskId?.trim() || generateTaskId(params.title);
    if (!/^[a-zA-Z0-9._-]+$/.test(taskId)) {
      throw new Error(`Invalid task_id "${taskId}". Use alphanumeric, dot, dash, underscore.`);
    }

    const absWorkspace = path.resolve(params.workspace);
    const paths = this.getTunnelPaths(absWorkspace, taskId);
    await fsp.mkdir(paths.stateDir, { recursive: true });

    if (fs.existsSync(paths.statePath)) {
      throw new Error(`Task "${taskId}" already exists at ${paths.statePath}`);
    }

    const now = new Date().toISOString();
    const initialMd = buildInitialMarkdown({
      taskId,
      title: params.title,
      model: this.config.modelChain[0],
      body: params.content,
      ts: now,
    });

    await writeFileAtomic(paths.mdPath, initialMd);
    const mdSize = await getFileSize(paths.mdPath);

    const state: TaskState = {
      taskId,
      title: params.title,
      workspace: absWorkspace,
      mdPath: paths.mdPath,
      statePath: paths.statePath,
      logPath: paths.logPath,
      status: "draft",
      round: 1,
      maxRounds: params.maxRounds ?? this.config.defaultMaxRounds,
      lastReadOffsetByRole: {
        neon: mdSize,
        deepseek: 0,
      },
      createdAt: now,
      updatedAt: now,
    };

    await writeFileAtomic(paths.statePath, JSON.stringify(state, null, 2));
    await this.upsertIndex(state);
    return state;
  }

  public async resolveStatePath(
    taskId: string,
    workspace?: string
  ): Promise<string> {
    if (workspace) {
      const candidate = this.getTunnelPaths(workspace, taskId).statePath;
      if (fs.existsSync(candidate)) return candidate;
    }

    // Check current working directory
    const cwdCandidate = this.getTunnelPaths(process.cwd(), taskId).statePath;
    if (fs.existsSync(cwdCandidate)) return cwdCandidate;

    // Fallback to global index
    const index = await this.readIndex();
    const entry = index.tasks[taskId];
    if (entry && fs.existsSync(entry.statePath)) {
      return entry.statePath;
    }

    throw new Error(
      `Task "${taskId}" not found. Provide "workspace" or check tunnel_manage_tasks(action="list").`
    );
  }

  public async getTask(taskId: string, workspace?: string): Promise<TaskState> {
    const statePath = await this.resolveStatePath(taskId, workspace);
    const raw = await fsp.readFile(statePath, "utf8");
    return JSON.parse(raw) as TaskState;
  }

  public async updateTask(
    taskId: string,
    workspace: string | undefined,
    updater: (state: TaskState) => TaskState | Promise<TaskState>
  ): Promise<TaskState> {
    const statePath = await this.resolveStatePath(taskId, workspace);
    const updated = await withFileLock(statePath, async () => {
      const raw = await fsp.readFile(statePath, "utf8");
      const current = JSON.parse(raw) as TaskState;
      const next = await updater(current);
      next.updatedAt = new Date().toISOString();
      await writeFileAtomic(statePath, JSON.stringify(next, null, 2));
      return next;
    });
    await this.upsertIndex(updated);
    return updated;
  }

  public async listTasks(filter?: {
    workspace?: string;
    status?: TaskStatus;
  }): Promise<TaskIndexEntry[]> {
    const index = await this.readIndex();
    const entries: TaskIndexEntry[] = [];
    const targetWorkspace = filter?.workspace
      ? path.resolve(filter.workspace)
      : undefined;

    for (const entry of Object.values(index.tasks)) {
      if (targetWorkspace && path.resolve(entry.workspace) !== targetWorkspace) {
        continue;
      }
      if (!fs.existsSync(entry.statePath)) continue;

      // Read live status from task state file
      try {
        const raw = await fsp.readFile(entry.statePath, "utf8");
        const live = JSON.parse(raw) as TaskState;
        if (filter?.status && live.status !== filter.status) continue;
        entries.push({
          taskId: live.taskId,
          title: live.title,
          workspace: live.workspace,
          mdPath: live.mdPath,
          statePath: live.statePath,
          status: live.status,
          updatedAt: live.updatedAt,
        });
      } catch {
        // Ignore unreadable entries
      }
    }

    return entries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  public async waitForState(
    taskId: string,
    workspace: string | undefined,
    predicate: (state: TaskState) => boolean,
    timeoutMs: number
  ): Promise<{ matched: boolean; state: TaskState }> {
    const statePath = await this.resolveStatePath(taskId, workspace);
    const stateDir = path.dirname(statePath);

    const readSafe = async (): Promise<TaskState | undefined> => {
      try {
        const raw = await fsp.readFile(statePath, "utf8");
        return JSON.parse(raw) as TaskState;
      } catch {
        return undefined;
      }
    };

    const initial = await readSafe();
    if (initial && predicate(initial)) {
      return { matched: true, state: initial };
    }

    return new Promise((resolve) => {
      let settled = false;
      let watcher: fs.FSWatcher | undefined;

      const finish = async (matched: boolean, state?: TaskState) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearInterval(poller);
        watcher?.close();
        const finalState = state ?? (await readSafe()) ?? initial!;
        resolve({ matched, state: finalState });
      };

      const check = async () => {
        const current = await readSafe();
        if (current && predicate(current)) {
          await finish(true, current);
        }
      };

      try {
        watcher = fs.watch(stateDir, (_event, filename) => {
          if (!filename || filename === path.basename(statePath)) {
            void check();
          }
        });
        watcher.on("error", () => {
          // Rely on polling fallback
        });
      } catch {
        // Rely on polling fallback
      }

      const poller = setInterval(() => {
        void check();
      }, 800);

      const timer = setTimeout(() => {
        void finish(false);
      }, timeoutMs);
    });
  }

  // ---- Quota cooldown management ----

  public async getQuotaState(): Promise<QuotaState> {
    try {
      const raw = await fsp.readFile(this.quotaPath, "utf8");
      const parsed = JSON.parse(raw) as QuotaState;
      return parsed && parsed.cooldowns ? parsed : { cooldowns: {} };
    } catch {
      return { cooldowns: {} };
    }
  }

  public async getActiveCooldown(model: string): Promise<ModelCooldown | undefined> {
    const quota = await this.getQuotaState();
    const cd = quota.cooldowns[model];
    if (!cd) return undefined;
    if (new Date(cd.until).getTime() <= Date.now()) {
      return undefined;
    }
    return cd;
  }

  public async setModelCooldown(
    model: string,
    minutes: number,
    reason: string
  ): Promise<ModelCooldown> {
    return withFileLock(this.quotaPath, async () => {
      const quota = await this.getQuotaState();
      const now = Date.now();
      const entry: ModelCooldown = {
        until: new Date(now + minutes * 60_000).toISOString(),
        reason: reason.slice(0, 240),
        updatedAt: new Date(now).toISOString(),
      };
      quota.cooldowns[model] = entry;
      await writeFileAtomic(this.quotaPath, JSON.stringify(quota, null, 2));
      return entry;
    });
  }

  public async clearCooldown(model?: string): Promise<QuotaState> {
    return withFileLock(this.quotaPath, async () => {
      const quota = await this.getQuotaState();
      if (model) {
        delete quota.cooldowns[model];
      } else {
        quota.cooldowns = {};
      }
      await writeFileAtomic(this.quotaPath, JSON.stringify(quota, null, 2));
      return quota;
    });
  }

  // ---- Workspace sticky sessions ----

  public async getWorkspaceSessions(
    workspace: string
  ): Promise<WorkspaceSessionsFile> {
    try {
      const raw = await fsp.readFile(this.getSessionsPath(workspace), "utf8");
      const parsed = JSON.parse(raw) as WorkspaceSessionsFile;
      return parsed && parsed.byModel ? parsed : { byModel: {} };
    } catch {
      return { byModel: {} };
    }
  }

  public async getWorkspaceSession(
    workspace: string,
    model: string
  ): Promise<WorkspaceSessionRecord | undefined> {
    const sessions = await this.getWorkspaceSessions(workspace);
    return sessions.byModel[model];
  }

  public async setWorkspaceSession(
    workspace: string,
    model: string,
    record: { sessionId: string; lastTaskId?: string; lastCompactedAt?: string }
  ): Promise<WorkspaceSessionRecord> {
    const sessionsPath = this.getSessionsPath(workspace);
    return withFileLock(sessionsPath, async () => {
      const sessions = await this.getWorkspaceSessions(workspace);
      const entry: WorkspaceSessionRecord = {
        sessionId: record.sessionId,
        model,
        updatedAt: new Date().toISOString(),
        ...(record.lastTaskId !== undefined
          ? { lastTaskId: record.lastTaskId }
          : {}),
        ...(record.lastCompactedAt !== undefined
          ? { lastCompactedAt: record.lastCompactedAt }
          : {}),
      };
      sessions.byModel[model] = entry;
      await writeFileAtomic(
        sessionsPath,
        JSON.stringify(sessions, null, 2)
      );
      return entry;
    });
  }

  public async clearWorkspaceSession(
    workspace: string,
    model?: string
  ): Promise<WorkspaceSessionsFile> {
    const sessionsPath = this.getSessionsPath(workspace);
    return withFileLock(sessionsPath, async () => {
      const sessions = await this.getWorkspaceSessions(workspace);
      if (model) {
        delete sessions.byModel[model];
      } else {
        sessions.byModel = {};
      }
      await writeFileAtomic(
        sessionsPath,
        JSON.stringify(sessions, null, 2)
      );
      return sessions;
    });
  }

  private async readIndex(): Promise<TaskIndexFile> {
    try {
      const raw = await fsp.readFile(this.indexPath, "utf8");
      const parsed = JSON.parse(raw) as TaskIndexFile;
      return parsed && parsed.tasks ? parsed : { tasks: {} };
    } catch {
      return { tasks: {} };
    }
  }

  private async upsertIndex(state: TaskState): Promise<void> {
    await withFileLock(this.indexPath, async () => {
      const index = await this.readIndex();
      index.tasks[state.taskId] = {
        taskId: state.taskId,
        title: state.title,
        workspace: state.workspace,
        mdPath: state.mdPath,
        statePath: state.statePath,
        status: state.status,
        updatedAt: state.updatedAt,
      };
      await writeFileAtomic(this.indexPath, JSON.stringify(index, null, 2));
    });
  }
}
