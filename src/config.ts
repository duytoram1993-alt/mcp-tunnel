import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TunnelConfig, TunnelRole } from "./types.js";

const DEFAULT_MODEL_CHAIN = [
  "opencode/deepseek-v4.1-flash-free",
  "deepseek/deepseek-flash",
];

function parseArgValue(argv: string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < argv.length) {
    return argv[idx + 1];
  }
  const prefix = `${flag}=`;
  const hit = argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : undefined;
}

function resolveOpencodeBin(): string {
  if (process.env.OPENCODE_BIN && fs.existsSync(process.env.OPENCODE_BIN)) {
    return process.env.OPENCODE_BIN;
  }

  const home = os.homedir();
  const candidates = [
    path.join(home, ".opencode", "bin", "opencode"),
    path.join(home, ".local", "bin", "opencode"),
    "/usr/local/bin/opencode",
    "/usr/bin/opencode",
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  return "opencode";
}

interface FileOverrides {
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
}

function readFileOverrides(globalStateDir: string): FileOverrides {
  const cfgPath = path.join(globalStateDir, "config.json");
  if (!fs.existsSync(cfgPath)) return {};
  try {
    const raw = fs.readFileSync(cfgPath, "utf8");
    const parsed = JSON.parse(raw) as FileOverrides;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function loadConfig(argv: string[] = process.argv.slice(2)): TunnelConfig {
  const globalStateDir =
    process.env.TUNNEL_GLOBAL_DIR || path.join(os.homedir(), ".mcp-tunnel");
  const fileCfg = readFileOverrides(globalStateDir);

  const rawRole = (
    parseArgValue(argv, "--role") ||
    process.env.TUNNEL_ROLE ||
    "neon"
  )
    .toLowerCase()
    .trim();

  const role: TunnelRole = rawRole === "deepseek" ? "deepseek" : "neon";

  const envChain = process.env.TUNNEL_MODEL_CHAIN
    ?.split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const modelChain =
    envChain && envChain.length > 0
      ? envChain
      : Array.isArray(fileCfg.modelChain) && fileCfg.modelChain.length > 0
        ? fileCfg.modelChain
        : DEFAULT_MODEL_CHAIN;

  const allowPaidFallback =
    process.env.TUNNEL_ALLOW_PAID_FALLBACK !== undefined
      ? process.env.TUNNEL_ALLOW_PAID_FALLBACK.toLowerCase() !== "false"
      : fileCfg.allowPaidFallback !== undefined
        ? Boolean(fileCfg.allowPaidFallback)
        : true;

  const freeCooldownMinutes = Number(
    process.env.TUNNEL_FREE_COOLDOWN_MINUTES ??
      fileCfg.freeCooldownMinutes ??
      30
  );

  const defaultMaxRounds = Number(
    process.env.TUNNEL_MAX_ROUNDS ?? fileCfg.defaultMaxRounds ?? 5
  );

  const turnTimeoutSec = Number(
    process.env.TUNNEL_TURN_TIMEOUT_SEC ?? fileCfg.turnTimeoutSec ?? 600
  );

  const idleTimeoutSec = Number(
    process.env.TUNNEL_IDLE_TIMEOUT_SEC ?? fileCfg.idleTimeoutSec ?? 180
  );

  const maxSlots = Number(
    process.env.TUNNEL_MAX_SLOTS ?? fileCfg.maxSlots ?? 2
  );

  const opencodeBin = fileCfg.opencodeBin || resolveOpencodeBin();

  const contextLimit = Number(
    process.env.TUNNEL_CONTEXT_LIMIT ?? fileCfg.contextLimit ?? 200000
  );

  const compactThreshold = Number(
    process.env.TUNNEL_COMPACT_THRESHOLD ?? fileCfg.compactThreshold ?? 0.75
  );

  return {
    role,
    modelChain,
    allowPaidFallback,
    freeCooldownMinutes: Number.isFinite(freeCooldownMinutes) && freeCooldownMinutes > 0
      ? freeCooldownMinutes
      : 30,
    defaultMaxRounds: Number.isFinite(defaultMaxRounds) && defaultMaxRounds > 0
      ? defaultMaxRounds
      : 5,
    turnTimeoutSec: Number.isFinite(turnTimeoutSec) && turnTimeoutSec >= 30
      ? turnTimeoutSec
      : 600,
    idleTimeoutSec: Number.isFinite(idleTimeoutSec) && idleTimeoutSec >= 10
      ? idleTimeoutSec
      : 180,
    maxSlots: Number.isFinite(maxSlots)
      ? Math.min(2, Math.max(1, Math.floor(maxSlots)))
      : 2,
    opencodeBin,
    globalStateDir,
    contextLimit:
      Number.isFinite(contextLimit) && contextLimit > 0 ? contextLimit : 200000,
    compactThreshold:
      Number.isFinite(compactThreshold) &&
      compactThreshold >= 0.1 &&
      compactThreshold <= 0.99
        ? compactThreshold
        : 0.75,
  };
}
