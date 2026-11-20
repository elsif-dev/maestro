import { closeSync, existsSync, openSync } from "node:fs";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { leaseDbPath } from "../config/home.ts";
import type { Report } from "../dispatch/report.ts";
import { runtimeFor } from "../runtimes/index.ts";
import type { Attempt, Run } from "../store/store.ts";
import { procStart, bootId, readMounts } from "../runner/procs.ts";
import { finishWorktree } from "../worktree/finish.ts";
import { runsDir } from "../dispatch/launch.ts";
import { testLogPath } from "../dispatch/prepare.ts";
import { leaseAttemptEnv } from "./attempt-env.ts";
import { admit, compareAndSetHolder, conditionalRelease, newProof, openLease, readPrefixRow, type Holder, type LeaseDeps } from "./db.ts";
import { sizePrefix } from "./size.ts";
import { concludeHostFailure, hostAttempt, type Ctx } from "../dispatch/launch.ts";
import { waitForAdopt } from "./wait.ts";
import { realHostProbe } from "../routing/probe.ts";

type LeaseCtx = Ctx & {
  leaseDeps?: LeaseDeps;
  spawnWaiter?: (options: { argv: string[]; cwd: string; env: Record<string, string>; detached: true; stderr: number }) => Promise<{ pid: number }>;
};

function deps(ctx: LeaseCtx): LeaseDeps {
  return ctx.leaseDeps ?? {
    env: ctx.env, homedir: () => ctx.env.HOME ?? "", now: ctx.now, procStart, bootId,
    readMounts,
    hostProbe: realHostProbe(),
  };
}

function path(ctx: LeaseCtx): string { return leaseDbPath(ctx.env, homedir); }
export function commandsFor(ctx: LeaseCtx, run: Run, attempt: Attempt): { kind: "setup" | "prepare" | "test"; command: string }[] {
  const role = ctx.cfg.roles[run.role];
  return [
    ...(run.tags.setup === "true" && ctx.cfg.workflow.setup_command ? [{ kind: "setup" as const, command: ctx.cfg.workflow.setup_command }] : []),
    ...(role?.prepare ?? []).map(command => ({ kind: "prepare" as const, command })),
    ...(run.tags.test === "true" && ctx.cfg.workflow.test_command && !existsSync(testLogPath(attempt.log_path)) ? [{ kind: "test" as const, command: ctx.cfg.workflow.test_command }] : []),
  ];
}

export function hasHostPrefix(ctx: Ctx, run: Pick<Run, "role" | "tags">): boolean {
  const role = ctx.cfg.roles[run.role];
  return (run.tags.setup === "true" && !!ctx.cfg.workflow.setup_command) || (role?.prepare?.length ?? 0) > 0 ||
    (run.tags.test === "true" && !!ctx.cfg.workflow.test_command);
}

export function checkLease(ctxArg: Ctx, run: Run, attempt: Attempt): boolean {
  const ctx = ctxArg as LeaseCtx;
  if (commandsFor(ctx, run, attempt).length === 0) return false;
  try { openLease(path(ctx), deps(ctx)); }
  catch (error) {
    // Busy is transient and gets reported against the run after it is inserted.
    if (error instanceof Error && error.message.includes("remained busy")) return true;
    throw error;
  }
  return false;
}

function concludeAdmissionFailure(ctx: LeaseCtx, run: Run, attempt: Attempt, reason: string): Promise<void> {
  const at = ctx.now();
  ctx.store.casAttempt(run.id, attempt.n, { exit_code: undefined }, { exit_code: 127, ended_at: at, stop_reason: reason });
  ctx.store.casRun(run.id, {}, { status: "error", deadline_at: undefined, lease_wait_until: null, lease_wait_started_at: null });
  return concludeHostFailure(ctx, ctx.store.getRun(run.id) ?? run);
}

function estimatedDuration(ctx: LeaseCtx, checkout: string, commands: ReturnType<typeof sizePrefix>["commands"]): number | undefined {
  const durations = commands
    .map(command => ctx.store.commandSamples.medianWall(checkout, command.kind, command.command))
    .filter((duration): duration is number => duration !== undefined);
  return durations.length > 0 ? Math.max(...durations) : undefined;
}

async function spawnWaiter(ctx: LeaseCtx, run: Run): Promise<{ pid: number }> {
  const fd = openSync(`${runsDir(ctx.cfg)}/${run.id}.lease-wait.log`, "a", 0o600);
  try {
    const env = { ...ctx.env };
    delete env.MAESTRO_RUN_TOKEN;
    delete env.MAESTRO_LEASE_ID;
    delete env.MAESTRO_LEASE_PROOF;
    if (ctx.spawnWaiter) return await ctx.spawnWaiter({ argv: [...ctx.self, "_lease-wait", run.id], cwd: run.cwd, env, detached: true, stderr: fd });
    const child = spawn(ctx.self[0]!, [...ctx.self.slice(1), "_lease-wait", run.id], { cwd: run.cwd, env, detached: true, stdio: ["ignore", "ignore", fd] });
    if (child.pid === undefined) throw new Error("lease waiter did not start");
    child.unref();
    return { pid: child.pid };
  } finally { closeSync(fd); }
}

async function transferWaiter(ctx: LeaseCtx, run: Run, rowId: number, current: Holder): Promise<boolean> {
  let child: { pid: number } | undefined;
  try {
    child = await spawnWaiter(ctx, run);
    const start = deps(ctx).procStart(child.pid);
    const bid = deps(ctx).bootId();
    if (start === null || bid === null) throw new Error("lease waiter identity unavailable");
    const result = compareAndSetHolder(path(ctx), deps(ctx), rowId, current, { pid: child.pid, start, bootId: bid });
    if (result === "miss") {
      try { process.kill(child.pid, "SIGTERM"); } catch { /* already exited */ }
      return true;
    }
    return true;
  } catch {
    if (current.pid === process.pid) conditionalRelease(path(ctx), deps(ctx), rowId, current);
    const attempt = ctx.store.attempts(run.id).at(-1);
    if (attempt) await concludeAdmissionFailure(ctx, run, attempt, "lease lost");
    ctx.store.casRun(run.id, {}, { lease_wait_until: null });
    await finishWorktree(ctx, run.id);
    return false;
  }
}

export async function ensureWaiter(ctxArg: Ctx, runId: string): Promise<void> {
  const ctx = ctxArg as LeaseCtx;
  const run = ctx.store.getRun(runId);
  const attempt = run && ctx.store.attempts(runId).at(-1);
  if (!run || run.cohort === "baseline" || run.status !== "waiting_lease" || run.concluded_at !== undefined || !attempt || attempt.launched_at !== undefined || attempt.stop_requested_at !== undefined) return;
  const size = sizePrefix(commandsFor(ctx, run, attempt), run.checkout, identity => ctx.store.commandSamples.recent(identity.checkout, identity.kind as "setup" | "prepare" | "test", identity.command));
  const d = deps(ctx), db = path(ctx);
  openLease(db, d);
  const old = readPrefixRow(db, d, run.id, attempt.n);
  if (old) {
    const start = d.procStart(old.holderPid);
    if (start !== null && start === old.holderStart && d.bootId() === old.bootId) return;
  }
  const meStart = d.procStart(process.pid), bid = d.bootId();
  if (meStart === null || bid === null) return;
  let admission: ReturnType<typeof admit>;
  try {
    admission = admit(db, d, { runId, attemptN: attempt.n, checkout: run.checkout, commands: size.commands, width: Math.max(1, Math.ceil(size.cpuRatio)),
      rssBytes: size.rssBytes, estDurationMs: estimatedDuration(ctx, run.checkout, size.commands), priority: run.lease_priority === 1 ? 1 : 0, holder: { pid: process.pid, start: meStart, bootId: bid }, proof: newProof(), waitUntil: run.lease_wait_until ?? null }, ctx.cfg.leaseCapacity);
  } catch (error) {
    if (((errorCode(error) ?? 0) & 0xff) === 19) return; // UNIQUE means another recovery admitted the prefix.
    throw error;
  }
  if (admission.ok === "rejected") return;
  const row = readPrefixRow(db, d, runId, attempt.n);
  if (!row) return;
  await transferWaiter(ctx, run, row.id, { pid: process.pid, start: meStart, bootId: bid });
}

function errorCode(error: unknown): number | undefined {
  return typeof error === "object" && error !== null && "errcode" in error ? Number((error as { errcode: unknown }).errcode) : undefined;
}

export async function leaseThenHost(ctxArg: Ctx, run: Run, attempt: Attempt, preflightBusy = false): Promise<{ queued: false; report?: Report } | { queued: true; position: number }> {
  const ctx = ctxArg as LeaseCtx;
  const commands = commandsFor(ctx, run, attempt);
  if (run.cohort === "baseline") {
    try { await hostAttempt(ctx, run, attempt); } catch (error) { await concludeHostFailure(ctx, run); throw error; }
    return { queued: false };
  }
  if (commands.length === 0) {
    try { await hostAttempt(ctx, run, attempt); } catch (error) { await concludeHostFailure(ctx, run); throw error; }
    return { queued: false };
  }
  const size = sizePrefix(commands, run.checkout, identity => ctx.store.commandSamples.recent(identity.checkout, identity.kind as "setup" | "prepare" | "test", identity.command));
  const d = deps(ctx), db = path(ctx);
  if (preflightBusy) {
    await concludeAdmissionFailure(ctx, run, attempt, "lease busy");
    return { queued: false, report: ctx.store.getRun(run.id)?.report as Report };
  }
  try { openLease(db, d); }
  catch (error) {
    if (!(error instanceof Error) || !error.message.includes("remained busy")) throw error;
    await concludeAdmissionFailure(ctx, run, attempt, "lease busy");
    return { queued: false, report: ctx.store.getRun(run.id)?.report as Report };
  }
  const meStart = d.procStart(process.pid), bid = d.bootId();
  if (meStart === null || bid === null) throw new Error("lease dispatcher identity unavailable");
  const now = ctx.now();
  // casRun skips undefined fields, so clear deadline_at with null. A recovery of a run whose dispatcher died
  // between the grant and hostAttempt (#204) re-enters here as pending with the first grant's deadline; a
  // queued re-admission's waiter only grants when deadline_at IS NULL. Keep the wait already accrued.
  ctx.store.casRun(run.id, {}, { status: "waiting_lease", deadline_at: null as unknown as undefined, lease_wait_started_at: now,
    lease_wait_ms: ctx.store.getRun(run.id)?.lease_wait_ms ?? 0, lease_wait_until: null });
  const proof = newProof();
  let admission: ReturnType<typeof admit>;
  try {
    admission = admit(db, d, { runId: run.id, attemptN: attempt.n, checkout: run.checkout, commands: size.commands, width: Math.max(1, Math.ceil(size.cpuRatio)),
      rssBytes: size.rssBytes, estDurationMs: estimatedDuration(ctx, run.checkout, size.commands), priority: run.lease_priority === 1 ? 1 : 0, holder: { pid: process.pid, start: meStart, bootId: bid }, proof,
      waitUntil: ctx.cfg.lease_max_wait_s === undefined ? null : now + ctx.cfg.lease_max_wait_s * 1000 }, ctx.cfg.leaseCapacity);
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes("remained busy")) throw error;
    await concludeAdmissionFailure(ctx, run, attempt, "lease busy");
    return { queued: false, report: ctx.store.getRun(run.id)?.report as Report };
  }
  if (admission.ok === "rejected") {
    await concludeAdmissionFailure(ctx, run, attempt, admission.reason);
    return { queued: false };
  }
  const row = readPrefixRow(db, d, run.id, attempt.n);
  if (!row) throw new Error("admitted lease row disappeared");
  if (admission.ok === "queued") {
    ctx.store.casRun(run.id, {}, { lease_wait_until: row.waitUntil });
    const ok = await transferWaiter(ctx, run, row.id, { pid: process.pid, start: meStart, bootId: bid });
    if (!ok) return { queued: false, report: ctx.store.getRun(run.id)?.report as Report };
    return { queued: true, position: admission.position };
  }
  const env = leaseAttemptEnv(attempt.env, row, ctx.self);
  ctx.store.casAttempt(run.id, attempt.n, {}, { env });
  const grantAt = ctx.now();
  ctx.store.casRun(run.id, { status: "waiting_lease" }, { status: "pending", deadline_at: grantAt + run.timeout_s * 1000, lease_wait_started_at: null, lease_wait_until: null });
  try {
    await hostAttempt(ctx, run, ctx.store.getAttempt(run.id, attempt.n)!);
    const adoption = await waitForAdopt(ctx, run.id, attempt.n, process.pid);
    if (adoption !== "adopted") return { queued: false, report: ctx.store.getRun(run.id)?.report as Report | undefined };
  } catch (error) {
    conditionalRelease(db, d, row.id, { pid: process.pid, start: meStart, bootId: bid });
    await concludeHostFailure(ctx, run);
    throw error;
  }
  return { queued: false };
}
