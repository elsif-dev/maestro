import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { openQuestions } from "../inbox/inbox.ts";
import { runtimeFor } from "../runtimes/index.ts";
import type { Parsed } from "../runtimes/runtime.ts";
import type { Attempt, RunStatus, TaskState } from "../store/store.ts";
import { UsageError, type Ctx } from "./launch.ts";
import { buildReport, type Report } from "./report.ts";
import { recordPath } from "../serve/lifecycle.ts";

export type StatusRow = Omit<Report, "status" | "result"> & { status: RunStatus; open_questions: number; docs_url?: string; task?: { id: string; state: TaskState } };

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
 * Where runs stand, without waiting: a concluded run's stored report (minus
 * `result`), else one built from its attempts so far with the live status.
 * Unknown ids throw; with no ids, all runs (or the active ones).
 */
export function status(ctx: Ctx, o: { ids?: string[]; active?: boolean }): StatusRow[] {
  const { store, cfg } = ctx;
  const runs = o.ids?.length
    ? o.ids.map((id) => {
        const r = store.getRun(id);
        if (!r) throw new UsageError(`unknown run ${id}`);
        return r;
      })
    : store.listRuns({ active: o.active });
  return runs.flatMap((run) => {
    const attempts = store.attempts(run.id);
    if (!attempts.length) return [];
    const report = run.concluded_at !== undefined && run.report !== undefined
      ? (run.report as Report)
      : buildReport(run, attempts, parse, cfg.mainCheckout, ctx.now());
    const { result: _result, ...rest } = report;
    const binding = run.task_tree === undefined ? undefined : store.tasks.events({ treeIds: [run.task_tree], afterSeq: 0 })
      .findLast(event => event.run_id === run.id &&
        ((event.kind === "claimed" && event.actor === "controller") || event.kind === "rebound"));
    const bound = binding?.task_id ? store.tasks.get(binding.task_id)
      : run.task_tree === undefined ? undefined : store.tasks.list(run.task_tree).find(task => task.assignee === run.id);
    const task = bound && { id: bound.id, state: bound.state };
    const docs_url = docsUrl(ctx, run);
    if (run.concluded_at !== undefined) return [{ ...rest, open_questions: 0, ...(docs_url ? { docs_url } : {}), ...(task ? { task } : {}) }];
    const open_questions = openQuestions(store, [run.id], ctx.now()).length;
    const freshStatus = store.getRun(run.id)!.status; // openQuestions may have just expired a question and flipped status
    // In flight: a requested or finished stop shows as its outcome, else the run's own status.
    const last = attempts[attempts.length - 1]!;
    const ending = last.stop_requested_at !== undefined || last.exit_code !== undefined;
    // `wait` is what flips pending to running, so a live pid counts too.
    const live: RunStatus = freshStatus === "pending" && last.pid !== undefined ? "running" : freshStatus;
    return [ending ? { ...rest, open_questions, ...(docs_url ? { docs_url } : {}), ...(task ? { task } : {}) }
      : { ...rest, status: live, open_questions, ...(docs_url ? { docs_url } : {}), ...(task ? { task } : {}) }];
  });
}
