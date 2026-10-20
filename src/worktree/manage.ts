import { existsSync, lstatSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { openWorktree, resolveMux, UsageError, type Ctx } from "../dispatch/launch.ts";
import type { MuxName } from "../mux/mux.ts";
import { git, headOf, linkExisting, removeWorktree, WorktreeError } from "./worktree.ts";

export function namedWorktreePath(main: string, branch: string): string {
  return join(main, ".maestro", "worktrees", branch.replaceAll("/", "-"));
}

type Saved = { mux: MuxName; ref: unknown | null; links: string[] };

export async function createWorktree(
  ctx: Ctx,
  o: { branch: string; base?: string; mux?: MuxName },
): Promise<{ branch: string; path: string; base: string; workspace: unknown | null }> {
  const { mainCheckout: main, worktree_links: linkPaths } = ctx.cfg;
  try {
    git(main, ctx.env, "check-ref-format", "--branch", o.branch);
  } catch {
    throw new UsageError(`invalid branch ${o.branch}`);
  }
  if (o.branch.startsWith("maestro/")) throw new UsageError(`reserved branch ${o.branch}`);
  const path = namedWorktreePath(main, o.branch);
  if (existsSync(path) || lstatSync(path, { throwIfNoEntry: false }) !== undefined) {
    throw new WorktreeError(`worktree path already exists: ${path}`);
  }
  const existing = (() => {
    try { git(main, ctx.env, "show-ref", "--verify", "--quiet", `refs/heads/${o.branch}`); return true; }
    catch (e) { if (e instanceof WorktreeError && e.status === 1) return false; throw e; }
  })();
  const base = existing
    ? git(main, ctx.env, "rev-parse", "--verify", `${o.branch}^{commit}`)
    : git(main, ctx.env, "rev-parse", "--verify", `${o.base ?? headOf(main, ctx.env)}^{commit}`);
  mkdirSync(dirname(path), { recursive: true });
  if (existing) git(main, ctx.env, "worktree", "add", path, o.branch);
  else git(main, ctx.env, "worktree", "add", "-b", o.branch, path, base);
  const added = linkExisting(main, { path, branch: o.branch, base, links: [] }, linkPaths);
  const opened = await openWorktree(ctx, added, o.mux ?? ctx.mux.name, o.branch);
  ctx.store.muxState.set("worktree", path, JSON.stringify({ mux: opened.mux, ref: opened.ref, links: added.links } satisfies Saved));
  return { branch: o.branch, path, base, workspace: opened.ref };
}

export async function removeNamedWorktree(
  ctx: Ctx,
  o: { branch: string },
): Promise<{ branch: string; path: string; removed: true; branch_deleted: boolean; reason?: string }> {
  const { mainCheckout: main } = ctx.cfg;
  const path = namedWorktreePath(main, o.branch);
  const listed = git(main, ctx.env, "worktree", "list", "--porcelain");
  if (!listed.split("\n").some((line) => line === `worktree ${path}`)) {
    throw new UsageError(`no worktree for branch ${o.branch}`);
  }
  const raw = ctx.store.muxState.get("worktree", path);
  const saved = raw === undefined ? undefined : JSON.parse(raw) as Saved;
  const links = saved?.links ?? ctx.cfg.worktree_links.filter((p) => lstatSync(join(path, p), { throwIfNoEntry: false })?.isSymbolicLink());
  const dirty = git(path, ctx.env, "status", "--porcelain", "--untracked-files=all")
    .split("\n").filter(Boolean).map((line) => line.slice(3))
    .filter((entry) => !links.includes(entry));
  if (dirty.length) throw new UsageError(`worktree has changes: ${dirty.join(", ")}`);
  if (saved?.ref != null) {
    try {
      await resolveMux(ctx, saved.mux).closeWorktree?.(saved.ref);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      process.stderr.write(`maestro: could not close the workspace of ${o.branch}: ${message.split("\n")[0]}\n`);
    }
  }
  removeWorktree(main, { path, branch: o.branch, base: "", links }, ctx.env);
  ctx.store.muxState.delete("worktree", path);
  try {
    git(main, ctx.env, "branch", "-d", o.branch);
    return { branch: o.branch, path, removed: true, branch_deleted: true };
  } catch (e) {
    if (!(e instanceof WorktreeError)) throw e;
    return { branch: o.branch, path, removed: true, branch_deleted: false, reason: e.message.split("\n")[0] };
  }
}
