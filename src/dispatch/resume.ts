import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runtimeFor } from "../runtimes/index.ts";
import type { Run } from "../store/store.ts";
import { newRunId } from "./ids.ts";
import { buildAttempt, concludeHostFailure, hostAttempt, openWorktree, runsDir, UsageError, type Ctx, type QuestionPending } from "./launch.ts";
import { NEVER_STARTED } from "./report.ts";
import type { Report } from "./report.ts";
import { wait } from "./wait.ts";
import { frame } from "../inbox/framing.ts";
import { rebindTasks } from "../tasks/tree.ts";
import type { MuxName } from "../mux/mux.ts";
import { readdWorktree } from "../worktree/worktree.ts";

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
 * checked, and a resume is never rerun on another model.
 */
export async function resume(ctx: Ctx, o: ResumeOpts): Promise<{ run_id: string } | Report | QuestionPending> {
  const { cfg, store } = ctx;
  if (o.brief.includes("\0")) throw new UsageError("the brief contains a NUL byte");
  let parent = store.getRun(o.runId);
  if (!parent) throw new UsageError(`unknown run ${o.runId}`);
  const last = store.attempts(parent.id).at(-1);
  if (!last) throw new UsageError(`run ${parent.id} has no attempts`);
  if (last.exit_code === undefined) {
    throw new UsageError(last.stop_reason === NEVER_STARTED ? `run ${parent.id} never started` : `run ${parent.id} is still running`);
  }
  let session = last.session_id;
  if (session === undefined && existsSync(last.log_path)) {
    session = runtimeFor(last.runtime).parse(readFileSync(last.log_path, "utf8")).sessionId;
  }
  if (session === undefined) throw new UsageError(`run ${parent.id} has no session to resume`);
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
    cwd: parent.cwd,
    ...(worktree ? { worktree } : {}),
    timeout_s,
    deadline_at: now + timeout_s * 1000,
    created_at: now,
    status: "pending",
    parent_run_id: parent.id,
    ...(parent.task_tree ? { task_tree: parent.task_tree } : {}),
  };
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
    const brief = `${digest}${o.brief}`;
    const a = buildAttempt(ctx, run, 1, { tier, model: last.model }, role, brief, undefined, session, muxName);
    writeFileSync(run.brief_path, brief);
    store.insertRun(run);
    store.insertAttempt(a);
    return a;
  });
  try {
    await hostAttempt(ctx, run, first);
  } catch (e) {
    await concludeHostFailure(ctx, run);
    if (e instanceof Error) e.message = `${e.message} (run_id: ${run.id})`;
    throw e;
  }
  if (o.detach) return { run_id: id };
  const result = await wait(ctx, [id], undefined, { tasks: false });
  return result.reports[0] ?? { run_id: id, pending: result.pending, questions: result.questions };
}
