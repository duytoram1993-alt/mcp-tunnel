import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { loadLiveConfig } from "./config.js";
import { withFileLock, writeFileAtomic } from "./lock.js";
import { buildInitialMarkdown, getFileSize } from "./markdown.js";
import type {
  IsolationMode,
  ModelCooldown,
  QuotaState,
  SlotInput,
  TaskIndexEntry,
  TaskIndexFile,
  TaskState,
  TaskStatus,
  TunnelConfig,
  TunnelSlot,
  WorkspaceSessionRecord,
  WorkspaceSessionsFile,
} from "./types.js";

export function normalizeOwnedPath(p: string): string {
  const cleaned = p
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
  return cleaned === "." ? "" : cleaned;
}

export function pathsOverlap(pathsA: string[], pathsB: string[]): string | undefined {
  const normA = pathsA.map(normalizeOwnedPath);
  const normB = pathsB.map(normalizeOwnedPath);
  for (const a of normA) {
    for (const b of normB) {
      if (a === "" || b === "") return a || b || ".";
      if (a === b) return a;
      if (a.startsWith(`${b}/`) || b.startsWith(`${a}/`)) {
        return `${a} <-> ${b}`;
      }
    }
  }
  return undefined;
}

export function slotModelKey(slot: TunnelSlot, model: string): string {
  return `${slot}::${model}`;
}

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
    slot?: SlotInput;
    isolation?: IsolationMode;
    readOnly?: boolean;
    ownedPaths?: string[];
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

    const live = loadLiveConfig(this.config);
    const now = new Date().toISOString();
    const initialMd = buildInitialMarkdown({
      taskId,
      title: params.title,
      model: live.modelChain[0],
      body: params.content,
      ts: now,
    });

    await writeFileAtomic(paths.mdPath, initialMd);
    const mdSize = await getFileSize(paths.mdPath);

    const normalizedOwned = params.ownedPaths
      ?.map((p) => p.trim())
      .filter(Boolean);

    const state: TaskState = {
      taskId,
      title: params.title,
      workspace: absWorkspace,
      mdPath: paths.mdPath,
      statePath: paths.statePath,
      logPath: paths.logPath,
      status: "draft",
      round: 1,
      maxRounds: params.maxRounds ?? live.defaultMaxRounds,
      requestedSlot: params.slot ?? "auto",
      isolation: params.isolation ?? "auto",
      readOnly: params.readOnly ?? false,
      ...(normalizedOwned && normalizedOwned.length > 0
        ? { ownedPaths: normalizedOwned }
        : {}),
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

  public async getRunningTasksInWorkspace(
    workspace: string,
    excludeTaskId?: string
  ): Promise<TaskState[]> {
    const stateDir = path.join(path.resolve(workspace), ".tunnel", ".state");
    if (!fs.existsSync(stateDir)) return [];

    const files = await fsp.readdir(stateDir);
    const running: TaskState[] = [];
    for (const file of files) {
      if (!file.endsWith(".json") || file === "sessions.json") continue;
      try {
        const raw = await fsp.readFile(path.join(stateDir, file), "utf8");
        const task = JSON.parse(raw) as TaskState;
        if (!task.taskId || task.taskId === excludeTaskId) continue;
        if (task.status === "running_support") {
          running.push(task);
        }
      } catch {
        // Ignore unreadable/corrupt state files
      }
    }
    return running;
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
      if (parsed && typeof parsed === "object") {
        return {
          byModel: parsed.byModel ?? {},
          bySlotModel: parsed.bySlotModel ?? {},
        };
      }
      return { byModel: {}, bySlotModel: {} };
    } catch {
      return { byModel: {}, bySlotModel: {} };
    }
  }

  public async getWorkspaceSession(
    workspace: string,
    model: string,
    slot: TunnelSlot = "s1"
  ): Promise<WorkspaceSessionRecord | undefined> {
    const sessions = await this.getWorkspaceSessions(workspace);
    const slotHit = sessions.bySlotModel?.[slotModelKey(slot, model)];
    if (slotHit) return slotHit;
    if (slot === "s1") {
      return sessions.byModel[model];
    }
    return undefined;
  }

  public async setWorkspaceSession(
    workspace: string,
    model: string,
    record: { sessionId: string; lastTaskId?: string; lastCompactedAt?: string },
    slot: TunnelSlot = "s1"
  ): Promise<WorkspaceSessionRecord> {
    const sessionsPath = this.getSessionsPath(workspace);
    return withFileLock(sessionsPath, async () => {
      const sessions = await this.getWorkspaceSessions(workspace);
      const entry: WorkspaceSessionRecord = {
        sessionId: record.sessionId,
        model,
        slot,
        updatedAt: new Date().toISOString(),
        ...(record.lastTaskId !== undefined
          ? { lastTaskId: record.lastTaskId }
          : {}),
        ...(record.lastCompactedAt !== undefined
          ? { lastCompactedAt: record.lastCompactedAt }
          : {}),
      };
      if (!sessions.bySlotModel) sessions.bySlotModel = {};
      sessions.bySlotModel[slotModelKey(slot, model)] = entry;
      if (slot === "s1") {
        sessions.byModel[model] = entry;
      }
      await writeFileAtomic(
        sessionsPath,
        JSON.stringify(sessions, null, 2)
      );
      return entry;
    });
  }

  public async clearWorkspaceSession(
    workspace: string,
    model?: string,
    slot?: TunnelSlot
  ): Promise<WorkspaceSessionsFile> {
    const sessionsPath = this.getSessionsPath(workspace);
    return withFileLock(sessionsPath, async () => {
      const sessions = await this.getWorkspaceSessions(workspace);
      if (!sessions.bySlotModel) sessions.bySlotModel = {};

      if (slot && model) {
        delete sessions.bySlotModel[slotModelKey(slot, model)];
        if (slot === "s1") delete sessions.byModel[model];
      } else if (slot) {
        const prefix = `${slot}::`;
        for (const key of Object.keys(sessions.bySlotModel)) {
          if (key.startsWith(prefix)) delete sessions.bySlotModel[key];
        }
        if (slot === "s1") sessions.byModel = {};
      } else if (model) {
        delete sessions.byModel[model];
        const suffix = `::${model}`;
        for (const key of Object.keys(sessions.bySlotModel)) {
          if (key.endsWith(suffix)) delete sessions.bySlotModel[key];
        }
      } else {
        sessions.byModel = {};
        sessions.bySlotModel = {};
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
