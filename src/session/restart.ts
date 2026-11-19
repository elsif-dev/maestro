import type { Ctx } from "../dispatch/launch.ts";
import { ControllerReplacementAborted, type PaneProcessInfo } from "../mux/mux.ts";
import { envVar } from "../ports/envfile.ts";
import { claudeConfigDir as resolveClaudeConfigDir } from "../config/home.ts";
import type { ClaudeSession } from "./claude-session.ts";
import type { SessionDeps } from "./deps.ts";
import { listWorktrees, type SessionWorktree } from "./enumerate.ts";
import { mintControllerEnv } from "../mcp/headers-helper.ts";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";

const LEASE_MS = 120_000;
const WORK_BUDGET_MS = 90_000;
type Target = Pick<SessionWorktree, "path" | "branch">;
type Cursor = { targets: Target[]; index: number; branches?: string[] };
type Restarted = { path: string; branch: string; sessionId: string; pane: unknown };
type Skipped = { path: string; branch: string; reason: string };
type Failed = { path: string; branch: string; reason: string };
type Outcome = { done: boolean; next?: string; restarted: Restarted[]; skipped: Skipped[]; failed: Failed[] };

function parseCursor(value: string): Cursor {
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed !== "object" || parsed === null) throw new Error();
    const cursor = parsed as Partial<Cursor>;
    if (!Array.isArray(cursor.targets) || !Number.isSafeInteger(cursor.index) || cursor.index! < 0 || cursor.index! > cursor.targets.length ||
      cursor.targets.some(row => !row || typeof row.path !== "string" || typeof row.branch !== "string") ||
      (cursor.branches !== undefined && (!Array.isArray(cursor.branches) || cursor.branches.some(branch => typeof branch !== "string")))) throw new Error();
    return cursor as Cursor;
  } catch {
    throw new Error("invalid restart cursor");
  }
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function samePath(left: string, right: string): boolean {
  try { return realpathSync(left) === realpathSync(right); }
  catch { return resolve(left) === resolve(right); }
}

type Identified = { session: ClaudeSession & { sessionId: string }; reason?: undefined } | { session?: undefined; reason: string };

/** Name the first identity check the pane process and its session file fail, so operators can tell them apart. */
function identityFailure(session: ClaudeSession | undefined, info: PaneProcessInfo, target: Target): string | undefined {
  if (!session) return "no session file";
  if (session.pid !== info.pid || (session.procStart !== undefined && session.procStart !== info.procStart)) return "process changed";
  if (session.cwd !== target.path) return "session cwd mismatch";
  if (session.kind !== "interactive") return "session not interactive";
  if (typeof session.sessionId !== "string" || session.sessionId.length === 0) return "absent session id";
  if (info.agentSessionId !== undefined && info.agentSessionId !== session.sessionId) return "session id mismatch";
  return undefined;
}

function activity(herdr: string, session: ClaudeSession | undefined): string | undefined {
  if (session?.status === "waiting") return "waiting on question";
  if (session?.status === "busy" || herdr === "working" || herdr === "blocked") return "busy";
  if (herdr !== "idle" || session?.status !== "idle") return "unknown activity";
  return undefined;
}

async function identify(deps: SessionDeps, ctx: Ctx, info: PaneProcessInfo | undefined, target: Target): Promise<Identified> {
  if (!info || !Number.isSafeInteger(info.pid) || info.pid <= 0) return { reason: "no pane process" };
  const configDir = deps.claudeConfigDir ?? resolveClaudeConfigDir(ctx.env);
  const read = deps.readClaudeSession;
  const session = configDir && read ? await read({ configDir, pid: info.pid, cwd: target.path }) : undefined;
  const failure = identityFailure(session, info, target);
  return failure ? { reason: failure } : { session: session as ClaudeSession & { sessionId: string } };
}

/** Recheck that the pane still runs the same Claude process and conversation as the first read. */
async function recheck(deps: SessionDeps, ctx: Ctx, ref: unknown, info: PaneProcessInfo, sessionId: string, target: Target): Promise<Identified> {
  const current = await deps.mux.paneProcessInfo!(ref);
  if (!current || !Number.isSafeInteger(current.pid) || current.pid <= 0) return { reason: "no pane process" };
  if (current.pid !== info.pid || (info.procStart !== undefined && current.procStart !== info.procStart)) return { reason: "process changed" };
  const found = await identify(deps, ctx, current, target);
  if (found.session && found.session.sessionId !== sessionId) return { reason: "session id mismatch" };
  return found;
}

async function restartOne(deps: SessionDeps, ctx: Ctx, target: Target): Promise<{ restarted?: Restarted; skipped?: Skipped; failed?: Failed }> {
  const skipped = (why: string): { skipped: Skipped } => ({ skipped: { ...target, reason: why } });
  const failed = (why: string): { failed: Failed } => ({ failed: { ...target, reason: why } });
  const mux = deps.mux;
  if (mux.name !== "herdr" || !mux.replaceController || !mux.controllerState || !mux.paneProcessInfo) {
    return skipped(`unsupported multiplexer ${mux.name}`);
  }

  let found;
  try { found = await mux.findController?.({ cwd: target.path, label: "controller" }); }
  catch { return skipped("unknown controller"); }
  if (!found || found.state === "unknown") return skipped("unknown controller");
  if (found.state === "absent") return skipped("absent controller");
  const ref = found.ref;
  if (ref === undefined) return skipped("unknown controller");

  try {
    const info = await mux.paneProcessInfo(ref);
    const first = await identify(deps, ctx, info, target);
    if (!first.session) return skipped(first.reason);
    const session = first.session;
    const state = await mux.controllerState(ref);
    const why = activity(state, session);
    if (why) return skipped(why);

    // Recheck process identity and both activity sources immediately before replacement.
    const current = await recheck(deps, ctx, ref, info!, session.sessionId, target);
    if (!current.session) return skipped(current.reason);
    const currentState = await mux.controllerState(ref);
    const changed = activity(currentState, current.session);
    if (changed) return skipped(changed);

    const ports = ctx.store.ports?.list(target.branch) ?? [];
    const portEnv = Object.fromEntries(ports.map(row => [envVar(row.service), String(row.port)]));
    const scope = samePath(target.path, ctx.cfg.mainCheckout) ? "project" : "worktree";
    const pane = await mux.replaceController(ref, {
      cwd: target.path, sessionId: session.sessionId, env: { ...portEnv, ...mintControllerEnv(ctx, target.path, scope) },
      beforeExit: async () => {
        const final = await recheck(deps, ctx, ref, info!, session.sessionId, target);
        if (!final.session) return final.reason;
        return activity(await mux.controllerState!(ref), final.session);
      },
    });
    return { restarted: { ...target, sessionId: session.sessionId, pane: pane.pane } };
  } catch (error) {
    if (error instanceof ControllerReplacementAborted) return skipped(error.message);
    return failed(reason(error));
  }
}

export async function restart(
  deps: SessionDeps, ctx: Ctx, options?: { branches?: string[]; cursor?: string },
): Promise<{ busy: true } | Outcome> {
  if (options?.branches && new Set(options.branches).size !== options.branches.length) throw new Error("duplicate branch selection");
  const owner = `restart:${deps.clock.now()}:${Math.random()}`;
  if (!ctx.store.sessionLock.acquire(owner, deps.clock.now(), LEASE_MS)) return { busy: true };
  try {
    const cursor = options?.cursor ? parseCursor(options.cursor) : undefined;
    if (cursor && options?.branches && JSON.stringify([...options.branches].sort()) !== JSON.stringify([...(cursor.branches ?? [])].sort())) {
      throw new Error("invalid restart cursor: branch selection changed");
    }
    const branches = cursor?.branches ?? options?.branches;
    const worktrees = await listWorktrees(deps, ctx.cfg, ctx.env, ctx.store);
    const targets = cursor?.targets ?? worktrees.map(({ path, branch }) => ({ path, branch }))
      .filter(row => !branches || branches.includes(row.branch)).sort((a, b) => a.path.localeCompare(b.path) || a.branch.localeCompare(b.branch));
    const current = new Map(worktrees.map(row => [row.path, row]));
    const restarted: Restarted[] = [];
    const skipped: Skipped[] = [];
    const failed: Failed[] = [];
    let index = cursor?.index ?? 0;
    const start = deps.clock.now();
    const missing = !cursor && branches ? [...new Set(branches)].filter(branch => !worktrees.some(row => row.branch === branch)) : [];
    for (const branch of missing) skipped.push({ path: "", branch, reason: "branch not found" });
    for (; index < targets.length; index++) {
      if (index > (cursor?.index ?? 0) && deps.clock.now() - start >= WORK_BUDGET_MS) break;
      const target = targets[index]!;
      const row = current.get(target.path);
      if (!row || row.branch !== target.branch) { skipped.push({ ...target, reason: "worktree not found" }); continue; }
      if (!row.eligible) { skipped.push({ ...target, reason: row.reason ?? "ineligible" }); continue; }
      const outcome = await restartOne(deps, ctx, target);
      if (outcome.restarted) restarted.push(outcome.restarted);
      else if (outcome.skipped) skipped.push(outcome.skipped);
      else if (outcome.failed) failed.push(outcome.failed);
    }
    const done = index >= targets.length;
    return { done, ...(done ? {} : { next: JSON.stringify({ targets, index, ...(branches ? { branches } : {}) }) }), restarted, skipped, failed };
  } finally {
    ctx.store.sessionLock.release(owner);
  }
}
