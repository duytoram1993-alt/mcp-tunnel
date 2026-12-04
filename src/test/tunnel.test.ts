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
    assert.equal(state.compactionTriggered, undefined);
    assert.equal(state.lastAck?.compactionTriggered, undefined);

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
