import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { stop } from "../dispatch/stop.ts";
import { UsageError, type Ctx } from "../dispatch/launch.ts";
import { MuxUnavailable } from "../mux/mux.ts";
import { stopServe } from "../serve/lifecycle.ts";
import { featureAudit } from "../feature/audit.ts";
import type { FeatureRef } from "../feature/ref.ts";
import { refFor } from "../feature/surface.ts";
import { sessionActivity, type Activity, type ActivityCursor } from "./activity.ts";
import type { SessionDeps } from "./deps.ts";
import { listWorktrees } from "./enumerate.ts";
import { buildSummary, issueDigest, writeSummary } from "./summary.ts";
import { isMerged, removeNamedWorktree } from "../worktree/manage.ts";
import type { SessionAuditCapture, SessionOutcome, SessionPreparedWorktree } from "../store/store.ts";
import { BASELINE_WINDOW_MS } from "../lease/baseline.ts";
import { reportThroughput, type ThroughputReport } from "../lease/throughput.ts";
import { importAttemptSamples } from "../runner/sample-import.ts";

const LEASE_MS = 120_000;
const WORK_BUDGET_MS = 90_000;
const owner = () => `wrapup-${process.pid}-${Math.random().toString(36).slice(2)}`;
type Outcome = "safe" | "idle" | "timeout" | "unreachable";
export type OutcomeInput = Outcome | SessionOutcome;
type Result = { ok: true } | { skipped: true; reason: string } | { failed: true; reason: string };
type Worktree = Awaited<ReturnType<typeof listWorktrees>>[number];

function lease(ctx: Ctx): { token: string } | { busy: true } {
  const token = owner();
  return ctx.store.sessionLock.acquire(token, ctx.now(), LEASE_MS) ? { token } : { busy: true };
}
function release(ctx: Ctx, held: { token: string } | { busy: true }): void {
  if ("token" in held) ctx.store.sessionLock.release(held.token);
}
function budget(deps: SessionDeps) {
  const until = deps.clock.now() + WORK_BUDGET_MS;
  return { expired: () => deps.clock.now() >= until };
}
function snapshot(deps: SessionDeps, ctx: Ctx): Promise<Worktree[]> {
  return listWorktrees(deps, ctx.cfg, ctx.env, ctx.store);
}
function paneRef(ctx: Ctx, worktree: Worktree): unknown {
  const raw = ctx.store.muxState.get("worktree", worktree.path);
  if (!raw) return undefined;
  try { return (JSON.parse(raw) as { ref?: unknown }).ref ?? undefined; } catch { return undefined; }
}
function activeRuns(ctx: Ctx, path: string): string[] {
  return ctx.store.listRuns({ active: true }).filter(run => run.cwd === path || run.checkout === path).map(run => run.id);
}
function checkoutRuns(ctx: Ctx, path: string) {
  return ctx.store.listRuns({}).filter(run => run.cwd === path || run.checkout === path);
}
function stopReason(outcome: Outcome | "no controller"): string {
  if (outcome === "no controller") return outcome;
  return outcome === "timeout" || outcome === "unreachable" ? `wrapup ${outcome}` : `wrapup: controller reported ${outcome}`;
}
function normalizeOutcome(value: OutcomeInput): SessionOutcome {
  const outcome = typeof value === "string" ? value : value?.outcome;
  const status = typeof value === "string" ? undefined : value?.status;
  if (outcome !== "safe" && outcome !== "idle" && outcome !== "timeout" && outcome !== "unreachable") throw new UsageError("invalid wrapup outcome");
  if (status !== undefined && (typeof status !== "string" || !status.trim() || /[\r\n]/.test(status))) throw new UsageError("outcome status must be one nonempty line");
  if (status?.includes("<!--") || status?.includes("-->")) throw new UsageError("outcome status must not contain HTML comment delimiters");
  return { outcome, ...(status === undefined ? {} : { status: status.trim() }) };
}
function recordStep(ctx: Ctx, sessionId: number, step: string, key: string, state: "done" | "failed", reason?: string): void {
  const at = ctx.now();
  if (state === "done") ctx.store.session.stepDone(sessionId, step, key, at);
  else ctx.store.session.stepFailed(sessionId, step, key, at, reason ?? "failed");
}
async function step<T>(ctx: Ctx, sessionId: number, name: string, key: string, action: () => Promise<T> | T, reconcile?: () => Promise<boolean> | boolean): Promise<T | undefined> {
  const state = ctx.store.session.stepState(sessionId, name, key);
  if (state === "done") return undefined;
  if (state === "started" && reconcile && await reconcile()) {
    recordStep(ctx, sessionId, name, key, "done"); return undefined;
  }
  ctx.store.session.stepStarted(sessionId, name, key, ctx.now());
  try {
    const result = await action(); recordStep(ctx, sessionId, name, key, "done"); return result;
  } catch (error) {
    recordStep(ctx, sessionId, name, key, "failed", error instanceof Error ? error.message : String(error)); throw error;
  }
}

type CallBudget = ReturnType<typeof budget>;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function captureFor(ctx: Ctx, sessionId: number, prepareSeq: number, worktree: SessionPreparedWorktree): Promise<SessionAuditCapture> {
  const base = { sessionId, prepareSeq, path: worktree.path, state: "none" as const };
  let ref: FeatureRef;
  try {
    ref = await refFor(worktree.path, ctx.env);
  } catch (branchError) {
    if (!worktree.issue) return { ...base, state: "resolution-failed", reason: errorMessage(branchError) };
    try {
      ref = await refFor(worktree.path, ctx.env, worktree.issue);
    } catch (issueError) {
      return { ...base, state: "resolution-failed", reason: errorMessage(issueError) };
    }
  }
  if (ref.kind !== "feature" || !ref.folder || !ref.id || !/^F\d+$/i.test(ref.id)) return base;
  const audit = featureAudit(ctx.store, ref);
  if (!audit) return base;
  return { ...base, state: "audit", feature_key: ref.key, audit };
}

async function captureAll(ctx: Ctx, sessionId: number, prepareSeq: number, worktrees: SessionPreparedWorktree[], callBudget: CallBudget): Promise<void> {
  const name = `audit-capture:${prepareSeq}`;
  for (const worktree of worktrees) {
    if (callBudget.expired()) return;
    const rowsFor = () => ctx.store.session.captures(sessionId, prepareSeq).filter(row => row.path === worktree.path);
    if (ctx.store.session.stepState(sessionId, name, worktree.path) === "done") {
      if (!rowsFor().length) throw new Error(`capture row missing for ${worktree.path}`);
      continue;
    }
    await step(ctx, sessionId, name, worktree.path, async () => {
      ctx.store.session.capture(await captureFor(ctx, sessionId, prepareSeq, worktree));
    }, () => rowsFor().length > 0);
  }
}

export async function wrapupPrepare(deps: SessionDeps, ctx: Ctx): Promise<{ busy: true } | { sessionId: number; prepareSeq: number; worktrees: Array<{ path: string; branch: string; issue?: string; status: string; pane: unknown; activeRunIds: string[] }> }> {
  const held = lease(ctx); if ("busy" in held) return held;
  try {
    const marker = ctx.store.session.latest();
    if (!marker) throw new UsageError("no session marker to wrap up");
    const rows = (await snapshot(deps, ctx)).filter(worktree => worktree.eligible);
    const prepared = rows.map(worktree => ({ ...worktree, pane: paneRef(ctx, worktree), activeRunIds: activeRuns(ctx, worktree.path) }));
    const prepareSeq = ctx.store.session.storePrepare(marker.id, prepared.map(({ path, branch, issue, status, pane }) => ({ path, branch, issue, status, pane })));
    return { sessionId: marker.id, prepareSeq, worktrees: prepared.map(({ path, branch, issue, status, pane, activeRunIds }) => ({ path, branch, ...(issue ? { issue } : {}), status, pane, activeRunIds })) };
  } finally { release(ctx, held); }
}

async function controllerState(deps: SessionDeps, path: string): Promise<{ state: "live"; ref: unknown } | { state: "absent" | "unknown" }> {
  try { return await deps.mux.findController?.({ cwd: path, label: "controller" }) ?? { state: "unknown" }; }
  catch (error) { if (error instanceof MuxUnavailable) return { state: "unknown" }; throw error; }
}

async function finalizeWorktree(deps: SessionDeps, ctx: Ctx, sessionId: number, worktree: Worktree, outcome: Outcome | "no controller"): Promise<Result> {
  const path = worktree.path;
  const ids = activeRuns(ctx, path);
  const reason = stopReason(outcome);
  try {
    if (ctx.store.session.stepState(sessionId, "runs", path) !== "done") {
      try { await step(ctx, sessionId, "runs", path, async () => {
        const stopped = await stop(ctx, ids, reason);
        const unknown = new Set(stopped.unknown);
        const unsettled = ids.filter(id => unknown.has(id) || (() => { const run = ctx.store.getRun(id); return !run || !(run.concluded_at !== undefined || run.status === "stopped" || run.status === "done" || run.status === "error" || run.status === "timeout"); })());
        if (unsettled.length) throw new Error(`runs could not be verified stopped: ${unsettled.join(", ")}`);
      }, () => {
        const previousRuns = checkoutRuns(ctx, path);
        return previousRuns.length > 0 && previousRuns.every(run => run.concluded_at !== undefined || run.status === "stopped" || run.status === "done" || run.status === "error" || run.status === "timeout");
      }); } catch (error) { return { skipped: true, reason: error instanceof Error ? error.message : String(error) }; }
    }
    const state = await controllerState(deps, path);
    if (state.state === "unknown") {
      ctx.store.session.stepFailed(sessionId, "pane-check", path, ctx.now(), "controller state unknown after run stop");
      return { skipped: true, reason: "controller state unknown after run stop" };
    }
    if (state.state === "live") {
      const pane = state.ref ?? paneRef(ctx, worktree);
      if (pane === undefined) {
        const reason = "live controller has no pane identity";
        ctx.store.session.stepFailed(sessionId, "pane-check", path, ctx.now(), reason);
        return { skipped: true, reason };
      }
      try {
        await step(ctx, sessionId, "pane-close", path, async () => {
          const result = await deps.mux.close(pane);
          if (result !== "closed" && result !== "gone") throw new Error("controller pane close was not confirmed");
        }, async () => (await controllerState(deps, path)).state === "absent");
      } catch (error) {
        return { skipped: true, reason: error instanceof Error ? error.message : String(error) };
      }
    }
    const after = await controllerState(deps, path);
    if (after.state !== "absent") {
      ctx.store.session.stepFailed(sessionId, "pane-check", path, ctx.now(), `controller pane is ${after.state}`);
      return { skipped: true, reason: `controller pane is ${after.state}` };
    }

    const branch = worktree.branch;
    if (branch === "HEAD" || branch === "(detached HEAD)") throw new UsageError(`refusing WIP commit on detached HEAD in ${path}`);
    const mainBranch = deps.git(ctx.cfg.mainCheckout, ctx.env, "rev-parse", "--abbrev-ref", "HEAD").trim();
    if (branch === mainBranch) throw new UsageError(`refusing WIP commit on base branch ${branch}`);
    await step(ctx, sessionId, "status", path, () => deps.git(path, ctx.env, "status", "--porcelain", "--untracked-files=all"));
    const commitKey = path;
    await step(ctx, sessionId, "commit", commitKey, () => {
      const head = deps.git(path, ctx.env, "rev-parse", "--abbrev-ref", "HEAD").trim();
      if (head === "HEAD" || head === "(detached HEAD)") throw new UsageError(`refusing WIP commit on detached HEAD in ${path}`);
      if (head !== branch) throw new UsageError(`refusing WIP commit because ${path} is on ${head}, expected ${branch}`);
      if (head === mainBranch) throw new UsageError(`refusing WIP commit on base branch ${head}`);
      const status = deps.git(path, ctx.env, "status", "--porcelain", "--untracked-files=all");
      if (status.trim()) {
        const date = new Date(deps.clock.now()).toISOString().slice(0, 10);
        deps.git(path, ctx.env, "add", "-A");
        deps.git(path, ctx.env, "-c", "user.name=Maestro", "-c", "user.email=maestro@localhost", "commit", "-m", `wip: wrapup ${sessionId} ${date}`, "-m", `wip: wrapup ${sessionId}`);
      }
    }, () => deps.git(path, ctx.env, "log", "-1", "--format=%B").includes(`wip: wrapup ${sessionId}`));
    await step(ctx, sessionId, "serve", path, () => stopServe(ctx, { cwd: path }));
    await step(ctx, sessionId, "workspace", path, async () => {
      const ref = paneRef(ctx, worktree);
      if (ref !== undefined && deps.mux.closeWorktree) await deps.mux.closeWorktree(ref);
    });
    const merged = isMerged(ctx.cfg.mainCheckout, ctx.env, branch);
    const clean = deps.git(path, ctx.env, "status", "--porcelain", "--untracked-files=all").trim() === "";
    if (!merged) return { skipped: true, reason: "not merged" };
    if (!clean) return { skipped: true, reason: "dirty" };
    await step(ctx, sessionId, "remove", path, () => removeNamedWorktree(ctx, { branch }));
    return { ok: true };
  } catch (error) { return { failed: true, reason: error instanceof Error ? error.message : String(error) }; }
}

export async function wrapupFinalize(deps: SessionDeps, ctx: Ctx, o: { sessionId: number; prepareSeq: number; outcomes: Record<string, OutcomeInput>; cursor?: string }): Promise<{ busy: true } | { done: boolean; next?: string; results: Record<string, Result> }> {
  const held = lease(ctx); if ("busy" in held) return held;
  try {
    const marker = ctx.store.session.get(o.sessionId);
    if (!marker || marker.prepareSeq !== o.prepareSeq) throw new UsageError("stale prepare sequence for session");
    const worktrees = ctx.store.session.getPrepare(o.sessionId, o.prepareSeq);
    const livePaths = worktrees.filter(w => w.status === "live").map(w => w.path).sort();
    const outcomePaths = Object.keys(o.outcomes).sort();
    if (livePaths.length !== outcomePaths.length || livePaths.some((path, index) => path !== outcomePaths[index])) throw new UsageError("outcome keys must exactly match the prepared live worktree set");
    const outcomes = Object.fromEntries(Object.entries(o.outcomes).map(([path, value]) => [path, normalizeOutcome(value)]));
    if (marker.state !== "finalizing") ctx.store.session.setState(o.sessionId, "finalizing");
    const originalCursor = o.cursor ?? "0";
    const cursor = Math.max(0, Number(originalCursor));
    const callBudget = budget(deps); const results: Record<string, Result> = {};
    await captureAll(ctx, o.sessionId, o.prepareSeq, worktrees, callBudget);
    if (callBudget.expired()) return { done: false, next: String(originalCursor), results };
    for (let index = cursor; index < worktrees.length; index++) {
      if (index > cursor && callBudget.expired()) return { done: false, next: String(index), results };
      const worktree = worktrees[index]!;
      if (worktree.status === "unknown") { results[worktree.path] = { skipped: true, reason: "controller state unknown in prepared snapshot" }; continue; }
      const outcome = outcomes[worktree.path];
      if (outcome) ctx.store.session.setOutcome(o.sessionId, worktree.path, outcome, ctx.now());
      results[worktree.path] = await finalizeWorktree(deps, ctx, o.sessionId, worktree as Worktree, outcome?.outcome ?? "no controller");
    }
    if (!callBudget.expired()) {
      const mergeQueueEnabled = ctx.cfg.featureFlags?.merge_queue !== false;
      await step(ctx, o.sessionId, "queue-stop", String(o.sessionId), () => mergeQueueEnabled ? deps.queueDriver.stop() : undefined);
    } else return { done: false, next: String(worktrees.length), results };
    const anyIncomplete = worktrees.some(worktree => ["runs", "pane-close", "pane-check", "status", "commit", "serve", "workspace", "remove"].some(name => ctx.store.session.stepState(o.sessionId, name, worktree.path) === "failed" || ctx.store.session.stepState(o.sessionId, name, worktree.path) === "started")) || ctx.store.session.stepState(o.sessionId, "queue-stop", String(o.sessionId)) !== "done";
    ctx.store.session.setState(o.sessionId, anyIncomplete ? "partial" : "finalized", anyIncomplete ? undefined : ctx.now());
    return { done: true, results };
  } finally { release(ctx, held); }
}

function summaryCaptures(ctx: Ctx, sessionId: number, prepareSeq: number, prepared: readonly SessionPreparedWorktree[]): SessionAuditCapture[] {
  const captures = ctx.store.session.captures(sessionId, prepareSeq);
  if (prepared.length === 0) return [];
  const capturedPaths = new Set(captures.map(row => row.path));
  for (const row of prepared) {
    if (!capturedPaths.has(row.path)) throw new Error(`capture row missing for ${row.path}`);
  }
  return captures;
}

export async function wrapupSummary(deps: SessionDeps, ctx: Ctx, o: { sessionId: number; cursor?: string }): Promise<{ busy: true } | { done: boolean; next?: string; docPath?: string; note?: string }> {
  const held = lease(ctx); if ("busy" in held) return held;
  try {
    const marker = ctx.store.session.get(o.sessionId);
    if (!marker) throw new UsageError(`session ${o.sessionId} not found`);
    const callBudget = budget(deps);
    const cursor = o.cursor ? JSON.parse(o.cursor) as { activity?: Activity; activityCursor?: ActivityCursor; digestIndex?: number } : {};
    const activity = cursor.activity ?? await sessionActivity(deps, new Date(marker.startedAt).toISOString(), { budget: callBudget, ...(cursor.activityCursor ? { cursor: cursor.activityCursor } : {}) });
    if (!activity.done) return { done: false, next: JSON.stringify({ activityCursor: activity.next ?? activity }) };
    const current = await snapshot(deps, ctx);
    const prepared = ctx.store.session.getPrepare(o.sessionId, marker.prepareSeq);
    const worktrees = [...current, ...prepared.filter(row => !current.some(worktree => worktree.path === row.path))];
    let throughput: ThroughputReport;
    try {
      const asOf = ctx.now();
      const windowStart = asOf - BASELINE_WINDOW_MS;
      const comparison = ctx.store.throughput.load({ start: windowStart, end: asOf });
      const sessionWindow = marker.startedAt < windowStart
        ? ctx.store.throughput.load({ start: marker.startedAt, end: asOf })
        : undefined;
      const runIds = new Set([
        ...comparison.runs.map(run => run.id),
        ...(sessionWindow?.runs.map(run => run.id) ?? []),
      ]);
      for (const id of runIds) {
        const run = ctx.store.getRun(id);
        if (run) for (const attempt of ctx.store.attempts(id)) {
          try { importAttemptSamples(ctx.store, run, attempt); }
          catch { /* Sample import is best-effort. */ }
        }
      }
      throughput = reportThroughput({ store: ctx.store, now: ctx.now }, marker);
    } catch (error) {
      throughput = { unit: "heavy commands completed per hour", error: error instanceof Error ? error.message : String(error) };
    }
    const capturedAudits = summaryCaptures(ctx, o.sessionId, marker.prepareSeq, prepared);
    const summary = buildSummary(ctx, { marker, worktrees, outcomes: ctx.store.session.outcomes(o.sessionId), activity, throughput, capturedAudits });
    const dir = join(ctx.cfg.mainCheckout, ".maestro", "docs", "sessions");
    const docPath = chooseSummaryPath(ctx, o.sessionId, dir, summary.date, summary.body);
    await step(ctx, o.sessionId, "summary", docPath, () => writeSummary(ctx, summary, docPath), () => existsSync(docPath));
    const refs = [...new Set(activity.touchedIssues ?? [])];
    const digestIndex = cursor.digestIndex ?? 0;
    for (let index = digestIndex; index < refs.length; index++) {
      if (index > digestIndex && callBudget.expired()) return { done: false, next: JSON.stringify({ activity, digestIndex: index }) };
      const ref = refs[index]!;
      await step(ctx, o.sessionId, "comment", ref, async () => {
        if (!deps.tracker || !deps.prClient) return;
        const issue = await deps.tracker.get(ref);
        if (issue.state !== "open" || await hasMarker(deps, ref, o.sessionId)) return;
        const wipCommits = new Set(worktrees.filter(worktree => {
          if (ctx.store.session.stepState(o.sessionId, "commit", worktree.path) !== "done" || ctx.store.session.stepState(o.sessionId, "remove", worktree.path) === "done") return false;
          try { return deps.git(worktree.path, ctx.env, "log", "-1", "--format=%B").includes(`wip: wrapup ${o.sessionId}`); }
          catch { return false; }
        }).map(worktree => worktree.path));
        await deps.tracker.comment(ref, issueDigest(ref, o.sessionId, docPath, worktrees, ctx.store.session.outcomes(o.sessionId), summary.activity, wipCommits));
      }, () => hasMarker(deps, ref, o.sessionId));
    }
    return { done: true, docPath, ...(activity.note ? { note: activity.note } : {}) };
  } finally { release(ctx, held); }
}

function unusedSummaryPath(ctx: Ctx, sessionId: number, dir: string, date: string): string {
  for (let suffix = 1; ; suffix++) {
    const path = join(dir, `${date}${suffix === 1 ? "" : `-${suffix}`}.md`);
    if (ctx.store.session.stepState(sessionId, "summary", path)) continue;
    if (!existsSync(path)) return path;
  }
}

function summaryRank(filePath: string): number {
  const match = /^\d{4}-\d{2}-\d{2}-\d{4}(?:-(\d+))?$/.exec(basename(filePath, ".md"));
  if (!match) return 0;
  return match[1] === undefined ? 1 : Number(match[1]);
}

function rankedSummaryPaths(ctx: Ctx, sessionId: number, dir: string, date: string): string[] {
  const found = new Set<string>();
  if (existsSync(dir)) {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".md")) continue;
      const path = join(dir, name);
      if (ctx.store.session.stepState(sessionId, "summary", path)) found.add(path);
    }
  }
  for (let suffix = 1; ; suffix++) {
    const path = join(dir, `${date}${suffix === 1 ? "" : `-${suffix}`}.md`);
    if (ctx.store.session.stepState(sessionId, "summary", path)) {
      found.add(path);
      continue;
    }
    if (!existsSync(path)) break;
  }
  return [...found].sort((left, right) => {
    const rank = summaryRank(right) - summaryRank(left);
    if (rank !== 0) return rank;
    return left < right ? 1 : left > right ? -1 : 0;
  });
}

function chooseSummaryPath(ctx: Ctx, sessionId: number, dir: string, date: string, body: string): string {
  const paths = rankedSummaryPaths(ctx, sessionId, dir, date);
  const matching = paths.find((path) => ctx.store.session.stepState(sessionId, "summary", path) === "done" && existsSync(path) && readFileSync(path, "utf8") === body);
  if (matching) return matching;
  const latest = paths[0];
  if (latest && (ctx.store.session.stepState(sessionId, "summary", latest) !== "done" || !existsSync(latest))) return latest;
  return unusedSummaryPath(ctx, sessionId, dir, date);
}

async function hasMarker(deps: SessionDeps, ref: string, sessionId: number): Promise<boolean> {
  const client = deps.prClient;
  return client ? client.hasComment(ref, `<!-- maestro-session:${sessionId} -->`) : false;
}
