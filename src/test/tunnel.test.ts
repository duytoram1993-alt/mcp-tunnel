import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { appendMarkdownTurn, formatTurnBlock, readMarkdownSlice } from "../markdown.js";
import {
  buildDeepseekPrompt,
  detectQuotaError,
  extractJsonEventInfo,
  OpencodeRunner,
} from "../opencode-runner.js";
import { TunnelStore } from "../store.js";
import type { TaskState, TunnelConfig } from "../types.js";

async function makeTempDir(prefix: string): Promise<string> {
  return fsp.mkdtemp(path.join(os.tmpdir(), prefix));
}

function makeConfig(globalStateDir: string, opencodeBin: string): TunnelConfig {
  return {
    role: "neon",
    modelChain: ["opencode/deepseek-v4.1-flash-free", "deepseek/deepseek-flash"],
    allowPaidFallback: true,
    freeCooldownMinutes: 30,
    defaultMaxRounds: 5,
    turnTimeoutSec: 30,
    idleTimeoutSec: 30,
    opencodeBin,
    globalStateDir,
    contextLimit: 200_000,
    compactThreshold: 0.75,
  };
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs: number,
  label: string
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

test("detectQuotaError matches quota/rate-limit errors and ignores code errors", () => {
  assert.ok(detectQuotaError("HTTP 429 Too Many Requests"));
  assert.ok(detectQuotaError("Error: rate_limit_exceeded on free model"));
  assert.ok(detectQuotaError("Daily limit exceeded for free tier"));
  assert.ok(detectQuotaError("insufficient_quota: out of credits"));
  assert.equal(detectQuotaError("TS2322: Type 'string' is not assignable to type 'number'"), undefined);
  assert.equal(detectQuotaError("AssertionError: expected 2 to equal 3"), undefined);
});

test("extractJsonEventInfo parses OpenCode NDJSON session, text, and errors", () => {
  const e1 = extractJsonEventInfo(
    JSON.stringify({ type: "text", sessionID: "ses_123", part: { text: "Hello world" } })
  );
  assert.equal(e1.sessionId, "ses_123");
  assert.equal(e1.textChunk, "Hello world");
  assert.equal(e1.errorMessage, undefined);

  const e2 = extractJsonEventInfo(
    JSON.stringify({ type: "error", error: { message: "429 rate limit exceeded" } })
  );
  assert.equal(e2.errorMessage, "429 rate limit exceeded");
});

test("extractJsonEventInfo parses step_finish token usage", () => {
  const full = extractJsonEventInfo(
    JSON.stringify({
      type: "step_finish",
      part: {
        tokens: {
          input: 1000,
          output: 200,
          reasoning: 50,
          cache: { read: 500, write: 250 },
        },
      },
    })
  );
  assert.equal(full.contextTokens, 2000);

  const partial = extractJsonEventInfo(
    JSON.stringify({
      type: "step_finish",
      part: { tokens: { input: 10, output: 5 } },
    })
  );
  assert.equal(partial.contextTokens, 15);

  const notStep = extractJsonEventInfo(
    JSON.stringify({ type: "text", part: { text: "hello" } })
  );
  assert.equal(notStep.contextTokens, undefined);
});

test("buildDeepseekPrompt is English-only and requires concise English reports", () => {
  const task = {
    taskId: "20261204-1601-test",
    round: 1,
    workspace: "/tmp/workspace",
    mdPath: "/tmp/workspace/.tunnel/20261204-1601-test.md",
  } as TaskState;

  const prompt = buildDeepseekPrompt(task, "Focus on tests");

  assert.match(prompt, /### Summary/);
  assert.match(prompt, /### Changed Files/);
  assert.match(prompt, /### Verification/);
  assert.match(prompt, /### Review Notes/);
  assert.match(prompt, /strictly in concise English/i);
  assert.match(prompt, /Additional note from Neon: Focus on tests/);
  assert.doesNotMatch(
    prompt,
    /[ăâđêôơưàáảãạằắẳẵặầấẩẫậèéẻẽẹềếểễệìíỉĩịòóỏõọồốổỗộờớởỡợùúủũụừứửữựỳýỷỹỵ]/i
  );

  const warm = buildDeepseekPrompt(task, "Focus on tests", true);
  assert.ok(warm.length < prompt.length);
  assert.match(warm, /Continue as the Support agent/);
  assert.match(warm, /tunnel_read_task/);
  assert.match(warm, /tunnel_append_md/);
  assert.match(warm, /tunnel_send_ok/);
  assert.doesNotMatch(warm, /MANDATORY procedure/);
});

async function runAutoAckScenario(params: {
  tokens: number;
  sessionId: string;
}): Promise<{
  state: TaskState;
  compactMarker: string;
  cleanup: () => Promise<void>;
}> {
  const ws = await makeTempDir("tunnel-ws-ctx-");
  const globalDir = await makeTempDir("tunnel-global-ctx-");
  const mockBin = path.join(globalDir, "mock-opencode.mjs");
  const compactMarker = path.join(globalDir, "compact-called.txt");

  const mockScript = `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "api" && args[1] === "session.compact") {
  fs.appendFileSync(${JSON.stringify(compactMarker)}, args.join(" ") + "\\n");
  process.exit(0);
}
console.log(JSON.stringify({ type: "text", sessionID: ${JSON.stringify(params.sessionId)}, part: { text: "### Summary\\n- Work completed." } }));
console.log(JSON.stringify({ type: "step_finish", part: { tokens: { input: ${params.tokens}, output: 0, reasoning: 0 } } }));
process.exit(0);
`;

  await fsp.writeFile(mockBin, mockScript, { mode: 0o755 });
  const config = makeConfig(globalDir, mockBin);
  const store = new TunnelStore(config);
  const runner = new OpencodeRunner(config, store);

  const task = await store.createTask({
    workspace: ws,
    title: "Context telemetry",
    content: "### Goal\n- Test context telemetry",
  });

  await runner.dispatchInBackground({ taskId: task.taskId, workspace: ws });

  const { matched, state } = await store.waitForState(
    task.taskId,
    ws,
    (s) => s.status === "waiting_review",
    15_000
  );
  assert.equal(matched, true);

  return {
    state,
    compactMarker,
    cleanup: async () => {
      await fsp.rm(ws, { recursive: true, force: true });
      await fsp.rm(globalDir, { recursive: true, force: true });
    },
  };
}

test("auto-compact fires session.compact when context usage is at least 75%", async () => {
  const { state, compactMarker, cleanup } = await runAutoAckScenario({
    tokens: 160_000,
    sessionId: "ses_ctx_high",
  });

  try {
    assert.equal(state.lastContextTokens, 160_000);
    assert.equal(state.lastContextUsagePct, 80);
    assert.equal(state.compactionTriggered, true);
    assert.equal(state.lastAck?.contextTokens, 160_000);
    assert.equal(state.lastAck?.contextUsagePct, 80);
    assert.equal(state.lastAck?.compactionTriggered, true);

    await waitFor(
      () => fs.existsSync(compactMarker),
      5_000,
      "session.compact invocation"
    );
    const call = await fsp.readFile(compactMarker, "utf8");
    assert.match(call, /session\.compact/);
    assert.match(call, /--param sessionID=ses_ctx_high/);
    assert.match(call, /-d \{\}/);
  } finally {
    await cleanup();
  }
});

test("auto-compact does not fire below 75% context usage", async () => {
  const { state, compactMarker, cleanup } = await runAutoAckScenario({
    tokens: 50_000,
    sessionId: "ses_ctx_low",
  });

  try {
    assert.equal(state.lastContextTokens, 50_000);
    assert.equal(state.lastContextUsagePct, 25);
    assert.equal(state.compactionTriggered, false);
    assert.equal(state.lastAck?.compactionTriggered, false);

    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(fs.existsSync(compactMarker), false);
  } finally {
    await cleanup();
  }
});

test("store creates task in workspace/.tunnel and reads exact Markdown deltas", async () => {
  const ws = await makeTempDir("tunnel-ws-");
  const globalDir = await makeTempDir("tunnel-global-");

  try {
    const config = makeConfig(globalDir, "/bin/true");
    const store = new TunnelStore(config);

    const task = await store.createTask({
      workspace: ws,
      title: "Add health endpoint",
      content: "### Mục tiêu\n- Thêm GET /health trả 200 OK",
    });

    assert.equal(task.status, "draft");
    assert.ok(task.mdPath.startsWith(path.join(ws, ".tunnel")));
    assert.ok(fs.existsSync(task.mdPath));

    // Append DeepSeek reply
    const replyBlock = formatTurnBlock({
      round: 1,
      from: "deepseek",
      to: "neon",
      status: "ok",
      modelUsed: "opencode/deepseek-v4.1-flash-free",
      body: "### Tóm tắt kết quả\n- Đã thêm GET /health.",
    });
    await appendMarkdownTurn(task.mdPath, replyBlock);

    // Neon reads ONLY delta after its initial offset
    const slice = await readMarkdownSlice(task.mdPath, task.lastReadOffsetByRole.neon);
    assert.match(slice.content, /Đã thêm GET \/health/);
    assert.doesNotMatch(slice.content, /Thêm GET \/health trả 200 OK/);
  } finally {
    await fsp.rm(ws, { recursive: true, force: true });
    await fsp.rm(globalDir, { recursive: true, force: true });
  }
});

test("OpencodeRunner falls back from free model on 429 to deepseek/deepseek-flash and sets cooldown", async () => {
  const ws = await makeTempDir("tunnel-ws-fb-");
  const globalDir = await makeTempDir("tunnel-global-fb-");
  const mockBin = path.join(globalDir, "mock-opencode.mjs");

  // Mock opencode CLI: returns 429 error on free model, succeeds on paid fallback
  const mockScript = `#!/usr/bin/env node
const args = process.argv.slice(2);
const modelIdx = args.indexOf("--model");
const model = modelIdx >= 0 ? args[modelIdx + 1] : "unknown";
if (model.includes("free")) {
  console.log(JSON.stringify({ type: "error", error: { message: "HTTP 429 rate limit exceeded for free model" } }));
  process.exit(1);
}
console.log(JSON.stringify({ type: "text", sessionID: "ses_paid_001", part: { text: "### Tóm tắt kết quả\\n- Fallback model completed the task." } }));
process.exit(0);
`;

  try {
    await fsp.writeFile(mockBin, mockScript, { mode: 0o755 });
    const config = makeConfig(globalDir, mockBin);
    const store = new TunnelStore(config);
    const runner = new OpencodeRunner(config, store);

    const task = await store.createTask({
      workspace: ws,
      title: "Fallback test",
      content: "### Mục tiêu\n- Test automatic fallback",
    });

    await runner.dispatchInBackground({
      taskId: task.taskId,
      workspace: ws,
    });

    const { matched, state } = await store.waitForState(
      task.taskId,
      ws,
      (s) => s.status !== "running_support",
      15_000
    );

    assert.equal(matched, true);
    assert.equal(state.status, "waiting_review");
    assert.equal(state.lastModelUsed, "deepseek/deepseek-flash");
    assert.equal(state.sessionId, "ses_paid_001");
    assert.match(state.fallbackReason ?? "", /http_429|rate_limit/);
    assert.equal(state.lastAck?.autoAck, true);

    // Verify cooldown was set on free model
    const cd = await store.getActiveCooldown("opencode/deepseek-v4.1-flash-free");
    assert.ok(cd, "Free model should now be in cooldown");

    // Verify next selection skips free model automatically
    const nextSelection = await runner.selectCandidateModels();
    assert.deepEqual(nextSelection.models, ["deepseek/deepseek-flash"]);
    assert.ok(nextSelection.skippedCooldowns["opencode/deepseek-v4.1-flash-free"]);

    // Verify delta contains auto-captured output
    const slice = await readMarkdownSlice(state.mdPath, state.lastReadOffsetByRole.neon);
    assert.match(slice.content, /Fallback model completed the task/);
  } finally {
    await fsp.rm(ws, { recursive: true, force: true });
    await fsp.rm(globalDir, { recursive: true, force: true });
  }
});

test("MCP stdio server exposes all 6 tools and completes Neon <-> DeepSeek handoff", async () => {
  const ws = await makeTempDir("tunnel-mcp-ws-");
  const globalDir = await makeTempDir("tunnel-mcp-global-");
  const entry = path.resolve(import.meta.dirname, "..", "index.js");

  const startServer = (role: "neon" | "deepseek") => {
    const child = spawn(process.execPath, [entry, "--role", role], {
      env: { ...process.env, TUNNEL_GLOBAL_DIR: globalDir },
      stdio: ["pipe", "pipe", "pipe"],
    });

    let buffer = "";
    const pending = new Map<number, (msg: Record<string, unknown>) => void>();

    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line) as Record<string, unknown>;
        if (typeof msg.id === "number" && pending.has(msg.id)) {
          pending.get(msg.id)!(msg);
          pending.delete(msg.id);
        }
      }
    });

    let nextId = 1;
    const rpc = (method: string, params?: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`RPC timeout for ${method}`));
        }, 10_000);
        pending.set(id, (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
        child.stdin.write(
          `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`
        );
      });

    return { child, rpc };
  };

  const neon = startServer("neon");
  const deepseek = startServer("deepseek");

  try {
    await neon.rpc("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "test-neon", version: "1.0.0" },
    });
    await deepseek.rpc("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "test-deepseek", version: "1.0.0" },
    });

    const listRes = await neon.rpc("tools/list");
    const tools = ((listRes.result as { tools: Array<{ name: string }> }).tools).map(
      (t) => t.name
    );
    assert.deepEqual(
      tools.sort(),
      [
        "tunnel_append_md",
        "tunnel_create_task",
        "tunnel_manage_tasks",
        "tunnel_read_task",
        "tunnel_send_ok",
        "tunnel_wait_reply",
      ].sort()
    );

    // 1. Neon creates task
    const createdRes = await neon.rpc("tools/call", {
      name: "tunnel_create_task",
      arguments: {
        workspace: ws,
        title: "E2E Handoff",
        content: "### Mục tiêu\n- Viết hàm sum(a, b)",
      },
    });
    const createdPayload = JSON.parse(
      (createdRes.result as { content: Array<{ text: string }> }).content[0].text
    ) as { task_id: string };

    // 2. DeepSeek reads task via global index (without even passing workspace!)
    const readRes = await deepseek.rpc("tools/call", {
      name: "tunnel_read_task",
      arguments: { task_id: createdPayload.task_id },
    });
    const readPayload = JSON.parse(
      (readRes.result as { content: Array<{ text: string }> }).content[0].text
    ) as { markdown: string };
    assert.match(readPayload.markdown, /Viết hàm sum/);

    // 3. DeepSeek appends Markdown & sends ok
    await deepseek.rpc("tools/call", {
      name: "tunnel_append_md",
      arguments: {
        task_id: createdPayload.task_id,
        content: "### Tóm tắt kết quả\n- Đã viết hàm sum(a, b) và pass test.",
      },
    });
    await deepseek.rpc("tools/call", {
      name: "tunnel_send_ok",
      arguments: {
        task_id: createdPayload.task_id,
        summary: "Done sum(a, b)",
      },
    });

    // 4. Neon waits and receives ONLY the DeepSeek delta
    const waitRes = await neon.rpc("tools/call", {
      name: "tunnel_wait_reply",
      arguments: { task_id: createdPayload.task_id, timeout_sec: 10 },
    });
    const waitPayload = JSON.parse(
      (waitRes.result as { content: Array<{ text: string }> }).content[0].text
    ) as { ready: boolean; status: string; delta_markdown: string; summary: string };

    assert.equal(waitPayload.ready, true);
    assert.equal(waitPayload.status, "waiting_review");
    assert.equal(waitPayload.summary, "Done sum(a, b)");
    assert.match(waitPayload.delta_markdown, /Đã viết hàm sum/);
    assert.doesNotMatch(waitPayload.delta_markdown, /Viết hàm sum\(a, b\)/);
  } finally {
    neon.child.kill();
    deepseek.child.kill();
    await fsp.rm(ws, { recursive: true, force: true });
    await fsp.rm(globalDir, { recursive: true, force: true });
  }
});

test("--wait CLI exits 0 with the exact Markdown delta once the task leaves running_support", async () => {
  const ws = await makeTempDir("tunnel-wait-ws-");
  const globalDir = await makeTempDir("tunnel-wait-global-");
  const entry = path.resolve(import.meta.dirname, "..", "index.js");
  const model = "opencode/deepseek-v4.1-flash-free";
  let child: ReturnType<typeof spawn> | undefined;

  try {
    const store = new TunnelStore(makeConfig(globalDir, "/bin/true"));
    const task = await store.createTask({
      workspace: ws,
      title: "Wait mode",
      content: "### Goal\n- Wait for support",
    });

    await store.updateTask(task.taskId, ws, (s) => ({
      ...s,
      status: "running_support",
      activeRun: {
        pid: process.pid,
        startedAt: new Date().toISOString(),
        model,
        round: s.round,
        mdSizeBeforeRun: s.lastReadOffsetByRole.neon,
      },
    }));

    const proc = spawn(
      process.execPath,
      [entry, "--wait", task.taskId, "--workspace", ws, "--timeout", "10"],
      {
        env: { ...process.env, TUNNEL_GLOBAL_DIR: globalDir },
        stdio: ["ignore", "pipe", "pipe"],
      }
    );
    child = proc;

    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    proc.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    const exited = new Promise<number | null>((resolve) =>
      proc.on("exit", resolve)
    );

    // Let --wait attach to the state file before the task leaves running_support.
    await new Promise((resolve) => setTimeout(resolve, 500));

    const block = formatTurnBlock({
      round: 1,
      from: "deepseek",
      to: "neon",
      status: "ok",
      modelUsed: model,
      body: "### Summary\n- Wait mode result.",
    });
    await appendMarkdownTurn(task.mdPath, block);

    await store.updateTask(task.taskId, ws, (s) => ({
      ...s,
      status: "waiting_review",
      lastModelUsed: model,
      lastAck: {
        by: "deepseek",
        at: new Date().toISOString(),
        round: s.round,
        summary: "wait mode",
        autoAck: false,
        modelUsed: model,
      },
    }));

    const exitCode = await exited;
    assert.equal(exitCode, 0, stderr);

    const payload = JSON.parse(stdout.trim()) as {
      ready: boolean;
      status: string;
      delta_markdown: string;
    };
    assert.equal(payload.ready, true);
    assert.equal(payload.status, "waiting_review");
    assert.equal(payload.delta_markdown, `\n${block}`);
    assert.doesNotMatch(payload.delta_markdown, /Wait for support/);
  } finally {
    child?.kill();
    await fsp.rm(ws, { recursive: true, force: true });
    await fsp.rm(globalDir, { recursive: true, force: true });
  }
});

interface StickyScenario {
  ws: string;
  config: TunnelConfig;
  store: TunnelStore;
  runner: OpencodeRunner;
  readCalls: () => Promise<
    Array<{
      model: string;
      sessionIn?: string;
      sessionOut: string;
      prompt: string;
    }>
  >;
  cleanup: () => Promise<void>;
}

async function setupStickyScenario(): Promise<StickyScenario> {
  const ws = await makeTempDir("tunnel-ws-sticky-");
  const globalDir = await makeTempDir("tunnel-global-sticky-");
  const mockBin = path.join(globalDir, "mock-opencode.mjs");
  const callsPath = path.join(globalDir, "calls.ndjson");

  const mockScript = `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "api") process.exit(0);
const modelIdx = args.indexOf("--model");
const model = modelIdx >= 0 ? args[modelIdx + 1] : "unknown";
const sessionIdx = args.indexOf("--session");
const sessionIn = sessionIdx >= 0 ? args[sessionIdx + 1] : undefined;
const callsPath = ${JSON.stringify(callsPath)};
let count = 0;
try {
  count = fs.readFileSync(callsPath, "utf8").trim().split("\\n").filter(Boolean).length;
} catch {}
const sessionOut = sessionIn ?? "ses_new_" + count;
fs.appendFileSync(
  callsPath,
  JSON.stringify({ model, sessionIn, sessionOut, prompt: args[args.length - 1] }) + "\\n"
);
console.log(JSON.stringify({ type: "text", sessionID: sessionOut, part: { text: "### Summary\\n- done" } }));
process.exit(0);
`;

  await fsp.writeFile(mockBin, mockScript, { mode: 0o755 });
  const config = makeConfig(globalDir, mockBin);
  const store = new TunnelStore(config);
  const runner = new OpencodeRunner(config, store);

  return {
    ws,
    config,
    store,
    runner,
    readCalls: async () => {
      try {
        const raw = await fsp.readFile(callsPath, "utf8");
        return raw
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line));
      } catch {
        return [];
      }
    },
    cleanup: async () => {
      await fsp.rm(ws, { recursive: true, force: true });
      await fsp.rm(globalDir, { recursive: true, force: true });
    },
  };
}

async function runStickyTask(
  scenario: StickyScenario,
  title: string,
  options?: { overrideModel?: string; freshSession?: boolean }
): Promise<TaskState> {
  const task = await scenario.store.createTask({
    workspace: scenario.ws,
    title,
    content: "### Goal\n- Sticky session test",
  });
  await scenario.runner.dispatchInBackground({
    taskId: task.taskId,
    workspace: scenario.ws,
    overrideModel: options?.overrideModel,
    freshSession: options?.freshSession,
  });
  const { state } = await scenario.store.waitForState(
    task.taskId,
    scenario.ws,
    (s) => s.status === "waiting_review" || s.status === "error",
    15_000
  );
  assert.equal(state.status, "waiting_review");
  return state;
}

test("reuses sticky workspace session for the same model on the next task", async () => {
  const scenario = await setupStickyScenario();
  const model = scenario.config.modelChain[0];
  try {
    const first = await runStickyTask(scenario, "Sticky one");
    assert.equal(first.sessionReused, false);
    assert.ok(first.sessionId);

    const second = await runStickyTask(scenario, "Sticky two");
    assert.equal(second.sessionReused, true);
    assert.equal(second.sessionId, first.sessionId);

    const calls = await scenario.readCalls();
    assert.equal(calls.length, 2);
    assert.equal(calls[1].sessionIn, first.sessionId);
    assert.doesNotMatch(calls[1].prompt, /MANDATORY procedure/);

    const sticky = await scenario.store.getWorkspaceSession(scenario.ws, model);
    assert.equal(sticky?.sessionId, first.sessionId);
    assert.equal(sticky?.lastTaskId, second.taskId);
  } finally {
    await scenario.cleanup();
  }
});

test("fresh_session starts a new session and updates the workspace sticky session", async () => {
  const scenario = await setupStickyScenario();
  const model = scenario.config.modelChain[0];
  try {
    const first = await runStickyTask(scenario, "Fresh one");
    const second = await runStickyTask(scenario, "Fresh two", {
      freshSession: true,
    });

    assert.equal(second.sessionReused, false);
    assert.ok(second.sessionId);
    assert.notEqual(second.sessionId, first.sessionId);

    const calls = await scenario.readCalls();
    assert.equal(calls[1].sessionIn, undefined);

    const sticky = await scenario.store.getWorkspaceSession(scenario.ws, model);
    assert.equal(sticky?.sessionId, second.sessionId);
  } finally {
    await scenario.cleanup();
  }
});

test("keeps separate sticky sessions per (workspace, model)", async () => {
  const scenario = await setupStickyScenario();
  const [freeModel, paidModel] = scenario.config.modelChain;
  try {
    const freeFirst = await runStickyTask(scenario, "Free one", {
      overrideModel: freeModel,
    });
    const paidFirst = await runStickyTask(scenario, "Paid one", {
      overrideModel: paidModel,
    });
    const freeSecond = await runStickyTask(scenario, "Free two", {
      overrideModel: freeModel,
    });
    const paidSecond = await runStickyTask(scenario, "Paid two", {
      overrideModel: paidModel,
    });

    assert.notEqual(freeFirst.sessionId, paidFirst.sessionId);
    assert.equal(freeSecond.sessionReused, true);
    assert.equal(freeSecond.sessionId, freeFirst.sessionId);
    assert.equal(paidSecond.sessionReused, true);
    assert.equal(paidSecond.sessionId, paidFirst.sessionId);

    const sessions = await scenario.store.getWorkspaceSessions(scenario.ws);
    assert.equal(sessions.byModel[freeModel]?.sessionId, freeFirst.sessionId);
    assert.equal(sessions.byModel[paidModel]?.sessionId, paidFirst.sessionId);
  } finally {
    await scenario.cleanup();
  }
});

test("clearWorkspaceSession resets one model or all sticky sessions", async () => {
  const ws = await makeTempDir("tunnel-ws-clear-");
  const globalDir = await makeTempDir("tunnel-global-clear-");
  try {
    const store = new TunnelStore(makeConfig(globalDir, "/bin/true"));
    await store.setWorkspaceSession(ws, "a/free", { sessionId: "ses_a" });
    await store.setWorkspaceSession(ws, "b/paid", {
      sessionId: "ses_b",
      lastTaskId: "task_b",
    });

    const afterOne = await store.clearWorkspaceSession(ws, "a/free");
    assert.equal(afterOne.byModel["a/free"], undefined);
    assert.equal(afterOne.byModel["b/paid"]?.sessionId, "ses_b");
    assert.equal(await store.getWorkspaceSession(ws, "a/free"), undefined);

    const afterAll = await store.clearWorkspaceSession(ws);
    assert.deepEqual(afterAll.byModel, {});

    const raw = JSON.parse(
      await fsp.readFile(
        path.join(ws, ".tunnel", ".state", "sessions.json"),
        "utf8"
      )
    ) as { byModel: Record<string, unknown> };
    assert.deepEqual(raw.byModel, {});
  } finally {
    await fsp.rm(ws, { recursive: true, force: true });
    await fsp.rm(globalDir, { recursive: true, force: true });
  }
});

test("idle watchdog resets on streaming output and lets active run complete past idleTimeoutSec", async () => {
  const ws = await makeTempDir("tunnel-ws-idle-ok-");
  const globalDir = await makeTempDir("tunnel-global-idle-ok-");
  const mockBin = path.join(globalDir, "mock-streaming.mjs");

  const mockScript = `#!/usr/bin/env node
let count = 0;
const iv = setInterval(() => {
  count++;
  console.log(JSON.stringify({ type: "text", sessionID: "ses_stream_1", part: { text: "chunk-" + count + "\\n" } }));
  if (count >= 4) {
    clearInterval(iv);
    process.exit(0);
  }
}, 350);
`;

  try {
    await fsp.writeFile(mockBin, mockScript, { mode: 0o755 });
    const config: TunnelConfig = {
      ...makeConfig(globalDir, mockBin),
      idleTimeoutSec: 1,
      turnTimeoutSec: 15,
    };
    const store = new TunnelStore(config);
    const runner = new OpencodeRunner(config, store);

    const task = await store.createTask({
      workspace: ws,
      title: "Streaming active run",
      content: "### Goal\n- Verify idle timer resets on active stream",
    });

    await runner.dispatchInBackground({ taskId: task.taskId, workspace: ws });
    const { matched, state } = await store.waitForState(
      task.taskId,
      ws,
      (s) => s.status !== "running_support",
      10_000
    );

    assert.equal(matched, true);
    assert.equal(state.status, "waiting_review");
    assert.equal(state.sessionId, "ses_stream_1");
  } finally {
    await fsp.rm(ws, { recursive: true, force: true });
    await fsp.rm(globalDir, { recursive: true, force: true });
  }
});

test("idle watchdog kills truly stalled run after idleTimeoutSec and reports stalled error", async () => {
  const ws = await makeTempDir("tunnel-ws-idle-stall-");
  const globalDir = await makeTempDir("tunnel-global-idle-stall-");
  const mockBin = path.join(globalDir, "mock-stalled.mjs");

  const mockScript = `#!/usr/bin/env node
setTimeout(() => {}, 60_000);
`;

  try {
    await fsp.writeFile(mockBin, mockScript, { mode: 0o755 });
    const config: TunnelConfig = {
      ...makeConfig(globalDir, mockBin),
      idleTimeoutSec: 1,
      turnTimeoutSec: 30,
    };
    const store = new TunnelStore(config);
    const runner = new OpencodeRunner(config, store);

    const task = await store.createTask({
      workspace: ws,
      title: "Stalled run",
      content: "### Goal\n- Verify idle watchdog kills silent hang",
    });

    const t0 = Date.now();
    await runner.dispatchInBackground({ taskId: task.taskId, workspace: ws });
    const { matched, state } = await store.waitForState(
      task.taskId,
      ws,
      (s) => s.status !== "running_support",
      10_000
    );
    const elapsedMs = Date.now() - t0;

    assert.equal(matched, true);
    assert.equal(state.status, "error");
    assert.match(state.lastError ?? "", /stalled.*1s/i);
    assert.ok(elapsedMs < 6_000, `Expected stall kill <6s, got ${elapsedMs}ms`);
  } finally {
    await fsp.rm(ws, { recursive: true, force: true });
    await fsp.rm(globalDir, { recursive: true, force: true });
  }
});
