import { execFile } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { TunnelSlot } from "./types.js";

const execFileAsync = promisify(execFile);

interface GitResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

async function runGit(cwd: string, args: string[]): Promise<GitResult> {
  try {
    const { stdout, stderr } = await execFileAsync("git", args, {
      cwd,
      maxBuffer: 16 * 1024 * 1024,
    });
    return { ok: true, stdout, stderr };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? e.message ?? "git command failed",
    };
  }
}

export function getWorktreePath(workspace: string, slot: TunnelSlot): string {
  return path.join(path.resolve(workspace), ".tunnel", "worktrees", slot);
}

export function getWorktreeBranch(slot: TunnelSlot): string {
  return `tunnel/${slot}`;
}

export async function isGitRepo(workspace: string): Promise<boolean> {
  const res = await runGit(path.resolve(workspace), [
    "rev-parse",
    "--is-inside-work-tree",
  ]);
  return res.ok && res.stdout.trim() === "true";
}

export async function getHeadCommit(
  workspace: string
): Promise<string | undefined> {
  const res = await runGit(path.resolve(workspace), [
    "rev-parse",
    "--verify",
    "HEAD",
  ]);
  return res.ok ? res.stdout.trim() : undefined;
}

async function isSymlink(filePath: string): Promise<boolean> {
  try {
    const st = await fsp.lstat(filePath);
    return st.isSymbolicLink();
  } catch {
    return false;
  }
}

function parsePorcelainPaths(stdout: string): string[] {
  const files: string[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine) continue;
    // Porcelain v1 format: XY <path> (or XY <orig> -> <new>)
    let rel = rawLine.slice(3).trim();
    if (rel.includes(" -> ")) {
      rel = rel.split(" -> ").pop()!.trim();
    }
    if (rel.startsWith('"') && rel.endsWith('"')) {
      rel = rel.slice(1, -1);
    }
    if (rel) files.push(rel);
  }
  return files;
}

function isIgnoredRuntimeEntry(
  relPath: string,
  hasNodeModulesSymlink: boolean
): boolean {
  const normalized = relPath.replace(/\\/g, "/").replace(/\/+$/, "");
  if (normalized === ".tunnel" || normalized.startsWith(".tunnel/")) {
    return true;
  }
  if (hasNodeModulesSymlink && normalized === "node_modules") {
    return true;
  }
  return false;
}

export async function ensureNodeModulesSymlink(
  workspace: string,
  worktreePath: string
): Promise<boolean> {
  const srcNodeModules = path.join(path.resolve(workspace), "node_modules");
  const dstNodeModules = path.join(worktreePath, "node_modules");
  if (!fs.existsSync(srcNodeModules)) return false;
  if (fs.existsSync(dstNodeModules) || (await isSymlink(dstNodeModules))) {
    return await isSymlink(dstNodeModules);
  }
  try {
    await fsp.symlink(srcNodeModules, dstNodeModules, "dir");
    return true;
  } catch {
    return false;
  }
}

export async function getWorktreeStatus(
  worktreePath: string
): Promise<{ dirty: boolean; changedFiles: string[] }> {
  if (!fs.existsSync(worktreePath)) {
    return { dirty: false, changedFiles: [] };
  }
  const hasNmLink = await isSymlink(path.join(worktreePath, "node_modules"));
  const res = await runGit(worktreePath, [
    "status",
    "--porcelain",
    "--untracked-files=all",
  ]);
  if (!res.ok) {
    throw new Error(`Failed to inspect worktree status at ${worktreePath}: ${res.stderr}`);
  }
  const changedFiles = parsePorcelainPaths(res.stdout).filter(
    (p) => !isIgnoredRuntimeEntry(p, hasNmLink)
  );
  return { dirty: changedFiles.length > 0, changedFiles };
}

export async function ensurePersistentWorktree(
  workspace: string,
  slot: TunnelSlot
): Promise<{
  worktreePath: string;
  branch: string;
  baseCommit: string;
  created: boolean;
}> {
  const absWorkspace = path.resolve(workspace);
  const headCommit = await getHeadCommit(absWorkspace);
  if (!headCommit) {
    throw new Error(
      `Workspace "${absWorkspace}" has no Git HEAD commit yet; commit at least once before using worktree isolation.`
    );
  }

  const worktreePath = getWorktreePath(absWorkspace, slot);
  const branch = getWorktreeBranch(slot);

  await fsp.mkdir(path.dirname(worktreePath), { recursive: true });

  const existsAsGitWorktree =
    fs.existsSync(worktreePath) &&
    fs.existsSync(path.join(worktreePath, ".git"));

  if (!existsAsGitWorktree) {
    // Prune stale metadata if a previous worktree directory was manually removed
    await runGit(absWorkspace, ["worktree", "prune"]);
    if (fs.existsSync(worktreePath)) {
      await fsp.rm(worktreePath, { recursive: true, force: true });
    }

    const addRes = await runGit(absWorkspace, [
      "worktree",
      "add",
      "-B",
      branch,
      worktreePath,
      headCommit,
    ]);
    if (!addRes.ok) {
      throw new Error(
        `Failed to create persistent worktree "${worktreePath}": ${addRes.stderr.trim()}`
      );
    }
    await ensureNodeModulesSymlink(absWorkspace, worktreePath);
    return { worktreePath, branch, baseCommit: headCommit, created: true };
  }

  // Worktree already exists: verify clean before syncing HEAD
  const st = await getWorktreeStatus(worktreePath);
  if (st.dirty) {
    throw new Error(
      `Persistent worktree "${worktreePath}" (slot=${slot}) has uncommitted changes (${st.changedFiles.slice(0, 6).join(", ")}). Run tunnel_manage_tasks(action="apply_slot" or "discard_slot", workspace="${absWorkspace}", slot="${slot}") first.`
    );
  }

  const syncRes = await runGit(worktreePath, ["reset", "--hard", headCommit]);
  if (!syncRes.ok) {
    throw new Error(
      `Failed to sync worktree "${worktreePath}" to HEAD ${headCommit}: ${syncRes.stderr.trim()}`
    );
  }
  await ensureNodeModulesSymlink(absWorkspace, worktreePath);

  return { worktreePath, branch, baseCommit: headCommit, created: false };
}

async function buildWorktreePatch(worktreePath: string): Promise<{
  changedFiles: string[];
  patch: string;
}> {
  const { dirty, changedFiles } = await getWorktreeStatus(worktreePath);
  if (!dirty || changedFiles.length === 0) {
    return { changedFiles: [], patch: "" };
  }

  // Stage only the real changed/untracked files to generate a complete patch (including new files)
  const addRes = await runGit(worktreePath, ["add", "--", ...changedFiles]);
  if (!addRes.ok) {
    throw new Error(
      `Failed to stage worktree changes for patch export: ${addRes.stderr.trim()}`
    );
  }

  const diffRes = await runGit(worktreePath, [
    "diff",
    "--cached",
    "--binary",
    "--no-color",
  ]);
  // Unstage immediately so worktree index remains clean if apply fails
  await runGit(worktreePath, ["reset", "--quiet"]);

  if (!diffRes.ok) {
    throw new Error(
      `Failed to generate worktree diff patch: ${diffRes.stderr.trim()}`
    );
  }

  return { changedFiles, patch: diffRes.stdout };
}

async function cleanWorktreePreservingNodeModules(
  workspace: string,
  worktreePath: string
): Promise<void> {
  const absWorkspace = path.resolve(workspace);
  const headCommit = await getHeadCommit(absWorkspace);
  const nmPath = path.join(worktreePath, "node_modules");
  const hadNmLink = await isSymlink(nmPath);

  if (hadNmLink) {
    await fsp.unlink(nmPath).catch(() => {});
  }

  await runGit(worktreePath, ["reset", "--hard", headCommit ?? "HEAD"]);
  await runGit(worktreePath, ["clean", "-fd"]);

  if (hadNmLink || fs.existsSync(path.join(absWorkspace, "node_modules"))) {
    await ensureNodeModulesSymlink(absWorkspace, worktreePath);
  }
}

export async function applySlotToWorkspace(
  workspace: string,
  slot: TunnelSlot
): Promise<{
  applied: boolean;
  worktreePath: string;
  branch: string;
  changedFiles: string[];
  conflict?: string;
}> {
  const absWorkspace = path.resolve(workspace);
  const worktreePath = getWorktreePath(absWorkspace, slot);
  const branch = getWorktreeBranch(slot);

  if (!fs.existsSync(worktreePath)) {
    throw new Error(
      `No persistent worktree found for slot "${slot}" at ${worktreePath}.`
    );
  }

  const { changedFiles, patch } = await buildWorktreePatch(worktreePath);
  if (changedFiles.length === 0 || !patch.trim()) {
    await cleanWorktreePreservingNodeModules(absWorkspace, worktreePath);
    return { applied: true, worktreePath, branch, changedFiles: [] };
  }

  const tmpPatchPath = path.join(
    absWorkspace,
    ".tunnel",
    ".state",
    `apply-${slot}-${process.pid}-${Date.now()}.patch`
  );
  await fsp.mkdir(path.dirname(tmpPatchPath), { recursive: true });
  await fsp.writeFile(tmpPatchPath, patch, "utf8");

  try {
    // Dry-run check first so main workspace is never left half-applied on conflict
    const checkRes = await runGit(absWorkspace, [
      "apply",
      "--check",
      tmpPatchPath,
    ]);
    if (!checkRes.ok) {
      return {
        applied: false,
        worktreePath,
        branch,
        changedFiles,
        conflict: checkRes.stderr.trim() || "Patch conflicts with main workspace.",
      };
    }

    const applyRes = await runGit(absWorkspace, ["apply", tmpPatchPath]);
    if (!applyRes.ok) {
      return {
        applied: false,
        worktreePath,
        branch,
        changedFiles,
        conflict: applyRes.stderr.trim() || "git apply failed.",
      };
    }

    await cleanWorktreePreservingNodeModules(absWorkspace, worktreePath);
    return { applied: true, worktreePath, branch, changedFiles };
  } finally {
    await fsp.unlink(tmpPatchPath).catch(() => {});
  }
}

export async function discardSlotChanges(
  workspace: string,
  slot: TunnelSlot
): Promise<{
  discarded: boolean;
  worktreePath: string;
  branch: string;
  clearedFiles: string[];
}> {
  const absWorkspace = path.resolve(workspace);
  const worktreePath = getWorktreePath(absWorkspace, slot);
  const branch = getWorktreeBranch(slot);

  if (!fs.existsSync(worktreePath)) {
    throw new Error(
      `No persistent worktree found for slot "${slot}" at ${worktreePath}.`
    );
  }

  const { changedFiles } = await getWorktreeStatus(worktreePath);
  await cleanWorktreePreservingNodeModules(absWorkspace, worktreePath);
  return {
    discarded: true,
    worktreePath,
    branch,
    clearedFiles: changedFiles,
  };
}
