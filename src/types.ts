export type TunnelRole = "neon" | "deepseek";

export type TunnelSlot = "s1" | "s2";
export type SlotInput = "auto" | TunnelSlot;

export type IsolationMode = "auto" | "shared" | "worktree";
export type ResolvedIsolation = "shared" | "worktree";

export type TaskStatus =
  | "draft"
  | "running_support"
  | "waiting_review"
  | "closed"
  | "error";

export interface AckInfo {
  by: TunnelRole;
  at: string;
  round: number;
  summary?: string;
  autoAck?: boolean;
  modelUsed?: string;
  fallbackReason?: string;
  contextTokens?: number;
  contextUsagePct?: number;
  compactionTriggered?: boolean;
  sessionReused?: boolean;
}

export interface ActiveRunInfo {
  pid?: number;
  startedAt: string;
  model: string;
  round: number;
  mdSizeBeforeRun: number;
  slot?: TunnelSlot;
  executionCwd?: string;
  deadlineAt?: string;
  wrapUpSentAt?: string;
}

export interface TaskState {
  taskId: string;
  title: string;
  workspace: string;
  mdPath: string;
  statePath: string;
  logPath: string;
  status: TaskStatus;
  round: number;
  maxRounds: number;
  requestedSlot?: SlotInput;
  slot?: TunnelSlot;
  isolation?: IsolationMode;
  resolvedIsolation?: ResolvedIsolation;
  executionCwd?: string;
  worktreeBranch?: string;
  worktreeBaseCommit?: string;
  readOnly?: boolean;
  ownedPaths?: string[];
  sessionId?: string;
  lastModelUsed?: string;
  fallbackReason?: string;
  lastReadOffsetByRole: Record<TunnelRole, number>;
  lastAck?: AckInfo;
  activeRun?: ActiveRunInfo;
  lastError?: string;
  verdict?: string;
  lastContextTokens?: number;
  lastContextUsagePct?: number;
  lastCompactedAt?: string;
  compactionTriggered?: boolean;
  sessionReused?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface WorkspaceSessionRecord {
  sessionId: string;
  model: string;
  slot?: TunnelSlot;
  updatedAt: string;
  lastTaskId?: string;
  lastCompactedAt?: string;
}

export interface WorkspaceSessionsFile {
  byModel: Record<string, WorkspaceSessionRecord>;
  bySlotModel?: Record<string, WorkspaceSessionRecord>;
}

export interface TaskIndexEntry {
  taskId: string;
  title: string;
  workspace: string;
  mdPath: string;
  statePath: string;
  status: TaskStatus;
  updatedAt: string;
}

export interface TaskIndexFile {
  tasks: Record<string, TaskIndexEntry>;
}

export interface ModelCooldown {
  until: string;
  reason: string;
  updatedAt: string;
}

export interface QuotaState {
  cooldowns: Record<string, ModelCooldown>;
}

export interface TunnelConfig {
  role: TunnelRole;
  enabled: boolean;
  modelChain: string[];
  allowPaidFallback: boolean;
  freeCooldownMinutes: number;
  defaultMaxRounds: number;
  turnTimeoutSec: number;
  idleTimeoutSec: number;
  maxSlots: number;
  opencodeBin: string;
  globalStateDir: string;
  contextLimit: number;
  compactThreshold: number;
  wrapUpLeadSec: number;
}

export interface RuntimeConfigOverrides {
  enabled?: boolean;
  modelChain?: string[];
  allowPaidFallback?: boolean;
  freeCooldownMinutes?: number;
  defaultMaxRounds?: number;
  turnTimeoutSec?: number;
  idleTimeoutSec?: number;
  maxSlots?: number;
  opencodeBin?: string;
  contextLimit?: number;
  compactThreshold?: number;
  wrapUpLeadSec?: number;
  updatedAt?: string;
}
