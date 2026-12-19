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
const AGY_DIR = process.env.ANTIGRAVITY_APP_DATA_DIR || path.join(HOME, ".gemini", "antigravity-cli");
const AGY_DB_PATH = path.join(AGY_DIR, "conversation_summaries.db");
const AGY_BRAIN_DIR = path.join(AGY_DIR, "brain");
const OPENCODE_DB_PATH =
  process.env.OPENCODE_DB_PATH || path.join(HOME, ".local", "share", "opencode", "opencode.db");

// mtime+size cache: filePath -> { mtimeMs, size, models }
const agyTranscriptCache = new Map();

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
      startedAt: live.activeRun?.startedAt || null,
      deadlineAt: live.activeRun?.deadlineAt || null,
      wrapUpSentAt: live.activeRun?.wrapUpSentAt || null,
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

function toInt(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function round1(value) {
  return Math.round(value * 10) / 10;
}

function parseAgyTranscript(filePath) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    agyTranscriptCache.delete(filePath);
    return null;
  }
  const cached = agyTranscriptCache.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.models;
  }

  const models = {};
  try {
    const text = fs.readFileSync(filePath, "utf8");
    for (const line of text.split("\n")) {
      if (!line.includes('"PLANNER_RESPONSE"')) continue;
      let row;
      try {
        row = JSON.parse(line);
      } catch {
        continue;
      }
      if (!row || row.type !== "PLANNER_RESPONSE") continue;
      const model =
        typeof row.model === "string" && row.model.trim() ? row.model.trim() : "unknown";
      const uncached = toInt(row.input_tokens);
      const cacheRead = toInt(row.cache_read_tokens);
      const output = toInt(row.output_tokens);
      const m = models[model] || (models[model] = { input: 0, cache: 0, output: 0, reasoning: 0, calls: 0 });
      m.input += uncached + cacheRead;
      m.cache += cacheRead;
      m.output += output;
      m.calls += 1;
    }
  } catch {
    // Unreadable transcript: treat as empty and cache by stat
  }
  agyTranscriptCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, models });
  return models;
}

function mergeModelStats(target, models) {
  for (const [model, stats] of Object.entries(models || {})) {
    const t =
      target[model] || (target[model] = { input: 0, cache: 0, output: 0, reasoning: 0, calls: 0 });
    t.input += toInt(stats.input);
    t.cache += toInt(stats.cache);
    t.output += toInt(stats.output);
    t.reasoning += toInt(stats.reasoning);
    t.calls += toInt(stats.calls);
  }
}

function sumModelStats(models) {
  const total = { input: 0, cache: 0, output: 0, reasoning: 0, calls: 0 };
  for (const m of Object.values(models || {})) {
    total.input += toInt(m.input);
    total.cache += toInt(m.cache);
    total.output += toInt(m.output);
    total.reasoning += toInt(m.reasoning);
    total.calls += toInt(m.calls);
  }
  return total;
}

function modelsToRows(models, source) {
  return Object.entries(models || {})
    .map(([model, m]) => ({
      model,
      source,
      input: toInt(m.input),
      cache: toInt(m.cache),
      output: toInt(m.output),
      reasoning: toInt(m.reasoning),
      calls: toInt(m.calls),
    }))
    .sort((a, b) => b.input + b.output - (a.input + a.output) || a.model.localeCompare(b.model));
}

function sortAndTotal(rows) {
  const sorted = rows.sort(
    (a, b) => b.input + b.output - (a.input + a.output) || a.model.localeCompare(b.model)
  );
  const total = { input: 0, cache: 0, output: 0, reasoning: 0, calls: 0 };
  for (const r of sorted) {
    total.input += toInt(r.input);
    total.cache += toInt(r.cache);
    total.output += toInt(r.output);
    total.reasoning += toInt(r.reasoning);
    total.calls += toInt(r.calls);
  }
  return { rows: sorted, total };
}

function loadAgyConversations() {
  let db;
  try {
    if (!fs.existsSync(AGY_DB_PATH)) return [];
    db = new DatabaseSync(AGY_DB_PATH, { readOnly: true, timeout: 1500 });
    const rows = db
      .prepare(
        `SELECT conversation_id, title, preview, step_count, last_modified_time,
                workspace_uris, status, parent_conversation_id, not_fully_idle
         FROM conversation_summaries
         WHERE COALESCE(parent_conversation_id, '') = ''
         ORDER BY last_modified_time DESC
         LIMIT 25`
      )
      .all();
    return rows.map((row) => {
      let workspace = null;
      try {
        const parsed = JSON.parse(row.workspace_uris || "[]");
        if (Array.isArray(parsed) && typeof parsed[0] === "string") {
          workspace = parsed[0].replace(/^file:\/\//, "");
        }
      } catch {
        workspace = null;
      }
      const id = String(row.conversation_id || "");
      const title =
        String(row.title || "").trim() ||
        String(row.preview || "").trim().slice(0, 48) ||
        id.slice(0, 8);
      const status =
        row.status === "CASCADE_RUN_STATUS_RUNNING" || toInt(row.not_fully_idle) === 1
          ? "running"
          : "idle";
      return {
        id,
        title,
        workspace,
        status,
        stepCount: toInt(row.step_count),
        lastModified: row.last_modified_time || null,
      };
    });
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

function loadAllAgyModels() {
  const totals = {};
  try {
    if (!fs.existsSync(AGY_BRAIN_DIR)) return totals;
    const dirs = fs
      .readdirSync(AGY_BRAIN_DIR, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .slice(0, 500);
    for (const entry of dirs) {
      const filePath = path.join(
        AGY_BRAIN_DIR,
        entry.name,
        ".system_generated",
        "logs",
        "transcript.jsonl"
      );
      if (!fs.existsSync(filePath)) continue;
      const models = parseAgyTranscript(filePath);
      if (models) mergeModelStats(totals, models);
    }
  } catch {}
  return totals;
}

function loadOpenCodeTelemetry() {
  const sessionById = new Map();
  const sessionDirById = new Map();
  const ctxBySession = new Map();
  const modelTotals = {};
  const perSessionRows = [];
  let db;
  try {
    if (!fs.existsSync(OPENCODE_DB_PATH)) {
      return { sessionById, ctxBySession, modelTotals, perSessionRows };
    }
    db = new DatabaseSync(OPENCODE_DB_PATH, { readOnly: true, timeout: 1500 });

    const sessions = db
      .prepare(
        `SELECT id, directory, title, model, tokens_input, tokens_cache_read,
                tokens_output, tokens_reasoning, time_busy, time_idle, time_updated
         FROM session_v2
         ORDER BY time_updated DESC
         LIMIT 100`
      )
      .all();
    for (const row of sessions) {
      let model = "unknown";
      try {
        const parsed = JSON.parse(row.model || "{}");
        model = parsed.providerID && parsed.id ? `${parsed.providerID}/${parsed.id}` : parsed.id || "unknown";
      } catch {
        model = "unknown";
      }
      sessionById.set(row.id, {
        id: row.id,
        directory: row.directory || null,
        model,
        tokensInput: toInt(row.tokens_input),
        tokensCacheRead: toInt(row.tokens_cache_read),
        tokensOutput: toInt(row.tokens_output),
        tokensReasoning: toInt(row.tokens_reasoning),
        timeUpdated: row.time_updated,
      });
    }

    const dirs = db.prepare("SELECT id, directory FROM session_v2").all();
    for (const row of dirs) sessionDirById.set(row.id, row.directory || null);

    const grouped = db
      .prepare(
        `SELECT session_id,
                COALESCE(json_extract(data, '$.model.providerID') || '/' || json_extract(data, '$.model.id'), 'opencode/unknown') AS mdl,
                COUNT(*) AS calls,
                COALESCE(SUM(CAST(json_extract(data, '$.tokens.input') AS INTEGER)), 0) AS inp,
                COALESCE(SUM(CAST(json_extract(data, '$.tokens.cache.read') AS INTEGER)), 0) AS cr,
                COALESCE(SUM(CAST(json_extract(data, '$.tokens.output') AS INTEGER)), 0) AS outp,
                COALESCE(SUM(CAST(json_extract(data, '$.tokens.reasoning') AS INTEGER)), 0) AS reas
         FROM session_message
         WHERE type = 'assistant'
         GROUP BY session_id, mdl`
      )
      .all();
    for (const row of grouped) {
      const mdl = row.mdl || "opencode/unknown";
      const inp = toInt(row.inp);
      const cr = toInt(row.cr);
      const stats = { input: inp + cr, cache: cr, output: toInt(row.outp), reasoning: toInt(row.reas), calls: toInt(row.calls) };
      mergeModelStats(modelTotals, { [mdl]: stats });
      perSessionRows.push({ sessionId: row.session_id, model: mdl, ...stats });
    }

    const ctxRows = db
      .prepare(
        `SELECT session_id,
                COALESCE(CAST(json_extract(data, '$.tokens.input') AS INTEGER), 0)
                + COALESCE(CAST(json_extract(data, '$.tokens.cache.read') AS INTEGER), 0)
                + COALESCE(CAST(json_extract(data, '$.tokens.output') AS INTEGER), 0)
                + COALESCE(CAST(json_extract(data, '$.tokens.reasoning') AS INTEGER), 0) AS ctx_tokens
         FROM session_message
         WHERE type = 'assistant'
         ORDER BY time_created DESC
         LIMIT 200`
      )
      .all();
    for (const row of ctxRows) {
      if (!ctxBySession.has(row.session_id)) {
        ctxBySession.set(row.session_id, toInt(row.ctx_tokens));
      }
    }
  } catch {
    // Missing/locked DB: leave whatever was loaded
  } finally {
    try {
      db?.close();
    } catch {}
  }
  return { sessionById, ctxBySession, modelTotals, perSessionRows, sessionDirById };
}

function findStickySessionId(slotId, model, preferredWs, workspaceSessions) {
  const ordered = [
    ...workspaceSessions.filter((e) => e.workspace === preferredWs),
    ...workspaceSessions.filter((e) => e.workspace !== preferredWs),
  ];
  for (const entry of ordered) {
    for (const rec of entry.sessions || []) {
      if (rec.model === model && (!rec.slot || rec.slot === slotId || slotId === "fallback")) {
        return rec.sessionId || null;
      }
      if (rec.key === `${slotId}::${model}`) return rec.sessionId || null;
      if (
        slotId === "fallback" &&
        typeof rec.key === "string" &&
        rec.key.startsWith("fallback::") &&
        rec.key.endsWith(`::${model}`)
      ) {
        return rec.sessionId || null;
      }
    }
  }
  return null;
}

function buildMonitor(data = {}) {
  const config = loadConfig();
  const quota = loadQuotaState();
  const { recentTasks, workspaceSessions } = loadRecentTasksAndSessions();

  const conversations = loadAgyConversations();
  const requestedId = typeof data.conversationId === "string" ? data.conversationId.trim() : "";
  const selectedConversationId =
    (requestedId && conversations.some((c) => c.id === requestedId) ? requestedId : null) ||
    conversations[0]?.id ||
    null;
  const selected = conversations.find((c) => c.id === selectedConversationId) || null;

  const agyAllModels = loadAllAgyModels();
  const agyConvModels = {};
  if (selectedConversationId) {
    const convTranscript = path.join(
      AGY_BRAIN_DIR,
      selectedConversationId,
      ".system_generated",
      "logs",
      "transcript.jsonl"
    );
    const models = parseAgyTranscript(convTranscript);
    if (models) mergeModelStats(agyConvModels, models);
  }
  const agyAllTotal = sumModelStats(agyAllModels);
  const agyConvTotal = sumModelStats(agyConvModels);

  const oc = loadOpenCodeTelemetry();
  const selectedWorkspace = selected?.workspace || null;
  const normalizeDir = (p) => (typeof p === "string" ? p.replace(/\/+$/, "") : p);
  const selectedWsNorm = normalizeDir(selectedWorkspace);

  const ocConvModels = {};
  if (selectedWsNorm) {
    for (const row of oc.perSessionRows) {
      if (normalizeDir(oc.sessionDirById?.get(row.sessionId)) !== selectedWsNorm) continue;
      const stats = { input: row.input, cache: row.cache, output: row.output, reasoning: row.reasoning, calls: row.calls };
      mergeModelStats(ocConvModels, { [row.model]: stats });
    }
  }

  const conversationTokens = sortAndTotal([
    ...modelsToRows(agyConvModels, "antigravity"),
    ...modelsToRows(ocConvModels, "opencode"),
  ]);
  const opencodeTokens = sortAndTotal(modelsToRows(oc.modelTotals, "opencode"));
  const allBySource = {};
  for (const row of modelsToRows(agyAllModels, "antigravity")) {
    allBySource[`antigravity::${row.model}`] = row;
  }
  for (const row of modelsToRows(oc.modelTotals, "opencode")) {
    allBySource[`opencode::${row.model}`] = row;
  }
  const allTokens = sortAndTotal(Object.values(allBySource));

  const hasTunnelData = (ws) =>
    Boolean(
      ws &&
        (recentTasks.some((t) => t.workspace === ws) ||
          workspaceSessions.some((s) => s.workspace === ws))
    );
  const preferredWorkspace =
    (selectedWorkspace && hasTunnelData(selectedWorkspace) ? selectedWorkspace : null) ||
    recentTasks[0]?.workspace ||
    workspaceSessions[0]?.workspace ||
    selectedWorkspace ||
    null;

  const primaryModel = config.modelChain[0] || "unknown";
  const primaryCooldown = quota.active[primaryModel] || null;

  const cooldownFields = (model) => {
    const cd = model ? quota.active[model] : null;
    if (!cd) return { cooldownUntil: null, cooldownMinLeft: 0 };
    const untilMs = Date.parse(cd.until);
    return {
      cooldownUntil: cd.until || null,
      cooldownMinLeft: Number.isFinite(untilMs)
        ? Math.max(0, round1((untilMs - Date.now()) / 60000))
        : 0,
    };
  };

  const cachePctFor = (sessionId) => {
    if (!sessionId) return null;
    const row = oc.sessionById.get(sessionId);
    if (!row) return null;
    const denom = row.tokensInput + row.tokensCacheRead;
    return denom > 0 ? round1((row.tokensCacheRead / denom) * 100) : 0;
  };

  const contextPctFor = (contextTokens) => {
    const limit = config.contextLimit || 200000;
    return Math.min(100, round1((contextTokens / limit) * 100));
  };

  const toLastTask = (t) =>
    t
      ? {
          taskId: t.taskId,
          title: t.title,
          round: t.round,
          status: t.status,
          updatedAt: t.updatedAt,
          workspace: t.workspace,
        }
      : null;

  const buildSlot = (slotId, index, label, role) => {
    const slotTasks = recentTasks.filter((t) => (t.slot || "s1") === slotId);
    const runningTask = slotTasks.find((t) => t.status === "running_support") || null;
    const lastTask = slotTasks[0] || null;
    const activeCount = runningTask ? 1 : 0;
    const chosen = runningTask || lastTask;
    const model = chosen?.modelUsed || config.modelChain[0] || "unknown";
    const ws = chosen?.workspace || preferredWorkspace;
    const sessionId =
      chosen?.sessionId ||
      findStickySessionId(slotId, model, ws, workspaceSessions);
    const contextTokens =
      toInt(chosen?.contextTokens) ||
      (sessionId ? toInt(oc.ctxBySession.get(sessionId)) : 0);
    const deadlineMs = runningTask?.deadlineAt
      ? Date.parse(runningTask.deadlineAt)
      : runningTask?.startedAt
        ? Date.parse(runningTask.startedAt) + (config.turnTimeoutSec || 600) * 1000
        : NaN;
    const remainingSec =
      runningTask && Number.isFinite(deadlineMs)
        ? Math.max(0, Math.ceil((deadlineMs - Date.now()) / 1000))
        : null;
    return {
      index,
      id: slotId,
      label,
      role,
      activeCount,
      status: activeCount > 0 ? "running" : "idle",
      model,
      isFallback: Boolean(primaryModel && model && model !== primaryModel),
      sessionId,
      remainingSec,
      wrapUpSent: Boolean(runningTask?.wrapUpSentAt),
      contextTokens,
      contextLimit: config.contextLimit || 200000,
      contextPct: contextPctFor(contextTokens),
      cachePct: cachePctFor(sessionId),
      ...cooldownFields(model),
      lastTask: toLastTask(lastTask),
    };
  };

  const s1 = buildSlot("s1", 1, "OPENCODE · S1", "shared");
  const s2 = {
    ...buildSlot("s2", 2, "OPENCODE · S2", "worktree"),
    enabled: config.maxSlots >= 2,
    throttled: Boolean(primaryCooldown),
  };
  const slots = [s1, s2];

  const fallbackModel = config.modelChain[1] || null;
  if (fallbackModel) {
    const hasStickyFallback = workspaceSessions.some((entry) =>
      (entry.sessions || []).some(
        (rec) =>
          rec.model === fallbackModel ||
          rec.key === `s1::${fallbackModel}` ||
          rec.key === `fallback::${fallbackModel}`
      )
    );
    if (hasStickyFallback || primaryCooldown) {
      const sessionId = findStickySessionId("fallback", fallbackModel, preferredWorkspace, workspaceSessions);
      const contextTokens = sessionId ? toInt(oc.ctxBySession.get(sessionId)) : 0;
      const shortModel = fallbackModel.split("/").filter(Boolean).pop() || fallbackModel;
      slots.push({
        index: 3,
        id: "fallback",
        label: `FALLBACK · ${shortModel}`,
        role: "fallback",
        activeCount: 0,
        status: "idle",
        model: fallbackModel,
        isFallback: true,
        sessionId,
        contextTokens,
        contextLimit: config.contextLimit || 200000,
        contextPct: contextPctFor(contextTokens),
        cachePct: cachePctFor(sessionId),
        ...cooldownFields(fallbackModel),
        lastTask: toLastTask(recentTasks.find((t) => t.modelUsed === fallbackModel) || null),
      });
    }
  }

  const runningConvs = conversations.filter((c) => c.status === "running").length;
  const primaryCdFields = cooldownFields(primaryModel);

  return {
    ok: true,
    serverTime: new Date().toISOString(),
    primaryModel,
    fallbackModel,
    allowPaidFallback: Boolean(config.allowPaidFallback),
    primaryCooldown: primaryCooldown
      ? {
          model: primaryModel,
          reason: primaryCooldown.reason || "rate_limit",
          until: primaryCdFields.cooldownUntil,
          minLeft: primaryCdFields.cooldownMinLeft,
        }
      : null,
    conversations,
    selectedConversationId,
    agy: {
      status: runningConvs > 0 ? "running" : "idle",
      activeCount: runningConvs,
      conversationTitle: selected?.title || null,
      workspace: selectedWorkspace,
      stepCount: selected?.stepCount ?? 0,
      lastModified: selected?.lastModified || null,
      convCachePct: agyConvTotal.input > 0 ? round1((agyConvTotal.cache / agyConvTotal.input) * 100) : 0,
      allCachePct: agyAllTotal.input > 0 ? round1((agyAllTotal.cache / agyAllTotal.input) * 100) : 0,
      convTokensIn: agyConvTotal.input,
      convTokensCache: agyConvTotal.cache,
      convTokensOut: agyConvTotal.output,
      convCalls: agyConvTotal.calls,
    },
    slots,
    tokens: {
      conversation: conversationTokens,
      opencode: opencodeTokens,
      all: allTokens,
    },
  };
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

  if (route === "/api/monitor") {
    return buildMonitor(data);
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
  "/api/monitor",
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
