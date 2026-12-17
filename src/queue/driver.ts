import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { dispatch as launch, QUEUE_CHILD_TAG, resolveQueueGitPaths, runsDir, type Ctx, type DispatchOpts } from "../dispatch/launch.ts";
import { stop as stopRuns } from "../dispatch/stop.ts";
import { wait as waitRun, type WaitResult } from "../dispatch/wait.ts";
import { runInFlight } from "../dispatch/live.ts";
import { prMerge } from "../pr/merge.ts";
import { prClient } from "../pr/github-pr.ts";
import { resolveRepo } from "../pr/repo.ts";
import { reviewerVerdict } from "../pr/gates.ts";
import { procStart } from "../runner/procs.ts";
import { MuxUnavailable } from "../mux/mux.ts";
import { batchSetupNeeded } from "./batch-qa.ts";
import { combinedDiffPaths, stackTipTree } from "./combined-diff.ts";
import { mergeBatch as mergeBatchBoundary, mergeStack as mergeStackBoundary } from "./batch-merge.ts";
import { restackSurvivors } from "./batch-restack.ts";
import { createHeadManifest } from "./head-manifest.ts";
import { createMergeBoundary } from "./merge-boundary.ts";
import { closeSettledBatches, resetActive, transition } from "./queue.ts";
import { queueDriverConclude } from "./ops.ts";
import { resolve as resolveBatch, type ResolvePorts, type ResolveResult } from "./resolve.ts";
import { addStackToRunAllowlist, canonicalPath } from "./stack.ts";
import { dispatchRetest } from "./retest-dispatch.ts";
import { gitMergedDiff, type MergedDiffPort } from "./merged-diff.ts";
import { removeMemberAndRetest, reviewerRejection, type RemovalDeps, type RemovalOutcome, type RemovalResult } from "./member-removal.ts";
import { createStackGitBoundary, stackCommitAt, StackNotReadyError } from "./stack-git.ts";
import { realRedReason } from "./verdict.ts";
import { LAUNCH_LEASE_MS } from "./session.ts";
import { continueBatch } from "./continuation.ts";
import { productionPull, type PullView } from "./pull-view.ts";
import { git as worktreeGit } from "../worktree/worktree.ts";
import type { MergeQueueBatch, QueueLock, QueueEntry } from "../store/store.ts";
import type { BatchMergeDeps, HeadManifest, MergeBoundary, StackBoundary } from "./boundaries.ts";
import { createQueueEventRenderer, redactQueueText, renderQueueTranscript } from "./render.ts";
import { staleBuildCheck } from "../build-stamp.ts";
import { readQueueProcedure } from "./procedure.ts";

type Alive = boolean | "unknown";
type StopSeam = (ids: readonly string[], reason?: string) => Promise<{ stopped: string[]; unknown: string[]; already_ended: string[]; alive?: string[] }>;
const TRANSCRIPT_POLL_SECONDS = 1;
const BATCH_CHILD_POLL_SECONDS = 10;
// A live QA row is re-resolved on this short, injected sleep so the same `dispatched` memo row is
// waited on in this process, rather than concluding a generation and starting another driver.
const BISECT_POLL_MS = 250;
/** Between polls of a run blocked on an ask: its open question makes every wait return at once. */
const ASKED_POLL_MS = 5000;
export const DRIVER_STALE_HEARTBEAT_MS = 10 * 60_000;
/** Pause between in-process retries of a checkout left pending by a removal. */
export const REMOVAL_RETRY_MS = 2000;
const REMOVAL_ATTEMPTS = 3;
const REMOVAL_STALL_ERROR_CAP = 300;
const STALLED_NEXT_STEP = "fix the cause, then run merge_queue_resume (maestro queue resume)";
// The same 120 as the role dispatch's `timeoutMin: 120`, reused as the fresh bisect budget.
const FRESH_BISECT_BUDGET_MS = 120 * 60 * 1000;
const QA_RESULT_BRIEF = "Call qa_result exactly once with the totals and the failing test names.";
export type DriverDeps = {
  spawnDriver: (o: { argv: string[]; cwd: string; logPath: string; env: Record<string, string> }) => Promise<{ pid: number; start: string }>;
  processAlive: (pid: number, start: string) => Promise<Alive>;
  dispatch: (ctx: Ctx, o: DispatchOpts) => Promise<{ run_id: string }>;
  wait: (ctx: Ctx, ids: string[], forSeconds: number) => Promise<Pick<WaitResult, "reports" | "pending"> & { questions?: WaitResult["questions"] }>;
  stop: StopSeam;
  resolve: (batch: MergeQueueBatch, ids: readonly number[], base: string, ports: ResolvePorts) => Promise<ResolveResult>;
  // Present only for test seams that prove takeover never reaches for the operator abort helper.
  queueStop?: (...args: unknown[]) => Promise<unknown>;
  out: (line: string) => void;
  sleep: (ms: number) => Promise<void>;
  staleCheck: () => string | undefined;
  pull: (pr: number) => Promise<PullView | "unavailable">;
  // Test seam only. Absent in production: the canonical stack directory for a batch `listOpen`
  // no longer contains is removed with `git worktree remove` directly (see `cleanupClosedStacks`).
  removeClosedStack?: (batchId: number, path: string) => void;
};

export async function driverProcessAlive(pid: number, start: string): Promise<Alive> {
  if (process.platform !== "linux") return "unknown";
  const actual = procStart(pid);
  return actual === null ? false : actual === start;
}

function defaults(ctx: Ctx): DriverDeps {
  return {
    async spawnDriver(o) {
      mkdirSync(join(runsDir(ctx.cfg), "merge-queue"), { recursive: true });
      const fd = openSync(o.logPath, "a", 0o600);
      try {
        const child = spawn(o.argv[0]!, o.argv.slice(1), { cwd: o.cwd, env: o.env, detached: true, stdio: ["ignore", "ignore", fd] });
        await new Promise<void>((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
        child.unref();
        return { pid: child.pid!, start: procStart(child.pid!) ?? "" };
      } finally { closeSync(fd); }
    },
    processAlive: driverProcessAlive,
    dispatch: async (c, o) => launch(c, o) as Promise<{ run_id: string }>,
    wait: (c, ids, seconds) => waitRun(c, ids, seconds, { tasks: false }),
    stop: (ids, reason) => stopRuns(ctx, [...ids], reason),
    resolve: (batch, ids, base, ports) => resolveBatch(batch, ids, base, ports),
    out: line => { process.stdout.write(line + "\n"); },
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
    staleCheck: staleBuildCheck({}),
    pull: productionPull(ctx),
  };
}

function driverEnv(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !/^MAESTRO_(?:.*_)?(?:TOKEN|SECRET|CREDENTIAL|AUTH|KEY)(?:_|$)/.test(key)));
}

function manualCommand(ctx: Ctx): string {
  return `cd '${ctx.cfg.mainCheckout.replaceAll("'", "'\\''")}' && maestro queue resume --foreground`;
}

/**
 * The argv prefix the driver (and every worker it dispatches) runs from. A CLI
 * started from a feature worktree under `.maestro/worktrees/` would die with
 * that worktree, so its entry maps to the same path in the main checkout;
 * `undefined` when the main checkout has no such entry (#133).
 */
export function driverSelf(ctx: Ctx): string[] | undefined {
  const [node, entry, ...rest] = ctx.self;
  if (node === undefined || entry === undefined) return ctx.self;
  const real = (path: string) => { try { return realpathSync(path); } catch { return path; } };
  const lexicalRoot = join(ctx.cfg.mainCheckout, ".maestro", "worktrees");
  const roots = [lexicalRoot, real(lexicalRoot)];
  const inside = (path: string) => roots.some(root => path.startsWith(root + sep));
  // The lexical path is what gets spawned; the real path is what node loaded. Either in a worktree is removable.
  const match = [entry, real(entry)].flatMap(path => roots.filter(root => path.startsWith(root + sep)).map(root => path.slice(root.length + 1)))[0];
  if (match === undefined) return ctx.self;
  const inWorktree = match.split(sep).slice(1);
  if (!inWorktree.length) return undefined;
  const stable = join(ctx.cfg.mainCheckout, ...inWorktree);
  return existsSync(stable) && !inside(real(stable)) ? [node, real(stable), ...rest] : undefined;
}

function observed(lock: QueueLock, status: "pending" | "running", diagnostic?: string) {
  return { status, driver_id: lock.driver_id, generation: lock.generation, run_id: lock.run_id,
    pane_ref: lock.pane_ref, recovered: 0, ...(diagnostic ? { diagnostic } : {}) };
}

function hasAbortedBatch(ctx: Ctx): boolean {
  return ctx.store.mergeQueue.batches.listOpen().some(batch => batch.aborted_at !== undefined);
}

function survivorIds(batch: MergeQueueBatch): number[] {
  return batch.members.filter(member => !member.removed_at).map(member => member.entry_id);
}

const settledStates = ["merged", "bounced", "failed", "dequeued"];

/** True while an open, unaborted batch still has a survivor with work left to do. */
export function hasLiveBisectSurvivor(ctx: Ctx): boolean {
  return ctx.store.mergeQueue.batches.listOpen().some(batch => batch.aborted_at === undefined
    && survivorIds(batch).some(id => {
      const state = ctx.store.mergeQueue.get(id)?.state ?? "";
      return !settledStates.includes(state) && state !== "awaiting_human_merge";
    }));
}

/**
 * Same as `hasLiveBisectSurvivor`, narrowed to multi-member batches. A depth-1 stall must not
 * keep the lock `running`: `resetActive` already requeues its one entry and the lock goes
 * `legacy`, same as any other stall with no live bisect.
 */
function hasLiveMultiMemberSurvivor(ctx: Ctx): boolean {
  return ctx.store.mergeQueue.batches.listOpen().some(batch => batch.aborted_at === undefined
    && ctx.store.mergeQueue.batches.claimedMemberCount(batch.id) >= 2
    && survivorIds(batch).some(id => !settledStates.includes(ctx.store.mergeQueue.get(id)?.state ?? "")));
}

/**
 * End a spent generation the same way a queued-work continuation does: keep the lock live, clear
 * the finished run and bump the generation so the next pass gets a fresh 120-minute bisect budget.
 * Never writes `legacy` or `stalled_reason` — a live bisect outlives its role's budget.
 */
export function continueGeneration(ctx: Ctx, driverId: string, generation: number): void {
  ctx.store.tx(() => {
    const lock = ctx.store.mergeQueue.lock();
    if (lock?.driver_id !== driverId || lock.generation !== generation || lock.state !== "running") return;
    ctx.store.mergeQueue.setLock({ ...lock, generation: lock.generation! + 1, run_id: undefined,
      run_allowlist: undefined, heartbeat_at: ctx.now(), empty_seen_at: undefined });
  });
}

function completeExpectedTrees(batch: MergeQueueBatch): boolean {
  const survivors = batch.members.filter(member => !member.removed_at);
  return survivors.length > 0 && survivors.every(member => Boolean(member.expected_tree?.trim()));
}

function currentBaseMemo(ctx: Ctx, batch: MergeQueueBatch, key: string): boolean {
  const batches = ctx.store.mergeQueue.batches;
  return (["classify", "confirm"] as const).some(phase => batches.qaFor(batch.id, key, batch.base_tree, phase).length > 0);
}

/**
 * After a split, only a half may be memoized while both halves are still unremoved. There is no
 * store accessor for "all memos of this batch", so probe the proper non-empty subsets of the
 * survivors. Historical memos are excluded by the current-base check in `currentBaseMemo`.
 */
function currentBaseSubsetMemo(ctx: Ctx, batch: MergeQueueBatch, ids: readonly number[]): boolean {
  if (ids.length < 2 || ids.length > 10) return false;
  for (let mask = 1; mask < 2 ** ids.length - 1; mask++) {
    const key = ids.filter((_, index) => (mask & (1 << index)) !== 0).join(",");
    if (currentBaseMemo(ctx, batch, key)) return true;
  }
  return false;
}

function bisectReady(ctx: Ctx, batch: MergeQueueBatch): boolean {
  if (!completeExpectedTrees(batch)) return false;
  if (survivorIds(batch).some(id => ctx.store.mergeQueue.get(id)?.state === "awaiting_human_merge")) return false;
  // A backstop or a finished bisect can leave every survivor terminal in a still-open batch
  // (bounces do not close it). Nothing is left to bisect, so let the normal drain proceed.
  const ids = survivorIds(batch);
  if (ids.length && ids.every(id => settledStates.includes(ctx.store.mergeQueue.get(id)?.state ?? ""))) return false;
  if (batch.qa_class) return true;
  const key = ids.join(",");
  const cursor = batch.resolve_cursor;
  if (cursor?.startsWith("bisect:")) {
    const body = cursor.slice("bisect:".length);
    const at = body.lastIndexOf("@");
    if (at >= 0 && body.slice(0, at) === key && body.slice(at + 1) === batch.base_tree) return true;
  }
  return currentBaseMemo(ctx, batch, key) || currentBaseSubsetMemo(ctx, batch, ids);
}

function mergingMember(ctx: Ctx, batch: MergeQueueBatch): boolean {
  return survivorIds(batch).some(id => ctx.store.mergeQueue.get(id)?.state === "merging");
}

type RedEvidence = { failures: number; failure_names: string[] };

function parseRedEvidence(json: string): RedEvidence | undefined {
  try {
    const value = JSON.parse(json) as { class?: unknown; failures?: unknown; failure_names?: unknown };
    if (value.class !== "real_red" || typeof value.failures !== "number") return undefined;
    const names = Array.isArray(value.failure_names)
      ? value.failure_names.filter((name): name is string => typeof name === "string")
      : undefined;
    if (!names) return undefined;
    return { failures: value.failures, failure_names: names };
  } catch { return undefined; }
}

function f4Evidence(ctx: Ctx, qaRunId?: string | null): RedEvidence | undefined {
  const runId = qaRunId?.trim();
  if (!runId) return undefined;
  const row = ctx.store.readRunQaResult(runId);
  return row ? parseRedEvidence(row.qa_result) : undefined;
}

function memoEvidence(ctx: Ctx, batch: MergeQueueBatch, entryId: number): RedEvidence | undefined {
  const row = ctx.store.mergeQueue.batches.qaFor(batch.id, String(entryId), batch.base_tree, "classify")
    .find(item => item.class === "real_red" && item.failureNames?.length && item.failureCount === item.failureNames.length);
  return row?.failureNames && row.failureCount !== undefined
    ? { failures: row.failureCount, failure_names: [...row.failureNames] } : undefined;
}

function oneEntryBackstop(ctx: Ctx, batch: MergeQueueBatch): boolean {
  const store = ctx.store;
  if (store.mergeQueue.batches.claimedMemberCount(batch.id) !== 1 || batch.qa_class !== "real_red") return false;
  const member = batch.members.find(entry => !entry.removed_at);
  if (!member) return false;
  const entry = store.mergeQueue.get(member.entry_id);
  if (!entry || entry.state === "bounced" || ["merged", "failed", "dequeued", "merging"].includes(entry.state)) return false;
  const names = memoEvidence(ctx, batch, entry.id) ?? f4Evidence(ctx, batch.qa_run_id);
  if (names && names.failure_names.length > 0) {
    transition(store, ctx.now(), entry.pr, "bounced", { reason: realRedReason(names) });
  } else {
    const runId = batch.qa_run_id?.trim();
    transition(store, ctx.now(), entry.pr, "failed", { reason: runId ? `qa report missing for run ${runId}` : "qa report missing" });
  }
  return true;
}

/**
 * `resumeAborted` is an operator resume (`queue resume`, `merge_queue_resume`, session kickoff): it
 * clears `aborted_at` so an aborted live batch resumes from its own state. Implicit ensures (enqueue,
 * wait) leave an operator stop in place.
 */
export async function ensureQueueDriver(ctx: Ctx, injected?: Partial<DriverDeps>, options: { foreground?: boolean; restartStalled?: boolean; resumeAborted?: boolean } = {}) {
  const deps = { ...defaults(ctx), ...injected };
  const role = ctx.cfg.roles["merge-queue"];
  if (!role || !role.grants.queue) return { status: "configuration_error" as const, diagnostic: "merge-queue role is missing or lacks the queue grant" };
  // An aborted batch with no work left has nothing to protect; it must not hold the stop forever.
  closeSettledBatches(ctx.store, ctx.now(), batch => batch.aborted_at !== undefined);
  cleanupClosedStacks(ctx, deps, deps.out);
  if (hasAbortedBatch(ctx)) {
    if (!options.resumeAborted) return { status: "aborted" as const, reason: "merge queue was stopped" };
    ctx.store.mergeQueue.batches.clearAborted(ctx.now());
  }
  const prior = ctx.store.mergeQueue.lock();
  if (prior?.stalled_reason && !options.restartStalled) {
    return { status: "stalled" as const, reason: prior.stalled_reason, stalled_at: prior.stalled_at, next_step: STALLED_NEXT_STEP };
  }
  let recoveryReason: "process gone" | "pane gone" | "concluded run with stale heartbeat" | "launch lease expired" | "stale heartbeat" | undefined;
  if (prior?.driver_id && prior.state !== "legacy") {
    const processAlive = prior.driver_pid && prior.driver_start ? await deps.processAlive(prior.driver_pid, prior.driver_start)
      : injected?.processAlive ? await deps.processAlive(0, "") : "unknown";
    let alive = processAlive;
    let paneGone = false;
    if (prior.pane_ref !== undefined) {
      try { if (!await ctx.mux.alive(prior.pane_ref)) { alive = false; paneGone = true; } }
      catch (e) { if (!(e instanceof MuxUnavailable) && alive !== false) alive = "unknown"; }
    }
    const run = prior.run_id ? ctx.store.getRun(prior.run_id) : undefined;
    const staleConclusion = Boolean(run && !["pending", "running"].includes(run.status) && ctx.now() - prior.heartbeat_at >= 30_000);
    if (staleConclusion) alive = false;
    const heartbeatAge = Math.max(0, ctx.now() - prior.heartbeat_at);
    const staleUnknown = prior.state === "running" && alive === "unknown" && heartbeatAge > DRIVER_STALE_HEARTBEAT_MS;
    if (staleUnknown) alive = false;
    if (prior.state === "launching" && ctx.now() - (prior.launch_at ?? prior.heartbeat_at) >= LAUNCH_LEASE_MS && alive === false) recoveryReason = "launch lease expired";
    else if (staleConclusion) recoveryReason = "concluded run with stale heartbeat";
    else if (paneGone) recoveryReason = "pane gone";
    else if (processAlive === false) recoveryReason = "process gone";
    else if (staleUnknown) recoveryReason = "stale heartbeat";
    if (prior.state === "launching" && (ctx.now() - (prior.launch_at ?? prior.heartbeat_at) < LAUNCH_LEASE_MS || alive !== false)) {
      return observed(prior, "pending", "driver launch identity is not yet disproved");
    }
    if (prior.state === "running" && alive !== false) return observed(prior, "running",
      heartbeatAge > DRIVER_STALE_HEARTBEAT_MS && processAlive === true ? busyReason(ctx, prior, heartbeatAge) : undefined);
  }
  if (ctx.mux.name === "none" && !options.foreground && !injected?.spawnDriver) {
    return { status: "manual" as const, command: manualCommand(ctx) };
  }
  const self = driverSelf(ctx);
  if (!self) {
    return { status: "manual" as const, command: manualCommand(ctx),
      diagnostic: `${ctx.self[1]} runs from a removable worktree and the main checkout has no matching entry; start the queue from the main checkout` };
  }
  if (options.foreground && self !== ctx.self) {
    // A foreground driver runs in this process, whose modules (hook bins, runtime plugins) live in the worktree.
    return { status: "manual" as const, command: manualCommand(ctx),
      diagnostic: `${ctx.self[1]} runs from a removable worktree; run the foreground driver from the main checkout` };
  }
  const claimed = ctx.store.tx(() => {
    const lock = ctx.store.mergeQueue.lock();
    if (lock?.driver_id !== prior?.driver_id || lock?.generation !== prior?.generation || lock?.state !== prior?.state) return undefined;
    const generation = (lock?.generation ?? 0) + 1;
    const driver_id = randomUUID();
    // No driver is live here, so no merge path is about to close these itself.
    closeSettledBatches(ctx.store, ctx.now());
    const recovered = resetActive(ctx.store, ctx.now()).length;
    ctx.store.mergeQueue.clearLock();
    ctx.store.mergeQueue.setLock({ driver_id, generation, state: "launching", heartbeat_at: ctx.now(), launch_at: ctx.now(),
      pane_ref: lock?.pane_ref, driver_pid: lock?.driver_pid, driver_start: lock?.driver_start });
    return { driver_id, generation, recovered, recoveryReason: recovered > 0 ? recoveryReason : undefined };
  });
  // Outside the tx: filesystem/git I/O does not belong inside a store transaction.
  if (claimed) cleanupClosedStacks(ctx, deps, deps.out);
  if (!claimed) return observed(ctx.store.mergeQueue.lock()!, "pending", "another caller claimed the driver");
  const log_path = join(runsDir(ctx.cfg), "merge-queue", `${claimed.driver_id}.log`);
  if (options.foreground) {
    mkdirSync(join(runsDir(ctx.cfg), "merge-queue"), { recursive: true });
    writeFileSync(log_path, "", { flag: "a", mode: 0o600 });
    return { status: "started" as const, ...claimed, log_path };
  }
  let workspace: { session: string | null; workspace: string } | undefined;
  try { workspace = await ctx.mux.findWorkspaceForCwd?.(ctx.cfg.mainCheckout); } catch { /* display is optional */ }
  let reason = workspace && ctx.mux.name === "herdr" ? undefined : "no matching workspace or tab primitives";
  const env = driverEnv(ctx.env);
  if (claimed.recovered > 0 && claimed.recoveryReason) {
    env.MAESTRO_QUEUE_RECOVERY = JSON.stringify({ count: claimed.recovered, reason: claimed.recoveryReason });
  }
  try {
    if (!reason && !injected?.spawnDriver) {
      try {
        const pane = await ctx.mux.host({ runId: claimed.driver_id, n: claimed.generation, argv: [...self, "_queue-drive", "--id", claimed.driver_id],
          cwd: ctx.cfg.mainCheckout, env, label: "merge-queue", screen: "merge-queue", workspace,
          priorGone: async () => {
            if (!prior?.driver_pid || !prior.driver_start) return "unknown";
            const alive = await deps.processAlive(prior.driver_pid, prior.driver_start);
            return alive === "unknown" ? "unknown" : !alive;
          } });
        ctx.store.tx(() => {
          const lock = ctx.store.mergeQueue.lock();
          if (lock?.driver_id === claimed.driver_id && lock.generation === claimed.generation ||
            lock?.state === "legacy" && !lock.driver_id && lock.generation === claimed.generation + 1) {
            ctx.store.mergeQueue.setLock({ ...lock, pane_ref: pane });
          }
        });
        return { status: "started" as const, ...claimed, workspace: workspace!.workspace, tab: "merge-queue", pane_ref: pane };
      } catch (e) { reason = `queue tab unavailable: ${String(e)}`; }
    }
    const launched = await deps.spawnDriver({ argv: [...self, "_queue-drive", "--id", claimed.driver_id], cwd: ctx.cfg.mainCheckout, env, logPath: log_path });
    ctx.store.tx(() => {
      const lock = ctx.store.mergeQueue.lock();
      if (lock?.driver_id === claimed.driver_id && lock.generation === claimed.generation && lock.state === "launching") {
        // A headless driver owns no pane; a retained prior pane_ref would let that pane's closure condemn this driver.
        ctx.store.mergeQueue.setLock({ ...lock, state: "running", driver_pid: launched.pid, driver_start: launched.start, pane_ref: undefined });
      }
    });
    return reason && ctx.mux.name !== "none" ? { status: "headless" as const, ...claimed, log_path, reason }
      : { status: "started" as const, ...claimed, ...(workspace ? { workspace: workspace.workspace, tab: "merge-queue" } : {}), log_path };
  } catch (error) {
    ctx.store.tx(() => {
      const lock = ctx.store.mergeQueue.lock();
      if (lock?.driver_id !== claimed.driver_id || lock.generation !== claimed.generation) return;
      ctx.store.mergeQueue.clearLock();
      ctx.store.mergeQueue.setLock({ state: "legacy", generation: lock.generation + 1, heartbeat_at: ctx.now(),
        pane_ref: lock.pane_ref, driver_pid: lock.driver_pid, driver_start: lock.driver_start });
    });
    return { status: "manual" as const, command: manualCommand(ctx), diagnostic: String(error) };
  }
}

export const BUSY_NEXT_STEP = "keep waiting; the driver process is alive, so do not run merge_queue_resume (check the queue tab/log if it never moves)";

/**
 * A stale heartbeat on a proven-live driver process means the driver is busy, usually blocked on
 * its own long QA or review run (#395). Resuming would start a competing driver, so this names
 * the live queue run instead of suggesting a resume.
 */
function busyReason(ctx: Ctx, lock: QueueLock, heartbeatAge: number): string {
  const live = ctx.store.listRuns({ active: true })
    .filter(run => (run.id === lock.run_id || run.tags.queue_batch_id !== undefined) && runInFlight(ctx.store, run.id))
    .map(run => run.id);
  const waiting = live.length ? `waiting on run ${live.join(", ")}`
    : lock.waiting_on ? `${lock.waiting_on} (${Math.floor(Math.max(0, ctx.now() - (lock.waiting_since ?? ctx.now())) / 60_000)}m)`
    : "no live queue run found; check the queue tab/log";
  return `driver busy (${waiting}): heartbeat ${heartbeatAge}ms old for live pid ${lock.driver_pid}`;
}

export async function queueDriverHealth(ctx: Ctx, injected?: Partial<DriverDeps>): Promise<{
  state: "idle" | "launching" | "running" | "dead" | "stalled" | "busy";
  heartbeat_age_ms?: number; driver_pid?: number; reason?: string; next_step?: string;
}> {
  const lock = ctx.store.mergeQueue.lock();
  const active = ctx.store.mergeQueue.list({}).some(entry => ["queued", "integrating", "testing", "reviewing", "merging"].includes(entry.state));
  if (!active) return { state: "idle" };
  if (lock?.stalled_reason) return { state: "stalled", reason: lock.stalled_reason, next_step: STALLED_NEXT_STEP };
  if (!lock?.driver_id || lock.state === "legacy") return { state: "dead", reason: "no driver", next_step: STALLED_NEXT_STEP };
  const heartbeat_age_ms = Math.max(0, ctx.now() - lock.heartbeat_at);
  const driver_pid = lock.driver_pid;
  const alive = driver_pid && lock.driver_start
    ? await (injected?.processAlive ?? defaults(ctx).processAlive)(driver_pid, lock.driver_start)
    : "unknown";
  const detail = { heartbeat_age_ms, ...(driver_pid ? { driver_pid } : {}) };
  // Match ensureQueueDriver: a hosted driver whose pane is gone is dead even if a process survives.
  if (lock.pane_ref !== undefined) {
    try { if (!await ctx.mux.alive(lock.pane_ref)) return { state: "dead", ...detail, reason: "pane gone", next_step: STALLED_NEXT_STEP }; }
    catch { /* pane liveness is advisory here */ }
  }
  if (alive === false || alive === "unknown" && heartbeat_age_ms > DRIVER_STALE_HEARTBEAT_MS) {
    return { state: "dead", ...detail, reason: alive === false ? "process gone" : "stale heartbeat", next_step: STALLED_NEXT_STEP };
  }
  if (alive === true && heartbeat_age_ms > DRIVER_STALE_HEARTBEAT_MS) {
    return { state: "busy", ...detail, reason: busyReason(ctx, lock, heartbeat_age_ms), next_step: BUSY_NEXT_STEP };
  }
  return { state: lock.state === "launching" ? "launching" : "running", ...detail };
}

function stallDriver(ctx: Ctx, driverId: string, generation: number, reason: string): void {
  ctx.store.tx(() => {
    const lock = ctx.store.mergeQueue.lock();
    if (lock?.driver_id !== driverId || lock.generation !== generation) return;
    // resetActive always runs: it already skips every member of an open batch whose
    // claimedMemberCount is at least 2, so a live bisect's memos, cursor and members stay
    // intact; any other active or depth-1 entry (unrelated to that bisect) must still be
    // requeued rather than left in flight under a stalled lock.
    resetActive(ctx.store, ctx.now());
    // A live bisect outlives this driver: keep the lock marked stalled (never legacy, never a
    // running lock naming a dead pid). An explicit resume starts a replacement driver that
    // re-enters resolve from that state.
    const liveBatch = hasLiveMultiMemberSurvivor(ctx);
    const pending = ctx.store.mergeQueue.list({}).some(entry => entry.state === "queued");
    ctx.store.mergeQueue.clearLock();
    ctx.store.mergeQueue.setLock({ state: liveBatch ? "running" : "legacy", generation: generation + 1,
      heartbeat_at: ctx.now(), pane_ref: lock.pane_ref, driver_pid: lock.driver_pid, driver_start: lock.driver_start,
      ...(liveBatch || pending ? { stalled_reason: reason, stalled_at: ctx.now() } : {}) });
  });
}

/**
 * A settled bisect may leave a terminal member in an open batch (bounces do not close it). The
 * generation may only be concluded once nothing is queued or in flight and no open batch still
 * has a survivor with work left to do.
 */
function queueIdle(ctx: Ctx): boolean {
  const active = ["queued", "testing", "integrating", "merging"];
  if (ctx.store.mergeQueue.list({}).some(entry => active.includes(entry.state))) return false;
  const done = ["merged", "bounced", "failed", "dequeued"];
  return ctx.store.mergeQueue.batches.listOpen().every(batch => batch.aborted_at !== undefined
    || survivorIds(batch).every(id => done.includes(ctx.store.mergeQueue.get(id)?.state ?? "")));
}

function concludeIdleGeneration(ctx: Ctx, driverId: string, generation: number): void {
  ctx.store.tx(() => {
    const lock = ctx.store.mergeQueue.lock();
    if (lock?.driver_id !== driverId || lock.generation !== generation || !queueIdle(ctx)) return;
    ctx.store.mergeQueue.clearLock();
    ctx.store.mergeQueue.setLock({ state: "legacy", generation: generation + 1, heartbeat_at: ctx.now(),
      pane_ref: lock.pane_ref, driver_pid: lock.driver_pid, driver_start: lock.driver_start });
  });
}

// Queued worktrees, plus bounced ones that still validate: a bounced entry keeps its place when
// re-enqueued, so a re-enqueue during a run must already be claimable and writable (#173).
function allowlist(ctx: Ctx): string[] {
  const open = ctx.store.mergeQueue.list({});
  const queued = open.filter(e => e.state === "queued");
  if (!queued.length) return [];
  const root = realpathSync(join(ctx.cfg.mainCheckout, ".maestro", "worktrees"));
  const paths = new Set(queued.map(e => {
    const path = realpathSync(e.worktree);
    if (!path.startsWith(root + sep)) throw new Error(`${path}: not an owned queue worktree`);
    return path;
  }));
  for (const e of open.filter(e => e.state === "bounced")) {
    try {
      const path = realpathSync(e.worktree);
      if (!paths.has(path) && path.startsWith(root + sep) && resolveQueueGitPaths(ctx.cfg.mainCheckout, [path]).worktrees.length) paths.add(path);
    } catch { /* a missing or invalid bounced worktree stays off the list until it is fixed and re-enqueued */ }
  }
  return [...paths];
}

/**
 * Widens the queued-worktree allowlist with every unremoved member's owner worktree of an open
 * multi-member batch. A path that is missing, unresolvable, or outside the owned
 * `.maestro/worktrees` root is omitted rather than failing the generation (today's allowlist
 * error is reserved for the base list). This is the role dispatch's `queueWorktrees` snapshot:
 * it never includes a batch's canonical stack. The stack worktree is created detached (`git
 * worktree add --detach`), and `resolveQueueGitPaths` — which both the dispatch tool and a retry
 * revalidate `queueWorktrees` through — rejects a detached HEAD, so a snapshot naming the stack
 * would fail dispatch outright.
 */
function widenAllowlist(ctx: Ctx, basePaths: readonly string[]): string[] {
  const paths = new Set(basePaths);
  let root: string;
  try { root = realpathSync(join(ctx.cfg.mainCheckout, ".maestro", "worktrees")); }
  catch { return [...paths]; }
  for (const batch of ctx.store.mergeQueue.batches.listOpen()) {
    if (ctx.store.mergeQueue.batches.claimedMemberCount(batch.id) < 2) continue;
    for (const member of batch.members) {
      if (member.removed_at) continue;
      const entry = ctx.store.mergeQueue.get(member.entry_id);
      if (!entry) continue;
      try {
        const real = realpathSync(entry.worktree);
        if (real.startsWith(root + sep) && resolveQueueGitPaths(ctx.cfg.mainCheckout, [real]).worktrees.length) paths.add(real);
      } catch { /* missing or invalid (e.g. detached) owner worktree; omitted, not a stall */ }
    }
  }
  return [...paths];
}

/**
 * The lock's `run_allowlist` the sandbox actually honors: `widenAllowlist`'s member paths plus
 * each open multi-member batch's canonical stack, when one is persisted and the directory still
 * exists. Unlike the dispatch snapshot, this never passes through `resolveQueueGitPaths`, so the
 * stack's detached HEAD is not a problem here — the worker reads the stack path straight off this
 * list (`src/mcp/worker.ts`).
 */
function withCanonicalStackPaths(ctx: Ctx, basePaths: readonly string[]): string[] {
  const paths = new Set(basePaths);
  for (const batch of ctx.store.mergeQueue.batches.listOpen()) {
    if (ctx.store.mergeQueue.batches.claimedMemberCount(batch.id) < 2 || !batch.stack_worktree) continue;
    try {
      if (batch.stack_worktree === canonicalPath(batch.id, ctx.cfg.mainCheckout) && existsSync(batch.stack_worktree)) {
        paths.add(realpathSync(batch.stack_worktree));
      }
    } catch { /* missing canonical stack directory; omitted */ }
  }
  return [...paths];
}

/**
 * Removes the canonical stack directory of a batch `listOpen` no longer contains. The directory
 * name encodes the batch id, so closed batches are found by scanning the owned worktrees root
 * rather than by any store listing of closed batches. A missing directory is success; a failed
 * remove is logged and retried on the next generation's call. An open batch's directory is never
 * touched. `removeClosedStack`, when injected, replaces the git removal for tests and is called
 * (and allowed to throw) in its place.
 */
function cleanupClosedStacks(ctx: Ctx, deps: DriverDeps, writeLine: (line: string) => void): void {
  const openIds = new Set(ctx.store.mergeQueue.batches.listOpen().map(batch => batch.id));
  let names: string[];
  try { names = readdirSync(join(ctx.cfg.mainCheckout, ".maestro", "worktrees")); }
  catch { return; }
  for (const name of names) {
    const match = /^merge-queue-stack-(\d+)$/.exec(name);
    if (!match) continue;
    const batchId = Number(match[1]);
    if (openIds.has(batchId)) continue;
    const path = join(ctx.cfg.mainCheckout, ".maestro", "worktrees", name);
    if (deps.removeClosedStack) { deps.removeClosedStack(batchId, path); continue; }
    let stat: ReturnType<typeof lstatSync>;
    try { stat = lstatSync(path); } catch { continue; /* missing directory is success */ }
    if (stat.isSymbolicLink()) continue;
    try {
      if (realpathSync(path) !== canonicalPath(batchId, ctx.cfg.mainCheckout)) continue;
      try {
        worktreeGit(ctx.cfg.mainCheckout, ctx.env, "worktree", "remove", path);
      } catch (error) {
        // A closed batch can leave its canonical directory behind with build artifacts but no
        // `.git` entry: git has already forgotten it as a worktree, so `worktree remove` cannot
        // remove it. Prune the stale registration and delete the plain directory instead.
        if (existsSync(join(path, ".git"))) throw error;
        worktreeGit(ctx.cfg.mainCheckout, ctx.env, "worktree", "prune");
        rmSync(path, { recursive: true, force: true });
      }
    } catch (error) { writeLine(`[STACK CLEANUP] batch ${batchId}: ${String(error)}`); }
  }
}

function qaWaitStatus(result: Pick<WaitResult, "reports" | "pending">, runId: string): "gone" | "concluded" | "live" {
  const report = result.reports.find(item => item.run_id === runId);
  if (report) return report.status === "error" ? "gone" : "concluded";
  return result.pending.includes(runId) ? "live" : "gone";
}

type StackPort = StackBoundary<QueueEntry & { sourceSha?: string }>;

/** Find the default branch from any owner worktree we have, without trusting the caller's list. */
function batchMainRef(ctx: Ctx, paths: readonly string[], batch: MergeQueueBatch): string {
  const candidates = [...paths, ...batch.members.map(member => ctx.store.mergeQueue.get(member.entry_id)?.worktree)];
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      const ref = resolveQueueGitPaths(ctx.cfg.mainCheckout, [candidate]).gitPaths[0]?.defaultBranch;
      if (ref) return ref;
    } catch { /* not a usable owner worktree; try the next one */ }
  }
  // Only consulted when resolve actually runs a git merge; a memo-only replay never reaches it.
  return "main";
}

/**
 * `proceed`  no takeover happened: fall through to the normal role run.
 * `continue` the bisect settled: go back to the top of the driver loop and claim the next work.
 * `restart`  the bisect budget expired: the generation was continued; restart under a fresh budget
 *            without dispatching a role (the F8 continuation).
 * `prepare`  the stack is not ready: dispatch the merge-queue role to prepare it and protect that
 *            run from takeover until it concludes.
 * `exit`     a real abort: leave the driver, which the abort check at the top of that loop owns.
 */
type TakeOverDecision =
  | { kind: "proceed" | "continue" | "restart" | "prepare" | "exit" | "precondition" }
  | { kind: "wait"; runIds: string[] };

/**
 * The batch's own runs that have not concluded: its qa and each unsettled member's reviewer,
 * including one blocked on an `ask`. A takeover while one is live stops the drain that owns it and
 * hands resolve a member with no verdict, which can only return `precondition` until the driver
 * stalls itself (#401). `wait` (the decision below) holds the takeover until they conclude.
 */
function liveBatchRuns(ctx: Ctx, batch: MergeQueueBatch): string[] {
  const open = batch.members.filter(member => !member.removed_at
    && !settledStates.includes(ctx.store.mergeQueue.get(member.entry_id)?.state ?? ""));
  const ids = new Set([batch.qa_run_id, ...open.map(member => member.review_run_id)]);
  return [...ids].filter((id): id is string => {
    const run = id ? ctx.store.getRun(id) : undefined;
    return run !== undefined && run.concluded_at === undefined;
  });
}

function hasLiveBisectQa(ctx: Ctx, batchId: number): boolean {
  const cursor = ctx.store.mergeQueue.batches.readOpen({ id: batchId })?.resolve_cursor;
  if (!cursor?.startsWith("bisect:")) return false;
  const body = cursor.slice("bisect:".length);
  const at = body.lastIndexOf("@");
  if (at < 0) return false;
  const key = body.slice(0, at);
  const base = body.slice(at + 1);
  return (["classify", "confirm"] as const).some(phase =>
    ctx.store.mergeQueue.batches.qaFor(batchId, key, base, phase).some(row => row.state === "dispatched" && Boolean(row.qaRunId)));
}

/**
 * Refreshes this generation's lock heartbeat. A takeover blocks in QA waits and poll sleeps
 * without calling any queue tool, and a bisect QA run routinely outlasts
 * DRIVER_STALE_HEARTBEAT_MS, so without this a live driver reads as hung (#395).
 */
function beat(ctx: Ctx, driverId: string, generation: number): void {
  ctx.store.tx(() => {
    const current = ctx.store.mergeQueue.lock();
    if (current?.driver_id !== driverId || current.generation !== generation) return;
    ctx.store.mergeQueue.setLock({ ...current, heartbeat_at: ctx.now() });
  });
}

/**
 * The check-poll hook for a takeover's batch merge. Polling a member's PR checks runs outside any
 * queue run for up to CHECK_POLL_BOUND_MS, so each poll refreshes the heartbeat and records the
 * PR it waits on; a hung checks read then reads as busy on that PR, not on no run at all (#413).
 */
export function recordCheckWait(ctx: Ctx, driverId: string, generation: number): (wait: { pr: number; since: number } | undefined) => void {
  return wait => ctx.store.tx(() => {
    const current = ctx.store.mergeQueue.lock();
    if (current?.driver_id !== driverId || current.generation !== generation) return;
    ctx.store.mergeQueue.setLock({ ...current, heartbeat_at: ctx.now(),
      waiting_on: wait ? `waiting on checks for PR #${wait.pr}` : undefined, waiting_since: wait?.since });
  });
}

/** Deps whose `wait` and `sleep` refresh the heartbeat after each poll. */
function withHeartbeat(ctx: Ctx, deps: DriverDeps, driverId: string, generation: number): DriverDeps {
  return {
    ...deps,
    wait: async (c, ids, seconds) => {
      try { return await deps.wait(c, ids, seconds); } finally { beat(ctx, driverId, generation); }
    },
    sleep: async ms => {
      try { await deps.sleep(ms); } finally { beat(ctx, driverId, generation); }
    },
  };
}

async function takeOverBisect(
  ctx: Ctx,
  rawDeps: DriverDeps,
  batch: MergeQueueBatch,
  lock: QueueLock,
  generation: number,
  paths: string[],
  writeLine: (line: string) => void,
  driverId: string,
): Promise<TakeOverDecision> {
  const deps = withHeartbeat(ctx, rawDeps, driverId, generation);
  const liveRunId = lock.run_id;
  const liveRun = liveRunId ? ctx.store.getRun(liveRunId) : undefined;
  // One fresh budget for this generation. Spending it continues the generation (never legacy,
  // never a stall): the same process re-resolves under a new budget with the live QA row intact.
  const deadlineAt = liveRun?.deadline_at ?? ctx.now() + FRESH_BISECT_BUDGET_MS;
  if (oneEntryBackstop(ctx, batch)) return { kind: "continue" };
  // A `pr_merge` is in flight inside mergeBatch: do not stop the run and do not resolve. Let the
  // normal driver flow wait for / resume that run; the next generation rechecks readiness.
  if (mergingMember(ctx, batch)) return { kind: "proceed" };
  const live = liveBatchRuns(ctx, batch);
  if (live.length) return { kind: "wait", runIds: live };
  const initialIds = survivorIds(batch);
  if (!initialIds.length) return { kind: "continue" };

  const stackPath = batch.stack_worktree ?? canonicalPath(batch.id, ctx.cfg.mainCheckout);
  const identity = { run_id: liveRunId ?? driverId, generation };
  type Prepared = { stack: StackPort; headManifest: HeadManifest; mergeDeps: BatchMergeDeps & MergeBoundary };
  let prepared: Prepared | undefined;

  // Git-heavy setup is deferred to the first port that needs it. The store, clock and the live
  // run's deadline are available without git, and tests inject `resolve` so no setup runs there.
  const prepare = (): Prepared => {
    if (prepared) return prepared;
    const mainRef = batchMainRef(ctx, paths, batch);
    const stack = createStackGitBoundary({
      repo: ctx.cfg.mainCheckout, mainRef: `origin/${mainRef}`,
      currentRun: { id: liveRunId ?? driverId, emptySandboxStubs: [] }, env: ctx.env,
    });
    // The role already registered the stack worktree. Adopt it with the history-aware
    // reprepareStack: removing it and calling prepareStack rejects a base that main has moved
    // past, and the swallowed error would let qa run against a missing/unprepared worktree.
    // A main move is merge safety's job (mergeStack restacks). A missing worktree is not created
    // here; the stack port throws and resolve hands off without dispatching qa.
    try {
      stack.reprepareStack!(batch.id, stackPath, batch.base_tree);
    } catch (error) {
      throw error instanceof StackNotReadyError ? error : new StackNotReadyError(String(error));
    }
    const headManifest = createHeadManifest({
      store: ctx.store, stack, repo: ctx.cfg.mainCheckout, clock: { now: ctx.now }, env: ctx.env,
      remoteHead: async pr => (await prClient({ repo: resolveRepo(ctx.cfg, ctx.cfg.mainCheckout, ctx.env), env: ctx.env }).get(pr)).head,
    });
    const boundary = createMergeBoundary({
      repo: ctx.cfg.mainCheckout, mainRef, env: ctx.env,
      prMerge: member => prMerge(ctx, { cwd: member.worktree }),
    });
    const mergeDeps: BatchMergeDeps & MergeBoundary = {
      ...boundary,
      store: ctx.store, clock: { now: ctx.now }, stack, diff: gitMergedDiff(ctx.cfg.mainCheckout, ctx.env),
      checkoutRoot: ctx.cfg.mainCheckout, lockIdentity: identity, headManifest,
      approvalOf: (entry: QueueEntry) => {
        const reviewId = ctx.store.mergeQueue.batches.readOpen({ id: batch.id })?.members.find(member => member.entry_id === entry.id)?.review_run_id;
        const review = reviewId ? ctx.store.getRun(reviewId) : undefined;
        const result = (review?.report as { result?: unknown } | undefined)?.result;
        return review?.role === "reviewer" && review.concluded_at !== undefined && review.cwd === entry.worktree && reviewerVerdict(result);
      },
      restackSurvivors: (batchId, tree) => restackSurvivors(ctx.store, batchId, tree, stack, identity,
        ctx.cfg.mainCheckout, { now: ctx.now }, { repo: ctx.cfg.mainCheckout, mainRef, env: ctx.env }),
      memberChecks: async entry => {
        const client = prClient({ repo: resolveRepo(ctx.cfg, ctx.cfg.mainCheckout, ctx.env), env: ctx.env });
        const pull = await client.get(entry.pr);
        return client.checks(pull.head);
      },
      checkPoll: {
        deadlineAt,
        intervalMs: ctx.cfg.pr.interval_s * 1000,
        appearMs: ctx.cfg.pr.appear_s * 1000,
        onWait: recordCheckWait(ctx, driverId, generation),
      },
    };
    prepared = { stack, headManifest, mergeDeps };
    return prepared;
  };

  // Setup depends on the subset and base actually being qa'd. Recompute it per dispatch after
  // replaying that subset on the stack; a cached full-stack value would leak dependency setup
  // into leaf qa runs (and miss setup introduced only in part of the stack).
  const setupFor = (req: { entryIds: readonly number[]; base: string }): boolean => {
    const stack = prepare().stack;
    try {
      stack.reprepareStack?.(batch.id, stackPath, req.base);
      stack.resetStack(batch.id, stackPath, req.base);
      for (const id of req.entryIds) {
        const entry = ctx.store.mergeQueue.get(id);
        if (!entry) return false;
        const sourceSha = ctx.store.mergeQueue.batches.sourceShaOf(batch.id, id);
        const applied = stack.apply(sourceSha ? { ...entry, sourceSha } : entry, stackPath);
        if (applied.class === "non_trivial") return false;
      }
      return batchSetupNeeded(combinedDiffPaths(req.base, stackTipTree(stackPath), stackPath));
    } catch { return false; /* a classifiable diff still runs qa without dependency setup */ }
  };

  const lazyStack: StackPort = {
    mainTree: () => prepare().stack.mainTree(),
    prepareStack: (...args) => prepare().stack.prepareStack(...args),
    ownerDirty: entry => prepare().stack.ownerDirty(entry),
    apply: (...args) => prepare().stack.apply(...args),
    resetStack: (...args) => prepare().stack.resetStack(...args),
    checkoutTree: (...args) => prepare().stack.checkoutTree(...args),
    reprepareStack: (...args) => prepare().stack.reprepareStack?.(...args),
    preparedBaseCommit: id => prepare().stack.preparedBaseCommit!(id),
    removeStack: (...args) => prepare().stack.removeStack(...args),
  };
  const lazyHeadManifest: HeadManifest = {
    pushAndRecord: (...args) => prepare().headManifest.pushAndRecord(...args),
    validateHead: (...args) => prepare().headManifest.validateHead(...args),
    headOf: id => prepare().headManifest.headOf(id),
  };
  const ports: ResolvePorts = {
    store: ctx.store, clock: { now: ctx.now },
    deadlineAt,
    dispatchQa: async req => {
      // Adopt/prime before dispatch; if the worktree is missing this throws and resolve hands off
      // rather than starting a qa run against an unprepared stack.
      prepare();
      const brief = `F6 ${req.phase} attempt ${req.attempt} for PRs ${req.entryIds.join(", ")} on ${req.base}.\n${QA_RESULT_BRIEF}`;
      const result = await deps.dispatch(ctx, { role: "qa", brief, cwd: stackPath, detach: true, worktree: false,
        test: true, setup: setupFor(req), leasePriority: 1, queueChildOf: liveRunId,
        tags: { queue_batch_id: String(batch.id), queue_attempt: `${req.phase}:${req.attempt}:${req.entryIds.join(",")}:${req.base}`, f6_memo: req.memoKey } });
      return { runId: result.run_id };
    },
    wait: async runId => qaWaitStatus(await deps.wait(ctx, [runId], TRANSCRIPT_POLL_SECONDS), runId),
    readRunQaResult: runId => ctx.store.readRunQaResult(runId),
    f4Evidence: runId => f4Evidence(ctx, runId),
    mergeBatch: current => mergeBatchBoundary(current, prepare().mergeDeps),
    mergeStack: (current, subset, base, testedTree) => mergeStackBoundary(current, subset, base, testedTree, prepare().mergeDeps),
    stack: lazyStack,
    headManifest: lazyHeadManifest,
    isAborted: () => ctx.store.mergeQueue.batches.readOpen({ id: batch.id })?.aborted_at !== undefined,
    originalBaseTreeOf: batchId => ctx.store.mergeQueue.batches.readOpen({ id: batchId })?.original_base_tree,
    bounce: (entryId, reason, at) => {
      const entry = ctx.store.mergeQueue.get(entryId);
      if (entry && !["merged", "bounced", "failed", "dequeued"].includes(entry.state)) {
        transition(ctx.store, at, entry.pr, "bounced", { reason });
      }
    },
    fail: (entryId, reason, at) => {
      const entry = ctx.store.mergeQueue.get(entryId);
      if (entry && !["merged", "bounced", "failed", "dequeued"].includes(entry.state)) {
        transition(ctx.store, at, entry.pr, "failed", { reason });
      }
    },
  };
  if (liveRunId && liveRun?.role === "merge-queue") {
    await deps.stop([liveRunId], "F6 bisect takeover");
  }

  // Only class, base and member outcomes count as progress. resolve writes the `bisect:` cursor
  // before the first dispatch, so it must not turn the first live-QA handoff into a "changed"
  // result that would end the process.
  const progress = (): string => {
    const open = ctx.store.mergeQueue.batches.readOpen({ id: batch.id });
    return JSON.stringify({
      qa_class: open?.qa_class ?? null,
      base_tree: open?.base_tree ?? null,
      members: open?.members.map(member => {
        const entry = ctx.store.mergeQueue.get(member.entry_id);
        return [member.entry_id, entry?.state ?? null, entry?.reason ?? null];
      }) ?? [],
    });
  };

  for (;;) {
    if (hasAbortedBatch(ctx)) return { kind: "exit" };
    if (ctx.now() >= deadlineAt) {
      // A one-entry (depth-1) batch is requeued at the deadline; a multi-member batch is skipped
      // by `resetActive` and stays exactly as it is.
      resetActive(ctx.store, ctx.now());
      continueGeneration(ctx, driverId, generation);
      return { kind: "restart" };
    }
    const fresh = ctx.store.mergeQueue.batches.readOpen({ id: batch.id });
    if (!fresh || !bisectReady(ctx, fresh)) return { kind: "proceed" };
    if (oneEntryBackstop(ctx, fresh)) return { kind: "continue" };
    if (mergingMember(ctx, fresh)) return { kind: "proceed" };
    const unremovedIds = survivorIds(fresh);
    const unfinishedIds = unremovedIds.filter(id => !settledStates.includes(ctx.store.mergeQueue.get(id)?.state ?? ""));
    if (!unfinishedIds.length) return { kind: "continue" };
    const before = progress();
    let result: ResolveResult;
    try {
      const original = fresh.original_base_tree;
      const originalClass = original
        ? ctx.store.mergeQueue.batches.qaFor(fresh.id, unremovedIds.join(","), original, "classify")[0]
        : undefined;
      // Restack retains old memos but clears the cursor and F4 result. Only an active partial
      // bisect whose original F4 run is still current may replay that earlier split.
      const replayOriginal = Boolean(original && fresh.resolve_cursor?.startsWith("bisect:")
        && unremovedIds.some(id => ctx.store.mergeQueue.get(id)?.state === "merged")
        && fresh.qa_run_id && originalClass?.qaRunId === fresh.qa_run_id);
      const replayBase = replayOriginal && original ? original : fresh.base_tree;
      const ids = replayOriginal ? unremovedIds : unfinishedIds;
      result = await deps.resolve(fresh, ids, replayBase, ports);
    } catch (error) {
      if (!(error instanceof StackNotReadyError)) throw error;
      // Priming failed (missing/unprepared stack worktree). Nothing was dispatched and no memo
      // row was written. The merge-queue role must prepare the stack; its run id is tracked by
      // the caller and is protected from takeover until it concludes.
      writeLine(`[BISECT] batch ${batch.id}: prepare stack (${error.message})`);
      return { kind: "prepare" };
    }
    writeLine(`[BISECT] batch ${batch.id}: ${result.kind}${result.kind === "done" ? "" : ` (${result.reason})`}`);
    if (result.kind === "stop") return { kind: "exit" };
    if (result.kind === "done") return { kind: "continue" };
    if (result.kind === "handoff" && result.reason === "checks_pending") {
      continueGeneration(ctx, driverId, generation);
      return { kind: "restart" };
    }
    // A reviewer removal keeps the `precondition` string but is not F6's empty handoff.
    // needs_retest and removal_entry_id are not part of the progress snapshot.
    const settled = ctx.store.mergeQueue.batches.readOpen({ id: batch.id });
    const classCleared = Boolean(fresh.qa_class) && !settled?.qa_class;
    if (removalPending(settled) || (settled?.needs_retest ?? 0) === 1 || classCleared || progress() !== before) {
      return { kind: "proceed" };
    }
    if (!hasLiveBisectQa(ctx, batch.id)) return { kind: "precondition" };
    await deps.sleep(BISECT_POLL_MS);
  }
}

function removalPending(batch: MergeQueueBatch | undefined): boolean {
  return batch?.removal_entry_id != null;
}

function pendingOutcome(ctx: Ctx, entryId: number): RemovalOutcome {
  const entry = ctx.store.mergeQueue.get(entryId);
  if (entry?.state === "dequeued") return { kind: "dequeued" };
  return { kind: "bounced", reason: entry?.reason?.trim() || "reviewer verdict is not approve" };
}

/**
 * Concluded not-approves whose reviewer run is still attached and tagged as a child of this
 * generation. A restack clears `review_run_id` when the survivor's own diff changes, so the driver
 * must remember a rejection it has already observed: the next pass would otherwise miss it and
 * let that PR into the retest stack.
 */
function generationRejections(ctx: Ctx, batch: MergeQueueBatch, generationRunId: string): { entryId: number; reason: string }[] {
  const children = new Set(ctx.store.listRuns({ tags: { [QUEUE_CHILD_TAG]: generationRunId } })
    .filter(run => run.role === "reviewer" && run.concluded_at !== undefined)
    .map(run => run.id));
  const found: { entryId: number; reason: string }[] = [];
  for (const member of batch.members) {
    if (!member.review_run_id || !children.has(member.review_run_id)) continue;
    const entry = ctx.store.mergeQueue.get(member.entry_id);
    if (!entry || settledStates.includes(entry.state)) continue;
    const reason = reviewerRejection(ctx.store, batch, entry);
    if (reason) found.push({ entryId: entry.id, reason });
  }
  return found;
}

/**
 * Runs attached to an open, unclassified batch that no role run owns between generations: the
 * retest qa (and reviewers) this driver dispatched after a removal, or children a role run left
 * behind when it ended. A role drain cannot claim that batch (its members are integrating), so
 * dispatching one only counts as a drain without progress (#397).
 */
function batchChildren(ctx: Ctx): { ids: string[]; qa: Set<string>; batches: MergeQueueBatch[] } {
  const ids: string[] = [];
  const qa = new Set<string>();
  const batches: MergeQueueBatch[] = [];
  for (const batch of ctx.store.mergeQueue.batches.listOpen()) {
    if (ctx.store.mergeQueue.batches.claimedMemberCount(batch.id) < 2 || !batch.qa_run_id || batch.qa_class) continue;
    if (batch.aborted_at !== undefined || batch.resolve_cursor || removalPending(batch) || (batch.needs_retest ?? 0) === 1) continue;
    batches.push(batch);
    ids.push(batch.qa_run_id);
    qa.add(batch.qa_run_id);
    for (const member of batch.members) {
      if (member.review_run_id && !settledStates.includes(ctx.store.mergeQueue.get(member.entry_id)?.state ?? "")) ids.push(member.review_run_id);
    }
  }
  return { ids: ids.filter(id => ctx.store.getRun(id)?.concluded_at === undefined), qa, batches };
}

/**
 * A concluded member reviewer that did not approve. The continuation only adopts rejections from
 * a predecessor role run, and a retest this driver dispatched is tagged with the driver id, so the
 * wait itself must not sit on a qa run for a stack that already has to change.
 */
function waitedRejection(ctx: Ctx, batches: readonly MergeQueueBatch[]): { batch: MergeQueueBatch; entryId: number; reason: string } | undefined {
  for (const batch of batches) {
    for (const member of batch.members) {
      const entry = ctx.store.mergeQueue.get(member.entry_id);
      if (!member.review_run_id || !entry || settledStates.includes(entry.state)) continue;
      const reason = reviewerRejection(ctx.store, batch, entry);
      if (reason) return { batch, entryId: entry.id, reason };
    }
  }
  return undefined;
}

/**
 * Waits, with a fresh heartbeat, until those runs conclude. `settled` sends the driver back to the
 * top of its loop, where the continuation adopts the qa verdict and the bisect takeover resolves
 * it, or where the early drain dispatches the retest after a rejection removed a member here.
 * `none` falls through to the role dispatch as before: nothing was live on the first poll and
 * no batch qa concluded in it (returning `settled` for a run the wait only reports gone would loop
 * without end, because nothing at the top of the loop changes the batch). `exit` leaves the driver:
 * the lock moved, or a removal's checkout is left pending for the next run.
 */
async function awaitBatchChildren(
  ctx: Ctx, deps: DriverDeps, o: { driverId: string; generation: number; paths: readonly string[]; writeLine: (line: string) => void },
): Promise<"none" | "settled" | "exit"> {
  const beating = withHeartbeat(ctx, deps, o.driverId, o.generation);
  for (let polls = 0; ; polls++) {
    const lock = ctx.store.mergeQueue.lock();
    if (lock?.driver_id !== o.driverId || lock.generation !== o.generation) return "exit";
    const { ids, qa, batches } = batchChildren(ctx);
    const rejection = waitedRejection(ctx, batches);
    if (rejection) {
      const removal = buildRemovalDeps(ctx, deps, o.paths, o.driverId, o.generation)(rejection.batch);
      const result = await removeMemberAndRetest(rejection.batch, rejection.entryId, { kind: "bounced", reason: rejection.reason }, removal);
      o.writeLine(removalLog(rejection.batch.id, "PR rejection during qa wait", result));
      if (result.kind === "refused" && result.reason === "missing_expected_tree") {
        const pr = ctx.store.mergeQueue.get(rejection.entryId)?.pr ?? 0;
        stallDriver(ctx, o.driverId, o.generation, missingExpectedTreeStall(rejection.batch.id, pr));
        return "exit";
      }
      // A pending checkout exits this generation; the next generation's early drain retries it and stalls.
      return result.kind === "pending" || result.kind === "refused" ? "exit" : "settled";
    }
    if (!ids.length) return polls ? "settled" : "none";
    const result = await beating.wait(ctx, ids, BATCH_CHILD_POLL_SECONDS);
    const live = ids.filter(id => qaWaitStatus(result, id) === "live");
    // A qa run that concluded in this very poll is a verdict for the continuation to adopt; its
    // concluded row then keeps it out of this wait. A run the wait reports gone is not settled on
    // the first poll, since the continuation may record nothing for it and the loop would repeat.
    if (!live.length) return polls || ids.some(id => qa.has(id) && qaWaitStatus(result, id) === "concluded") ? "settled" : "none";
    if (!polls) o.writeLine(`[QUEUE WAIT] batch runs still live: ${live.join(", ")}`);
    if (result.pending.length === ids.length) await beating.sleep(250);
  }
}

/**
 * Waits, with a fresh heartbeat, until a bisect-ready batch's own runs conclude, so the takeover
 * that follows sees every member's verdict (#401). Waiting is what concludes a finished run. A run
 * blocked on an `ask` makes each wait return at once, so those polls sleep before the next.
 * `settled` sends the driver back to the top of its loop; `exit` means the lock moved.
 */
async function awaitLiveBatchRuns(
  ctx: Ctx, deps: DriverDeps, batchId: number, o: { driverId: string; generation: number; writeLine: (line: string) => void },
): Promise<"settled" | "exit"> {
  const beating = withHeartbeat(ctx, deps, o.driverId, o.generation);
  for (let polls = 0; ; polls++) {
    const lock = ctx.store.mergeQueue.lock();
    if (lock?.driver_id !== o.driverId || lock.generation !== o.generation) return "exit";
    const batch = ctx.store.mergeQueue.batches.readOpen({ id: batchId });
    const ids = batch ? liveBatchRuns(ctx, batch) : [];
    if (!ids.length) return "settled";
    if (!polls) o.writeLine(`[QUEUE WAIT] batch ${batchId} runs still live before takeover: ${ids.join(", ")}`);
    const result = await beating.wait(ctx, ids, BATCH_CHILD_POLL_SECONDS);
    if (!ids.some(id => qaWaitStatus(result, id) === "live")) return "settled";
    if (result.pending.length === ids.length) await beating.sleep(result.questions?.length ? ASKED_POLL_MS : BISECT_POLL_MS);
  }
}

function retestReady(ctx: Ctx, batch: MergeQueueBatch): boolean {
  const current = ctx.store.mergeQueue.batches.readOpen({ id: batch.id });
  if (!current || current.aborted_at !== undefined || current.qa_run_id) return false;
  if ((current.needs_retest ?? 0) !== 1 || removalPending(current)) return false;
  return current.members.length > 0 && current.members.every(member => Boolean(member.expected_tree?.trim()));
}

type RemovalDrain = "none" | "retested" | "pending";

/**
 * A patch id over a tree that was never actually restacked (an F8 continuation removing a
 * predecessor's rejection before any stack is prepared) has no real git object to diff. Falling
 * back to a deterministic placeholder, rather than letting `git diff-tree` throw, keeps the bounce
 * transition (already committed by the time this runs) from being undone by an unrelated crash.
 */
function tolerantDiff(real: MergedDiffPort): MergedDiffPort {
  return {
    patchId(parentTree, resultTree) {
      try { return real.patchId(parentTree, resultTree); }
      catch { return `${parentTree}:${resultTree}`; }
    },
  };
}

/** Shared by `drainReviewerRemovals` and the F8 continuation call: the same removal machinery,
 *  run_id, and generation either stands in for. */
function buildRemovalDeps(
  ctx: Ctx, deps: DriverDeps, paths: readonly string[], runId: string, generation: number,
): (batch: MergeQueueBatch) => RemovalDeps {
  return (batch: MergeQueueBatch) => {
    const stack = createStackGitBoundary({
      repo: ctx.cfg.mainCheckout, mainRef: `origin/${batchMainRef(ctx, paths, batch)}`,
      currentRun: { id: runId, emptySandboxStubs: [] }, env: ctx.env,
    });
    const path = batch.stack_worktree ?? canonicalPath(batch.id, ctx.cfg.mainCheckout);
    // A fresh boundary's prepared map is empty. reprepareStack adopts the worktree the role
    // (or an earlier generation) already built; it does not fetch and it does not recreate it.
    try { stack.reprepareStack?.(batch.id, path, batch.base_tree); }
    catch { /* An unprepared stack fails closed inside checkout and the removal stays pending. */ }
    return {
      store: ctx.store, clock: { now: ctx.now }, stack, diff: tolerantDiff(gitMergedDiff(ctx.cfg.mainCheckout, ctx.env)),
      lockIdentity: { run_id: runId, generation }, checkoutRoot: ctx.cfg.mainCheckout,
      stop: (ids: readonly string[]) => { void deps.stop(ids).catch(() => undefined); },
    };
  };
}

/**
 * Builds the F8 continuation's deps from a generation: the shared removal machinery, and
 * lazily-evaluated `pull`/`mainTree` seams that only touch GitHub or git once `continueBatch`
 * actually reaches a step that needs them. Continuation never restacks (see
 * `applyExternalMove`'s doc comment), so no `restackSurvivors` or stack-boundary identity is
 * built here; `mainRef` is only resolved to let `mainTree` read main's tip tree.
 */
function continuationDepsFor(
  ctx: Ctx, deps: DriverDeps, paths: readonly string[], driverId: string, generation: number,
): Parameters<typeof continueBatch>[1] {
  let mainRef: string | undefined;
  try { mainRef = resolveQueueGitPaths(ctx.cfg.mainCheckout, [...paths]).gitPaths[0]?.defaultBranch; }
  catch { mainRef = undefined; }
  return {
    pull: (pr: number) => deps.pull(pr),
    mainTree: () => {
      if (!mainRef) return undefined;
      try {
        return createStackGitBoundary({
          repo: ctx.cfg.mainCheckout, mainRef: `origin/${mainRef}`,
          currentRun: { id: driverId, emptySandboxStubs: [] }, env: ctx.env,
        }).mainTree();
      } catch { return undefined; }
    },
    wait: async (runId: string) => qaWaitStatus(await deps.wait(ctx, [runId], TRANSCRIPT_POLL_SECONDS), runId),
    readRunQaResult: (runId: string) => ctx.store.readRunQaResult(runId),
    now: () => ctx.now(),
    removalDeps: (batch: MergeQueueBatch) => buildRemovalDeps(ctx, deps, paths, driverId, generation)(batch),
  };
}

type ContinuationDecision = { kind: "proceed" | "restart" | "exit" };

/**
 * Calls `continueBatch` once at the start of a generation. `resume` falls through to today's
 * drain, bisect takeover and role dispatch. `aborted` still runs the early removal drain (which
 * may finish a pending F7 checkout) and then exits, matching the existing abort check below.
 * `confirmed_mismatch` exits outright: no dispatch, no resolve, no sleep. The three remote holds
 * (`pending_comparison`, `uncertain_merge`, `orphan_ambiguous`) refresh the heartbeat and back off
 * up to 10s per attempt, re-deriving the step each time, until this generation's 120-minute budget
 * is spent — then `continueGeneration` hands the next generation a fresh budget.
 */
async function applyContinuation(
  ctx: Ctx, deps: DriverDeps, driverId: string, generation: number, paths: readonly string[], writeLine: (line: string) => void,
): Promise<ContinuationDecision> {
  const deadlineAt = ctx.now() + FRESH_BISECT_BUDGET_MS;
  const continuationDeps = continuationDepsFor(ctx, deps, paths, driverId, generation);
  for (let attempt = 0; ; attempt++) {
    const lock = ctx.store.mergeQueue.lock();
    if (lock?.driver_id !== driverId || lock.generation !== generation) return { kind: "exit" };
    const result = await continueBatch(ctx, continuationDeps);
    if (result.kind === "resume") return { kind: "proceed" };
    if (result.reason === "confirmed_mismatch") return { kind: "exit" };
    if (result.reason === "aborted") {
      await drainReviewerRemovals(ctx, deps, { driverId, generation, paths, includeRejections: false, writeLine });
      return { kind: "exit" };
    }
    const refreshed = ctx.store.tx(() => {
      const current = ctx.store.mergeQueue.lock();
      if (current?.driver_id !== driverId || current.generation !== generation) return false;
      ctx.store.mergeQueue.setLock({ ...current, heartbeat_at: ctx.now() });
      return true;
    });
    if (!refreshed) return { kind: "exit" };
    if (ctx.now() >= deadlineAt) {
      // A one-entry (depth-1) entry unrelated to this hold is requeued at the budget; a
      // multi-member batch is skipped by `resetActive` and stays exactly as it is.
      resetActive(ctx.store, ctx.now());
      continueGeneration(ctx, driverId, generation);
      return { kind: "restart" };
    }
    await deps.sleep(Math.min(1000 * 2 ** attempt, 10_000));
  }
}

function removalLog(batchId: number, label: string, result: RemovalResult): string {
  const base = `[REMOVAL] batch ${batchId}: ${label} (${result.kind})`;
  if (result.kind === "pending") return `${base}: ${result.error}`;
  if (result.kind === "refused") return `${base}: ${result.reason}`;
  return base;
}

function removalStallError(error: string): string {
  return error.replace(/\s+/g, " ").trim().slice(0, REMOVAL_STALL_ERROR_CAP);
}

/** A refusal that never records a removal. Relaunching would hit it again on the next tick. */
function missingExpectedTreeStall(batchId: number, pr: number): string {
  return `batch ${batchId}: removal of PR #${pr} cannot finish: missing_expected_tree; fix the cause or dequeue the blocking PR`;
}

/**
 * Retry a checkout left pending by transaction 1. A deterministic git failure must stall the
 * driver here; returning on the first failure relaunches the driver about once a second.
 */
async function retryPendingRemoval(
  current: MergeQueueBatch,
  pendingId: number,
  outcome: RemovalOutcome,
  removalDeps: (batch: MergeQueueBatch) => RemovalDeps,
  sleep: DriverDeps["sleep"],
  writeLine: (line: string) => void,
): Promise<RemovalResult> {
  let result: RemovalResult = { kind: "pending", error: "removal was not attempted" };
  for (let attempt = 1; attempt <= REMOVAL_ATTEMPTS; attempt++) {
    // A fresh boundary each attempt re-adopts a stack that appeared after the previous try.
    // The next driver launch would do the same; an in-process retry must not be weaker.
    result = await removeMemberAndRetest(current, pendingId, outcome, removalDeps(current));
    writeLine(removalLog(current.id, "finish pending", result));
    if (result.kind !== "pending") return result;
    if (attempt < REMOVAL_ATTEMPTS) await sleep(REMOVAL_RETRY_MS);
  }
  return result;
}

/**
 * Finish a checkout left pending by transaction 1, then bounce concluded not-approves one at a
 * time. The retest qa is dispatched only after a pass finds none left. A pending checkout is
 * retried in-process; still pending after that stalls the driver instead of the next launch.
 */
async function drainReviewerRemovals(
  ctx: Ctx,
  deps: DriverDeps,
  o: {
    driverId: string;
    generation: number;
    paths: readonly string[];
    generationRunId?: string;
    includeRejections: boolean;
    writeLine: (line: string) => void;
  },
): Promise<RemovalDrain> {
  let stoppedRole = false;
  const stopRole = async (): Promise<void> => {
    if (stoppedRole || !o.generationRunId) return;
    stoppedRole = true;
    await deps.stop([o.generationRunId], "reviewer rejected a batch member");
  };
  const removalDeps = buildRemovalDeps(ctx, deps, o.paths, o.generationRunId ?? o.driverId, o.generation);
  const dispatchReadyRetest = async (batch: MergeQueueBatch): Promise<boolean> => {
    const current = ctx.store.mergeQueue.batches.readOpen({ id: batch.id });
    if (!current || !retestReady(ctx, current)) return false;
    const path = current.stack_worktree ?? canonicalPath(current.id, ctx.cfg.mainCheckout);
    let setup = false;
    try { setup = batchSetupNeeded(combinedDiffPaths(current.base_tree, stackTipTree(path), path)); }
    catch { /* A classifiable diff still runs qa without dependency setup. */ }
    await dispatchRetest(current, {
      store: ctx.store, clock: { now: ctx.now }, stackCwd: path, setup,
      generationRunId: o.generationRunId ?? o.driverId,
      qaBrief: `Retest the batch stack after a member was removed.\n${QA_RESULT_BRIEF}`,
      reviewerBrief: entryId => {
        const entry = ctx.store.mergeQueue.get(entryId);
        return `Review PR #${entry?.pr ?? entryId} after the batch was restacked.`;
      },
      memberStackCommit: (survivorIndex, survivorCount) => {
        try {
          const base = worktreeGit(path, ctx.env, "rev-parse", "--verify", `HEAD~${survivorCount}`);
          return stackCommitAt(path, base, survivorIndex, ctx.env);
        } catch { return undefined; }
      },
      stackFirstParent: commit => {
        try { return worktreeGit(path, ctx.env, "rev-parse", "--verify", `${commit}^1`); }
        catch { return undefined; }
      },
      dispatch: req => deps.dispatch(ctx, {
        role: req.role, brief: req.brief, cwd: req.cwd, detach: true, worktree: false,
        queueChildOf: req.queueChildOf,
        ...(req.test !== undefined ? { test: req.test } : {}),
        ...(req.setup !== undefined ? { setup: req.setup } : {}),
        ...(req.leasePriority !== undefined ? { leasePriority: req.leasePriority } : {}),
        ...(req.label !== undefined ? { label: req.label } : {}),
        ...(req.tags !== undefined ? { tags: req.tags } : {}),
      }),
    });
    const attached = ctx.store.mergeQueue.batches.readOpen({ id: current.id });
    return Boolean(attached?.qa_run_id) || attached === undefined;
  };

  let retested = false;
  // Keyed by batch and entry. Holds a rejection observed while its review run was still attached,
  // including after a sibling removal's restack has cleared that id.
  const knownRejections: { batchId: number; entryId: number; reason: string }[] = [];
  const knownKeys = new Set<string>();
  const rememberRejections = (batch: MergeQueueBatch): void => {
    if (!o.includeRejections || !o.generationRunId) return;
    for (const rejection of generationRejections(ctx, batch, o.generationRunId)) {
      const key = `${batch.id}:${rejection.entryId}`;
      if (knownKeys.has(key)) continue;
      knownKeys.add(key);
      knownRejections.push({ batchId: batch.id, entryId: rejection.entryId, reason: rejection.reason });
    }
  };
  const nextKnownRejection = (): { batch: MergeQueueBatch; entryId: number; reason: string } | undefined => {
    for (const rejection of knownRejections) {
      const batch = ctx.store.mergeQueue.batches.readOpen({ id: rejection.batchId });
      if (!batch || removalPending(batch)) continue;
      if (!batch.members.some(member => member.entry_id === rejection.entryId)) continue;
      const entry = ctx.store.mergeQueue.get(rejection.entryId);
      if (!entry || settledStates.includes(entry.state)) continue;
      return { batch, entryId: rejection.entryId, reason: rejection.reason };
    }
    return undefined;
  };
  for (let guard = 0; guard < 32; guard++) {
    const batches = ctx.store.mergeQueue.batches.listOpen().sort((a, b) => a.id - b.id);
    let acted = false;
    for (const batch of batches) {
      const current = ctx.store.mergeQueue.batches.readOpen({ id: batch.id });
      if (!current) continue;
      // Record attached not-approves before finishing a checkout. That restack can clear their
      // review runs, and the next rejection must still start once this checkout returns.
      rememberRejections(current);
      if (removalPending(current)) {
        const pendingId = current.removal_entry_id!;
        const result = await retryPendingRemoval(
          current, pendingId, pendingOutcome(ctx, pendingId), removalDeps, deps.sleep, o.writeLine,
        );
        if (o.includeRejections) await stopRole();
        if (result.kind === "pending") {
          const pr = ctx.store.mergeQueue.get(pendingId)?.pr ?? 0;
          stallDriver(ctx, o.driverId, o.generation,
            `batch ${current.id}: removal of PR #${pr} cannot finish after ${REMOVAL_ATTEMPTS} attempts: ${removalStallError(result.error)}; fix the cause or dequeue the blocking PR`);
          return "pending";
        }
        if (result.kind === "refused") {
          if (result.reason === "missing_expected_tree") {
            const pr = ctx.store.mergeQueue.get(pendingId)?.pr ?? 0;
            stallDriver(ctx, o.driverId, o.generation, missingExpectedTreeStall(current.id, pr));
          }
          return "pending";
        }
        acted = true;
        break;
      }
    }
    if (!acted) {
      const rejection = nextKnownRejection();
      if (rejection) {
        const result = await removeMemberAndRetest(rejection.batch, rejection.entryId, { kind: "bounced", reason: rejection.reason }, removalDeps(rejection.batch));
        o.writeLine(removalLog(rejection.batch.id, "PR rejection", result));
        await stopRole();
        if (result.kind === "refused") {
          if (result.reason === "missing_expected_tree") {
            const pr = ctx.store.mergeQueue.get(rejection.entryId)?.pr ?? 0;
            stallDriver(ctx, o.driverId, o.generation, missingExpectedTreeStall(rejection.batch.id, pr));
          }
          return "pending";
        }
        // Pending already committed transaction 1. The next pass finds removal_entry_id,
        // retries the checkout, and stalls. Returning here would relaunch instead.
        acted = true;
      }
    }
    if (acted) continue;
    if (hasAbortedBatch(ctx)) return retested ? "retested" : "none";
    for (const batch of batches) {
      if (!retestReady(ctx, batch)) continue;
      if (await dispatchReadyRetest(batch)) retested = true;
    }
    return retested ? "retested" : "none";
  }
  return "pending";
}

export async function runQueueDriver(driverCtx: Ctx, o: { driverId: string; recovery?: { count: number; reason: string } }, injected?: Partial<DriverDeps>): Promise<void> {
  const ctx: Ctx = { ...driverCtx, self: driverSelf(driverCtx) ?? driverCtx.self };
  const deps = { ...defaults(ctx), ...injected };
  const transcriptPath = join(runsDir(ctx.cfg), "merge-queue", `${o.driverId}.log`);
  mkdirSync(join(runsDir(ctx.cfg), "merge-queue"), { recursive: true });
  const writeLine = (line: string) => {
    appendFileSync(transcriptPath, `${line}\n`, { mode: 0o600 });
    deps.out(line);
  };
  ctx.store.tx(() => {
    const lock = ctx.store.mergeQueue.lock();
    if (lock?.driver_id === o.driverId) ctx.store.mergeQueue.setLock({ ...lock, driver_pid: process.pid, driver_start: procStart(process.pid) ?? undefined, heartbeat_at: ctx.now() });
  });
  let continuation = false;
  let continuationOf: string | undefined;
  // Runs dispatched to prepare an unprimed stack own the next takeover of that batch. They are
  // protected until their own wait concludes, so a bisect-ready cursor cannot stop the very role
  // that was asked to build the stack.
  const protectedRuns = new Set<string>();
  let prepareNextDispatch = false;
  const takeoverAllowed = (current: QueueLock | undefined): boolean =>
    current?.run_id === undefined || !protectedRuns.has(current.run_id);
  let deadlineNotice: { runId: string; pr: number } | undefined;
  let continuationNotice: { pr: number } | undefined;
  let recoveryNotice = o.recovery;
  let failures = 0;
  let preconditionGenerations = 0;
  const emittedStates = new Map<number, string>();
  const observedIds = new Set<number>();
  // A dispatch-failure retry re-enters the top of this loop without advancing the generation;
  // cleanup only needs one pass per generation, not one per retry.
  let cleanedGeneration: number | undefined;
  const emitEntries = (entries: ReturnType<typeof ctx.store.mergeQueue.list>) => {
    for (const entry of entries.sort((a, b) => a.updated_at - b.updated_at || a.id - b.id)) {
      if (emittedStates.get(entry.id) === entry.state) continue;
      emittedStates.set(entry.id, entry.state);
      writeLine(renderQueueTranscript("", { states: [{ pr: entry.pr, branch: entry.branch, state: entry.state,
        testedTree: entry.tested_tree, sha: entry.merge_sha, reason: entry.reason }] }));
    }
  };
  driverLoop: for (;;) {
    const lock = ctx.store.mergeQueue.lock();
    if (lock?.driver_id !== o.driverId || !["launching", "running"].includes(lock.state ?? "")) return;
    const generation = lock.generation!;
    let paths: string[];
    try { paths = widenAllowlist(ctx, allowlist(ctx)); } catch (e) { writeLine(`[QUEUE ERROR] ${String(e)}`); stallDriver(ctx, o.driverId, generation, `queue allowlist error: ${String(e).slice(0, 120)}`); return; }
    const initialEntries = ctx.store.mergeQueue.list({});
    for (const entry of initialEntries) observedIds.add(entry.id);
    const claimed = ctx.store.tx(() => {
      const current = ctx.store.mergeQueue.lock();
      if (current?.driver_id !== o.driverId || current.generation !== generation) return false;
      ctx.store.mergeQueue.setLock({ ...current, state: "running", heartbeat_at: ctx.now(),
        run_allowlist: withCanonicalStackPaths(ctx, paths), empty_seen_at: undefined });
      return true;
    });
    if (!claimed) return;
    if (cleanedGeneration !== generation) {
      cleanupClosedStacks(ctx, deps, writeLine);
      cleanedGeneration = generation;
    }
    const continuationDecision = await applyContinuation(ctx, deps, o.driverId, generation, paths, writeLine);
    if (continuationDecision.kind === "exit") return;
    if (continuationDecision.kind === "restart") continue driverLoop;
    // Finish a checkout left pending (a live driver made queueDequeue commit only transaction
    // 1) and dispatch a retest that is already due, before bisect and before the role.
    const early = await drainReviewerRemovals(ctx, deps, {
      driverId: o.driverId, generation, paths, includeRejections: false, writeLine,
    });
    if (early === "pending") return;
    if (early === "retested") {
      continueGeneration(ctx, o.driverId, generation);
      continue driverLoop;
    }
    if (hasAbortedBatch(ctx)) return;
    const readyBatch = ctx.store.mergeQueue.batches.listOpen()
      .sort((a, b) => a.id - b.id)
      .find(batch => bisectReady(ctx, batch));
    if (readyBatch && !prepareNextDispatch && takeoverAllowed(lock)) {
      const decision = await takeOverBisect(ctx, deps, readyBatch, lock, generation, paths, writeLine, o.driverId);
      if (decision.kind === "exit") return;
      if (decision.kind === "restart") continue driverLoop;
      if (decision.kind === "wait") {
        if (await awaitLiveBatchRuns(ctx, deps, readyBatch.id, { driverId: o.driverId, generation, writeLine }) === "exit") return;
        continue driverLoop;
      }
      if (decision.kind === "precondition") {
        if (++preconditionGenerations >= 2) {
          stallDriver(ctx, o.driverId, generation, "bisect precondition persisted across generations");
          return;
        }
        continueGeneration(ctx, o.driverId, generation);
        continue driverLoop;
      }
      preconditionGenerations = 0;
      if (decision.kind === "prepare") prepareNextDispatch = true;
      // A settled backstop/bisect keeps this process alive and drains whatever is queued next.
      if (decision.kind === "continue") {
        concludeIdleGeneration(ctx, o.driverId, generation);
        continue driverLoop;
      }
    }
    if (!prepareNextDispatch) {
      const children = await awaitBatchChildren(ctx, deps, { driverId: o.driverId, generation, paths, writeLine });
      if (children === "exit") return;
      if (children === "settled") continue driverLoop;
    }
    // Dispatch allocates the run ID internally, so use a fresh driver generation directory.
    const runtimeRoot = join(runsDir(ctx.cfg), "merge-queue", "runtime");
    mkdirSync(runtimeRoot, { recursive: true });
    const runtime = join(runtimeRoot, `${o.driverId}-g${generation}`);
    mkdirSync(runtime, { mode: 0o500, recursive: true });
    let run_id: string;
    try {
      const result = await deps.dispatch(ctx, { role: "merge-queue", brief: `${ctx.cfg.roles["merge-queue"]?.prompt ?? "Drain the merge queue."}\n\n${readQueueProcedure()}`,
        cwd: runtime, detach: true, mux: "none", worktree: false, timeoutMin: 120, queueWorktrees: paths,
        tags: continuation ? { continuation: "true" } : {} });
      run_id = result.run_id;
    } catch (e) {
      failures++;
      writeLine(`[QUEUE ERROR] dispatch: ${String(e)}`);
      if (failures >= 3) {
        stallDriver(ctx, o.driverId, generation, `dispatch failed 3 times: ${String(e).slice(0, 120)}`);
        return;
      }
      await deps.sleep(Math.min(1000 * 2 ** failures, 10_000));
      continue;
    }
    if (!ctx.store.tx(() => {
      const current = ctx.store.mergeQueue.lock();
      if (current?.driver_id !== o.driverId || current.generation !== generation) return false;
      ctx.store.mergeQueue.setLock({ ...current, state: "running", run_id, heartbeat_at: ctx.now(),
        run_allowlist: withCanonicalStackPaths(ctx, paths) });
      return true;
    })) return;
    // A false return means the batch's stack path is not (or no longer) this run's to claim; the
    // next generation's own widen-and-attach pass reconciles it.
    for (const batch of ctx.store.mergeQueue.batches.listOpen()) {
      if (batch.stack_worktree && ctx.store.mergeQueue.batches.claimedMemberCount(batch.id) >= 2) {
        addStackToRunAllowlist(ctx.store, batch.id, batch.stack_worktree, { run_id, generation }, ctx.cfg.mainCheckout, { now: ctx.now });
      }
    }
    if (prepareNextDispatch) {
      protectedRuns.add(run_id);
      prepareNextDispatch = false;
    }
    if (deadlineNotice) writeLine(renderQueueTranscript("", { notices: [{ type: "deadline", ...deadlineNotice, continuationRunId: run_id }] }));
    deadlineNotice = undefined;
    writeLine(renderQueueTranscript("", { header: {
      generation, driverId: o.driverId, runId: run_id,
      model: ctx.store.attempts(run_id).at(-1)?.tier ?? "unknown",
      workspace: String(ctx.store.mergeQueue.lock()?.workspace ?? "headless"),
      session: String(ctx.store.mergeQueue.lock()?.session ?? "headless"),
      ...(continuation && continuationOf ? { continuationOf } : {}),
    } }));
    if (recoveryNotice) writeLine(renderQueueTranscript("", { notices: [{ type: "recovery", reason: recoveryNotice.reason, requeued: recoveryNotice.count }] }));
    recoveryNotice = undefined;
    if (continuationNotice) writeLine(renderQueueTranscript("", { notices: [{ type: "continuation", runId: run_id, pr: continuationNotice.pr }] }));
    continuationNotice = undefined;
    emitEntries(initialEntries.filter(entry => entry.state !== "bounced"));
    for (const entry of initialEntries) {
      if (entry.state === "bounced") emittedStates.set(entry.id, entry.state);
    }
    let activeAttempt = "";
    let byteOffset = 0;
    let partial = Buffer.alloc(0);
    let eventRenderer = createQueueEventRenderer();
    const emitStates = () => {
      for (const entry of ctx.store.mergeQueue.list({})) observedIds.add(entry.id);
      emitEntries(ctx.store.mergeQueue.list({ all: true }).filter(entry => observedIds.has(entry.id)));
    };
    const tailAttempt = () => {
      const attempt = ctx.store.attempts(run_id).at(-1);
      if (!attempt) return;
      if (attempt.log_path !== activeAttempt) {
        activeAttempt = attempt.log_path;
        byteOffset = 0;
        partial = Buffer.alloc(0);
        eventRenderer = createQueueEventRenderer();
      }
      if (!existsSync(activeAttempt)) return;
      const size = statSync(activeAttempt).size;
      if (size < byteOffset) { byteOffset = 0; partial = Buffer.alloc(0); eventRenderer = createQueueEventRenderer(); }
      const length = Math.max(0, size - byteOffset);
      if (length === 0) return;
      const freshBuffer = Buffer.alloc(length);
      const fd = openSync(activeAttempt, "r");
      let bytesRead: number;
      try { bytesRead = readSync(fd, freshBuffer, 0, length, byteOffset); } finally { closeSync(fd); }
      const fresh = freshBuffer.subarray(0, bytesRead);
      if (bytesRead === 0) return;
      byteOffset += bytesRead;
      const combined = Buffer.concat([partial, fresh]);
      const lastNewline = combined.lastIndexOf(10);
      if (lastNewline < 0) { partial = combined; return; }
      const complete = combined.subarray(0, lastNewline + 1).toString("utf8");
      partial = combined.subarray(lastNewline + 1);
      try {
        for (const line of eventRenderer.push(complete)) writeLine(line);
      } catch (error) {
        writeLine(`[QUEUE RENDER ERROR] ${redactQueueText(String(error)).slice(0, 160)}`);
      }
    };
    let finalReport: WaitResult["reports"][number] | undefined;
    let settledByBisect = false;
    let generationRestarted = false;
    let heldTakeover = false;
    for (;;) {
      emitStates();
      tailAttempt();
      // While this generation's role is still polling, drain concluded not-approves one at a
      // time and stop that role. Dispatch the retest only after none remain, and do not resolve.
      const drained = await drainReviewerRemovals(ctx, deps, {
        driverId: o.driverId, generation, paths, generationRunId: run_id, includeRejections: true, writeLine,
      });
      if (drained === "pending") return;
      // A batch can become bisect-ready while this role run is still live (its QA produced the
      // real_red class). Take over here rather than waiting for the role run to drain on its own —
      // except while the live run is the stack-preparation role itself.
      const readyNow = drained === "retested" ? undefined : ctx.store.mergeQueue.batches.listOpen()
        .sort((a, b) => a.id - b.id)
        .find(batch => bisectReady(ctx, batch));
      const currentLock = ctx.store.mergeQueue.lock() ?? lock;
      if (readyNow && takeoverAllowed(currentLock)) {
        const decision = await takeOverBisect(ctx, deps, readyNow, currentLock, generation, paths, writeLine, o.driverId);
        if (decision.kind === "exit") return;
        if (decision.kind === "restart") { generationRestarted = true; break; }
        // The drain owns the batch's live runs (one may be blocked on an ask): keep it and poll it.
        if (decision.kind === "wait") {
          if (!heldTakeover) writeLine(`[QUEUE WAIT] batch ${readyNow.id} runs still live; takeover held: ${decision.runIds.join(", ")}`);
          heldTakeover = true;
        }
        if (decision.kind === "precondition") {
          if (++preconditionGenerations >= 2) {
            stallDriver(ctx, o.driverId, generation, "bisect precondition persisted across generations");
            return;
          }
          continueGeneration(ctx, o.driverId, generation);
          generationRestarted = true;
          break;
        }
        preconditionGenerations = 0;
        if (decision.kind === "prepare") { prepareNextDispatch = true; break; }
        if (decision.kind === "continue") {
          concludeIdleGeneration(ctx, o.driverId, generation);
          settledByBisect = true;
          break;
        }
      }
      const result = await deps.wait(ctx, [run_id], TRANSCRIPT_POLL_SECONDS);
      if (!ctx.store.tx(() => {
        const current = ctx.store.mergeQueue.lock();
        if (current?.driver_id !== o.driverId || current.generation !== generation || current.run_id !== run_id) return false;
        ctx.store.mergeQueue.setLock({ ...current, heartbeat_at: ctx.now() });
        return true;
      })) return;
      emitStates();
      tailAttempt();
      finalReport = result.reports.find(r => r.run_id === run_id);
      if (finalReport) {
        protectedRuns.delete(run_id);
        break;
      }
      if (!result.pending.includes(run_id)) await deps.sleep(250);
    }
    emitStates();
    tailAttempt();
    // The generation was already continued by takeOverBisect: its run id is gone and its number
    // bumped, so concluding it here would throw a stale_queue_run (or write legacy).
    if (generationRestarted) continue driverLoop;
    // The bisect settled inside this role run. Do not conclude that stopped run as if it drained;
    // restart the outer loop so the same process claims and drains the next queue work.
    if (settledByBisect) continue driverLoop;
    const timedOut = finalReport?.status === "timeout";
    const timedOutEntry = ctx.store.mergeQueue.list({}).find(entry => entry.state !== "queued");
    const emptySeenAt = ctx.store.mergeQueue.lock()?.empty_seen_at;
    const racedEntry = emptySeenAt === undefined ? undefined : ctx.store.mergeQueue.list({}).find(entry => entry.state === "queued" && entry.enqueued_at >= emptySeenAt);
    const staleMessage = deps.staleCheck();
    const result = await queueDriverConclude(ctx, { driverId: o.driverId, generation, runId: run_id, stopAfterRun: staleMessage !== undefined });
    if (staleMessage) {
      // A live bisect also continues its generation (with no queued entry), so either queued work
      // or a lock the conclusion deliberately kept running needs a fresh host.
      if (ctx.store.mergeQueue.list({}).some(entry => entry.state === "queued") || ctx.store.mergeQueue.lock()?.state === "running") {
        writeLine(`[STALE BUILD] ${staleMessage}; relaunching driver`);
        // Normal launch path: hosted in a fresh queue pane when the mux allows it (this process still owns the old one).
        await ensureQueueDriver(ctx, injected);
      } else writeLine(`[STALE BUILD] ${staleMessage}; driver exiting`);
      return;
    }
    if (result.action === "cleared") {
      // A batch may have closed only moments ago, inside this very conclusion; do not leave its
      // stack behind for a driver that may not start again until something is next enqueued.
      cleanupClosedStacks(ctx, deps, writeLine);
      writeLine("[QUEUE EMPTY]  driver exiting");
      return;
    }
    if (timedOut && timedOutEntry) deadlineNotice = { runId: run_id, pr: timedOutEntry.pr };
    if (racedEntry) continuationNotice = { pr: racedEntry.pr };
    // Progress: an entry this generation saw open reached a new outcome, or the queue head lies
    // outside this run's allowlist, so the next generation can claim what this one could not.
    const started = new Map(initialEntries.map(entry => [entry.id, entry.state]));
    const widened = () => {
      const head = ctx.store.mergeQueue.list({}).find(entry => entry.state === "queued");
      try { return head !== undefined && !paths.includes(realpathSync(head.worktree)); } catch { return true; /* the next generation reports the allowlist error */ }
    };
    const progressed = ctx.store.mergeQueue.list({ all: true })
      .some(entry => started.has(entry.id) && entry.state !== started.get(entry.id) && !["queued", "integrating"].includes(entry.state)) || widened();
    failures = progressed ? 0 : failures + 1;
    if (failures >= 2) { writeLine("[QUEUE PENDING] repeated drain without progress"); stallDriver(ctx, o.driverId, generation + 1, "repeated drain without progress"); return; }
    continuationOf = run_id;
    continuation = true;
  }
}
