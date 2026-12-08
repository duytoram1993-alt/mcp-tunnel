// Antigravity Sidecar Dashboard Server for mcp-tunnel
// Provides live Active/Paused toggle, OpenCode model discovery & selection,
// quota cooldown management, sticky session inspection, and recent task telemetry.
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HTML_FILE = path.join(__dirname, "index.html");
const HOME = process.env.HOME || process.env.USERPROFILE || os.homedir();
const GLOBAL_DIR = process.env.TUNNEL_GLOBAL_DIR || path.join(HOME, ".mcp-tunnel");
const CONFIG_PATH = path.join(GLOBAL_DIR, "config.json");
const QUOTA_PATH = path.join(GLOBAL_DIR, "quota-state.json");
const INDEX_PATH = path.join(GLOBAL_DIR, "index.json");

// Context-Mode shared paths (same schema as plugins/context-mode)
const CTX_DATA_ROOT = path.join(HOME, ".context-mode");
const CTX_PROJECTS_DIR = path.join(CTX_DATA_ROOT, "projects");
const CTX_SETTINGS_PATH =
  process.env.CONTEXT_MODE_AGY_SETTINGS || path.join(CTX_DATA_ROOT, "agy-settings.json");

const CTX_DEFAULT_SETTINGS = {
  paused: false,
  cutoffBytes: 16384,
  maxAutoIndexBytes: 5 * 1024 * 1024,
  overwriteShell: true,
  exemptCategories: ["images", "documents", "media", "archives", "models3d"],
  customExtensions: [],
  overrides: {},
};

const CTX_CATEGORIES = ["images", "documents", "media", "archives", "models3d", "markdown", "data"];

const DEFAULT_CONFIG = {
  enabled: true,
  modelChain: [
    "opencode/deepseek-v4.1-flash-free",
    "deepseek/deepseek-flash",
  ],
  allowPaidFallback: true,
  freeCooldownMinutes: 30,
  defaultMaxRounds: 5,
  turnTimeoutSec: 600,
  idleTimeoutSec: 180,
  maxSlots: 2,
  contextLimit: 200000,
  compactThreshold: 0.75,
};

function resolveOpencodeBin(cfg) {
  if (cfg?.opencodeBin && fs.existsSync(cfg.opencodeBin)) return cfg.opencodeBin;
  if (process.env.OPENCODE_BIN && fs.existsSync(process.env.OPENCODE_BIN)) {
    return process.env.OPENCODE_BIN;
  }
  const candidates = [
    path.join(HOME, ".opencode", "bin", "opencode"),
    path.join(HOME, ".local", "bin", "opencode"),
    "/usr/local/bin/opencode",
    "/usr/bin/opencode",
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return "opencode";
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, filePath);
}

function loadConfig() {
  const raw = readJsonSafe(CONFIG_PATH, {});
  const modelChain =
    Array.isArray(raw.modelChain) && raw.modelChain.length > 0
      ? raw.modelChain.map((s) => String(s).trim()).filter(Boolean)
      : [...DEFAULT_CONFIG.modelChain];

  return {
    ...DEFAULT_CONFIG,
    ...raw,
    enabled: raw.enabled !== undefined ? Boolean(raw.enabled) : true,
    modelChain,
    allowPaidFallback:
      raw.allowPaidFallback !== undefined ? Boolean(raw.allowPaidFallback) : true,
    maxSlots: Number.isFinite(Number(raw.maxSlots))
      ? Math.min(2, Math.max(1, Math.floor(Number(raw.maxSlots))))
      : DEFAULT_CONFIG.maxSlots,
    compactThreshold:
      Number.isFinite(Number(raw.compactThreshold)) &&
      Number(raw.compactThreshold) >= 0.1 &&
      Number(raw.compactThreshold) <= 0.99
        ? Number(raw.compactThreshold)
        : DEFAULT_CONFIG.compactThreshold,
    turnTimeoutSec:
      Number.isFinite(Number(raw.turnTimeoutSec)) && Number(raw.turnTimeoutSec) >= 30
        ? Number(raw.turnTimeoutSec)
        : DEFAULT_CONFIG.turnTimeoutSec,
    idleTimeoutSec:
      Number.isFinite(Number(raw.idleTimeoutSec)) && Number(raw.idleTimeoutSec) >= 10
        ? Number(raw.idleTimeoutSec)
        : DEFAULT_CONFIG.idleTimeoutSec,
    freeCooldownMinutes:
      Number.isFinite(Number(raw.freeCooldownMinutes)) &&
      Number(raw.freeCooldownMinutes) > 0
        ? Number(raw.freeCooldownMinutes)
        : DEFAULT_CONFIG.freeCooldownMinutes,
    contextLimit:
      Number.isFinite(Number(raw.contextLimit)) && Number(raw.contextLimit) > 0
        ? Number(raw.contextLimit)
        : DEFAULT_CONFIG.contextLimit,
  };
}

function saveConfigPatch(patch) {
  const current = readJsonSafe(CONFIG_PATH, {});
  const next = {
    ...current,
    ...patch,
    updatedAt: new Date().toISOString(),
  };
  writeJsonAtomic(CONFIG_PATH, next);
  return loadConfig();
}

function isPidAlive(pid) {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

let cachedModels = { list: [], fetchedAt: 0, error: null };

async function fetchOpencodeModels(force = false) {
  const now = Date.now();
  if (!force && cachedModels.list.length > 0 && now - cachedModels.fetchedAt < 60_000) {
    return cachedModels;
  }
  const cfg = loadConfig();
  const bin = resolveOpencodeBin(cfg);
  try {
    const { stdout } = await execFileAsync(bin, ["models"], {
      timeout: 12_000,
      maxBuffer: 2 * 1024 * 1024,
      env: {
        ...process.env,
        PATH: `${path.dirname(bin)}:${path.dirname(process.execPath)}:${process.env.PATH || "/usr/local/bin:/usr/bin:/bin"}`,
      },
    });
    const list = stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && l.includes("/") && !l.startsWith("INFO") && !l.startsWith("WARN"))
      .sort((a, b) => {
        const aFree = /free/i.test(a) ? 0 : 1;
        const bFree = /free/i.test(b) ? 0 : 1;
        if (aFree !== bFree) return aFree - bFree;
        return a.localeCompare(b);
      });
    cachedModels = { list, fetchedAt: now, error: null };
  } catch (err) {
    cachedModels = {
      list: cachedModels.list,
      fetchedAt: now,
      error: err instanceof Error ? err.message : String(err),
    };
  }
  return cachedModels;
}

function loadQuotaState() {
  const raw = readJsonSafe(QUOTA_PATH, { cooldowns: {} });
  const cooldowns = raw && raw.cooldowns && typeof raw.cooldowns === "object" ? raw.cooldowns : {};
  const now = Date.now();
  const active = {};
  for (const [model, cd] of Object.entries(cooldowns)) {
    if (cd && cd.until && Date.parse(cd.until) > now) {
      active[model] = cd;
    }
  }
  return { all: cooldowns, active };
}

function loadRecentTasksAndSessions() {
  const idx = readJsonSafe(INDEX_PATH, { tasks: {} });
  const entries = Object.values(idx.tasks || {}).sort((a, b) =>
    String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""))
  );

  const recentTasks = [];
  const workspaces = new Set();

  for (const entry of entries.slice(0, 25)) {
    if (entry.workspace) workspaces.add(entry.workspace);
    if (!entry.statePath || !fs.existsSync(entry.statePath)) continue;
    const live = readJsonSafe(entry.statePath, null);
    if (!live) continue;
    recentTasks.push({
      taskId: live.taskId,
      title: live.title,
      workspace: live.workspace,
      status: live.status,
      round: live.round,
      slot: live.slot || "s1",
      resolvedIsolation: live.resolvedIsolation || "shared",
      modelUsed: live.lastAck?.modelUsed || live.lastModelUsed || live.activeRun?.model || null,
      sessionId: live.sessionId || null,
      sessionReused: Boolean(live.lastAck?.sessionReused ?? live.sessionReused),
      contextTokens: live.lastContextTokens ?? null,
      contextUsagePct: live.lastContextUsagePct ?? null,
      compactionTriggered: Boolean(live.compactionTriggered),
      pidAlive: isPidAlive(live.activeRun?.pid),
      lastError: live.lastError || null,
      updatedAt: live.updatedAt,
    });
    if (recentTasks.length >= 12) break;
  }

  const workspaceSessions = [];
  for (const ws of workspaces) {
    const sessPath = path.join(ws, ".tunnel", ".state", "sessions.json");
    if (!fs.existsSync(sessPath)) continue;
    const data = readJsonSafe(sessPath, { byModel: {}, bySlotModel: {} });
    const records =
      data.bySlotModel && Object.keys(data.bySlotModel).length > 0
        ? Object.entries(data.bySlotModel).map(([key, rec]) => ({ key, ...rec }))
        : Object.entries(data.byModel || {}).map(([model, rec]) => ({
            key: `s1::${model}`,
            slot: "s1",
            ...rec,
          }));
    if (records.length > 0) {
      workspaceSessions.push({ workspace: ws, sessions: records });
    }
  }

  return { recentTasks, workspaceSessions };
}

function getRenderedHtml() {
  return fs.readFileSync(HTML_FILE, "utf8");
}

function getPluginVersion() {
  const pkg = readJsonSafe(path.join(__dirname, "../../plugin.json"), {});
  return pkg.version || "1.3.0";
}

function loadCtxSettings() {
  const raw = readJsonSafe(CTX_SETTINGS_PATH, {});
  return {
    ...CTX_DEFAULT_SETTINGS,
    ...raw,
    paused: Boolean(raw.paused),
    cutoffBytes:
      raw.cutoffBytes !== undefined && Number.isFinite(Number(raw.cutoffBytes))
        ? Math.max(0, Math.floor(Number(raw.cutoffBytes)))
        : CTX_DEFAULT_SETTINGS.cutoffBytes,
    maxAutoIndexBytes:
      raw.maxAutoIndexBytes !== undefined && Number.isFinite(Number(raw.maxAutoIndexBytes))
        ? Math.max(0, Math.floor(Number(raw.maxAutoIndexBytes)))
        : CTX_DEFAULT_SETTINGS.maxAutoIndexBytes,
    overwriteShell:
      raw.overwriteShell !== undefined ? Boolean(raw.overwriteShell) : true,
    exemptCategories: Array.isArray(raw.exemptCategories)
      ? raw.exemptCategories
      : [...CTX_DEFAULT_SETTINGS.exemptCategories],
    customExtensions: Array.isArray(raw.customExtensions) ? raw.customExtensions : [],
    overrides: raw.overrides && typeof raw.overrides === "object" ? raw.overrides : {},
  };
}

function saveCtxSettings(patch) {
  const next = { ...loadCtxSettings(), ...patch };
  writeJsonAtomic(CTX_SETTINGS_PATH, next);
  return next;
}

function loadCtxTelemetry() {
  let projectCount = 0;
  let totalSources = 0;
  let totalChunks = 0;
  let sandboxBytes = 0;
  let returnedBytes = 0;
  const recentSources = [];

  try {
    if (fs.existsSync(CTX_PROJECTS_DIR)) {
      for (const entry of fs.readdirSync(CTX_PROJECTS_DIR, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const dbPath = path.join(CTX_PROJECTS_DIR, entry.name, "context.db");
        if (!fs.existsSync(dbPath)) continue;
        projectCount++;
        let db;
        try {
          db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1500 });
          const sc = db.prepare("SELECT COUNT(*) AS cnt, COALESCE(SUM(chunk_count), 0) AS ch FROM sources").get();
          totalSources += Number(sc?.cnt || 0);
          totalChunks += Number(sc?.ch || 0);
          const ev = db.prepare("SELECT COALESCE(SUM(sandbox_bytes), 0) AS sb, COALESCE(SUM(returned_bytes), 0) AS rb FROM events").get();
          sandboxBytes += Number(ev?.sb || 0);
          returnedBytes += Number(ev?.rb || 0);
          const rows = db.prepare("SELECT id, label, kind, bytes_total, chunk_count, created_at FROM sources ORDER BY created_ts DESC LIMIT 6").all();
          for (const r of rows) {
            recentSources.push({ ...r, projectKey: entry.name });
          }
        } catch {
          // Skip locked/incompatible DBs
        } finally {
          try { db?.close(); } catch {}
        }
      }
    }
  } catch {}

  const savedBytes = Math.max(0, sandboxBytes - returnedBytes);
  const savedPct = sandboxBytes > 0 ? Math.round((savedBytes / sandboxBytes) * 1000) / 10 : 0;
  recentSources.sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")));

  return {
    projectCount,
    totalSources,
    totalChunks,
    sandboxBytes,
    returnedBytes,
    savedBytes,
    savedPct,
    recentSources: recentSources.slice(0, 12),
  };
}

async function handleRoute(route, data = {}) {
  if (route === "/api/state") {
    const config = loadConfig();
    const quota = loadQuotaState();
    const primary = config.modelChain[0];
    const primaryCooldown = primary ? quota.active[primary] || null : null;
    const effectiveMaxSlots = primaryCooldown ? 1 : config.maxSlots;
    const { recentTasks, workspaceSessions } = loadRecentTasksAndSessions();
    const models = await fetchOpencodeModels(false);

    return {
      ok: true,
      version: getPluginVersion(),
      config,
      effectiveMaxSlots,
      primaryCooldown,
      activeCooldowns: quota.active,
      availableModels: models.list,
      modelsError: models.error,
      recentTasks,
      workspaceSessions,
      serverTime: new Date().toISOString(),
    };
  }

  if (route === "/api/models") {
    const force = data.refresh === true || data.refresh === "true" || data.refresh === "1";
    const models = await fetchOpencodeModels(force);
    return { ok: true, models: models.list, error: models.error };
  }

  if (route === "/api/toggle") {
    const current = loadConfig();
    const nextEnabled =
      data.enabled !== undefined
        ? Boolean(data.enabled === true || data.enabled === "true")
        : !current.enabled;
    const updated = saveConfigPatch({ enabled: nextEnabled });
    return { ok: true, enabled: updated.enabled, config: updated };
  }

  if (route === "/api/config") {
    const patch = {};
    if (typeof data.enabled === "boolean") patch.enabled = data.enabled;

    if (Array.isArray(data.modelChain) && data.modelChain.length > 0) {
      patch.modelChain = data.modelChain.map((s) => String(s).trim()).filter(Boolean);
    } else if (typeof data.primaryModel === "string" && data.primaryModel.trim()) {
      const chain = [data.primaryModel.trim()];
      if (
        typeof data.fallbackModel === "string" &&
        data.fallbackModel.trim() &&
        data.fallbackModel.trim() !== chain[0]
      ) {
        chain.push(data.fallbackModel.trim());
      }
      patch.modelChain = chain;
    }

    if (typeof data.allowPaidFallback === "boolean") {
      patch.allowPaidFallback = data.allowPaidFallback;
    }
    if (data.maxSlots !== undefined) {
      const n = Math.min(2, Math.max(1, Math.floor(Number(data.maxSlots))));
      if (Number.isFinite(n)) patch.maxSlots = n;
    }
    if (data.compactThreshold !== undefined) {
      const t = Number(data.compactThreshold);
      if (Number.isFinite(t) && t >= 0.1 && t <= 0.99) patch.compactThreshold = t;
    }
    if (data.turnTimeoutSec !== undefined) {
      const s = Number(data.turnTimeoutSec);
      if (Number.isFinite(s) && s >= 30) patch.turnTimeoutSec = s;
    }
    if (data.idleTimeoutSec !== undefined) {
      const s = Number(data.idleTimeoutSec);
      if (Number.isFinite(s) && s >= 10) patch.idleTimeoutSec = s;
    }

    const updated = saveConfigPatch(patch);
    return { ok: true, config: updated };
  }

  if (route === "/api/clear-cooldown") {
    const quota = readJsonSafe(QUOTA_PATH, { cooldowns: {} });
    if (!quota.cooldowns || typeof quota.cooldowns !== "object") quota.cooldowns = {};
    if (typeof data.model === "string" && data.model.trim()) {
      delete quota.cooldowns[data.model.trim()];
    } else {
      quota.cooldowns = {};
    }
    writeJsonAtomic(QUOTA_PATH, quota);
    return { ok: true, cooldowns: quota.cooldowns };
  }

  if (route === "/api/reset-session") {
    const ws = typeof data.workspace === "string" ? data.workspace.trim() : "";
    if (!ws) return { ok: false, error: "workspace is required" };
    const sessPath = path.join(ws, ".tunnel", ".state", "sessions.json");
    const sessions = readJsonSafe(sessPath, { byModel: {}, bySlotModel: {} });
    if (!sessions.bySlotModel) sessions.bySlotModel = {};
    const slot = data.slot === "s1" || data.slot === "s2" ? data.slot : undefined;
    const model = typeof data.model === "string" && data.model.trim() ? data.model.trim() : undefined;

    if (slot && model) {
      delete sessions.bySlotModel[`${slot}::${model}`];
      if (slot === "s1") delete sessions.byModel[model];
    } else if (slot) {
      for (const k of Object.keys(sessions.bySlotModel)) {
        if (k.startsWith(`${slot}::`)) delete sessions.bySlotModel[k];
      }
      if (slot === "s1") sessions.byModel = {};
    } else {
      sessions.byModel = {};
      sessions.bySlotModel = {};
    }
    writeJsonAtomic(sessPath, sessions);
    return { ok: true, workspace: ws };
  }

  // ---- Context-Mode Control Routes ----
  if (route === "/api/ctx/state") {
    return {
      ok: true,
      settings: loadCtxSettings(),
      categories: CTX_CATEGORIES,
      telemetry: loadCtxTelemetry(),
    };
  }

  if (route === "/api/ctx/toggle") {
    const cur = loadCtxSettings();
    const paused =
      data.paused !== undefined
        ? Boolean(data.paused === true || data.paused === "true" || data.paused === "1")
        : !cur.paused;
    const settings = saveCtxSettings({ paused });
    return { ok: true, paused: settings.paused, settings };
  }

  if (route === "/api/ctx/config") {
    const cur = loadCtxSettings();
    const patch = {};
    if (typeof data.paused === "boolean") patch.paused = data.paused;
    if (typeof data.overwriteShell === "boolean") patch.overwriteShell = data.overwriteShell;
    if (data.cutoffBytes !== undefined) {
      const n = Number(data.cutoffBytes);
      if (Number.isFinite(n) && n >= 0) patch.cutoffBytes = Math.floor(n);
    }
    if (data.maxAutoIndexBytes !== undefined) {
      const n = Number(data.maxAutoIndexBytes);
      if (Number.isFinite(n) && n >= 0) patch.maxAutoIndexBytes = Math.floor(n);
    }
    if (typeof data.toggleCategory === "string" && CTX_CATEGORIES.includes(data.toggleCategory)) {
      const cat = data.toggleCategory;
      const set = new Set(cur.exemptCategories);
      if (set.has(cat)) set.delete(cat);
      else set.add(cat);
      patch.exemptCategories = [...set];
    }
    const settings = saveCtxSettings(patch);
    return { ok: true, settings };
  }

  return null;
}

// Launch with official Antigravity Sidecar SDK when inside Antigravity, else standalone HTTP
let SidecarApp = null;
try {
  const sdk = await import("sidecar_sdk");
  SidecarApp = sdk.SidecarApp;
} catch {
  // Standalone fallback for local testing
}

const isSidecarEnv = Boolean(
  process.env.ANTIGRAVITY_LS_ADDRESS &&
    process.env.ANTIGRAVITY_CSRF_TOKEN &&
    process.env.ANTIGRAVITY_SIDECAR_WEB_PORT &&
    SidecarApp
);

const ROUTES = [
  "/api/state",
  "/api/models",
  "/api/toggle",
  "/api/config",
  "/api/clear-cooldown",
  "/api/reset-session",
  "/api/ctx/state",
  "/api/ctx/toggle",
  "/api/ctx/config",
];

if (isSidecarEnv) {
  const app = new SidecarApp();
  app.page("/", () => getRenderedHtml());
  for (const route of ROUTES) {
    app.api(route, async (data) => handleRoute(route, data || {}), "GET");
    app.api(route, async (data) => handleRoute(route, data || {}), "POST");
  }
  await app.run();
  console.log("[mcp-tunnel sidecar] dashboard running");
} else {
  const port = Number.parseInt(process.env.PORT || "8766", 10);
  const host = process.env.HOST || "127.0.0.1";
  const iconFile = path.join(__dirname, "../../assets/icon.svg");

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", `http://${host}:${port}`);
    // Strip optional subpath prefix before /api/ if reverse-proxied under a subpath
    const apiIdx = url.pathname.indexOf("/api/");
    const normalizedPath = apiIdx >= 0 ? url.pathname.slice(apiIdx) : url.pathname;

    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(getRenderedHtml());
      return;
    }
    if (req.method === "GET" && url.pathname.endsWith("/preload.js")) {
      res.writeHead(200, {
        "Content-Type": "application/javascript; charset=utf-8",
        "Cache-Control": "public, max-age=3600",
      });
      res.end("// standalone mode\n");
      return;
    }
    if (req.method === "GET" && (url.pathname === "/favicon.svg" || url.pathname === "/favicon.ico")) {
      if (fs.existsSync(iconFile)) {
        res.writeHead(200, {
          "Content-Type": "image/svg+xml",
          "Cache-Control": "public, max-age=86400",
        });
        res.end(fs.readFileSync(iconFile));
        return;
      }
    }
    if (req.method === "GET" && url.pathname === "/health") {
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      });
      res.end(JSON.stringify({ ok: true, service: "mcp-tunnel-dashboard", port }));
      return;
    }

    const finish = async (payload) => {
      try {
        const out = await handleRoute(normalizedPath, payload);
        if (out === null) {
          res.writeHead(404, {
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
          });
          res.end(JSON.stringify({ error: "Not found" }));
          return;
        }
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
        });
        res.end(JSON.stringify(out));
      } catch (e) {
        res.writeHead(500, {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
        });
        res.end(JSON.stringify({ error: e instanceof Error ? e.message : String(e) }));
      }
    };
    if (req.method === "GET") {
      void finish(Object.fromEntries(url.searchParams.entries()));
    } else {
      let body = "";
      req.on("data", (c) => {
        body += c;
      });
      req.on("end", () => {
        try {
          void finish(JSON.parse(body || "{}"));
        } catch (e) {
          res.writeHead(400, {
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
          });
          res.end(JSON.stringify({ error: e instanceof Error ? e.message : String(e) }));
        }
      });
    }
  });
  server.listen(port, host, () => {
    console.log(`[mcp-tunnel sidecar] standalone http://${host}:${port}`);
  });
}
