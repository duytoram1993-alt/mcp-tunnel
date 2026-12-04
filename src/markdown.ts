import fs from "node:fs/promises";
import path from "node:path";
import { withFileLock } from "./lock.js";
import type { TunnelRole } from "./types.js";

export interface FormatTurnOptions {
  round: number;
  from: TunnelRole;
  to: TunnelRole;
  status: string;
  ts?: string;
  heading?: string;
  body: string;
  modelUsed?: string;
  fallbackReason?: string;
}

function roleLabel(role: TunnelRole): string {
  return role === "neon" ? "Neon" : "DeepSeek";
}

export function buildInitialMarkdown(params: {
  taskId: string;
  title: string;
  model: string;
  body: string;
  ts?: string;
}): string {
  const ts = params.ts ?? new Date().toISOString();
  const safeTitle = params.title.replace(/\r?\n/g, " ").trim();
  const frontmatter = [
    "---",
    `task_id: ${params.taskId}`,
    `title: ${JSON.stringify(safeTitle)}`,
    `default_model: ${params.model}`,
    `created_at: ${ts}`,
    "---",
    "",
  ].join("\n");

  const firstTurn = formatTurnBlock({
    round: 1,
    from: "neon",
    to: "deepseek",
    status: "draft",
    ts,
    body: params.body,
  });

  return `${frontmatter}\n${firstTurn}`;
}

export function formatTurnBlock(opts: FormatTurnOptions): string {
  const ts = opts.ts ?? new Date().toISOString();
  const metaParts = [
    `round=${opts.round}`,
    `from=${opts.from}`,
    `to=${opts.to}`,
    `status=${opts.status}`,
    `ts=${ts}`,
  ];
  if (opts.modelUsed) {
    metaParts.push(`model=${opts.modelUsed}`);
  }
  if (opts.fallbackReason) {
    const cleanReason = opts.fallbackReason.replace(/[\r\n-]+/g, " ").trim();
    metaParts.push(`fallback=${JSON.stringify(cleanReason)}`);
  }

  const marker = `<!-- TUNNEL:TURN ${metaParts.join(" ")} -->`;
  const heading =
    opts.heading?.trim() ||
    `Round ${opts.round} — ${roleLabel(opts.from)} → ${roleLabel(opts.to)}`;

  const modelBadge = opts.modelUsed
    ? `\n> _Model: \`${opts.modelUsed}\`${opts.fallbackReason ? ` (fallback: ${opts.fallbackReason})` : ""}_\n`
    : "";

  const normalizedBody = opts.body.trim();
  return `${marker}\n## ${heading}${modelBadge}\n${normalizedBody}\n`;
}

export async function appendMarkdownTurn(
  mdPath: string,
  block: string
): Promise<{ oldSize: number; newSize: number }> {
  return withFileLock(mdPath, async () => {
    await fs.mkdir(path.dirname(mdPath), { recursive: true });
    let oldSize = 0;
    try {
      const st = await fs.stat(mdPath);
      oldSize = st.size;
    } catch {
      oldSize = 0;
    }

    const prefix = oldSize > 0 ? "\n" : "";
    await fs.appendFile(mdPath, `${prefix}${block}`, "utf8");
    const after = await fs.stat(mdPath);
    return { oldSize, newSize: after.size };
  });
}

export async function getFileSize(filePath: string): Promise<number> {
  try {
    const st = await fs.stat(filePath);
    return st.size;
  } catch {
    return 0;
  }
}

export async function readMarkdownSlice(
  mdPath: string,
  fromByteOffset: number,
  maxBytes = 32_000
): Promise<{ content: string; totalBytes: number; truncated: boolean }> {
  const buf = await fs.readFile(mdPath);
  const totalBytes = buf.length;
  const safeStart = Math.max(0, Math.min(fromByteOffset, totalBytes));
  const slice = buf.subarray(safeStart);

  if (slice.length <= maxBytes) {
    return {
      content: slice.toString("utf8"),
      totalBytes,
      truncated: false,
    };
  }

  // Keep the tail if overly large so the newest output is never lost
  const tail = slice.subarray(slice.length - maxBytes);
  return {
    content: `[...truncated ${slice.length - maxBytes} older bytes...]\n${tail.toString("utf8")}`,
    totalBytes,
    truncated: true,
  };
}
