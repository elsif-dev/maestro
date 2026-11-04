import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { dispatch as launch, resolveQueueGitPaths, runsDir, type Ctx, type DispatchOpts } from "../dispatch/launch.ts";
import { wait as waitRun, type WaitResult } from "../dispatch/wait.ts";
import { procStart } from "../runner/procs.ts";
import { MuxUnavailable } from "../mux/mux.ts";
import { resetActive } from "./queue.ts";
import { queueDriverConclude } from "./ops.ts";
import { LAUNCH_LEASE_MS } from "./session.ts";
import type { QueueLock } from "../store/store.ts";
import { createQueueEventRenderer, redactQueueText, renderQueueTranscript } from "./render.ts";
import { staleBuildCheck } from "../build-stamp.ts";
import { readQueueProcedure } from "./procedure.ts";

type Alive = boolean | "unknown";
const TRANSCRIPT_POLL_SECONDS = 1;
export const DRIVER_STALE_HEARTBEAT_MS = 10 * 60_000;
const STALLED_NEXT_STEP = "fix the cause, then run merge_queue_resume (maestro queue resume)";
export type DriverDeps = {
  spawnDriver: (o: { argv: string[]; cwd: string; logPath: string; env: Record<string, string> }) => Promise<{ pid: number; start: string }>;
  processAlive: (pid: number, start: string) => Promise<Alive>;
  dispatch: (ctx: Ctx, o: DispatchOpts) => Promise<{ run_id: string }>;
  wait: (ctx: Ctx, ids: string[], forSeconds: number) => Promise<Pick<WaitResult, "reports" | "pending">>;
  out: (line: string) => void;
  sleep: (ms: number) => Promise<void>;
  staleCheck: () => string | undefined;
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
    out: line => { process.stdout.write(line + "\n"); },
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
    staleCheck: staleBuildCheck({}),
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

export async function ensureQueueDriver(ctx: Ctx, injected?: Partial<DriverDeps>, options: { foreground?: boolean; restartStalled?: boolean } = {}) {
  const deps = { ...defaults(ctx), ...injected };
  const role = ctx.cfg.roles["merge-queue"];
  if (!role || !role.grants.queue) return { status: "configuration_error" as const, diagnostic: "merge-queue role is missing or lacks the queue grant" };
  const prior = ctx.store.mergeQueue.lock();
  if (prior?.state === "legacy" && prior.stalled_reason && !options.restartStalled) {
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
      heartbeatAge > DRIVER_STALE_HEARTBEAT_MS && processAlive === true
        ? `heartbeat ${heartbeatAge}ms old for pid ${prior.driver_pid}; check the queue tab/log` : undefined);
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
    const recovered = resetActive(ctx.store, ctx.now()).length;
    ctx.store.mergeQueue.clearLock();
    ctx.store.mergeQueue.setLock({ driver_id, generation, state: "launching", heartbeat_at: ctx.now(), launch_at: ctx.now(),
      pane_ref: lock?.pane_ref, driver_pid: lock?.driver_pid, driver_start: lock?.driver_start });
    return { driver_id, generation, recovered, recoveryReason: recovered > 0 ? recoveryReason : undefined };
  });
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

export async function queueDriverHealth(ctx: Ctx, injected?: Partial<DriverDeps>): Promise<{
  state: "idle" | "launching" | "running" | "dead" | "stalled" | "hung";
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
    return { state: "hung", ...detail, reason: `heartbeat ${heartbeat_age_ms}ms old for pid ${driver_pid}; check the queue tab/log` };
  }
  return { state: lock.state === "launching" ? "launching" : "running", ...detail };
}

function stallDriver(ctx: Ctx, driverId: string, generation: number, reason: string): void {
  ctx.store.tx(() => {
    const lock = ctx.store.mergeQueue.lock();
    if (lock?.driver_id !== driverId || lock.generation !== generation) return;
    resetActive(ctx.store, ctx.now());
    const pending = ctx.store.mergeQueue.list({}).some(entry => entry.state === "queued");
    ctx.store.mergeQueue.clearLock();
    ctx.store.mergeQueue.setLock({ state: "legacy", generation: generation + 1, heartbeat_at: ctx.now(),
      pane_ref: lock.pane_ref, driver_pid: lock.driver_pid, driver_start: lock.driver_start,
      ...(pending ? { stalled_reason: reason, stalled_at: ctx.now() } : {}) });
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
  let deadlineNotice: { runId: string; pr: number } | undefined;
  let continuationNotice: { pr: number } | undefined;
  let recoveryNotice = o.recovery;
  let failures = 0;
  const emittedStates = new Map<number, string>();
  const observedIds = new Set<number>();
  const emitEntries = (entries: ReturnType<typeof ctx.store.mergeQueue.list>) => {
    for (const entry of entries.sort((a, b) => a.updated_at - b.updated_at || a.id - b.id)) {
      if (emittedStates.get(entry.id) === entry.state) continue;
      emittedStates.set(entry.id, entry.state);
      writeLine(renderQueueTranscript("", { states: [{ pr: entry.pr, branch: entry.branch, state: entry.state,
        testedTree: entry.tested_tree, sha: entry.merge_sha, reason: entry.reason }] }));
    }
  };
  for (;;) {
    const lock = ctx.store.mergeQueue.lock();
    if (lock?.driver_id !== o.driverId || !["launching", "running"].includes(lock.state ?? "")) return;
    const generation = lock.generation!;
    let paths: string[];
    try { paths = allowlist(ctx); } catch (e) { writeLine(`[QUEUE ERROR] ${String(e)}`); stallDriver(ctx, o.driverId, generation, `queue allowlist error: ${String(e).slice(0, 120)}`); return; }
    const initialEntries = ctx.store.mergeQueue.list({});
    for (const entry of initialEntries) observedIds.add(entry.id);
    const claimed = ctx.store.tx(() => {
      const current = ctx.store.mergeQueue.lock();
      if (current?.driver_id !== o.driverId || current.generation !== generation) return false;
      ctx.store.mergeQueue.setLock({ ...current, state: "running", heartbeat_at: ctx.now(), run_allowlist: paths, empty_seen_at: undefined });
      return true;
    });
    if (!claimed) return;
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
      ctx.store.mergeQueue.setLock({ ...current, state: "running", run_id, heartbeat_at: ctx.now(), run_allowlist: paths });
      return true;
    })) return;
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
    for (;;) {
      emitStates();
      tailAttempt();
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
      if (finalReport) break;
      if (!result.pending.includes(run_id)) await deps.sleep(250);
    }
    emitStates();
    tailAttempt();
    const timedOut = finalReport?.status === "timeout";
    const timedOutEntry = ctx.store.mergeQueue.list({}).find(entry => entry.state !== "queued");
    const emptySeenAt = ctx.store.mergeQueue.lock()?.empty_seen_at;
    const racedEntry = emptySeenAt === undefined ? undefined : ctx.store.mergeQueue.list({}).find(entry => entry.state === "queued" && entry.enqueued_at >= emptySeenAt);
    const staleMessage = deps.staleCheck();
    const result = await queueDriverConclude(ctx, { driverId: o.driverId, generation, runId: run_id, stopAfterRun: staleMessage !== undefined });
    if (staleMessage) {
      if (ctx.store.mergeQueue.list({}).some(entry => entry.state === "queued")) {
        writeLine(`[STALE BUILD] ${staleMessage}; relaunching driver`);
        // Normal launch path: hosted in a fresh queue pane when the mux allows it (this process still owns the old one).
        await ensureQueueDriver(ctx, injected);
      } else writeLine(`[STALE BUILD] ${staleMessage}; driver exiting`);
      return;
    }
    if (result.action === "cleared") { writeLine("[QUEUE EMPTY]  driver exiting"); return; }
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
