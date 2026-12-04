import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export class WorktreeError extends Error {
  override name = "WorktreeError";
  status?: number;
}

// Git diffs and history scans can far exceed execFileSync's 1 MiB default (see
// HISTORY_SCAN_MAX_BUFFER in feature/history.ts from #390).
export const GIT_MAX_BUFFER = 512 * 1024 * 1024;

export type Worktree = { path: string; branch: string; base: string; links: string[] };

export const worktreePath = (main: string, runId: string): string => join(main, ".maestro", "worktrees", runId);

export function namedWorktreePath(main: string, branch: string): string {
  return join(main, ".maestro", "worktrees", branch.replaceAll("/", "-"));
}

export function git(checkout: string, env: Record<string, string>, ...args: string[]): string {
  try {
    return execFileSync("git", ["-C", checkout, ...args], { env, encoding: "utf8", maxBuffer: GIT_MAX_BUFFER, stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch (error) {
    const failure = error as { stderr?: string | Buffer; status?: number; code?: string; message?: string };
    const wrapped = new WorktreeError(String(failure.stderr ?? "").trim() || failure.message || failure.code || `git exited with status ${failure.status ?? "unknown"}`);
    wrapped.status = failure.status;
    throw wrapped;
  }
}

/** Fetches `mainRef` from `origin` so a later `origin/<mainRef>` read sees its current tip. */
export function fetchOrigin(checkout: string, env: Record<string, string>, mainRef: string): void {
  git(checkout, env, "fetch", "origin", mainRef);
}

/** Like `git`, but keeps the caller's event loop free for network operations such as fetch and push. */
export function gitAsync(checkout: string, env: Record<string, string>, ...args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile("git", ["-C", checkout, ...args], { env, encoding: "utf8", maxBuffer: GIT_MAX_BUFFER }, (error, stdout, stderr) => {
      if (!error) {
        resolve(String(stdout ?? "").trim());
        return;
      }
      const failure = error as { status?: number; code?: string | number; message?: string };
      const output = String(stderr ?? "").trim();
      const wrapped = new WorktreeError(output || failure.message || String(failure.code ?? "") || `git exited with status ${failure.status ?? "unknown"}`);
      wrapped.status = typeof failure.status === "number" ? failure.status : typeof failure.code === "number" ? failure.code : undefined;
      reject(wrapped);
    });
    // Match the sync helper's ignored stdin: a prompt reading stdin gets EOF instead of hanging.
    child.stdin?.end();
  });
}

export function fetchOriginAsync(checkout: string, env: Record<string, string>, mainRef: string): Promise<void> {
  return gitAsync(checkout, env, "fetch", "origin", mainRef).then(() => undefined);
}

export function gitWithInput(checkout: string, env: Record<string, string>, input: string, ...args: string[]): string {
  try {
    return execFileSync("git", ["-C", checkout, ...args], { env, encoding: "utf8", input, maxBuffer: GIT_MAX_BUFFER, stdio: ["pipe", "pipe", "pipe"] }).trim();
  } catch (error) {
    const failure = error as { stderr?: string | Buffer; status?: number; code?: string; message?: string };
    const wrapped = new WorktreeError(String(failure.stderr ?? "").trim() || failure.message || failure.code || `git exited with status ${failure.status ?? "unknown"}`);
    wrapped.status = failure.status;
    throw wrapped;
  }
}

export function headOf(checkout: string, env: Record<string, string>): string {
  return git(checkout, env, "rev-parse", "HEAD");
}

export function worktreeTree(cwd: string, env: Record<string, string>): { tree: string; head: string } | null {
  let indexPath: string | undefined;
  let snapshot: { tree: string; head: string } | null = null;
  try {
    const name = `maestro-tree-index-${process.pid}-${randomBytes(8).toString("hex")}`;
    indexPath = resolve(cwd, git(cwd, env, "rev-parse", "--git-path", name));
    const head = git(cwd, env, "rev-parse", "HEAD");
    const indexEnv = { ...env, GIT_INDEX_FILE: indexPath };
    git(cwd, indexEnv, "read-tree", "HEAD");
    git(cwd, indexEnv, "add", "-A");
    snapshot = { tree: git(cwd, indexEnv, "write-tree"), head };
  } catch {
    snapshot = null;
  } finally {
    if (indexPath !== undefined) {
      try { rmSync(indexPath, { force: true }); }
      catch {}
    }
  }
  return snapshot;
}

export function isDirty(checkout: string, env: Record<string, string>): boolean {
  return git(checkout, env, "status", "--porcelain").length > 0;
}

export function linkExisting(main: string, w: Worktree, linkPaths: string[]): Worktree {
  const links: string[] = [];
  for (const p of linkPaths) {
    const source = join(main, p);
    const target = join(w.path, p);
    if (!existsSync(source) || lstatSync(target, { throwIfNoEntry: false }) !== undefined) continue;
    mkdirSync(dirname(target), { recursive: true });
    symlinkSync(source, target);
    links.push(p);
  }
  return { ...w, links };
}

export function addWorktree(main: string, runId: string, base: string, linkPaths: string[], env: Record<string, string>): Worktree {
  const path = worktreePath(main, runId);
  const branch = `maestro/${runId}`;
  mkdirSync(dirname(path), { recursive: true });
  git(main, env, "worktree", "add", "-b", branch, path, base);
  return linkExisting(main, { path, branch, base, links: [] }, linkPaths);
}

export function readdWorktree(main: string, w: Worktree, linkPaths: string[], env: Record<string, string>): Worktree {
  mkdirSync(dirname(w.path), { recursive: true });
  // A kept worktree whose directory was deleted is still registered until pruned.
  git(main, env, "worktree", "prune");
  git(main, env, "worktree", "add", w.path, w.branch);
  return linkExisting(main, { ...w, links: [] }, linkPaths);
}

export function commitAll(w: Worktree, message: string, env: Record<string, string>): string | null {
  git(w.path, env, "add", "-A");
  for (const p of w.links) git(w.path, env, "reset", "-q", "--", p);
  try {
    git(w.path, env, "diff", "--cached", "--quiet");
    return null;
  } catch (error) {
    // `git diff --quiet` exits 1 for differences and >1 for errors.
    if (!(error instanceof WorktreeError) || error.status !== 1) throw error;
  }
  git(w.path, env, "commit", "-m", message);
  return headOf(w.path, env);
}

export function removeWorktree(main: string, w: Worktree, env: Record<string, string>): void {
  for (const p of w.links) {
    const path = join(w.path, p);
    try {
      if (lstatSync(path).isSymbolicLink()) unlinkSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  git(main, env, "worktree", "remove", w.path);
}

export function commitMessage(role: string, runId: string, label: string): string {
  return `maestro: ${role} run ${runId}: ${label}\n\nMaestro-Run: ${runId}`;
}
