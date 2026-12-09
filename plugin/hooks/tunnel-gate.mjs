#!/usr/bin/env node
// Antigravity Lifecycle Hook for mcp-tunnel (v1.4.0)
// - SessionStart: injects live ACTIVE/PAUSED status & primary OpenCode model.
// - PreToolUse (write_file | edit_file): 1-time soft-gate when mcp-tunnel is ACTIVE
//   and Neon attempts to write/edit bulk code directly (>= 50 lines write / >= 60 lines edit).
//   Always respects Dashboard PAUSED state, exempts docs/configs/artifacts/.tunnel,
//   and automatically allows retry #2 for the same file to prevent deadlocks.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const HOME = process.env.HOME || process.env.USERPROFILE || os.homedir();
const GLOBAL_DIR = process.env.TUNNEL_GLOBAL_DIR || path.join(HOME, ".mcp-tunnel");
const CONFIG_PATH = path.join(GLOBAL_DIR, "config.json");
const QUOTA_PATH = path.join(GLOBAL_DIR, "quota-state.json");
const GATE_STATE_DIR = path.join(GLOBAL_DIR, ".gate-state");

const DEFAULT_MODEL_CHAIN = [
  "opencode/deepseek-v4.1-flash-free",
  "deepseek/deepseek-flash",
];

const EXEMPT_EXTENSIONS = new Set([
  ".md",
  ".markdown",
  ".txt",
  ".rst",
  ".json",
  ".jsonc",
  ".yaml",
  ".yml",
  ".toml",
  ".ini",
  ".env",
  ".lock",
  ".csv",
  ".tsv",
  ".svg",
  ".gitignore",
  ".dockerignore",
  ".editorconfig",
  ".npmrc",
]);

const EXEMPT_PATH_SEGMENTS = [
  "/.tunnel/",
  "/.mcp-tunnel/",
  "/.gemini/antigravity-cli/brain/",
  "/.gemini/antigravity/artifacts/",
  "/.gemini/antigravity-ide/",
  "/.gemini/config/",
];

const NUDGE_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours
const STALE_FILE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function loadLiveConfig() {
  const raw = readJsonSafe(CONFIG_PATH, {});
  const envChain = process.env.TUNNEL_MODEL_CHAIN
    ? process.env.TUNNEL_MODEL_CHAIN.split(",").map((s) => s.trim()).filter(Boolean)
    : [];
  const modelChain =
    Array.isArray(raw.modelChain) && raw.modelChain.length > 0
      ? raw.modelChain.map((s) => String(s).trim()).filter(Boolean)
      : envChain.length > 0
        ? envChain
        : DEFAULT_MODEL_CHAIN;

  const writeThreshold = Number(
    raw.hookWriteThreshold ?? process.env.TUNNEL_HOOK_WRITE_THRESHOLD ?? 50
  );
  const editThreshold = Number(
    raw.hookEditThreshold ?? process.env.TUNNEL_HOOK_EDIT_THRESHOLD ?? 60
  );

  return {
    enabled: raw.enabled !== undefined ? Boolean(raw.enabled) : true,
    modelChain,
    maxSlots: Number(raw.maxSlots) === 1 ? 1 : 2,
    writeThreshold: Number.isFinite(writeThreshold) && writeThreshold > 0 ? writeThreshold : 50,
    editThreshold: Number.isFinite(editThreshold) && editThreshold > 0 ? editThreshold : 60,
  };
}

function getActivePrimaryCooldown(primaryModel) {
  if (!primaryModel) return null;
  const raw = readJsonSafe(QUOTA_PATH, { cooldowns: {} });
  const cd = raw?.cooldowns?.[primaryModel];
  if (cd && cd.until && Date.parse(cd.until) > Date.now()) {
    return cd;
  }
  return null;
}

function countLines(text) {
  if (!text || typeof text !== "string") return 0;
  const trimmed = text.replace(/\r\n/g, "\n");
  if (!trimmed.length) return 0;
  return trimmed.split("\n").length;
}

function isExemptPath(targetPath, args) {
  if (!targetPath || typeof targetPath !== "string") return true;
  if (args && args.ArtifactMetadata) return true;

  const normalized = targetPath.replace(/\\/g, "/");
  for (const seg of EXEMPT_PATH_SEGMENTS) {
    if (normalized.includes(seg)) return true;
  }

  const base = path.basename(normalized);
  const baseLower = base.toLowerCase();
  if (
    baseLower.startsWith(".env") ||
    baseLower.startsWith("license") ||
    baseLower.startsWith("readme")
  ) {
    return true;
  }

  const ext = path.extname(baseLower);
  if (ext && EXEMPT_EXTENSIONS.has(ext)) return true;

  return false;
}

function extractEditedLineCount(toolName, args) {
  if (!args || typeof args !== "object") return 0;
  if (toolName === "write_file") {
    return countLines(args.Content ?? args.content ?? "");
  }
  if (toolName === "edit_file") {
    if (Array.isArray(args.Edits)) {
      return args.Edits.reduce(
        (sum, item) => sum + countLines(item && typeof item === "object" ? item.Replacement ?? "" : ""),
        0
      );
    }
    return countLines(args.Replacement ?? args.replacement ?? "");
  }
  return 0;
}

function getStateFilePath(conversationId) {
  const safe = String(conversationId || "default")
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .slice(0, 80);
  return path.join(GATE_STATE_DIR, `${safe}.json`);
}

function cleanupOldStateFiles() {
  try {
    if (!fs.existsSync(GATE_STATE_DIR)) return;
    const now = Date.now();
    for (const name of fs.readdirSync(GATE_STATE_DIR)) {
      const full = path.join(GATE_STATE_DIR, name);
      try {
        const st = fs.statSync(full);
        if (now - st.mtimeMs > STALE_FILE_TTL_MS) {
          fs.unlinkSync(full);
        }
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
}

function hasRecentNudge(conversationId, key) {
  const statePath = getStateFilePath(conversationId);
  const state = readJsonSafe(statePath, { nudged: {} });
  const entry = state?.nudged?.[key];
  if (!entry || !entry.ts) return false;
  return Date.now() - Number(entry.ts) < NUDGE_TTL_MS;
}

function recordNudge(conversationId, key, lines) {
  try {
    fs.mkdirSync(GATE_STATE_DIR, { recursive: true });
    cleanupOldStateFiles();
    const statePath = getStateFilePath(conversationId);
    const state = readJsonSafe(statePath, { nudged: {} });
    const nudged = state && typeof state.nudged === "object" ? state.nudged : {};
    nudged[key] = { ts: Date.now(), lines };
    const tmp = `${statePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ nudged }, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, statePath);
  } catch {
    // never block if state write fails
  }
}

function handleSessionStart(cfg) {
  if (!cfg.enabled) {
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage:
              "[mcp-tunnel] Status: PAUSED on Dashboard — handle coding tasks directly on Neon; do NOT call tunnel tools.",
          },
        },
      ],
    };
  }

  const primary = cfg.modelChain[0] || DEFAULT_MODEL_CHAIN[0];
  const fallback = cfg.modelChain[1] || "none";
  const cd = getActivePrimaryCooldown(primary);
  const effectiveSlots = cd ? 1 : cfg.maxSlots;
  const cdNote = cd ? ` (primary in 429 cooldown -> using ${fallback})` : "";

  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage:
            `[mcp-tunnel] Status: ACTIVE | Primary: ${primary}${cdNote} | Fallback: ${fallback} | Slots: ${effectiveSlots}/${cfg.maxSlots}. ` +
            `MANDATORY DELEGATION: Before writing/editing >=40 lines of decided code, tests, SQL, VBA, UI, or scripts (1-3 files), delegate via eager tools tunnel_create_task -> tunnel_send_ok + background --wait instead of coding directly with write_file/edit_file, unless covered by the 6 Never-Delegate exceptions.`,
        },
      },
    ],
  };
}

function handlePreToolUse(payload, cfg) {
  if (!cfg.enabled) {
    return { decision: "allow" };
  }

  const toolCall = payload?.toolCall || {};
  const toolName = String(toolCall.name || "");
  if (toolName !== "write_file" && toolName !== "edit_file") {
    return { decision: "allow" };
  }

  const args = toolCall.args && typeof toolCall.args === "object" ? toolCall.args : {};
  const targetPath = String(args.Path ?? args.path ?? args.TargetFile ?? "");

  if (isExemptPath(targetPath, args)) {
    return { decision: "allow" };
  }

  const lines = extractEditedLineCount(toolName, args);
  const threshold = toolName === "write_file" ? cfg.writeThreshold : cfg.editThreshold;
  if (lines < threshold) {
    return { decision: "allow" };
  }

  const normalizedKey = `${toolName}:${path.resolve(targetPath)}`;
  const convId = payload?.conversationId || "default";

  // Second attempt for the same file in this conversation passes automatically
  // so genuine Never-Delegate exceptions (auth, deep debugging, etc.) never deadlock.
  if (hasRecentNudge(convId, normalizedKey)) {
    return { decision: "allow" };
  }

  recordNudge(convId, normalizedKey, lines);

  const primary = cfg.modelChain[0] || DEFAULT_MODEL_CHAIN[0];
  const base = path.basename(targetPath);

  return {
    decision: "deny",
    reason:
      `[mcp-tunnel gate] Blocked first direct ${toolName} of ${lines} lines to '${base}' because mcp-tunnel is ACTIVE (Primary: ${primary}). ` +
      `Per Delegation Policy, offload decided bulk code/test/SQL/VBA/UI/script tasks via eager tools tunnel_create_task -> tunnel_send_ok (use tunnel-planner for multi-file work, deepseek-tunnel for execution). ` +
      `If '${base}' genuinely falls under one of the 6 Never-Delegate exceptions (unknown-root-cause deep debug, ambiguous architecture, auth/security/billing, destructive infra, <40L trivial fix, or OpenCode failed/timed out), state the exception in 1 line and retry ${toolName} — attempt #2 for this file is allowed automatically.`,
  };
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8").trim();
}

async function main() {
  try {
    const raw = await readStdin();
    if (!raw) {
      process.stdout.write("{}\n");
      return;
    }
    const payload = JSON.parse(raw);
    const event = String(payload?.hookEventName || "");
    const cfg = loadLiveConfig();

    let out = {};
    if (event === "SessionStart") {
      out = handleSessionStart(cfg);
    } else if (event === "PreToolUse") {
      out = handlePreToolUse(payload, cfg);
    }

    process.stdout.write(JSON.stringify(out) + "\n");
  } catch {
    // Always fail open so hook issues never break the agent loop
    process.stdout.write("{}\n");
  }
}

void main();
