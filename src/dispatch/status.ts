import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { openQuestions } from "../inbox/inbox.ts";
import { runtimeFor } from "../runtimes/index.ts";
import type { Parsed } from "../runtimes/runtime.ts";
import type { Attempt, RunStatus, TaskState } from "../store/store.ts";
import { UsageError, type Ctx } from "./launch.ts";
import { buildReport, type Report } from "./report.ts";
import { recordPath } from "../serve/lifecycle.ts";
import { homedir } from "node:os";
import { leaseDbPath } from "../config/home.ts";
import { classify, readLeaseSummary, type LeaseDeps, type LeaseSummary } from "../lease/db.ts";
import { explicitPauseView } from "../lease/pause.ts";
import { effectiveThreshold, readSnapshot } from "../lease/admission.ts";
import { bootId, procStart, readMounts } from "../runner/procs.ts";
import { importAttemptSamples } from "../runner/sample-import.ts";
import { realHostProbe } from "../routing/probe.ts";
import { resolveAttemptLoadVerdict } from "./load-finalize.ts";
import { reportThroughput, type ThroughputReport } from "../lease/throughput.ts";
import { featureAudit } from "../feature/audit.ts";
import type { FeatureAudit } from "../feature/gate-audit-events.ts";
import type { FeatureRef } from "../feature/ref.ts";
import { refFor } from "../feature/surface.ts";

export type StatusRow = Omit<Report, "status" | "result"> & { status: RunStatus; open_questions: number; docs_url?: string; task?: { id: string; state: TaskState }; lease_wait_s?: number; lease_position?: number; lease_waiter?: "live" | "dead"; lease_error?: string; audit?: FeatureAudit };

export type MachineSummary = LeaseSummary & {
  load: { load1: number | null; freeMemBytes: number | null; cores: number | null; cpuBusy?: number | null; threshold: number | null; thresholdSource: "override" | "auto" | "unavailable" };
  error?: string;
};

function leaseDeps(ctx: Ctx): LeaseDeps {
  return (ctx as Ctx & { leaseDeps?: LeaseDeps }).leaseDeps ?? {
    env: ctx.env, homedir: () => ctx.env.HOME ?? "", now: ctx.now, procStart, bootId,
    readMounts,
    hostProbe: realHostProbe(),
  };
}

function machineSummary(ctx: Ctx, snapshot: LeaseSummary, error?: string): MachineSummary {
  const deps = leaseDeps(ctx);
  const loadSnapshot = readSnapshot(deps.hostProbe);
  const { cpuPressure: _cpuPressure, ...loadFields } = loadSnapshot;
  const threshold = effectiveThreshold(ctx.cfg.leaseCapacity, loadSnapshot.cores);
  const load = { ...loadFields, threshold: threshold ?? null, thresholdSource: threshold === undefined ? "unavailable" as const : ctx.cfg.leaseCapacity !== undefined ? "override" as const : "auto" as const };
  return { ...snapshot, load, ...(error ? { error } : {}) };
}

function leaseState(ctx: Ctx, runId: string, attemptN: number) {
  const path = leaseDbPath(ctx.env, homedir);
  const state = classify(path, leaseDeps(ctx), runId, attemptN);
  return "error" in state && !state.error.includes(path) ? { error: `maestro: lease database ${path}: ${state.error}` } : state;
}

function docsUrl(ctx: Ctx, run: { worktree?: { branch: string; path: string } }): string | undefined {
  const worktree = run.worktree;
  if (!worktree) return undefined;
  try {
    const record: unknown = JSON.parse(readFileSync(recordPath(ctx.cfg.mainCheckout, worktree.branch), "utf8"));
    if (!record || typeof record !== "object" || !("port" in record) || typeof record.port !== "number" || !Number.isInteger(record.port) || record.port < 1 || record.port > 65535 ||
      !("pid" in record) || typeof record.pid !== "number" || !Number.isInteger(record.pid) || record.pid <= 0 || !("root" in record) ||
      typeof record.root !== "string" || resolve(record.root) !== resolve(worktree.path)) return undefined;
    return `http://127.0.0.1:${record.port}/docs/`;
  } catch { return undefined; }
}

const parse = (a: Attempt): Parsed =>
  runtimeFor(a.runtime).parse(existsSync(a.log_path) ? readFileSync(a.log_path, "utf8") : "");

/**
 * Best-effort feature audit enrichment. Ref resolution is cached by a run's
 * cwd and projection by feature key for one call. A cwd that does not resolve
 * to a feature, or an unreadable audit store, only omits the optional field;
 * it never drops a base status row.
 */
async function attachAudits(ctx: Ctx, rows: StatusRow[], cwds: string[], filtered: boolean): Promise<FeatureAudit[]> {
  const refs = new Map<string, Promise<FeatureRef | undefined>>();
  const projections = new Map<string, Promise<FeatureAudit | undefined>>();
  const found: FeatureAudit[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < rows.length; i++) {
    const cwd = cwds[i]!;
    let refPromise = refs.get(cwd);
    if (!refPromise) {
      refPromise = refFor(cwd, ctx.env).catch(() => undefined);
      refs.set(cwd, refPromise);
    }
    const ref = await refPromise;
    if (!ref || ref.kind !== "feature") continue;
    let projection = projections.get(ref.key);
    if (!projection) {
      projection = Promise.resolve().then(() => featureAudit(ctx.store, ref)).catch(() => undefined);
      projections.set(ref.key, projection);
    }
    const audit = await projection;
    if (!audit || seen.has(ref.key)) continue;
    seen.add(ref.key);
    found.push(audit);
    if (filtered) rows[i] = { ...rows[i]!, audit };
  }
  return found;
}

/**
 * Where runs stand, without waiting: a concluded run's stored report (minus
 * `result`), else one built from its attempts so far with the live status.
 * Unknown ids reject; with no ids, all runs (or the active ones).
 */
export async function status(ctx: Ctx, o: { ids?: string[]; active?: boolean }): Promise<StatusRow[] | { runs: StatusRow[]; machine: MachineSummary; throughput: ThroughputReport; audits?: FeatureAudit[] }> {
  const { store, cfg } = ctx;
  const leasePath = leaseDbPath(ctx.env, homedir);
  let leaseSnapshot: LeaseSummary = { holders: [], queue: [] };
  let leaseError: string | undefined;
  try { leaseSnapshot = readLeaseSummary(leasePath, leaseDeps(ctx)); }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    leaseError = message.includes(leasePath) ? message : `maestro: lease database ${leasePath}: ${message}`;
  }
  const runs = o.ids?.length
    ? o.ids.map((id) => {
        const r = store.getRun(id);
        if (!r) throw new UsageError(`unknown run ${id}`);
        return r;
      })
    : store.listRuns({ active: o.active });
  const rowCwds: string[] = [];
  const result: StatusRow[] = runs.flatMap((run): StatusRow[] => {
    const attempts = store.attempts(run.id);
    if (!attempts.length) return [];
    rowCwds.push(run.cwd); // one row per run with attempts, in returned-run order
    for (const attempt of attempts) importAttemptSamples(store, run, attempt);
    let report: Report;
    if (run.concluded_at !== undefined && run.report !== undefined) report = run.report as Report;
    else {
      const last = attempts.at(-1)!;
      if (last.stop_requested_at !== undefined || last.exit_code !== undefined) {
        attempts[attempts.length - 1] = resolveAttemptLoadVerdict(ctx, run, last);
      }
      report = buildReport(run, attempts, parse, cfg.mainCheckout, ctx.now());
    }
    const { result: _result, ...rest } = report;
    const binding = run.task_tree === undefined ? undefined : store.tasks.events({ treeIds: [run.task_tree], afterSeq: 0 })
      .findLast(event => event.run_id === run.id &&
        ((event.kind === "claimed" && event.actor === "controller") || event.kind === "rebound"));
    const bound = binding?.task_id ? store.tasks.get(binding.task_id)
      : run.task_tree === undefined ? undefined : store.tasks.list(run.task_tree).find(task => task.assignee === run.id);
    const task = bound && { id: bound.id, state: bound.state };
    const docs_url = docsUrl(ctx, run);
    const last = attempts.at(-1)!;
    const hosted = run.concluded_at === undefined && run.status !== "waiting_lease" && last.launched_at !== undefined;
    const explicitView = hosted ? explicitPauseView(leaseSnapshot, run.id, last.n) : undefined;
    const explicitHead = explicitView?.head;
    const explicitPosition = explicitHead?.position;
    const overlayWaiting = explicitPosition !== undefined && explicitPosition > 0 &&
      (run.status === "running" || run.status === "pending");
    const explicitLease = explicitPosition !== undefined && explicitPosition > 0
      ? {
          lease_wait_s: Math.round(Math.max(0, ctx.now() - explicitView!.earliestEnqueuedAt!) / 100) / 10,
          lease_position: explicitPosition,
          lease_waiter: "live" as const,
        }
      : {};
    const explicitError = hosted && leaseError ? { lease_error: leaseError } : {};
    const queued = run.status === "waiting_lease";
    const waitStarted = run.lease_wait_started_at;
    const leaseWait = queued ? { lease_wait_s: Math.round(Math.max(0, ctx.now() - (waitStarted ?? ctx.now())) / 100) / 10 } : {};
    const lease = queued ? leaseState(ctx, run.id, last.n) : undefined;
    const leaseFields = lease && "waiter" in lease && lease.waiter === "live"
      ? { lease_waiter: "live" as const, ...(lease.position > 0 ? { lease_position: lease.position } : {}) }
      : lease && "waiter" in lease && lease.waiter === "dead" ? { lease_waiter: "dead" as const }
      : lease && "error" in lease ? { lease_error: lease.error }
      : { ...explicitLease, ...explicitError };
    if (run.concluded_at !== undefined) return [{ ...rest, open_questions: 0, ...leaseWait, ...leaseFields, ...(docs_url ? { docs_url } : {}), ...(task ? { task } : {}) }];
    const open_questions = openQuestions(store, [run.id], ctx.now()).length;
    const freshStatus = store.getRun(run.id)!.status; // openQuestions may have just expired a question and flipped status
    // In flight: a requested or finished stop shows as its outcome, else the run's own status.
    const ending = last.stop_requested_at !== undefined || last.exit_code !== undefined;
    // `wait` is what flips pending to running, so a live pid counts too.
    const live: RunStatus = overlayWaiting ? "waiting_lease" : freshStatus === "pending" && last.pid !== undefined ? "running" : freshStatus;
    return [ending ? { ...rest, open_questions, ...leaseWait, ...leaseFields, ...(docs_url ? { docs_url } : {}), ...(task ? { task } : {}) }
      : { ...rest, status: live, open_questions, ...leaseWait, ...leaseFields, ...(docs_url ? { docs_url } : {}), ...(task ? { task } : {}) }];
  });
  if ((o.ids !== undefined && o.ids.length > 0) || o.active === true) {
    await attachAudits(ctx, result, rowCwds, true);
    return result;
  }

  let throughput: ThroughputReport;
  try {
    const marker = store.session.latest();
    throughput = reportThroughput(
      { store, now: ctx.now },
      marker && marker.finishedAt === undefined ? marker : null,
    );
  } catch (error) {
    throughput = {
      unit: "heavy commands completed per hour",
      error: error instanceof Error ? error.message : String(error),
    };
  }
  const audits = await attachAudits(ctx, result, rowCwds, false);
  return { runs: result, machine: machineSummary(ctx, leaseSnapshot, leaseError), throughput, ...(audits.length ? { audits } : {}) };
}
