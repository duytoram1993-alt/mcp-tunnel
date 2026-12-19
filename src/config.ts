import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  RuntimeConfigOverrides,
  TunnelConfig,
  TunnelRole,
} from "./types.js";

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

export function getConfigFilePath(globalStateDir: string): string {
  return path.join(globalStateDir, "config.json");
}

export function readFileOverrides(
  globalStateDir: string
): RuntimeConfigOverrides {
  const cfgPath = getConfigFilePath(globalStateDir);
  if (!fs.existsSync(cfgPath)) return {};
  try {
    const raw = fs.readFileSync(cfgPath, "utf8");
    const parsed = JSON.parse(raw) as RuntimeConfigOverrides;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function saveConfigOverrides(
  globalStateDir: string,
  patch: Partial<RuntimeConfigOverrides>
): RuntimeConfigOverrides {
  const cfgPath = getConfigFilePath(globalStateDir);
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  const current = readFileOverrides(globalStateDir);
  const next: RuntimeConfigOverrides = {
    ...current,
    ...patch,
    updatedAt: new Date().toISOString(),
  };
  const tmpPath = `${cfgPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(next, null, 2) + "\n", "utf8");
  fs.renameSync(tmpPath, cfgPath);
  return next;
}

function applyOverrides(
  base: TunnelConfig,
  fileCfg: RuntimeConfigOverrides
): TunnelConfig {
  const enabled =
    fileCfg.enabled !== undefined ? Boolean(fileCfg.enabled) : base.enabled;

  const modelChain =
    Array.isArray(fileCfg.modelChain) && fileCfg.modelChain.length > 0
      ? fileCfg.modelChain.map((s) => String(s).trim()).filter(Boolean)
      : base.modelChain;

  const allowPaidFallback =
    fileCfg.allowPaidFallback !== undefined
      ? Boolean(fileCfg.allowPaidFallback)
      : base.allowPaidFallback;

  const freeCooldownMinutes =
    fileCfg.freeCooldownMinutes !== undefined &&
    Number.isFinite(Number(fileCfg.freeCooldownMinutes)) &&
    Number(fileCfg.freeCooldownMinutes) > 0
      ? Number(fileCfg.freeCooldownMinutes)
      : base.freeCooldownMinutes;

  const defaultMaxRounds =
    fileCfg.defaultMaxRounds !== undefined &&
    Number.isFinite(Number(fileCfg.defaultMaxRounds)) &&
    Number(fileCfg.defaultMaxRounds) > 0
      ? Math.floor(Number(fileCfg.defaultMaxRounds))
      : base.defaultMaxRounds;

  const turnTimeoutSec =
    fileCfg.turnTimeoutSec !== undefined &&
    Number.isFinite(Number(fileCfg.turnTimeoutSec)) &&
    Number(fileCfg.turnTimeoutSec) >= 30
      ? Number(fileCfg.turnTimeoutSec)
      : base.turnTimeoutSec;

  const idleTimeoutSec =
    fileCfg.idleTimeoutSec !== undefined &&
    Number.isFinite(Number(fileCfg.idleTimeoutSec)) &&
    Number(fileCfg.idleTimeoutSec) >= 10
      ? Number(fileCfg.idleTimeoutSec)
      : base.idleTimeoutSec;

  const maxSlots =
    fileCfg.maxSlots !== undefined && Number.isFinite(Number(fileCfg.maxSlots))
      ? Math.min(2, Math.max(1, Math.floor(Number(fileCfg.maxSlots))))
      : base.maxSlots;

  const contextLimit =
    fileCfg.contextLimit !== undefined &&
    Number.isFinite(Number(fileCfg.contextLimit)) &&
    Number(fileCfg.contextLimit) > 0
      ? Number(fileCfg.contextLimit)
      : base.contextLimit;

  const compactThreshold =
    fileCfg.compactThreshold !== undefined &&
    Number.isFinite(Number(fileCfg.compactThreshold)) &&
    Number(fileCfg.compactThreshold) >= 0.1 &&
    Number(fileCfg.compactThreshold) <= 0.99
      ? Number(fileCfg.compactThreshold)
      : base.compactThreshold;

  const opencodeBin =
    typeof fileCfg.opencodeBin === "string" && fileCfg.opencodeBin.trim()
      ? fileCfg.opencodeBin.trim()
      : base.opencodeBin;

  const wrapUpLeadSec =
    fileCfg.wrapUpLeadSec !== undefined &&
    Number.isFinite(Number(fileCfg.wrapUpLeadSec)) &&
    Number(fileCfg.wrapUpLeadSec) >= 0
      ? Math.floor(Number(fileCfg.wrapUpLeadSec))
      : base.wrapUpLeadSec;

  return {
    ...base,
    enabled,
    modelChain: modelChain.length > 0 ? modelChain : base.modelChain,
    allowPaidFallback,
    freeCooldownMinutes,
    defaultMaxRounds,
    turnTimeoutSec,
    idleTimeoutSec,
    maxSlots,
    contextLimit,
    compactThreshold,
    wrapUpLeadSec,
    opencodeBin,
  };
}

export function loadConfig(argv: string[] = process.argv.slice(2)): TunnelConfig {
  const globalStateDir =
    process.env.TUNNEL_GLOBAL_DIR || path.join(os.homedir(), ".mcp-tunnel");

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

  const envEnabled =
    process.env.TUNNEL_ENABLED !== undefined
      ? process.env.TUNNEL_ENABLED.toLowerCase() !== "false"
      : true;

  const envAllowPaidFallback =
    process.env.TUNNEL_ALLOW_PAID_FALLBACK !== undefined
      ? process.env.TUNNEL_ALLOW_PAID_FALLBACK.toLowerCase() !== "false"
      : true;

  const envFreeCooldown = Number(process.env.TUNNEL_FREE_COOLDOWN_MINUTES ?? 30);
  const envMaxRounds = Number(process.env.TUNNEL_MAX_ROUNDS ?? 5);
  const envTurnTimeout = Number(process.env.TUNNEL_TURN_TIMEOUT_SEC ?? 600);
  const envIdleTimeout = Number(process.env.TUNNEL_IDLE_TIMEOUT_SEC ?? 180);
  const envMaxSlots = Number(process.env.TUNNEL_MAX_SLOTS ?? 2);
  const envContextLimit = Number(process.env.TUNNEL_CONTEXT_LIMIT ?? 200000);
  const envCompactThreshold = Number(
    process.env.TUNNEL_COMPACT_THRESHOLD ?? 0.75
  );
  const envWrapUpLead = Number(process.env.TUNNEL_WRAPUP_LEAD_SEC ?? 60);

  const envBase: TunnelConfig = {
    role,
    enabled: envEnabled,
    modelChain:
      envChain && envChain.length > 0 ? envChain : [...DEFAULT_MODEL_CHAIN],
    allowPaidFallback: envAllowPaidFallback,
    freeCooldownMinutes:
      Number.isFinite(envFreeCooldown) && envFreeCooldown > 0
        ? envFreeCooldown
        : 30,
    defaultMaxRounds:
      Number.isFinite(envMaxRounds) && envMaxRounds > 0
        ? Math.floor(envMaxRounds)
        : 5,
    turnTimeoutSec:
      Number.isFinite(envTurnTimeout) && envTurnTimeout >= 30
        ? envTurnTimeout
        : 600,
    idleTimeoutSec:
      Number.isFinite(envIdleTimeout) && envIdleTimeout >= 10
        ? envIdleTimeout
        : 180,
    maxSlots: Number.isFinite(envMaxSlots)
      ? Math.min(2, Math.max(1, Math.floor(envMaxSlots)))
      : 2,
    opencodeBin: resolveOpencodeBin(),
    globalStateDir,
    contextLimit:
      Number.isFinite(envContextLimit) && envContextLimit > 0
        ? envContextLimit
        : 200000,
    compactThreshold:
      Number.isFinite(envCompactThreshold) &&
      envCompactThreshold >= 0.1 &&
      envCompactThreshold <= 0.99
        ? envCompactThreshold
        : 0.75,
    wrapUpLeadSec:
      Number.isFinite(envWrapUpLead) && envWrapUpLead >= 0
        ? Math.floor(envWrapUpLead)
        : 60,
  };

  // Live ~/.mcp-tunnel/config.json overrides env defaults so UI changes take effect immediately
  return applyOverrides(envBase, readFileOverrides(globalStateDir));
}

export function loadLiveConfig(base: TunnelConfig): TunnelConfig {
  return applyOverrides(base, readFileOverrides(base.globalStateDir));
}
