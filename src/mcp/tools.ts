import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { costRows } from "../costs/table.ts";
import { dispatch, RoutingError, UsageError, runsDir, type Ctx } from "../dispatch/launch.ts";
import { resume } from "../dispatch/resume.ts";
import { status } from "../dispatch/status.ts";
import { stop } from "../dispatch/stop.ts";
import { wait, type WaitResult } from "../dispatch/wait.ts";
import { answer, InboxError, presentInbox, readInbox, send } from "../inbox/inbox.ts";
import { portsFor } from "../ports/assign.ts";
import { requireTracker } from "../tracker/select.ts";
import { SEVERITIES } from "../tracker/severity.ts";
import { KINDS, TrackerError, TrackerUnavailable, type Severity } from "../tracker/tracker.ts";
import { addTask, closeTree, createTree, listTrees, readTree, TaskError, updateTask, WAKING, type Item } from "../tasks/tree.ts";
import { nest, present, walk } from "../tasks/view.ts";
import { createWorktree, removeNamedWorktree, startWork } from "../worktree/manage.ts";
import { VERSION } from "../version.ts";

export const WAIT_DEFAULT_SEC = 50;
export const WAIT_MAX_SEC = 110;
export const PROGRESS_EVERY_SEC = 10;

/** The `for` of an MCP `wait`: default 50 s, at most 110 s, never negative. */
export function clampFor(sec?: number): number {
  if (sec === undefined || Number.isNaN(sec)) return WAIT_DEFAULT_SEC;
  return Math.min(WAIT_MAX_SEC, Math.max(0, sec));
}

type ToolResult = {
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

const ok = (value: unknown): ToolResult => ({
  content: [{ type: "text", text: JSON.stringify(value) }],
  structuredContent: (Array.isArray(value) ? { items: value } : value) as Record<string, unknown>,
});

const fail = (message: string): ToolResult => ({ content: [{ type: "text", text: message }], isError: true });

/** Runs `fn`; a bad request or routing failure becomes a tool error rather than a protocol one. */
async function guarded(fn: () => unknown | Promise<unknown>): Promise<ToolResult> {
  try {
    return ok(await fn());
  } catch (e) {
    if (e instanceof UsageError || e instanceof RoutingError || e instanceof InboxError || e instanceof TaskError || e instanceof TrackerError || e instanceof TrackerUnavailable) return fail(e.message);
    throw e;
  }
}

const tags = z.record(z.string(), z.string()).optional().describe("Tags as key/value pairs");
const taskState = z.enum(["open", "in_progress", "done", "failed", "cancelled"]);
const item: z.ZodType<Item> = z.lazy(() => z.object({
  key: z.string().optional(), title: z.string(), body: z.string().optional(),
  depends_on: z.array(z.string()).optional(), children: z.array(item).optional(),
}));

/**
 * The Maestro MCP server. `getCtx` is called per tool call, so the context
 * (store, config) is opened lazily and by whoever owns the environment.
 */
export function createServer(getCtx: () => Ctx, cwd = process.cwd()): McpServer {
  const server = new McpServer({ name: "maestro", version: VERSION });

  server.registerTool("create_worktree", {
    description: "Create a feature worktree and branch for the controller's own work, opened as a workspace on the multiplexer. Workers can be dispatched with cwd set to the returned path. Assigns ports for configured services plus `services` and returns them as `ports`.",
    inputSchema: z.object({
      branch: z.string(),
      base: z.string().optional(),
      mux: z.enum(["cmux", "herdr", "none"]).optional(),
      services: z.array(z.string()).optional(),
    }),
  }, (a) => guarded(() => createWorktree(getCtx(), a)));

  server.registerTool("start_work", {
    description: "Begin a task, feature or bug: create its worktree and start an interactive Claude controller session there with the prompt, or return the command to start it. Assigns ports for configured services plus `services` and returns them as `ports`.",
    inputSchema: z.object({
      branch: z.string(),
      prompt: z.string(),
      base: z.string().optional(),
      mux: z.enum(["cmux", "herdr", "none"]).optional(),
      services: z.array(z.string()).optional(),
    }),
  }, (a) => guarded(() => startWork(getCtx(), a)));

  server.registerTool("ports", {
    description: "Assign this worktree's service ports (deterministic per branch; written to .env.worktree) and return them.",
    inputSchema: z.object({ services: z.array(z.string()).optional(), branch: z.string().optional() }),
  }, (a) => guarded(() => portsFor(getCtx(), { cwd, ...a })));

  server.registerTool("remove_worktree", {
    description: "Refuse a worktree with uncommitted or untracked changes, close its workspace, remove it, and delete its branch only if merged.",
    inputSchema: z.object({ branch: z.string() }),
  }, (a) => guarded(() => removeNamedWorktree(getCtx(), a)));

  const issue = () => {
    const ctx = getCtx();
    return requireTracker(ctx.cfg, { env: ctx.env });
  };
  const kind = z.enum(KINDS);
  const severity = z.number().int().min(0).max(3);
  server.registerTool("issue_detect", {
    description: "Report for each issue kind (epic, feature, task, bug) whether it uses a native issue type, a label, or is missing.", inputSchema: z.object({}),
  }, () => guarded(() => issue().detect()));
  server.registerTool("issue_setup", {
    description: "Create only missing type:<kind> labels and severity:0..3 labels.", inputSchema: z.object({}),
  }, () => guarded(() => issue().setup()));
  server.registerTool("issue_create", {
    description: `Create an issue. Run issue_search first to avoid duplicates. Severity is for bugs only. Scale: ${SEVERITIES.map((s) => `${s.level} ${s.name}: ${s.definition}`).join(" ")}`,
    inputSchema: z.object({ kind, title: z.string(), body: z.string(), labels: z.array(z.string()).optional(), severity: severity.optional() }),
  }, (a) => guarded(() => issue().create({ ...a, severity: a.severity as Severity | undefined })));
  server.registerTool("issue_get", {
    description: "Get an issue by number or URL.", inputSchema: z.object({ ref: z.string() }),
  }, (a) => guarded(() => issue().get(a.ref)));
  server.registerTool("issue_search", {
    description: "Lexical search scoped to the configured repository. Defaults to open issues; limit defaults to 10 and has a maximum of 50.",
    inputSchema: z.object({ text: z.string(), kind: kind.optional(), state: z.enum(["open", "closed", "all"]).optional(), limit: z.number().int().positive().optional() }),
  }, (a) => guarded(() => issue().search(a)));
  server.registerTool("issue_update", {
    description: "Update an issue. Set severity to null to remove it.",
    inputSchema: z.object({ ref: z.string(), title: z.string().optional(), body: z.string().optional(), state: z.enum(["open", "closed"]).optional(), kind: kind.optional(), severity: severity.nullable().optional(), add_labels: z.array(z.string()).optional(), remove_labels: z.array(z.string()).optional() }),
  }, (a) => guarded(() => issue().update(a.ref, { title: a.title, body: a.body, state: a.state, kind: a.kind, severity: a.severity as Severity | null | undefined, addLabels: a.add_labels, removeLabels: a.remove_labels })));

  server.registerTool("dispatch", {
    description: "Start a worker run in the background; returns {run_id}. Always detached; use `wait` for the report.",
    inputSchema: z.object({
      role: z.string().describe("Role name from the config"),
      brief: z.string().describe("The task brief for the worker"),
      tier: z.string().optional().describe("Tier name; defaults to the role's default tier"),
      label: z.string().optional(),
      tags,
      timeout_min: z.number().positive().optional().describe("Per-run timeout in minutes"),
      cwd: z.string().optional().describe("Directory the worker runs in; defaults to the server's cwd"),
      mux: z.enum(["cmux", "herdr", "none"]).optional().describe("Multiplexer override; defaults to the config's"),
      worktree: z.boolean().optional().describe("Override the role's worktree setting"),
      task: z.string().optional().describe("Open task to bind to this run"),
    }),
  }, (a) => guarded(() => {
    const o: Parameters<typeof dispatch>[1] = { role: a.role, brief: a.brief, cwd: a.cwd ?? process.cwd(), detach: true };
    if (a.tier !== undefined) o.tier = a.tier;
    if (a.label !== undefined) o.label = a.label;
    if (a.tags !== undefined) o.tags = a.tags;
    if (a.timeout_min !== undefined) o.timeoutMin = a.timeout_min;
    if (a.mux !== undefined) o.mux = a.mux;
    if (a.worktree !== undefined) o.worktree = a.worktree;
    if (a.task !== undefined) o.task = a.task;
    return dispatch(getCtx(), o);
  }));

  server.registerTool("wait", {
    description: `Wait up to \`for\` seconds (default ${WAIT_DEFAULT_SEC}, max ${WAIT_MAX_SEC}) for runs to conclude or for a task to finish. Returns {reports, pending, questions, tasks}; call again with the pending ids.`,
    inputSchema: z.object({
      ids: z.array(z.string()).min(1).describe("Run ids"),
      for: z.number().optional().describe(`Seconds to wait; default ${WAIT_DEFAULT_SEC}, capped at ${WAIT_MAX_SEC}`),
    }),
  }, async (a, ctx) => {
    const token = ctx.mcpReq._meta?.progressToken;
    const c = getCtx();
    const end = c.now() + clampFor(a.for) * 1000;
    const byId = new Map<string, WaitResult["reports"][number]>();
    let pending = [...new Set(a.ids)];
    let questions: WaitResult["questions"] = [];
    const tasks: WaitResult["tasks"] = [];
    let tick = 0;
    try {
      for (;;) {
        const left = Math.max(0, (end - c.now()) / 1000);
        const r = await wait(c, pending, Math.min(PROGRESS_EVERY_SEC, left));
        for (const rep of r.reports) byId.set(rep.run_id, rep);
        pending = r.pending;
        questions = r.questions;
        tasks.push(...r.tasks);
        if (!pending.length || questions.length || tasks.some(WAKING) || c.now() >= end) break;
        tick++;
        if (token !== undefined) {
          await ctx.mcpReq.notify({
            method: "notifications/progress",
            params: { progressToken: token, progress: tick, message: `${pending.length} run(s) still going` },
          });
        }
      }
    } catch (e) {
      if (e instanceof UsageError || e instanceof RoutingError) return fail(e.message);
      throw e;
    }
    const reports = [...new Set(a.ids)].flatMap((id) => (byId.has(id) ? [byId.get(id)!] : []));
    return ok({ reports, pending, questions, tasks });
  });

  const controller = { kind: "controller" as const };
  server.registerTool("task_tree_create", {
    description: "Create a task tree with optional nested tasks and key-based dependencies.",
    inputSchema: z.object({ title: z.string(), issue_ref: z.string().optional(), tasks: z.array(item).optional() }),
  }, (a) => guarded(() => {
    const c = getCtx();
    return createTree(c.store, { ...a, worktree: cwd }, c.now(), runsDir(c.cfg));
  }));

  server.registerTool("task_add", {
    description: "Add a task to a tree.",
    inputSchema: z.object({ tree_id: z.string(), parent_id: z.string().optional(), title: z.string(),
      body: z.string().optional(), depends_on: z.array(z.string()).optional() }),
  }, (a) => guarded(() => {
    const c = getCtx();
    return addTask(c.store, controller, a, c.now(), runsDir(c.cfg));
  }));

  server.registerTool("task_update", {
    description: "Edit a task, its assignment, state, note, parent or dependencies.",
    inputSchema: z.object({ id: z.string(), title: z.string().optional(), body: z.string().optional(),
      state: taskState.optional(), assignee: z.string().nullable().optional(), parent_id: z.string().nullable().optional(),
      depends_on: z.array(z.string()).optional(), note: z.string().optional() }),
  }, (a) => guarded(() => {
    const c = getCtx();
    const { id, ...patch } = a;
    const task = updateTask(c.store, controller, id, patch, c.now(), runsDir(c.cfg));
    const nodes = present(nest(c.store.tasks.list(task.tree_id), c.store.tasks.deps(task.tree_id)));
    return { task: walk(nodes).find(node => node.id === id)! };
  }));

  server.registerTool("task_tree", {
    description: "Show a task tree with nested tasks, readiness and dependencies.",
    inputSchema: z.object({ id: z.string() }),
  }, (a) => guarded(() => readTree(getCtx().store, controller, a.id)));

  server.registerTool("task_trees", {
    description: "List open task trees, or all trees.",
    inputSchema: z.object({ all: z.boolean().optional() }),
  }, (a) => guarded(() => listTrees(getCtx().store, a.all === true)));

  server.registerTool("task_tree_close", {
    description: "Close a task tree.",
    inputSchema: z.object({ id: z.string() }),
  }, (a) => guarded(() => {
    const c = getCtx();
    closeTree(c.store, a.id, c.now());
    return { id: a.id };
  }));

  server.registerTool("resume", {
    description: "Continue a finished run's session with a follow-up brief, as a new run; returns {run_id}.",
    inputSchema: z.object({
      run_id: z.string(),
      brief: z.string(),
      timeout_min: z.number().positive().optional(),
      mux: z.enum(["cmux", "herdr", "none"]).optional().describe("Overrides the parent run's mux for this resume"),
    }),
  }, (a) => guarded(() => {
    const o: Parameters<typeof resume>[1] = { runId: a.run_id, brief: a.brief, detach: true };
    if (a.timeout_min !== undefined) o.timeoutMin = a.timeout_min;
    if (a.mux !== undefined) o.mux = a.mux;
    return resume(getCtx(), o);
  }));

  server.registerTool("stop", {
    description: "Stop runs; returns {stopped, unknown, already_ended}.",
    inputSchema: z.object({ ids: z.array(z.string()).min(1), reason: z.string().optional() }),
  }, (a) => guarded(() => stop(getCtx(), a.ids, a.reason)));

  server.registerTool("status", {
    description: "Where runs stand, without waiting. With no ids, all runs (or only the active ones).",
    inputSchema: z.object({ ids: z.array(z.string()).optional(), active: z.boolean().optional() }),
  }, (a) => guarded(() => {
    const o: Parameters<typeof status>[1] = {};
    if (a.ids !== undefined) o.ids = a.ids;
    if (a.active !== undefined) o.active = a.active;
    return status(getCtx(), o);
  }));

  server.registerTool("costs", {
    description: "Token and cost rows over runs, grouped by tier, model, or tag:<key>.",
    inputSchema: z.object({
      since: z.string().optional().describe("A date such as 2026-10-01"),
      tags,
      by: z.string().regex(/^(tier|model|tag:.+)$/).optional().describe("tier (default), model, or tag:<key>"),
    }),
  }, (a) => guarded(() => {
    const c = getCtx();
    const o: Parameters<typeof costRows>[2] = { by: (a.by ?? "tier") as "tier" };
    if (a.since !== undefined) o.since = a.since;
    if (a.tags !== undefined) o.tags = a.tags;
    return { rows: costRows(c.cfg, c.store, o) };
  }));

  server.registerTool("inbox", {
    description: "Open questions plus undelivered notes and fix-requests addressed to the controller, oldest first.",
    inputSchema: z.object({
      run: z.string().optional().describe("Only messages for this run"),
      all: z.boolean().optional().describe("Include delivered or answered history"),
    }),
  }, (a) => guarded(() => {
    const c = getCtx();
    const o: Parameters<typeof readInbox>[3] = {};
    if (a.run !== undefined) o.run = a.run;
    if (a.all !== undefined) o.all = a.all;
    return { messages: presentInbox(readInbox(c.store, { kind: "controller" }, c.now(), o)) };
  }));

  server.registerTool("answer", {
    description: "Answer a worker's open question; marks it answered and moves the run back to running.",
    inputSchema: z.object({ id: z.string().describe("The question id"), text: z.string() }),
  }, (a) => guarded(() => {
    const c = getCtx();
    return answer(c.store, a.id, a.text, c.now(), runsDir(c.cfg));
  }));

  server.registerTool("send", {
    description: "Send a note, fix-request or stop to a run. `stop` also stops the run with reason 'stop: <text>'.",
    inputSchema: z.object({
      run_id: z.string(),
      kind: z.enum(["note", "fix-request", "stop"]),
      text: z.string(),
    }),
  }, (a) => guarded(async () => {
    const c = getCtx();
    const out = send(c.store, { kind: "controller" }, a.run_id, a.kind, a.text, c.now(), runsDir(c.cfg));
    if (a.kind === "stop") await stop(c, [a.run_id], a.text);
    return out;
  }));

  return server;
}
