import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runtimeFor } from "../runtimes/index.ts";
import type { Run } from "../store/store.ts";
import { newRunId } from "./ids.ts";
import { buildAttempt, concludeHostFailure, hostAttempt, mcpDaemonFailure, mcpUrlForAttempt, openWorktree, runsDir, MERGE_QUEUE_LEASE_PRIORITY, ROUTINE_LEASE_PRIORITY, UsageError, type Ctx, type QuestionPending } from "./launch.ts";
import { NEVER_STARTED, outcomeOf } from "./report.ts";
import type { Report } from "./report.ts";
import { wait } from "./wait.ts";
import { frame } from "../inbox/framing.ts";
import { rebindTasks } from "../tasks/tree.ts";
import type { MuxName } from "../mux/mux.ts";
import { readdWorktree } from "../worktree/worktree.ts";
import { checkLease, commandsFor, leaseThenHost } from "../lease/gate.ts";
import { importAttemptSamples } from "../runner/sample-import.ts";

export type ResumeOpts = {
  runId: string;
  brief: string;
  detach: boolean;
  timeoutMin?: number;
  /** Overrides the parent's last attempt's mux for this resume's first attempt. */
  mux?: MuxName;
};

/**
 * Continues a run's last session as a new run (`parent_run_id` set) on the
 * same tier, runtime and model. Floor, context and reachability are not
 * checked, and a resume is never rerun on another model. A last attempt that
 * reported an unavailable model must be dispatched again to choose a fallback.
 *
 * When the parent's last attempt never started, there is no session to
 * resume: the child starts fresh, and its brief is the message digest, the
 * parent's original brief (read from `parent.brief_path`), then this
 * resume's own brief when it is not blank.
 */
export async function resume(ctx: Ctx, o: ResumeOpts): Promise<{ run_id: string } | Report | QuestionPending> {
  const { cfg, store } = ctx;
  if (o.brief.includes("\0")) throw new UsageError("the brief contains a NUL byte");
  let parent = store.getRun(o.runId);
  if (!parent) throw new UsageError(`unknown run ${o.runId}`);
  const leasePriority = parent.lease_priority ?? ROUTINE_LEASE_PRIORITY;
  if (leasePriority !== ROUTINE_LEASE_PRIORITY && leasePriority !== MERGE_QUEUE_LEASE_PRIORITY) throw new UsageError("lease priority must be 0 or 1");
  let last = store.attempts(parent.id).at(-1);
  if (!last) throw new UsageError(`run ${parent.id} has no attempts`);
  importAttemptSamples(store, parent, last);
  if (parent.status === "waiting_lease" && parent.concluded_at === undefined) {
    throw new UsageError(`run ${parent.id} is still waiting for a lease`);
  }
  const neverStarted = last.stop_reason === NEVER_STARTED;
  if (last.exit_code === undefined && !neverStarted) {
    throw new UsageError(`run ${parent.id} is still running`);
  }
  if (neverStarted && parent.concluded_at === undefined) {
    // A never_started attempt's exit_code stays unset forever; only a waiter's
    // conclusion settles that no one else will act on it before this resume does.
    await wait(ctx, [parent.id], 0, { tasks: false });
    parent = store.getRun(parent.id)!;
    last = store.attempts(parent.id).at(-1)!;
    importAttemptSamples(store, parent, last);
    // Rebinding its tasks needs the parent's release, which only its conclusion records.
    if (parent.concluded_at === undefined) throw new UsageError(`run ${parent.id} is still being concluded; retry shortly`);
  }
  if (!neverStarted && existsSync(last.log_path) && outcomeOf(last, runtimeFor(last.runtime).parse(readFileSync(last.log_path, "utf8"))) === "model_unavailable") {
    throw new UsageError(`run ${parent.id} ended on unavailable model ${last.tier}/${last.model}; dispatch again (optionally with another tier)`);
  }
  let session: string | undefined;
  let originalBrief: string | undefined;
  if (neverStarted) {
    if (!existsSync(parent.brief_path)) throw new UsageError(`run ${parent.id} never started and its brief ${parent.brief_path} is missing`);
    originalBrief = readFileSync(parent.brief_path, "utf8");
  } else {
    session = last.session_id;
    if (session === undefined && existsSync(last.log_path)) {
      session = runtimeFor(last.runtime).parse(readFileSync(last.log_path, "utf8")).sessionId;
    }
    if (session === undefined) throw new UsageError(`run ${parent.id} has no session to resume`);
  }
  const role = Object.hasOwn(cfg.roles, parent.role) ? cfg.roles[parent.role] : undefined;
  if (!role) throw new UsageError(`role ${parent.role} of run ${parent.id} is no longer configured`);
  const tier = cfg.tiers.find((t) => t.name === last.tier);
  if (!tier) throw new UsageError(`tier ${last.tier} of run ${parent.id} is no longer configured`);

  const now = ctx.now();
  const id = newRunId(role.name, now);
  const muxName = o.mux ?? last.mux;
  let worktree: Run["worktree"];
  if (parent.worktree && !parent.worktree.finished) {
    // Its finish would commit, close and remove the worktree under the child: run it first.
    await wait(ctx, [parent.id], 0, { tasks: false });
    parent = store.getRun(parent.id)!;
    if (!parent.worktree?.finished) {
      throw new UsageError(`the worktree of run ${parent.id} is still being finished; retry shortly`);
    }
  }
  if (parent.task_tree && parent.concluded_at === undefined) {
    await wait(ctx, [parent.id], 0, { tasks: false });
    parent = store.getRun(parent.id)!;
  }
  if (parent.worktree) {
    const { finished: _finished, finishing_at: _finishingAt, mux: _mux, ref: _ref, ...previous } = parent.worktree;
    const checkout = parent.worktree.finished?.removed || !existsSync(previous.path)
      ? readdWorktree(cfg.mainCheckout, previous, cfg.worktree_links, ctx.env)
      : previous;
    worktree = await openWorktree(ctx, checkout, muxName, `${role.name}: ${parent.label}`);
  }
  const timeout_s = Math.max(0, Math.round((o.timeoutMin ?? cfg.default_timeout_min) * 60));
  const run: Run = {
    id,
    role: role.name,
    requested_tier: last.tier,
    label: parent.label,
    tags: parent.tags,
    brief_path: join(runsDir(cfg), `${id}.brief.md`),
    checkout: parent.checkout,
    ...(parent.controller !== undefined ? { controller: parent.controller } : {}),
    cwd: parent.cwd,
    ...(worktree ? { worktree } : {}),
    timeout_s,
    deadline_at: now + timeout_s * 1000,
    created_at: now,
    status: "pending",
    parent_run_id: parent.id,
    lease_priority: leasePriority,
    ...(parent.task_tree ? { task_tree: parent.task_tree } : {}),
  };
  let mcpUrl: string | undefined;
  try { mcpUrl = await mcpUrlForAttempt(ctx, tier.runtime); }
  catch (error) { throw new UsageError(mcpDaemonFailure(error)); }
  let leasePreflightBusy = false;
  const first = store.tx(() => {
    rebindTasks(store, parent.id, run.id, now);
    const deliveries = store.deliveries({ recipient: parent.id, states: ["sent"] });
    // A stop is excluded from the digest: the runner already acted on it, so replaying it would
    // read as a fresh instruction to stand down right above the brief telling the worker to continue.
    const digestDeliveries = deliveries.filter(({ message }) => message.kind !== "stop");
    const digest = digestDeliveries.length === 0 ? "" : `Messages received while you were away:\n${digestDeliveries.map(({ message }) =>
      frame({ id: message.id, kind: message.kind, from: message.sender, body: message.body }),
    ).join("\n")}\n\n`;
    for (const delivery of deliveries) {
      store.casDelivery(delivery.message_id, parent.id, ["sent"], { state: "delivered", delivered_at: now });
    }
    const brief = neverStarted ? `${digest}${originalBrief}${o.brief.trim() ? `\n\n${o.brief}` : ""}` : `${digest}${o.brief}`;
    const a = buildAttempt(ctx, run, 1, { tier, model: last.model }, role, brief, undefined, session, muxName, undefined, undefined, mcpUrl);
    writeFileSync(run.brief_path, brief);
    const commands = commandsFor(ctx, run, a);
    run.cohort = parent.cohort ?? "brokered";
    run.cohort_identity = parent.cohort_identity ?? null;
    run.had_host_prefix = commands.length > 0;
    run.prefix_identities = JSON.stringify(commands.map(({ kind, command }) => `${kind}: ${command.trim().replace(/\s+/g, " ")}`));
    const baseline = run.cohort === "baseline";
    const at = now;
    run.status = commands.length > 0 && !baseline ? "waiting_lease" : "pending";
    run.deadline_at = commands.length === 0 || baseline ? at + timeout_s * 1000 : undefined;
    if (commands.length > 0 && !baseline) {
      run.lease_wait_ms = 0;
      run.lease_wait_started_at = at;
      run.lease_wait_until = null;
    }
    leasePreflightBusy = baseline ? false : checkLease(ctx, run, a);
    store.insertRun(run);
    store.insertAttempt(a);
    return a;
  });
  try {
    await leaseThenHost(ctx, run, first, leasePreflightBusy);
  } catch (e) {
    await concludeHostFailure(ctx, run);
    if (e instanceof Error) e.message = `${e.message} (run_id: ${run.id})`;
    throw e;
  }
  if (o.detach) return { run_id: id };
  const result = await wait(ctx, [id], undefined, { tasks: false });
  return result.reports[0] ?? { run_id: id, pending: result.pending, questions: result.questions };
}
