import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { setTimeout as timerSleep } from "node:timers/promises";
import { leaseDbPath } from "../config/home.ts";
import { concludeHostFailure, hostAttempt, type Ctx } from "../dispatch/launch.ts";
import { buildReport } from "../dispatch/report.ts";
import { concludeRun } from "../dispatch/conclude.ts";
import { finishWorktree } from "../worktree/finish.ts";
import { runtimeFor } from "../runtimes/index.ts";
import type { Attempt } from "../store/store.ts";
import { procStart, bootId, readMounts } from "../runner/procs.ts";
import { conditionalRelease, poll, readPrefixRow, release, type Holder, type LeaseDeps } from "./db.ts";
import { realHostProbe } from "../routing/probe.ts";
import { leaseAttemptEnv } from "./attempt-env.ts";
import { resolveAttemptLoadVerdict } from "../dispatch/load-finalize.ts";

export const HOLDER_TRANSFER_WAIT_MS = 5_000;
export const ADOPT_WAIT_MS = 5_000;

type WaitCtx = Ctx & { sleep?: (ms: number) => Promise<void>; leaseDeps?: LeaseDeps };
type WaitOpts = { sleep?: (ms: number) => Promise<void> };

function deps(ctx: WaitCtx): LeaseDeps {
  return ctx.leaseDeps ?? {
    env: ctx.env, homedir: () => ctx.env.HOME ?? "", now: ctx.now, procStart, bootId,
    readMounts,
    hostProbe: realHostProbe(),
  };
}
function dbPath(ctx: WaitCtx): string { return leaseDbPath(ctx.env, homedir); }
function sleeper(ctx: WaitCtx, opts?: WaitOpts): (ms: number) => Promise<void> { return opts?.sleep ?? ctx.sleep ?? ((ms) => timerSleep(ms).then(() => undefined)); }
function jitter(delay: number): number { return Math.max(1, Math.floor(Math.random() * delay)); }

async function terminal(ctx: WaitCtx, runId: string, reason: "lease wait exceeded" | "timeout"): Promise<void> {
  const run = ctx.store.getRun(runId);
  const attempt = ctx.store.attempts(runId).at(-1);
  if (!run || !attempt || run.concluded_at !== undefined) return;
  const at = ctx.now();
  const start = run.lease_wait_started_at;
  const waited = start == null ? 0 : Math.max(0, at - start);
  ctx.store.casAttempt(runId, attempt.n, { exit_code: undefined }, {
    exit_code: reason === "timeout" ? 124 : 127, ended_at: at, stop_reason: reason,
  });
  ctx.store.casRun(runId, {}, { lease_wait_ms: (run.lease_wait_ms ?? 0) + waited, lease_wait_started_at: null, lease_wait_until: null });
  const latest = ctx.store.getRun(runId)!;
  const attempts = ctx.store.attempts(runId);
  const parse = (a: typeof attempt) => {
    const contents = existsSync(a.log_path) ? readFileSync(a.log_path, "utf8") : "";
    const parsed = runtimeFor(a.runtime).parse(contents);
    return a.exit_code === 0 && contents.length === 0 ? { ...parsed, isError: false } : parsed;
  };
  if (attempts.length) attempts[attempts.length - 1] = resolveAttemptLoadVerdict(ctx, latest, attempts.at(-1)!);
  const report = buildReport(latest, attempts, parse, ctx.cfg.mainCheckout, at);
  concludeRun(ctx.store, runId, { status: report.status, report }, at);
  await finishWorktree(ctx, runId);
}

async function stopGranted(ctx: WaitCtx, runId: string, attemptN: number, path: string, d: LeaseDeps): Promise<boolean> {
  const attempt = ctx.store.getAttempt(runId, attemptN);
  if (attempt?.stop_requested_at === undefined) return false;
  const row = readPrefixRow(path, d, runId, attemptN);
  if (row) release(path, d, row.proof);
  // Keep the run unlaunched and its deadline null. Task 9 owns the stop conclusion.
  ctx.store.casRun(runId, { status: "waiting_lease" }, { lease_wait_until: null, lease_wait_started_at: null });
  return true;
}

export async function leaseWait(ctxArg: Ctx, runId: string, opts: WaitOpts = {}): Promise<void> {
  const ctx = ctxArg as WaitCtx;
  const run = ctx.store.getRun(runId);
  if (!run || run.concluded_at !== undefined || run.status !== "waiting_lease") return;
  const attempt = ctx.store.attempts(runId).at(-1);
  if (!attempt || attempt.launched_at !== undefined) return;
  const d = deps(ctx); const path = dbPath(ctx); const sleep = sleeper(ctx, opts);
  const me = { pid: process.pid, start: d.procStart(process.pid), bootId: d.bootId() };
  if (me.start === null || me.bootId === null) return;
  const started = ctx.now();
  for (let delay = 50; ctx.now() - started < HOLDER_TRANSFER_WAIT_MS; delay = Math.min(delay * 2, 1_000)) {
    const row = readPrefixRow(path, d, runId, attempt.n);
    if (row && row.holderPid === me.pid && row.holderStart === me.start) break;
    await sleep(jitter(delay));
  }
  const initial = readPrefixRow(path, d, runId, attempt.n);
  if (!initial || initial.holderPid !== me.pid || initial.holderStart !== me.start) return;

  for (let delay = 50; ; delay = Math.min(delay * 2, 1_000)) {
    const currentRun = ctx.store.getRun(runId);
    const currentAttempt = ctx.store.getAttempt(runId, attempt.n);
    if (!currentRun || currentRun.concluded_at !== undefined || !currentAttempt || currentAttempt.exit_code !== undefined) return;
    const row = readPrefixRow(path, d, runId, attempt.n);
    if (!row) return;
    if (row.state === "queued" && row.waitUntil !== null && ctx.now() >= row.waitUntil) {
      release(path, d, row.proof);
      await terminal(ctx, runId, "lease wait exceeded");
      return;
    }
    const budget = currentRun.lease_deadline_remaining_ms ?? currentRun.timeout_s * 1000;
    if (row.state === "granted") {
      if (await stopGranted(ctx, runId, attempt.n, path, d)) return;
      if (budget <= 0) { release(path, d, row.proof); await terminal(ctx, runId, "timeout"); return; }
      const grantAt = ctx.now();
      const transitioned = ctx.store.tx(() => {
        const fresh = ctx.store.getRun(runId); const a = ctx.store.getAttempt(runId, attempt.n);
        if (!fresh || fresh.status !== "waiting_lease" || fresh.concluded_at !== undefined || !a || a.stop_requested_at !== undefined) return false;
        if (!ctx.store.casRun(runId, { status: "waiting_lease", deadline_at: undefined }, {
          status: "pending", deadline_at: grantAt + budget,
          lease_wait_ms: (fresh.lease_wait_ms ?? 0) + Math.max(0, grantAt - (fresh.lease_wait_started_at ?? grantAt)),
          lease_wait_started_at: null, lease_wait_until: null, lease_deadline_remaining_ms: null,
        })) return false;
        return true;
      });
      if (!transitioned) {
        if (await stopGranted(ctx, runId, attempt.n, path, d)) return;
        const latest = ctx.store.getRun(runId);
        if (latest?.status === "waiting_lease") {
          await sleep(jitter(delay));
          continue;
        }
        process.stderr.write(`maestro: lease waiter for ${runId} could not transition after grant because the run state changed.\n`);
        return;
      }
      const confirmed = readPrefixRow(path, d, runId, attempt.n);
      if (!confirmed) return;
      const env = leaseAttemptEnv(currentAttempt.env, confirmed, ctx.self);
      ctx.store.casAttempt(runId, attempt.n, {}, { env });
      const hostedAttempt = ctx.store.getAttempt(runId, attempt.n)!;
      if (await stopGranted(ctx, runId, attempt.n, path, d)) return;
      try { await hostAttempt(ctx, ctx.store.getRun(runId)!, hostedAttempt); }
      catch {
        await concludeHostFailure(ctx, ctx.store.getRun(runId)!);
        release(path, d, confirmed.proof);
        return;
      }
      await waitForAdopt(ctxArg, runId, attempt.n, me.pid, { sleep });
      return;
    }
    try {
      const result = poll(path, d, { runId, attemptN: attempt.n }, ctx.cfg.leaseCapacity);
      if (result.state === "granted") continue;
    }
    catch (error) {
      if (error instanceof Error && error.message.includes("remained busy")) process.stderr.write(`${error.message}\n`);
      else throw error;
    }
    const remaining = row.waitUntil === null ? delay : Math.max(1, row.waitUntil - ctx.now());
    await sleep(Math.min(jitter(delay), remaining));
  }
}

export async function waitForAdopt(ctxArg: Ctx, runId: string, attemptN: number, callerPid: number, opts: WaitOpts = {}): Promise<"adopted" | "released" | "ended"> {
  const ctx = ctxArg as WaitCtx; const d = deps(ctx); const path = dbPath(ctx); const sleep = sleeper(ctx, opts);
  const callerStart = d.procStart(callerPid);
  const initial = readPrefixRow(path, d, runId, attemptN);
  const caller: Holder | undefined = initial && callerStart !== null ? { pid: callerPid, start: callerStart, bootId: initial.bootId } : undefined;
  const started = ctx.now();
  for (let delay = 50; ; delay = Math.min(delay * 2, 1_000)) {
    const row = readPrefixRow(path, d, runId, attemptN);
    if (!row || row.holderPid !== callerPid) return "adopted";
    if (ctx.store.getAttempt(runId, attemptN)?.exit_code !== undefined) return "ended";
    if (ctx.now() - started >= ADOPT_WAIT_MS) {
      const result = caller ? conditionalRelease(path, d, row.id, caller) : "not-holder";
      if (result === "released") {
        const attempt = ctx.store.getAttempt(runId, attemptN);
        if (attempt?.exit_code === undefined) {
          ctx.store.casAttempt(runId, attemptN, { exit_code: undefined }, { exit_code: 127, ended_at: ctx.now(), stop_reason: "lease lost" });
          const run = ctx.store.getRun(runId);
          if (run) {
            const current = ctx.store.attempts(runId);
            const parsed = (a: Attempt) => {
              const contents = existsSync(a.log_path) ? readFileSync(a.log_path, "utf8") : "";
              const value = runtimeFor(a.runtime).parse(contents);
              return a.exit_code === 0 && contents.length === 0 ? { ...value, isError: false } : value;
            };
            if (current.length) current[current.length - 1] = resolveAttemptLoadVerdict(ctx, run, current.at(-1)!);
            const report = buildReport(run, current, parsed, ctx.cfg.mainCheckout, ctx.now());
            concludeRun(ctx.store, runId, { status: report.status, report }, ctx.now());
            await finishWorktree(ctx, runId);
          }
        }
        return "released";
      }
      return result === "gone" ? "released" : "adopted";
    }
    await sleep(jitter(delay));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}
