import { existsSync, lstatSync, mkdirSync, readlinkSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { openWorktree, resolveMux, runsDir, UsageError, type Ctx } from "../dispatch/launch.ts";
import { mintControllerEnv } from "../mcp/headers-helper.ts";
import { shQuote } from "../mux/herdr.ts";
import type { MuxName } from "../mux/mux.ts";
import { assignPorts } from "../ports/assign.ts";
import { stopServe } from "../serve/lifecycle.ts";
import { ENV_FILE, envVar } from "../ports/envfile.ts";
import { claimIssue, issueBranch, issuePrompt, releaseIssue } from "../tracker/claim.ts";
import { requireTracker, trackerFor } from "../tracker/select.ts";
import { withCoordination } from "./coordination.ts";
import { git, headOf, linkExisting, namedWorktreePath, removeWorktree, WorktreeError } from "./worktree.ts";

export { namedWorktreePath } from "./worktree.ts";

type Saved = { mux: MuxName; ref: unknown | null; links: string[]; issue?: string };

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
  o: { branch: string; base?: string; mux?: MuxName; services?: string[]; issue?: string },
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
  ctx.store.muxState.set("worktree", path, JSON.stringify({ mux: opened.mux, ref: opened.ref, links: added.links, ...(o.issue ? { issue: o.issue } : {}) } satisfies Saved));
  return withPorts(ctx, { branch: o.branch, path, base, workspace: opened.ref, services: o.services });
}

async function withPorts(
  ctx: Ctx,
  o: { branch: string; path: string; base: string; workspace: unknown | null; services?: string[] },
): Promise<{ branch: string; path: string; base: string; workspace: unknown | null; ports: Record<string, number>; hint?: string }> {
  const { services, ...out } = o;
  if (Object.keys(ctx.cfg.services).length === 0 && (services?.length ?? 0) === 0) {
    return { ...out, ports: {}, hint: "No ports assigned. If this worktree runs services, call ports(...) with them." };
  }
  const assigned = await assignPorts(ctx, { path: o.path, branch: o.branch, services });
  return { ...out, ports: assigned.ports };
}

/** Opens a workspace for an existing named worktree, keeping its recorded links and issue. */
async function reopenWorktree(
  ctx: Ctx,
  o: { branch: string; path: string; mux?: MuxName; services?: string[]; issue?: string },
): Promise<{ branch: string; path: string; base: string; workspace: unknown | null; ports: Record<string, number>; hint?: string }> {
  const raw = ctx.store.muxState.get("worktree", o.path);
  const saved = raw === undefined ? undefined : JSON.parse(raw) as Saved;
  const links = saved?.links ?? [];
  const issue = saved?.issue ?? o.issue;
  const base = headOf(o.path, ctx.env);
  const opened = await openWorktree(ctx, { path: o.path, branch: o.branch, base, links }, o.mux ?? ctx.mux.name, o.branch);
  ctx.store.muxState.set("worktree", o.path, JSON.stringify({ mux: opened.mux, ref: opened.ref, links, ...(issue ? { issue } : {}) } satisfies Saved));
  return withPorts(ctx, { branch: o.branch, path: o.path, base, workspace: opened.ref, services: o.services });
}

/** Repoints a worktree's saved issue, which pr_create's `Closes` line and pr_merge's fallback read. */
export async function relinkWorktree(ctx: Ctx, o: { cwd: string; issue: string }): Promise<{ path: string; issue: string; previous: string | null }> {
  let path: string;
  try { path = git(o.cwd, ctx.env, "rev-parse", "--show-toplevel"); }
  catch { throw new UsageError(`not in a git checkout: ${o.cwd}`); }
  const raw = ctx.store.muxState.get("worktree", path);
  if (raw === undefined) throw new UsageError(`no Maestro worktree at ${path}`);
  const saved = JSON.parse(raw) as Saved;
  const tracker = trackerFor(ctx.cfg, { env: ctx.env });
  const issue = tracker ? (await tracker.get(o.issue)).ref : o.issue.trim();
  if (!issue) throw new UsageError("issue ref is required");
  ctx.store.muxState.set("worktree", path, JSON.stringify({ ...saved, issue } satisfies Saved));
  return { path, issue, previous: saved.issue ?? null };
}

export async function startWork(
  ctx: Ctx,
  o: { branch?: string; prompt?: string; issue?: string; issueLabels?: string[]; base?: string; mux?: MuxName; services?: string[]; reportTo?: string; reopen?: boolean },
): Promise<{ branch: string; path: string; base: string; workspace: unknown | null; ports: Record<string, number>; hint?: string; controller: "started" | { command: string }; serve: { url: string; port: number } | { reason: "disabled" | "not-a-worktree" | "no-mux" | "no-open-tab" | "lookup-failed" | "open-failed" | "ports" }; issue?: Awaited<ReturnType<typeof claimIssue>>; reopened?: true }> {
  if (o.reportTo !== undefined && (!o.reportTo.trim() || /[\r\n\0]/.test(o.reportTo) || o.reportTo.length > 300)) {
    throw new UsageError("reportTo must be nonempty, contain no newline or NUL byte, and be at most 300 characters");
  }
  const tracker = o.issue ? requireTracker(ctx.cfg, { env: ctx.env }) : undefined;
  const ticket = o.issue ? await tracker!.get(o.issue) : undefined;
  const branch = o.branch ?? (ticket && issueBranch(ticket));
  const prompt = o.prompt ?? (ticket && issuePrompt(ticket));
  if (!branch) throw new UsageError("branch is required without an issue");
  if (!prompt || prompt.includes("\0")) throw new UsageError("prompt must be nonempty and contain no NUL byte");
  const path = namedWorktreePath(ctx.cfg.mainCheckout, branch);
  const own = checkedOutBranch(ctx.cfg.mainCheckout, ctx.env, path) === `refs/heads/${branch}`;
  if (own && !o.reopen) throw new WorktreeError(`worktree path ${path} is used by refs/heads/${branch}; pass reopen to start a controller in it`);
  // Reopening skips the claim: the issue was claimed when the worktree was first started.
  const created = own
    ? await reopenWorktree(ctx, { branch, path, mux: o.mux, services: o.services, issue: ticket?.ref })
    : await createWorktree(ctx, { branch, base: o.base, mux: o.mux, services: o.services, issue: ticket?.ref });
  const issue = !own && ticket && tracker ? await claimIssue(tracker, ticket, { branch, labels: o.issueLabels }) : undefined;
  if (issue && !issue.claimed) process.stderr.write(`maestro: could not claim ${issue.ref}: ${issue.error}\n`);
  const result = { ...created, ...(issue ? { issue } : {}), ...(own ? { reopened: true as const } : {}) };
  const mux = resolveMux(ctx, o.mux ?? ctx.mux.name);
  const scope: "project" | "worktree" = realpathSync(created.path) === realpathSync(ctx.cfg.mainCheckout) ? "project" : "worktree";
  const env = {
    ...Object.fromEntries(Object.entries(created.ports).map(([service, port]) => [envVar(service), String(port)])),
    ...mintControllerEnv(ctx, created.path, scope),
  };
  const serveResult = async (): Promise<{ url: string; port: number } | { reason: "disabled" | "not-a-worktree" | "no-mux" | "no-open-tab" | "lookup-failed" | "open-failed" | "ports" }> => {
    if (!ctx.cfg.serve_tab) return { reason: "disabled" };
    if (realpathSync(created.path) === realpathSync(ctx.cfg.mainCheckout)) return { reason: "not-a-worktree" };
    if (mux.name === "none" || !mux.capabilities.has("worktree") || created.workspace === null) return { reason: "no-mux" };
    if (!mux.openTab) return { reason: "no-open-tab" };
    const root = realpathSync(created.path);
    const workspaceCreated = typeof created.workspace === "object" && created.workspace !== null &&
      "created" in created.workspace && created.workspace.created === true;
    let existing: unknown | undefined;
    if (!workspaceCreated) {
      try {
        existing = await mux.findTab?.({ cwd: root, label: "serve", workspace: created.workspace });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        process.stderr.write(`maestro: could not look up the serve tab for ${branch}: ${message.split("\n")[0]}\n`);
        return { reason: "lookup-failed" };
      }
    }
    let port: number;
    try {
      const assigned = await assignPorts(ctx, { path: created.path, branch, services: ["maestro"] });
      const assignedPort = assigned.ports.maestro;
      if (assignedPort === undefined) throw new Error("maestro port was not assigned");
      port = assignedPort;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`maestro: could not assign the serve port for ${branch}: ${message.split("\n")[0]}\n`);
      return { reason: "ports" };
    }
    if (!existing) {
      const command = [...ctx.self, "serve", "--foreground", root].map(shQuote).join(" ");
      try {
        await mux.openTab({ cwd: root, label: "serve", command, env, workspace: created.workspace });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        process.stderr.write(`maestro: could not open the serve tab for ${branch}: ${message.split("\n")[0]}\n`);
        return { reason: "open-failed" };
      }
    }
    return { url: `http://127.0.0.1:${port}`, port };
  };
  const withServe = async <T extends { controller: "started" | { command: string } }>(value: T) => ({ ...value, serve: await serveResult() });
  if (created.workspace !== null && mux.startController) {
    try {
      await mux.startController(created.workspace, { cwd: created.path, argv: ["claude", withCoordination(prompt, { reportTo: o.reportTo })], env, label: "controller" });
      return withServe({ ...result, controller: "started" as const });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`maestro: could not start the controller for ${branch}: ${message.split("\n")[0]}\n`);
    }
  }
  const promptFile = join(runsDir(ctx.cfg), `start-${branch.replaceAll("/", "-")}.prompt.md`);
  mkdirSync(runsDir(ctx.cfg), { recursive: true });
  writeFileSync(promptFile, withCoordination(prompt, { reportTo: o.reportTo }), { mode: 0o600 });
  const source = Object.keys(created.ports).length ? `set -a && . ./${ENV_FILE} && set +a && ` : "";
  return withServe({ ...result, controller: { command: `cd ${shQuote(created.path)} && ${source}claude "$(cat ${shQuote(promptFile)})"` } });
}

function isAncestor(main: string, env: Record<string, string>, ancestor: string, descendant: string): boolean {
  try {
    git(main, env, "merge-base", "--is-ancestor", ancestor, descendant);
    return true;
  } catch (e) {
    if (e instanceof WorktreeError && e.status === 1) return false;
    throw e;
  }
}

/**
 * True when merging `branch` into `target` would add nothing: the merge resolves cleanly
 * and its resulting tree is identical to `target`'s current tree. Unlike matching patches
 * by content (`git cherry`), this is blind to history elsewhere — a change that was applied
 * and later reverted on `target` still shows up as a real diff to merge, so it is correctly
 * not "merged". A conflicting merge also counts as not merged.
 */
function isMergedByMergeTree(main: string, env: Record<string, string>, target: string, branch: string): boolean {
  try {
    const tree = git(main, env, "merge-tree", "--write-tree", target, branch).split("\n")[0];
    return tree === git(main, env, "rev-parse", `${target}^{tree}`);
  } catch {
    return false;
  }
}

/**
 * The main checkout's own current branch and its upstream when one is configured; or, when
 * its HEAD is detached, `origin/HEAD` (when it resolves) plus HEAD's own commit.
 */
function mergeTargets(main: string, env: Record<string, string>): string[] {
  const head = git(main, env, "rev-parse", "--abbrev-ref", "HEAD");
  if (head === "HEAD") {
    const targets = [headOf(main, env)];
    try {
      targets.push(git(main, env, "rev-parse", "--abbrev-ref", "origin/HEAD"));
    } catch {
      // origin/HEAD does not resolve either.
    }
    return targets;
  }
  const targets = [head];
  try {
    targets.push(git(main, env, "rev-parse", "--abbrev-ref", `${head}@{upstream}`));
  } catch {
    // No upstream configured for the main checkout's branch.
  }
  return targets;
}

export function isMerged(main: string, env: Record<string, string>, branch: string): boolean {
  return mergeTargets(main, env).some((target) =>
    isAncestor(main, env, branch, target) || isMergedByMergeTree(main, env, target, branch));
}

export async function removeNamedWorktree(
  ctx: Ctx,
  o: { branch: string },
): Promise<{ branch: string; path: string; removed: true; branch_deleted: boolean; reason?: string; issue_released?: boolean }> {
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
  const dirty = git(path, ctx.env, "status", "--porcelain", "--untracked-files=all")
    .split("\n").filter(Boolean)
    .map((line) => ({ code: line.slice(0, 2), entry: line.slice(3) }))
    .filter(({ entry }) => entry !== ENV_FILE && !validLinks.some((p) => entry === p || entry === `${p}/`))
    .map(({ entry }) => entry);
  dirty.push(...replacedLinks.filter((p) => !dirty.includes(p)));
  if (dirty.length) throw new UsageError(`worktree has changes: ${dirty.join(", ")}`);
  await stopServe(ctx, { branch: o.branch });
  removeWorktree(main, { path, branch: o.branch, base: "", links: validLinks }, ctx.env);
  ctx.store.ports.release(o.branch);
  ctx.store.muxState.delete("worktree", path);
  let branch_deleted = false;
  let reason: string | undefined;
  try {
    git(main, ctx.env, "branch", "-d", o.branch);
    branch_deleted = true;
  } catch (e) {
    if (!(e instanceof WorktreeError)) throw e;
    if (isMerged(main, ctx.env, o.branch)) {
      git(main, ctx.env, "branch", "-D", o.branch);
      branch_deleted = true;
    } else {
      reason = e.message.split("\n")[0];
    }
  }
  let issue_released: boolean | undefined;
  if (saved?.issue) {
    try {
      const tracker = trackerFor(ctx.cfg, { env: ctx.env });
      const release = tracker ? await releaseIssue(tracker, saved.issue, { merged: branch_deleted }) : undefined;
      issue_released = release?.released ?? false;
      if (release && !release.released) process.stderr.write(`maestro: could not release ${saved.issue}: ${release.error}\n`);
    } catch (error) {
      issue_released = false;
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`maestro: could not release ${saved.issue}: ${message.split("\n")[0]}\n`);
    }
  }
  // Runs last: closing the caller's own workspace ends the caller, so nothing after this would run.
  if (saved?.ref != null) {
    try {
      await resolveMux(ctx, saved.mux).closeWorktree?.(saved.ref);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      process.stderr.write(`maestro: could not close the workspace of ${o.branch}: ${message.split("\n")[0]}\n`);
    }
  }
  return { branch: o.branch, path, removed: true, branch_deleted, ...(reason ? { reason } : {}), ...(saved?.issue ? { issue_released } : {}) };
}
