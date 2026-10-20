import { existsSync, lstatSync, mkdirSync, readlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { openWorktree, resolveMux, runsDir, UsageError, type Ctx } from "../dispatch/launch.ts";
import { shQuote } from "../mux/herdr.ts";
import type { MuxName } from "../mux/mux.ts";
import { assignPorts } from "../ports/assign.ts";
import { ENV_FILE, envVar } from "../ports/envfile.ts";
import { withCoordination } from "./coordination.ts";
import { git, headOf, linkExisting, namedWorktreePath, removeWorktree, WorktreeError } from "./worktree.ts";

export { namedWorktreePath } from "./worktree.ts";

type Saved = { mux: MuxName; ref: unknown | null; links: string[] };

function checkedOutBranch(main: string, env: Record<string, string>, path: string): string | undefined {
  const entries = git(main, env, "worktree", "list", "--porcelain").split(/\n\n+/);
  const entry = entries.find((block) => block.split("\n").includes(`worktree ${path}`));
  return entry?.split("\n").find((line) => line.startsWith("branch "))?.slice("branch ".length) ??
    (entry === undefined ? undefined : "detached HEAD");
}

function isOriginalLink(main: string, path: string, p: string): boolean {
  const target = join(path, p);
  return lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink() === true &&
    readlinkSync(target) === join(main, p);
}

export async function createWorktree(
  ctx: Ctx,
  o: { branch: string; base?: string; mux?: MuxName; services?: string[] },
): Promise<{ branch: string; path: string; base: string; workspace: unknown | null; ports: Record<string, number>; hint?: string }> {
  const { mainCheckout: main, worktree_links: linkPaths } = ctx.cfg;
  try {
    git(main, ctx.env, "check-ref-format", "--branch", o.branch);
  } catch {
    throw new UsageError(`invalid branch ${o.branch}`);
  }
  if (o.branch.startsWith("maestro/")) throw new UsageError(`reserved branch ${o.branch}`);
  const path = namedWorktreePath(main, o.branch);
  const occupant = checkedOutBranch(main, ctx.env, path);
  if (occupant !== undefined) throw new WorktreeError(`worktree path ${path} is used by ${occupant}`);
  if (existsSync(path) || lstatSync(path, { throwIfNoEntry: false }) !== undefined) {
    throw new WorktreeError(`worktree path already exists: ${path}`);
  }
  const existing = (() => {
    try { git(main, ctx.env, "show-ref", "--verify", "--quiet", `refs/heads/${o.branch}`); return true; }
    catch (e) { if (e instanceof WorktreeError && e.status === 1) return false; throw e; }
  })();
  const base = existing
    ? git(main, ctx.env, "rev-parse", "--verify", `refs/heads/${o.branch}^{commit}`)
    : git(main, ctx.env, "rev-parse", "--verify", `${o.base ?? headOf(main, ctx.env)}^{commit}`);
  mkdirSync(dirname(path), { recursive: true });
  if (existing) git(main, ctx.env, "worktree", "add", path, o.branch);
  else git(main, ctx.env, "worktree", "add", "-b", o.branch, path, base);
  const added = linkExisting(main, { path, branch: o.branch, base, links: [] }, linkPaths);
  const opened = await openWorktree(ctx, added, o.mux ?? ctx.mux.name, o.branch);
  ctx.store.muxState.set("worktree", path, JSON.stringify({ mux: opened.mux, ref: opened.ref, links: added.links } satisfies Saved));
  if (Object.keys(ctx.cfg.services).length === 0 && (o.services?.length ?? 0) === 0) {
    return { branch: o.branch, path, base, workspace: opened.ref, ports: {}, hint: "No ports assigned. If this worktree runs services, call ports(...) with them." };
  }
  const assigned = await assignPorts(ctx, { path, branch: o.branch, services: o.services });
  return { branch: o.branch, path, base, workspace: opened.ref, ports: assigned.ports };
}

export async function startWork(
  ctx: Ctx,
  o: { branch: string; prompt: string; base?: string; mux?: MuxName; services?: string[]; reportTo?: string },
): Promise<{ branch: string; path: string; base: string; workspace: unknown | null; ports: Record<string, number>; hint?: string; controller: "started" | { command: string } }> {
  if (!o.prompt || o.prompt.includes("\0")) throw new UsageError("prompt must be nonempty and contain no NUL byte");
  if (o.reportTo !== undefined && (!o.reportTo.trim() || /[\r\n\0]/.test(o.reportTo) || o.reportTo.length > 300)) {
    throw new UsageError("reportTo must be nonempty, contain no newline or NUL byte, and be at most 300 characters");
  }
  const created = await createWorktree(ctx, { branch: o.branch, base: o.base, mux: o.mux, services: o.services });
  const mux = resolveMux(ctx, o.mux ?? ctx.mux.name);
  const env = Object.fromEntries(Object.entries(created.ports).map(([service, port]) => [envVar(service), String(port)]));
  if (created.workspace !== null && mux.startController) {
    try {
      await mux.startController(created.workspace, { cwd: created.path, argv: ["claude", withCoordination(o.prompt, { reportTo: o.reportTo })], env });
      return { ...created, controller: "started" };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`maestro: could not start the controller for ${o.branch}: ${message.split("\n")[0]}\n`);
    }
  }
  const promptFile = join(runsDir(ctx.cfg), `start-${o.branch.replaceAll("/", "-")}.prompt.md`);
  mkdirSync(runsDir(ctx.cfg), { recursive: true });
  writeFileSync(promptFile, withCoordination(o.prompt, { reportTo: o.reportTo }), { mode: 0o600 });
  const source = Object.keys(created.ports).length ? `set -a && . ./${ENV_FILE} && set +a && ` : "";
  return { ...created, controller: { command: `cd ${shQuote(created.path)} && ${source}claude "$(cat ${shQuote(promptFile)})"` } };
}

export async function removeNamedWorktree(
  ctx: Ctx,
  o: { branch: string },
): Promise<{ branch: string; path: string; removed: true; branch_deleted: boolean; reason?: string }> {
  const { mainCheckout: main } = ctx.cfg;
  const path = namedWorktreePath(main, o.branch);
  const actual = checkedOutBranch(main, ctx.env, path);
  if (actual === undefined) {
    throw new UsageError(`no worktree for branch ${o.branch}`);
  }
  if (actual !== `refs/heads/${o.branch}`) {
    throw new UsageError(`worktree for branch ${o.branch} has ${actual} checked out`);
  }
  const raw = ctx.store.muxState.get("worktree", path);
  const saved = raw === undefined ? undefined : JSON.parse(raw) as Saved;
  const links = saved?.links ?? ctx.cfg.worktree_links.filter((p) => lstatSync(join(path, p), { throwIfNoEntry: false }) !== undefined);
  const validLinks = links.filter((p) => isOriginalLink(main, path, p));
  const replacedLinks = links.filter((p) => !validLinks.includes(p));
  const dirty = git(path, ctx.env, "status", "--porcelain", "--ignored", "--untracked-files=all")
    .split("\n").filter(Boolean).map((line) => line.slice(3))
    .filter((entry) => entry !== ENV_FILE && !validLinks.some((p) => entry === p || entry === `${p}/`));
  dirty.push(...replacedLinks.filter((p) => !dirty.includes(p)));
  if (dirty.length) throw new UsageError(`worktree has changes: ${dirty.join(", ")}`);
  if (saved?.ref != null) {
    try {
      await resolveMux(ctx, saved.mux).closeWorktree?.(saved.ref);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      process.stderr.write(`maestro: could not close the workspace of ${o.branch}: ${message.split("\n")[0]}\n`);
    }
  }
  removeWorktree(main, { path, branch: o.branch, base: "", links: validLinks }, ctx.env);
  ctx.store.ports.release(o.branch);
  ctx.store.muxState.delete("worktree", path);
  try {
    git(main, ctx.env, "branch", "-d", o.branch);
    return { branch: o.branch, path, removed: true, branch_deleted: true };
  } catch (e) {
    if (!(e instanceof WorktreeError)) throw e;
    return { branch: o.branch, path, removed: true, branch_deleted: false, reason: e.message.split("\n")[0] };
  }
}
