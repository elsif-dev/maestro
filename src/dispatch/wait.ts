import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { cost } from "../costs/price.ts";
import { frame } from "../inbox/framing.ts";
import { attemptMux, notifyFinished } from "../mux/agent-notify.ts";
import { openQuestions, type OpenQuestion } from "../inbox/inbox.ts";
import { after } from "../routing/after.ts";
import { subscriptions } from "../routing/rotate.ts";
import { opencode, runtimeFor } from "../runtimes/index.ts";
import type { Parsed, Tokens } from "../runtimes/runtime.ts";
import { WATCH_PRICE, WATCH_TIER } from "../runtimes/watch.ts";
import { stopAttempt } from "../runner/procs.ts";
import { ensureWaiter, leaseThenHost } from "../lease/gate.ts";
import { isBusy } from "../store/sqlite.ts";
import type { Attempt, Run } from "../store/store.ts";
import type { TaskEvent } from "../store/store.ts";
import { taskEvents, WAKING } from "../tasks/tree.ts";
import { finishing, finishWorktree } from "../worktree/finish.ts";
import { BRIEF_FILE_BYTES, buildAttempt, budgetRefresherFor, mcpDaemonFailure, mcpUrlForAttempt, queueWorktreesOf, resolveMux, runsDir, type Ctx } from "./launch.ts";
import { concludeRun } from "./conclude.ts";
import { failureReading, resolveAttemptLoadVerdict } from "./load-finalize.ts";
import { realHostProbe } from "../routing/probe.ts";
import { homedir } from "node:os";
import { leaseDbPath } from "../config/home.ts";
import { readLeaseSummary, type LeaseDeps } from "../lease/db.ts";
import { accountExplicitPause, explicitPauseView } from "../lease/pause.ts";
import { bootId, procStart, readMounts } from "../runner/procs.ts";
import {
  buildReport, NEVER_STARTED, outcomeOf, PANE_CLOSED, unknownRun, type Report, type UnknownRunReport,
} from "./report.ts";

const POLL_MS = 100;
const MUX_EVERY_MS = 2000;
const STARTUP_LIMIT_MS = 60_000;
const STARTUP_GRACE_MS = 10_000;
const EXPORT_TIMEOUT_MS = 10_000;

function leaseDeps(ctx: Ctx): LeaseDeps {
  return (ctx as Ctx & { leaseDeps?: LeaseDeps }).leaseDeps ?? {
    env: ctx.env, homedir: () => ctx.env.HOME ?? "", now: ctx.now, procStart, bootId,
    readMounts, hostProbe: realHostProbe(),
  };
}

export type WaitResult = { reports: Array<Report | UnknownRunReport>; pending: string[]; questions: OpenQuestion[]; tasks: TaskEvent[] };

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** `openQuestions()`'s body is raw store text; a controller-facing body must be framed and sanitized. */
const framed = (qs: OpenQuestion[]): OpenQuestion[] =>
  qs.map((q) => ({ ...q, body: frame({ id: q.id, kind: "question", from: q.run_id, body: q.body }) }));

/**
 * Waits for runs to conclude. Reports come back in the order asked; with
 * `forSec`, runs still going when it elapses (on `ctx.now`) are `pending`.
 * Returns as soon as any waited run has an open question.
 */
export async function wait(ctx: Ctx, ids: string[], forSec?: number, opts: { tasks?: boolean } = {}): Promise<WaitResult> {
  const until = forSec === undefined ? Infinity : ctx.now() + forSec * 1000;
  const w = waiter(ctx);
  const done = new Map<number, Report | UnknownRunReport>();
  const trees = [...new Set(ids.map(id => ctx.store.getRun(id)?.task_tree).filter((id): id is string => id !== undefined))];
  try {
    for (;;) {
      let wake = false;
      try {
        for (let i = 0; i < ids.length; i++) {
          if (done.has(i)) continue;
          const r = await w.step(ids[i]!);
          if (r) done.set(i, r);
        }
        wake = openQuestions(ctx.store, ids, ctx.now()).length > 0 ||
          (opts.tasks !== false && taskEvents(ctx.store, trees, "controller", false).some(WAKING));
      } catch (e) {
        // A tick that lost the lock race changed nothing (each write is atomic); poll again (#137).
        if (!isBusy(e)) throw e;
      }
      if (done.size === ids.length || ctx.now() >= until || wake) break;
      await sleep(POLL_MS);
    }
  } finally {
    await w.settled();
  }
  // Expiring questions and advancing the task cursor write; a busy one changed nothing, so retry it.
  const questions = await busyRetried(() => framed(openQuestions(ctx.store, ids, ctx.now())));
  const tasks = opts.tasks === false ? [] : await busyRetried(() => taskEvents(ctx.store, trees, "controller", true));
  return {
    reports: ids.flatMap((_, i) => (done.has(i) ? [done.get(i)!] : [])),
    pending: ids.filter((_, i) => !done.has(i)),
    questions,
    tasks,
  };
}

const BUSY_TRIES = 5;

/** Runs an atomic store step, retrying it a few poll ticks apart while it loses the lock race (#137). */
async function busyRetried<T>(fn: () => T): Promise<T> {
  for (let tries = 1; ; tries++) {
    try {
      return fn();
    } catch (e) {
      if (!isBusy(e) || tries >= BUSY_TRIES) throw e;
      await sleep(POLL_MS);
    }
  }
}

/** One wait call's state: when each pane was last asked about, and stops in flight. */
function waiter(ctx: Ctx) {
  const { cfg, store } = ctx;
  const budgetRefresh = budgetRefresherFor(ctx);
  const checked = new Map<string, number>();
  const stops = new Map<string, Promise<void>>();
  const key = (a: Attempt) => `${a.run_id}/${a.n}`;

  const parse = (a: Attempt): Parsed => {
    const log = existsSync(a.log_path) ? readFileSync(a.log_path, "utf8") : "";
    return runtimeFor(a.runtime).parse(log);
  };

  /** OpenCode v2 streams no token counts; its session export has them. */
  const exported = (run: Run, a: Attempt, sessionId: string): Tokens | undefined => {
    if (a.runtime !== "opencode") return undefined;
    const cmd = opencode.exportTokens(sessionId);
    try {
      const out = execFileSync(cmd.argv[0]!, cmd.argv.slice(1), {
        cwd: run.cwd,
        env: { ...a.env, ...cmd.env },
        timeout: EXPORT_TIMEOUT_MS,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        maxBuffer: 64 * 1024 * 1024,
      });
      return opencode.parseExport(out);
    } catch {
      return undefined;
    }
  };

  /** Parses an ended attempt and records its tokens, cost, session and error kind (once). */
  const record = (run: Run, a: Attempt): Parsed => {
    const parsed = parse(a);
    if (a.tokens === undefined && a.exit_code !== undefined) {
      let tokens = parsed.tokens;
      if (parsed.needsExport && parsed.sessionId) tokens = exported(run, a, parsed.sessionId) ?? tokens;
      const price = a.tier === WATCH_TIER ? WATCH_PRICE : cfg.tiers.find((t) => t.name === a.tier)?.price;
      const recorded = store.casAttempt(run.id, a.n, { tokens: undefined }, {
        tokens,
        cost_usd: cost(tokens, price) ?? undefined,
        session_id: parsed.sessionId,
        error_kind: parsed.isError ? (parsed.errorKind ?? "other") : undefined,
      });
      if (recorded && subscriptions(cfg.billing).has(a.runtime)) {
        budgetRefresh.kick([a.runtime], ctx.now());
      }
    }
    return parsed;
  };

  /** False only when the mux says the pane is definitely gone; checked at most every 2 s. */
  const alive = async (a: Attempt): Promise<boolean> => {
    if (a.pane_ref === undefined) return true;
    const last = checked.get(key(a));
    if (last !== undefined && ctx.now() - last < MUX_EVERY_MS) return true;
    checked.set(key(a), ctx.now());
    try {
      return await resolveMux(ctx, a.mux).alive(a.pane_ref);
    } catch {
      return true; // MuxUnavailable (or any failure) is not "gone": keep waiting on the store
    }
  };

  const stop = (a: Attempt, reason: string): void => {
    if (stops.has(key(a))) return;
    stops.set(key(a), stopAttempt(store, a.run_id, a.n, reason, ctx.now).catch(() => {}));
  };

  const host = async (run: Run, a: Attempt): Promise<void> => {
    try {
      await leaseThenHost(ctx, run, a);
    } catch {
      // recorded on the attempt as its exit; the next step concludes it
      const current = store.getRun(run.id);
      if (current?.concluded_at !== undefined && current.report) {
        await finishNotice(run, current.report as Report);
        await finished(run.id);
      }
    }
  };

  /**
   * Concludes the run on attempt `judged`, unless another waiter recorded an
   * attempt after it meanwhile: then it returns undefined and polling goes on.
   */
  const finishNotice = async (run: Run, report: Report): Promise<void> => {
    try {
      const found = attemptMux({ cfg, store, env: ctx.env, runId: run.id });
      if (found) await notifyFinished({ mux: found.mux, ref: found.ref, role: run.role, status: report.status, result: report.result });
    } catch { /* notification is best effort */ }
  };

  /**
   * Finishes a concluded run's worktree and returns its report, or undefined
   * while another finisher holds a fresh claim: polling goes on until it lands.
   */
  const finished = async (id: string): Promise<Report | undefined> => {
    await finishWorktree(ctx, id);
    const run = store.getRun(id)!;
    return finishing(run.worktree, ctx.now()) ? undefined : run.report as Report;
  };

  const conclude = async (run: Run, judged: number): Promise<Report | undefined> => {
    // Ended attempts' logs are final: parse them before taking the write lock, not while holding it (#137).
    const parsed = new Map(store.attempts(run.id).map((a) => [a.n, parse(a)]));
    const parseOnce = (a: Attempt): Parsed => parsed.get(a.n) ?? parse(a);
    const ok = store.tx(() => {
      const atts = store.attempts(run.id);
      if (atts[atts.length - 1]?.n !== judged) return false;
      const current = store.getRun(run.id);
      if (!current) return false;
      accountExplicitPause(store, run.id, judged, { rows: [] }, ctx.now(), { finish: true });
      const fresh = store.getRun(run.id);
      if (!fresh) return false;
      const finalized = resolveAttemptLoadVerdict(ctx, fresh, atts[atts.length - 1]!);
      atts[atts.length - 1] = finalized;
      const report = buildReport(fresh, atts, parseOnce, cfg.mainCheckout, ctx.now());
      return concludeRun(store, run.id, { status: report.status, report }, ctx.now());
    });
    if (!ok) return undefined;
    await finishNotice(run, store.getRun(run.id)!.report as Report);
    return finished(run.id);
  };

  /** The attempt after `a`, recorded (once) but not hosted, or null when the run ends here. */
  const rerun = async (run: Run, a: Attempt, errorKind: "model_unavailable" | "context_exceeded" | "rate_limited" | "provider_error"): Promise<Attempt | null> => {
    const role = Object.hasOwn(cfg.roles, run.role) ? cfg.roles[run.role] : undefined;
    const tier = cfg.tiers.find((t) => t.name === a.tier);
    if (!role || !tier) return null;
    let brief: string;
    try {
      brief = readFileSync(run.brief_path, "utf8");
    } catch {
      return null;
    }
    const tried = store.attempts(run.id).map((x) => ({ tier: x.tier, model: x.model }));
    // A review keeps preferring another runtime than the run it reviews, as pick() did.
    const reviewId = run.tags.reviews;
    const reviewsRuntime = reviewId !== undefined ? store.attempts(reviewId).at(-1)?.runtime : undefined;
    const place = await after(cfg, role, { tier, model: a.model, errorKind, tried, ...(reviewsRuntime !== undefined ? { reviewsRuntime } : {}) }, brief.length, ctx.probe);
    if (!place) return null;
    // A corrupted or hand-edited tag fails the retry closed rather than silently narrowing
    // or widening the queue role's write allowlist: the run concludes with its last error.
    let queueWorktrees: string[] | undefined;
    try { queueWorktrees = queueWorktreesOf(run, cfg.mainCheckout); }
    catch { return null; }
    let mcpUrl: string | undefined;
    try { mcpUrl = await mcpUrlForAttempt(ctx, place.tier.runtime); }
    catch (error) {
      store.tx(() => {
        if (store.getRun(run.id)?.concluded_at !== undefined || store.attempts(run.id).at(-1)?.n !== a.n) return;
        store.casAttempt(run.id, a.n, { stop_reason: undefined }, {
          stop_reason: `host failed: ${mcpDaemonFailure(error)}`,
        });
      });
      return null;
    }
    return store.tx(() => {
      if (store.getRun(run.id)?.concluded_at !== undefined) return null;
      // A stop on any attempt (e.g. one landing while the rerun was chosen) wins: no new attempt.
      if (store.attempts(run.id).some((x) => x.stop_requested_at !== undefined)) return null;
      const existing = store.getAttempt(run.id, a.n + 1);
      if (existing) return existing;
      const retryBrief = errorKind === "model_unavailable" ? brief : `Note: an earlier attempt of this run (${a.tier}/${a.model}) ended mid-task with ${errorKind}. It may have left partial edits in the working directory. Check \`git status\` and \`git diff\` before you start, then build on or correct that work rather than redoing it blindly.\n\n${brief}`;
      const retryFile = retryBrief !== brief && Buffer.byteLength(retryBrief, "utf8") > BRIEF_FILE_BYTES
        ? join(runsDir(cfg), `${run.id}.${a.n + 1}.brief.md`) : undefined;
      const next = buildAttempt(ctx, run, a.n + 1, place, role, retryBrief, place.reason ?? undefined, undefined, a.mux, retryFile, queueWorktrees, mcpUrl);
      store.insertAttempt(next);
      if (place.note !== undefined) {
        const cur = store.getRun(run.id)!.tier_reason;
        store.casRun(run.id, { tier_reason: cur }, { tier_reason: cur === undefined ? place.note : `${cur}; ${place.note}` });
      }
      return next;
    });
  };

  const ended = async (run: Run, a: Attempt): Promise<Report | undefined> => {
    const parsed = record(run, a);
    const cur = store.getAttempt(run.id, a.n)!;
    const outcome = outcomeOf(cur, parsed);
    // Stopped, timed-out and killed attempts carry a stop reason, so their outcome is never one of these.
    if ((outcome === "model_unavailable" || outcome === "context_exceeded" || outcome === "rate_limited" || outcome === "provider_error") && run.parent_run_id === undefined) {
      const next = await rerun(run, cur, outcome);
      if (next) {
        await host(run, next);
        return undefined;
      }
    }
    return conclude(run, cur.n);
  };

  /** No pid yet: past the startup deadline, or with its pane gone, the worker never started. */
  const unstarted = async (run: Run, a: Attempt): Promise<boolean> => {
    const startedBy = run.deadline_at === undefined
      ? a.launched_at! + STARTUP_LIMIT_MS
      : Math.min(a.launched_at! + STARTUP_LIMIT_MS, run.deadline_at + STARTUP_GRACE_MS);
    if (!(ctx.now() > startedBy) && (await alive(a))) return false;
    // A runner that starts after this sees the stop request and ends at once.
    const at = ctx.now();
    return store.casAttempt(run.id, a.n, { pid: undefined, stop_requested_at: undefined, exit_code: undefined }, {
      ...failureReading((ctx as Ctx & { hostProbe?: { load1(): number | null } }).hostProbe ?? realHostProbe(), a.load_threshold, at),
      stop_requested_at: at,
      stop_reason: NEVER_STARTED,
    });
  };

  return {
    async step(id: string): Promise<Report | UnknownRunReport | undefined> {
      const run = store.getRun(id);
      if (!run) return unknownRun(id);
      if (run.concluded_at !== undefined) {
        // Another waiter may have concluded it without finishing yet; finishing is idempotent.
        return finished(id);
      }
      if (run.report !== undefined) {
        // A report stored without its conclusion: finish concluding it, atomically with its cleanup.
        const committed = concludeRun(store, id, {}, ctx.now());
        if (committed) await finishNotice(run, store.getRun(id)!.report as Report);
        return finished(id);
      }
      const all = store.attempts(id);
      const a = all[all.length - 1];
      if (!a) throw new Error(`run ${id} has no attempts`);
      if (run.status === "waiting_lease" && a.launched_at === undefined) {
        if (a.stop_requested_at === undefined) {
          try { await ensureWaiter(ctx, id); } catch { /* a later poll retries transient lease-store failures */ }
        }
        return undefined;
      }
      if (a.launched_at === undefined) {
        await host(run, a); // a rerun recorded by a controller that died before hosting it
        return undefined;
      }
      if (a.exit_code !== undefined || a.stop_reason === NEVER_STARTED) return ended(run, a);
      if (a.pid === undefined) {
        return (await unstarted(run, a)) ? ended(run, store.getAttempt(id, a.n)!) : undefined;
      }
      let hasExplicitPause = false;
      try {
        const summary = readLeaseSummary(leaseDbPath(ctx.env, homedir), leaseDeps(ctx));
        const view = explicitPauseView(summary, id, a.n);
        hasExplicitPause = view.rows.length > 0;
        accountExplicitPause(store, id, a.n, view, ctx.now());
      } catch { /* Lease visibility failure leaves the stored deadline authoritative. */ }
      if (hasExplicitPause) return undefined;
      if (run.status === "pending") store.casRun(id, { status: "pending" }, { status: "running" });
      const deadline = store.getRun(id)?.deadline_at;
      if (deadline !== undefined && deadline !== null && ctx.now() >= deadline) stop(a, "timeout");
      else if (!(await alive(a)) && store.getAttempt(id, a.n)?.exit_code === undefined) stop(a, PANE_CLOSED);
      return undefined;
    },

    /** Lets stops in flight finish (each is bounded at about 2 s). */
    async settled(): Promise<void> {
      await Promise.all(stops.values());
    },
  };
}
