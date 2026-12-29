import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { ConfigError } from "../config/schema.ts";
import { configureCheck } from "../configure/surface.ts";
import { costRows } from "../costs/table.ts";
import { tune } from "../budget/tune.ts";
import { dispatch, RoutingError, UsageError, runsDir, budgetRefresherFor, type Ctx } from "../dispatch/launch.ts";
import { resume } from "../dispatch/resume.ts";
import { status } from "../dispatch/status.ts";
import { stop } from "../dispatch/stop.ts";
import { wait, type WaitResult } from "../dispatch/wait.ts";
import { WAIT_DEFAULT_SEC, WAIT_MAX_SEC } from "../dispatch/wait-bounds.ts";
import { answer, InboxError, presentInbox, readInbox, send } from "../inbox/inbox.ts";
import { controllerCheckout } from "../inbox/controller.ts";
import { portsFor } from "../ports/assign.ts";
import { prCreate } from "../pr/create.ts";
import { prMerge } from "../pr/merge.ts";
import { prRerun } from "../pr/rerun.ts";
import { startWatch } from "../pr/watch.ts";
import { queueDequeue, queueEnqueue, queueNext, queueResume, queueStatus, queueUpdate, queueWait } from "../queue/ops.ts";
import { requireTracker } from "../tracker/select.ts";
import { TrackerError, TrackerUnavailable, type Severity } from "../tracker/tracker.ts";
import { registerIssueTools } from "./issue-tools.ts";
import { registerUxTools } from "./ux-tools.ts";
import { taskItemsSchema } from "../tasks/schema.ts";
import { addTask, closeTree, createTree, listTrees, presentUpdatedTask, readTree, TaskError, updateTask, WAKING } from "../tasks/tree.ts";
import { UxError } from "../ux/paths.ts";
import { createWorktree, relinkWorktree, removeNamedWorktree, startWork } from "../worktree/manage.ts";
import { VERSION } from "../version.ts";
import { FeatureError } from "../feature/ref.ts";
import { listFeatures } from "../config/features.ts";
import { GateError, serializeGateError } from "../feature/gate-error.ts";
import { startFeature } from "../feature/start.ts";
import { finishFeature } from "../feature/finish.ts";
import { featureApprove, featureCheck, featureGate, featureGateAsk, featureGateVerdict, featureNew, featureResolve, featureSignoff, featureSignoffOpen, featureStage, featureUxStart } from "../feature/surface.ts";
import { clone } from "../multirepo/clone.ts";
import { commit, validateDocsHome } from "../multirepo/commit.ts";
import { detect } from "../multirepo/detect.ts";
import { WorkspacePlanSchema } from "../multirepo/schema.ts";

import { openPage, type OpenTarget } from "../serve/open.ts";
import { buildDeps } from "../session/deps.ts";
import { kickoff } from "../session/kickoff.ts";
import { restart } from "../session/restart.ts";
import { wrapupFinalize, wrapupPrepare, wrapupSummary } from "../session/wrapup.ts";
import type { Opener } from "../serve/opener.ts";
import { createExplicitLeaseService, type ExplicitServiceDeps } from "../lease/explicit.ts";
import { adoptExplicit, type Holder, type LeaseDeps } from "../lease/db.ts";
import { controllerOwnerKey, type CallerIdentityResolver } from "../lease/controller-owner.ts";
import type { HistoryReader } from "../lease/size.ts";

export type ControllerLeaseDeps = { dbPath: string; leaseDeps: LeaseDeps; cap: number | undefined; maxWaitS: number | undefined; sizeReader: HistoryReader; parentPid?: number; sessionId?: string };

const leaseDescriptions = {
  lease_acquire: "Acquire capacity before running this heavy command yourself. Returns `granted` or `queued`; queued requests do not block this call. If queued, do not run the command; poll with `lease_poll` or cancel if you no longer need it. Run the command once only after grant, then call `lease_release` as soon as it ends. If the response was lost, repeat acquire with the same command to recover the same active id. Never hold one lease while waiting for another.",
  lease_poll: "Check your own lease. While queued, poll about every 30 seconds or between other useful work; each poll costs an agent model turn. Cancel if the command is no longer needed. Run the command only after `granted`, once, and release immediately after it ends. A terminal state such as `cancelled`, `expired`, or `reclaimed` means do not run under that id.",
  lease_cancel: "Remove your queued request when you no longer need the command. This works only while queued; if already granted, finish or stop the command as appropriate and call `lease_release`. A repeated cancel can recover its `cancelled` receipt after a lost response.",
  lease_release: "Release your granted lease immediately after its command ends, including when the command failed. This works only for a granted lease; if queued, call `lease_cancel`. A repeated release can recover its `released` receipt after a lost response.",
};

export function registerLeaseTools(server: McpServer, service: ReturnType<typeof createExplicitLeaseService>): void {
  const invoke = (fn: () => unknown) => { try { return ok(fn()); } catch (e) { return fail(e instanceof Error ? e.message : String(e)); } };
  server.registerTool("lease_acquire", { description: leaseDescriptions.lease_acquire, inputSchema: z.object({ command: z.string(), kind: z.enum(["suite", "file", "compile", "install"]).optional() }).strict() }, a => invoke(() => service.acquire(a.command, a.kind)));
  const idSchema = z.object({ lease_id: z.number().int().positive().refine(Number.isSafeInteger, "must be a positive safe integer") }).strict();
  server.registerTool("lease_poll", { description: leaseDescriptions.lease_poll, inputSchema: idSchema }, a => invoke(() => service.poll(a.lease_id)));
  server.registerTool("lease_cancel", { description: leaseDescriptions.lease_cancel, inputSchema: idSchema }, a => invoke(() => service.cancel(a.lease_id)));
  server.registerTool("lease_release", { description: leaseDescriptions.lease_release, inputSchema: idSchema }, a => invoke(() => service.release(a.lease_id)));
}

export { WAIT_DEFAULT_SEC, WAIT_MAX_SEC } from "../dispatch/wait-bounds.ts";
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

const fail = (error: string | GateError): ToolResult => {
  if (error instanceof GateError) {
    const value = serializeGateError(error);
    return { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value, isError: true };
  }
  return { content: [{ type: "text", text: error }], isError: true };
};

/** Runs `fn`; a bad request or routing failure becomes a tool error rather than a protocol one. */
async function guarded(fn: () => unknown | Promise<unknown>): Promise<ToolResult> {
  try {
    return ok(await fn());
  } catch (e) {
    if (e instanceof GateError) return fail(e);
    if (e instanceof UsageError || e instanceof RoutingError || e instanceof InboxError || e instanceof FeatureError || e instanceof TaskError || e instanceof TrackerError || e instanceof TrackerUnavailable || e instanceof ConfigError || e instanceof UxError) return fail(e.message);
    throw e;
  }
}

const tags = z.record(z.string(), z.string()).optional().describe("Tags as key/value pairs");
const taskState = z.enum(["open", "in_progress", "done", "failed", "cancelled"]);

/**
 * The Maestro MCP server. `getCtx` is called per tool call, so the context
 * (store, config) is opened lazily and by whoever owns the environment. A call that acts
 * in another directory passes it as `cwd`, so that checkout's own config applies (#387).
 */
export function createServer(getCtx: (cwd?: string) => Ctx, cwd = process.cwd(), bugEnv?: Record<string, string>, openDeps?: { opener: Opener; hasDisplay: boolean }, stale?: () => string | undefined, lease?: ControllerLeaseDeps, resolveCaller?: CallerIdentityResolver): McpServer {
  const server = new McpServer({ name: "maestro", version: VERSION });
  if (lease) {
    const checkout = controllerCheckout(cwd);
    const parentPid = lease.parentPid;
    // The owner key is bound to the Claude session (or, without one, the Claude process), never to this
    // server process, so an MCP reconnect or `session restart` keeps the session's leases (#225).
    let stdioOwner: { key: string; holder: Holder; adopted: boolean } | undefined;
    const resolveOwner = () => {
      if (!resolveCaller) {
        if (!stdioOwner) {
          if (parentPid === undefined) throw new Error("controller holder identity unavailable");
          const start = lease.leaseDeps.procStart(parentPid);
          const bootId = lease.leaseDeps.bootId();
          if (start === null || bootId === null) throw new Error("controller holder identity unavailable");
          const holder = { pid: parentPid, start, bootId };
          stdioOwner = { key: controllerOwnerKey(lease.dbPath, lease.sessionId ? { sessionId: lease.sessionId } : { holder }, checkout), holder, adopted: false };
        }
        if (!stdioOwner.adopted) { adoptExplicit(lease.dbPath, lease.leaseDeps, stdioOwner.key, checkout, stdioOwner.holder); stdioOwner.adopted = true; }
        return { ownerKey: stdioOwner.key, checkout, runId: null, attemptN: null, holder: stdioOwner.holder };
      }
      const caller = resolveCaller?.();
      const currentCheckout = caller?.checkout ?? checkout;
      const currentHolder: Holder | undefined = caller?.holder;
      if (!caller?.sessionId && !currentHolder) throw new Error("controller holder identity unavailable");
      const identity = caller?.sessionId ? { sessionId: caller.sessionId } : { holder: currentHolder! };
      const key = controllerOwnerKey(lease.dbPath, identity, currentCheckout);
      // Adoption is idempotent, so refresh holder ownership on each resolver-backed call; a resumed
      // session's new Claude process takes over its leases before they are reclaimed (#225, #307).
      if (currentHolder && existsSync(lease.dbPath)) adoptExplicit(lease.dbPath, lease.leaseDeps, key, currentCheckout, currentHolder);
      return { ownerKey: key, checkout: currentCheckout, runId: null, attemptN: null, ...(currentHolder ? { holder: currentHolder } : {}) };
    };
    // Take over the session's leases at startup, before another process reclaims them from an exited holder.
    // With no lease database there is nothing to take over, and startup must not write to the lease home.
    if (!resolveCaller && existsSync(lease.dbPath)) try { resolveOwner(); } catch { /* retried on the first lease tool call */ }
    const svc = createExplicitLeaseService({ ...lease, resolveOwner });
    registerLeaseTools(server, svc);
  }
  if (stale) {
    const registerTool = server.registerTool.bind(server);
    server.registerTool = ((...args: Parameters<typeof server.registerTool>) => {
      const handler = args[2] as (...handlerArgs: unknown[]) => unknown;
      args[2] = ((...handlerArgs: unknown[]) => {
        const message = stale();
        return message ? fail(message) : handler(...handlerArgs);
      }) as typeof args[2];
      return registerTool(...args);
    }) as typeof server.registerTool;
  }

  server.registerTool("configure_check", { description: "Check the main checkout's Maestro instructions block and conflicting guidance.", inputSchema: z.object({}) }, () => guarded(() => configureCheck(cwd, getCtx().env)));

  server.registerTool("feature_resolve", { description: "Resolve a PRD or feature reference.", inputSchema: z.object({ ref: z.string() }) }, (a) => guarded(() => featureResolve(cwd, getCtx().env, a.ref)));
  server.registerTool("feature_start", { description: "Start a feature worktree and its controller.", inputSchema: z.object({ ref: z.string(), report_to: z.string().optional().describe("Claude session name of the session that started this work") }) }, (a) => guarded(() => startFeature(getCtx(), { cwd, ref: a.ref, ...(a.report_to !== undefined ? { reportTo: a.report_to } : {}) })));
  server.registerTool("feature_finish", { description: "Merge a completed feature into the main checkout and remove its worktree.", inputSchema: z.object({ ref: z.string().optional() }) }, (a) => guarded(() => finishFeature(getCtx(), { cwd, ref: a.ref })));
  server.registerTool("feature_stage", { description: "Derive the current feature workflow stage.", inputSchema: z.object({ ref: z.string().optional() }) }, (a) => guarded(() => { const c = getCtx(); return featureStage(cwd, c.env, a.ref, new Date(c.now()).toISOString().slice(0, 10)); }));
  server.registerTool("feature_ux_start", { description: "Record entry into the feature UX approval stage.", inputSchema: z.object({ ref: z.string().optional() }) }, (a) => guarded(() => {
    const c = getCtx();
    return featureUxStart(cwd, c.env, a.ref, new Date(c.now()).toISOString().slice(0, 10), undefined, c.now)
      .then((result) => 'result' in result ? result.result : result);
  }));
  server.registerTool("feature_check", { description: "Check a workflow document or all existing docs for a feature.", inputSchema: z.object({ target: z.string() }) }, (a) => guarded(() => featureCheck(cwd, getCtx().env, a.target, Object.keys(getCtx().cfg.roles))));
  server.registerTool("feature_new", { description: "Scaffold a workflow document.", inputSchema: z.object({ type: z.string(), ref: z.string().optional() }) }, (a) => guarded(() => { const c = getCtx(); return featureNew(cwd, c.env, a.type, a.ref, new Date(c.now()).toISOString().slice(0, 10)); }));
  server.registerTool("feature_approve", { description: "Approve a checked workflow document.", inputSchema: z.object({ path: z.string() }) }, (a) => guarded(() => { const c = getCtx(); return featureApprove(cwd, c.env, a.path, Object.keys(c.cfg.roles), undefined, c.now); }));
  server.registerTool("feature_gate", { description: "Advance a listed feature gate and return its next action.", inputSchema: z.object({ path: z.string(), author_run_id: z.string().optional() }) }, (a) => guarded(() => featureGate(getCtx(), cwd, a.path, a.author_run_id)));
  server.registerTool("feature_gate_ask", { description: "Record gate_start for this feature's current hld, qa-plan, or plan document.", inputSchema: z.object({ path: z.string() }) }, (a) => guarded(() => featureGateAsk(getCtx(), cwd, a.path)));
  server.registerTool("feature_gate_verdict", { description: "Record a person's explicit verdict for an eligible feature gate.", inputSchema: z.object({ path: z.string(), verdict: z.enum(["approve", "changes-requested"]), reason: z.string() }) }, (a) => guarded(() => featureGateVerdict(getCtx(), cwd, a.path, a.verdict, a.reason)));
  server.registerTool("feature_signoff", { description: "Read or update feature scenario sign-off.", inputSchema: z.object({ ref: z.string().optional(), set: z.record(z.string(), z.string()).optional(), by: z.enum(["qa", "user"]).optional(), note: z.string().optional(), readiness: z.enum(["Verified", "Unverified"]).optional() }) }, (a) => guarded(() => featureSignoff(cwd, getCtx().env, a.ref, Object.entries(a.set ?? {}).map(([id, verdict]) => `${id}=${verdict}`), a.by, a.note, a.readiness)));
  server.registerTool("signoff_open", { description: "Open the user sign-off sheet in the worktree workspace.", inputSchema: z.object({ ref: z.string().optional(), cwd: z.string().optional() }) }, (a) => guarded(() => featureSignoffOpen(getCtx(), { cwd: a.cwd ?? cwd, ref: a.ref })));

  // A brand-new *-workspace directory has no .maestro/config.yml of its own, so getCtx() (which
  // loads the server's own cwd) throws ConfigError when a Claude session is started there — the
  // same gap bugSettings() below works around for bug_report_*. workspace_clone/workspace_commit
  // need a raw, config-independent env for their git calls; fall back to bugEnv (the server's own
  // process environment, threaded in from the CLI's `io.env`, never read directly here) when
  // getCtx() can't produce one.
  const workspaceEnv = (): Record<string, string> => {
    try { return getCtx().env; }
    catch (error) {
      if (!(error instanceof ConfigError) || !bugEnv) throw error;
      return bugEnv;
    }
  };

  // `a.cwd` is resolved against the server's own `cwd`, not the process's own cwd, since a
  // relative value (e.g. "." from the MCP caller) must mean relative to the workspace the
  // server was started in, not wherever the server process happens to be running.
  const resolveWorkspaceCwd = (requested: string | undefined): string => resolve(cwd, requested ?? cwd);

  server.registerTool("workspace_detect", {
    description: "Detect services under a multi-service workspace's services/ directory, infer dependency order, and diff against any existing .maestro/workspace.yml. Each service may include proposedRecipe and confirmedRecipe fields.",
    inputSchema: z.object({ cwd: z.string().optional() }).strict(),
  }, (a) => guarded(() => detect(resolveWorkspaceCwd(a.cwd))));

  server.registerTool("workspace_clone", {
    description: "Clone a service by URL or local path into a multi-service workspace's services/ directory.",
    inputSchema: z.object({ cwd: z.string().optional(), url: z.string(), name: z.string().optional() }).strict(),
  }, (a) => guarded(() => clone(resolveWorkspaceCwd(a.cwd), a.url, a.name, workspaceEnv())));

  server.registerTool("workspace_validate_docs_home", {
    description: "Check whether a path is a valid docs home (a git checkout) for a multi-service workspace, without throwing.",
    inputSchema: z.object({ cwd: z.string().optional(), path: z.string() }).strict(),
  }, (a) => guarded(() => { const resolvedCwd = resolveWorkspaceCwd(a.cwd); return validateDocsHome(resolve(resolvedCwd, a.path), resolvedCwd); }));

  server.registerTool("workspace_commit", {
    description: "Commit a confirmed workspace plan: write and commit .maestro/workspace.yml, and link each included, configured service. An included, configured plan entry may carry recipe: { start, stop?, health?, ports, width, rss_bytes }. When adapting proposedRecipe, rename rssBytes (bytes) to rss_bytes; sources and notes are not stored.",
    inputSchema: z.object({ cwd: z.string().optional(), plan: WorkspacePlanSchema }).strict(),
  }, (a) => guarded(() => commit(resolveWorkspaceCwd(a.cwd), a.plan, workspaceEnv())));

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
    description: "Begin work in a worktree and start a Claude controller. The result includes a `serve` URL and port or a skip reason. With `issue`, branch and prompt default from the issue; Maestro assigns it to the current gh user, adds status:in-progress plus any `issue_labels`, and comments the branch. Assigns ports for configured services plus `services`.",
    inputSchema: z.object({
      branch: z.string().optional(),
      prompt: z.string().optional(),
      issue: z.string().optional(),
      issue_labels: z.array(z.string()).optional().describe("Extra labels to add alongside status:in-progress"),
      base: z.string().optional(),
      mux: z.enum(["cmux", "herdr", "none"]).optional(),
      services: z.array(z.string()).optional(),
      report_to: z.string().optional().describe("Claude session name of the session that started this work"),
      reopen: z.boolean().optional().describe("When the branch's worktree already exists, open its workspace and start a controller there instead of failing"),
    }),
  }, (a) => guarded(() => startWork(getCtx(), { ...a, issueLabels: a.issue_labels, reportTo: a.report_to })));

  server.registerTool("ports", {
    description: "Assign this worktree's service ports (deterministic per branch; written to .env.worktree) and return them.",
    inputSchema: z.object({ services: z.array(z.string()).optional(), branch: z.string().optional() }),
  }, (a) => guarded(() => portsFor(getCtx(), { cwd, ...a })));


  server.registerTool("remove_worktree", {
    description: "Refuse a dirty worktree, stop its serve server, then remove it and close its workspace. Delete its branch only if merged (by ancestry, or by an equivalent rebase or squash merge into the main checkout's branch or its upstream). Releases its claimed issue by removing status:in-progress; unassigns the current gh user if unmerged.",
    inputSchema: z.object({ branch: z.string() }),
  }, (a) => guarded(() => removeNamedWorktree(getCtx(), a)));

  server.registerTool("issue_relink", {
    description: "Repoint a worktree's saved issue (default: this controller's worktree). pr_create's `Closes` line uses it, and pr_merge's blocking-issues gate falls back to it when the PR body closes no issue. Use after splitting work into a new task.",
    inputSchema: z.object({ issue: z.string(), worktree: z.string().optional() }),
  }, (a) => guarded(() => relinkWorktree(getCtx(), { cwd: a.worktree ?? cwd, issue: a.issue })));

  const issue = () => {
    const ctx = getCtx();
    return requireTracker(ctx.cfg, { env: ctx.env });
  };
  const bugSettings = async () => {
    try {
      const c = getCtx();
      return { env: c.env, projectRoot: dirname(c.cfg.dir), cfg: c.cfg };
    } catch (error) {
      if (!(error instanceof ConfigError) || !bugEnv) throw error;
      const { projectRootFor } = await import("../bugreport/diagnostics.ts");
      return { env: bugEnv, projectRoot: projectRootFor(cwd), cfg: undefined };
    }
  };
  server.registerTool("bug_report_context", {
    description: "Collect redacted Maestro, runtime and run-log diagnostics for a bug report to elsif-dev/maestro.",
    inputSchema: z.object({ runs: z.array(z.string()).optional() }),
  }, (a) => guarded(async () => {
    const o = await bugSettings();
    const { collectDiagnostics } = await import("../bugreport/diagnostics.ts");
    return collectDiagnostics({ ...o, cwd, runs: a.runs });
  }));
  server.registerTool("bug_report_search", {
    description: "Search bug reports in elsif-dev/maestro, independent of the project's issue tracker.",
    inputSchema: z.object({ text: z.string() }),
  }, (a) => guarded(async () => {
    const o = await bugSettings();
    const { searchDuplicates } = await import("../bugreport/file.ts");
    return searchDuplicates(a.text, o);
  }));
  server.registerTool("bug_report_file", {
    description: "Always call with dry_run first, show the user the target and full body, and get explicit confirmation. On approval pass confirm_digest from that target's preview; if previewChanged, show the new target and body and confirm again. Files to elsif-dev/maestro, never the project's tracker.",
    inputSchema: z.object({ title: z.string(), summary: z.string(), happened: z.string(), repro: z.string(), expected: z.string(), actual: z.string(), severity: z.number().int().min(0).max(3), severity_reason: z.string(), runs: z.array(z.string()).optional(), comment_on: z.string().optional(), dry_run: z.boolean().optional(), confirm_digest: z.string().optional() }),
  }, (a) => guarded(async () => {
    const o = await bugSettings();
    const { collectDiagnostics } = await import("../bugreport/diagnostics.ts");
    const { fileReport } = await import("../bugreport/file.ts");
    const diagnostics = collectDiagnostics({ ...o, cwd, runs: a.runs });
    return fileReport({ input: { title: a.title, summary: a.summary, happened: a.happened, repro: a.repro, expected: a.expected, actual: a.actual, severity: a.severity as Severity, severityReason: a.severity_reason, runs: a.runs }, diagnostics, commentOn: a.comment_on, dryRun: a.dry_run, confirmDigest: a.confirm_digest }, o);
  }));
  registerIssueTools(server, issue, guarded, { admin: true });
  registerUxTools(server, cwd, guarded, getCtx);

  server.registerTool("pr_create", {
    description: "Push the current branch and open (or reuse) its pull request. Reuse keeps the PR's title and body while refreshing only the agent-gates section, unless replace is true. Appends `Closes #N` when linked unless closes is false or the body references partial work (`Refs #N` or `Part of #N`); on reuse it never adds Closes when the existing PR lacks it. Comments on the linked issue when a PR is first opened.",
    inputSchema: z.object({ title: z.string(), body: z.string(), base: z.string().optional(), draft: z.boolean().optional(), replace: z.boolean().optional(), closes: z.boolean().optional(), cwd: z.string().optional() }),
  }, (a) => guarded(() => prCreate(getCtx(), { cwd: a.cwd ?? cwd, title: a.title, body: a.body, base: a.base, draft: a.draft, replace: a.replace, closes: a.closes })));

  server.registerTool("pr_watch", {
    description: "Watch the worktree's PR until its checks and review settle. Counts a fix round when the PR's HEAD has moved since the last watch and that watch ended red; refuses past the configured max_rounds. With until: \"merged\", keeps polling through green and no_checks verdicts until the PR actually merges (or closes, red, head_moved, error, or the timeout).",
    inputSchema: z.object({
      interval_s: z.number().positive().optional(),
      appear_s: z.number().positive().optional(),
      timeout_min: z.number().positive().optional(),
      cwd: z.string().optional(),
      until: z.enum(["checks", "merged"]).optional(),
    }),
  }, (a) => guarded(() => {
    const o: Parameters<typeof startWatch>[1] = { cwd: a.cwd ?? cwd };
    if (a.interval_s !== undefined) o.intervalS = a.interval_s;
    if (a.appear_s !== undefined) o.appearS = a.appear_s;
    if (a.timeout_min !== undefined) o.timeoutMin = a.timeout_min;
    if (a.until !== undefined) o.until = a.until;
    return startWatch(getCtx(), o);
  }));

  server.registerTool("pr_rerun", {
    description: "Rerun failed GitHub Actions jobs for a named PR check, within the configured per-check cap; stuck pending runs are cancelled, awaited, and rerun.",
    inputSchema: z.object({ check: z.string(), cwd: z.string().optional() }),
  }, (a) => guarded(() => prRerun(getCtx(), { cwd: a.cwd ?? cwd, check: a.check })));

  server.registerTool("pr_merge", {
    description: "Evaluate every merge gate and merge the worktree's PR only when all pass.",
    inputSchema: z.object({ dry_run: z.boolean().optional(), cwd: z.string().optional(), user_requested: z.boolean().optional().describe("Leave unset. Agents must not set this; only a human's own direct call may pass true.") }),
  }, (a) => guarded(() => prMerge(getCtx(), { cwd: a.cwd ?? cwd, dryRun: a.dry_run, userRequested: a.user_requested })));

  server.registerTool("features_list", {
    description: "List Maestro's toggleable features with their effective value, source, and any note.",
    inputSchema: z.object({}),
  }, () => guarded(() => ({ features: listFeatures(getCtx().cfg.features) })));

  const queueState = z.enum(["queued", "integrating", "testing", "reviewing", "merging", "merged", "bounced", "failed", "dequeued"]);

  server.registerTool("merge_queue_enqueue", {
    description: "Enqueue the worktree's PR for integration and merge, starting the singleton queue session if it is not already running. Enqueuing a PR that is already open keeps its place and refreshes `report_to`, for example after the owner's session restarts under a new name.",
    inputSchema: z.object({ report_to: z.string(), cwd: z.string().optional() }),
  }, (a) => guarded(() => queueEnqueue(getCtx(), { cwd: a.cwd ?? cwd, reportTo: a.report_to })));

  server.registerTool("merge_queue_status", {
    description: "List the merge queue's entries in FIFO order along with the singleton session's lock.",
    inputSchema: z.object({}),
  }, () => guarded(() => queueStatus(getCtx())));

  server.registerTool("merge_queue_resume", {
    description: "Resume or recover the singleton merge queue driver.",
    inputSchema: z.object({}),
  }, () => guarded(() => queueResume(getCtx(), { restartStalled: true, resumeAborted: true })));

  server.registerTool("merge_queue_wait", {
    description: "Wait for the latest durable merge queue result for a PR.",
    inputSchema: z.object({ pr: z.number().int().positive(), for: z.number().nonnegative().optional() }),
  }, (a) => guarded(() => queueWait(getCtx(), { pr: a.pr, for: a.for })));

  server.registerTool("merge_queue_dequeue", {
    description: "Remove a PR from the merge queue and strip its labels.",
    inputSchema: z.object({ pr: z.number().optional(), cwd: z.string().optional() }),
  }, (a) => guarded(() => queueDequeue(getCtx(), { pr: a.pr, cwd: a.cwd ?? cwd })));

  server.registerTool("merge_queue_next", {
    description: "Claim the oldest batchable FIFO window as integrating, reconciling labels first when a new queue session calls it. A window of one returns `{ entry }`; a wider window returns `batch_id`, `members` (`pr`, `worktree`, `branch`), and `stack_worktree` with `entry: null`. When disabled, returns `{ disabled: true, next_step }`; stop the drain.",
    inputSchema: z.object({ session: z.string() }),
  }, (a) => guarded(() => queueNext(getCtx(), { session: a.session })));

  server.registerTool("merge_queue_update", {
    description: "Validate and record a queue entry's state transition, then update its labels. With `qa` totals, the queue derives the outcome: red bounces with reason `real_red: 1 failure: <name>` or `real_red: <n> failures: <names>` and inconclusive fails, so omit `state` and `reason` (or match them exactly); to bounce with your own reason, omit `qa`.",
    inputSchema: z.object({
      pr: z.number(), state: queueState.optional(), tested_tree: z.string().optional(), reason: z.string().optional(), session: z.string().optional(),
      qa: z.object({ tests_run: z.unknown().optional(), failures: z.unknown().optional(), failure_names: z.unknown().optional(), error: z.unknown().optional() }).strict().optional(),
      base_tree: z.string().optional(), qa_run_id: z.string().optional(),
    }),
  }, (a) => guarded(() => queueUpdate(getCtx(), {
    pr: a.pr, tested_tree: a.tested_tree, reason: a.reason, session: a.session,
    ...(a.state !== undefined ? { state: a.state } : {}),
    ...(a.qa !== undefined ? { qa: a.qa } : {}),
    ...(a.base_tree !== undefined ? { base_tree: a.base_tree } : {}),
    ...(a.qa_run_id !== undefined ? { qa_run_id: a.qa_run_id } : {}),
  })));

  server.registerTool("session_kickoff", {
    description: "Resume eligible worktree controllers for this session; repeat with next when done is false.",
    inputSchema: z.object({ cursor: z.string().optional() }),
  }, (a) => guarded(() => { const ctx = getCtx(); return kickoff(buildDeps(ctx), ctx, { cursor: a.cursor }); }));

  server.registerTool("session_restart", {
    description: "Restart idle Herdr controller sessions in place; repeat with next until done.",
    inputSchema: z.object({ branches: z.array(z.string()).optional(), cursor: z.string().optional() }),
  }, (a) => guarded(() => { const ctx = getCtx(); return restart(buildDeps(ctx), ctx, { branches: a.branches, cursor: a.cursor }); }));

  server.registerTool("session_wrapup", {
    description: "Prepare, finalize, or summarize a session; repeat with next when done is false.",
    inputSchema: z.object({
      phase: z.enum(["prepare", "finalize", "summary"]),
      session_id: z.number().int().positive().optional(),
      prepare_seq: z.number().int().positive().optional(),
      outcomes: z.record(z.string(), z.union([
        z.enum(["safe", "idle", "timeout", "unreachable"]),
        z.object({ outcome: z.enum(["safe", "idle", "timeout", "unreachable"]), status: z.string().optional() }),
      ])).optional(),
      cursor: z.string().optional(),
    }),
  }, (a) => guarded(() => {
    const ctx = getCtx();
    const deps = buildDeps(ctx);
    if (a.phase === "prepare") {
      if (a.session_id !== undefined || a.prepare_seq !== undefined || a.outcomes !== undefined || a.cursor !== undefined) throw new UsageError("prepare accepts only phase");
      return wrapupPrepare(deps, ctx);
    }
    if (a.session_id === undefined) throw new UsageError(`${a.phase} needs session_id`);
    if (a.phase === "summary") {
      if (a.prepare_seq !== undefined || a.outcomes !== undefined) throw new UsageError("summary accepts only session_id and cursor");
      return wrapupSummary(deps, ctx, { sessionId: a.session_id, cursor: a.cursor });
    }
    if (a.prepare_seq === undefined) throw new UsageError("finalize needs prepare_seq");
    return wrapupFinalize(deps, ctx, { sessionId: a.session_id, prepareSeq: a.prepare_seq, outcomes: a.outcomes ?? {}, cursor: a.cursor });
  }));

  server.registerTool("open_page", {
    description: "Open a doc, URL or running app through the live proxy annotator in the browser, reusing a connected tab; returns {url, opened, via?, reason?}.",
    inputSchema: z.object({
      cwd: z.string().optional(), path: z.string().optional(), url: z.string().optional(), ref: z.string().optional(),
      kind: z.enum(["prd", "architecture", "ux", "qa-plan", "plan", "signoff", "mockup"]).optional(),
      file: z.string().optional(), version: z.string().optional(), app_service: z.string().optional(),
      app_port: z.number().int().min(1).max(65535).optional(), app_path: z.string().optional(), app_slug: z.string().optional(),
    }),
  }, (a) => guarded(() => {
    const selectors = [a.path, a.url, a.kind, a.app_service, a.app_port].filter(value => value !== undefined).length;
    const appSelector = a.app_service !== undefined || a.app_port !== undefined;
    if (selectors !== 1 || (a.ref !== undefined && a.kind === undefined) || (a.app_service !== undefined && a.app_port !== undefined)
      || ((a.file !== undefined || a.version !== undefined) && a.kind === undefined)
      || ((a.kind === "ux" || a.kind === "mockup") && a.ref === undefined)
      || ((a.app_path !== undefined || a.app_slug !== undefined) && !appSelector)) {
      throw new UsageError("give exactly one of path, url, kind (with optional ref), app_service or app_port");
    }
    if (!openDeps) throw new UsageError("open_page is unavailable without opener dependencies");
    const target: OpenTarget = a.path !== undefined ? { path: a.path }
      : a.url !== undefined ? { url: a.url }
      : a.kind !== undefined ? { kind: a.kind, ...(a.ref !== undefined ? { ref: a.ref } : {}), ...(a.file !== undefined ? { file: a.file } : {}), ...(a.version !== undefined ? { version: a.version as "current" | `v${number}` | "reference" } : {}) }
      : { app: { ...(a.app_service !== undefined ? { service: a.app_service } : {}), ...(a.app_port !== undefined ? { port: a.app_port } : {}), ...(a.app_path !== undefined ? { path: a.app_path } : {}), ...(a.app_slug !== undefined ? { slug: a.app_slug } : {}) } };
    const callCwd = a.cwd ?? cwd;
    return openPage({ ctx: getCtx(), cwd: callCwd, ...openDeps }, target);
  }));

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
      setup: z.boolean().optional().describe("Run workflow.setup_command on the host in cwd before the worker starts, e.g. after merging main changed a lockfile; no-op when unset"),
      test: z.boolean().optional().describe("Run workflow.test_command on the host in cwd before the worker starts and give the worker its output; if unset, no test runs and a warning is returned"),
      task: z.string().optional().describe("Open task to bind to this run"),
    }),
  }, (a) => guarded(() => {
    const callerCwd = resolveCaller?.().cwd ?? cwd;
    const o: Parameters<typeof dispatch>[1] = { role: a.role, brief: a.brief, cwd: a.cwd ?? callerCwd, controllerCwd: callerCwd, detach: true };
    if (a.tier !== undefined) o.tier = a.tier;
    if (a.label !== undefined) o.label = a.label;
    if (a.tags !== undefined) o.tags = a.tags;
    if (a.timeout_min !== undefined) o.timeoutMin = a.timeout_min;
    if (a.mux !== undefined) o.mux = a.mux;
    if (a.worktree !== undefined) o.worktree = a.worktree;
    if (a.setup !== undefined) o.setup = a.setup;
    if (a.test !== undefined) o.test = a.test;
    if (a.task !== undefined) o.task = a.task;
    return dispatch(getCtx(o.cwd), o);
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
      if (e instanceof UsageError || e instanceof RoutingError || e instanceof ConfigError) return fail(e.message);
      throw e;
    }
    const reports = [...new Set(a.ids)].flatMap((id) => (byId.has(id) ? [byId.get(id)!] : []));
    return ok({ reports, pending, questions, tasks });
  });

  const controller = { kind: "controller" as const, checkout: controllerCheckout(cwd) };
  server.registerTool("task_tree_create", {
    description: "Create a task tree with optional nested tasks and key-based dependencies.",
    inputSchema: z.object({ title: z.string(), issue_ref: z.string().optional(), tasks: taskItemsSchema.optional() }),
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
    updateTask(c.store, controller, id, patch, c.now(), runsDir(c.cfg));
    return presentUpdatedTask(c.store, id);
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
    description: "Where runs stand, without waiting. Unfiltered status returns {runs, machine, throughput}. throughput is the checkout-database comparison in heavy commands completed per hour, not a field of machine. Median wall time and load-failure rate: lower is better. Completions per busy hour: higher is better. ids or active filtering returns a StatusRow array with no throughput key.",
    inputSchema: z.object({ ids: z.array(z.string()).optional(), active: z.boolean().optional() }),
  }, (a) => guarded(async () => {
    const o: Parameters<typeof status>[1] = {};
    if (a.ids !== undefined) o.ids = a.ids;
    if (a.active !== undefined) o.active = a.active;
    return await status(getCtx(), o);
  }));

  server.registerTool("costs", {
    description: "Token and cost rows over runs, grouped by tier, model, runtime, or tag:<key>.",
    inputSchema: z.object({
      since: z.string().optional().describe("A date such as 2026-10-01"),
      tags,
      by: z.string().regex(/^(tier|model|runtime|tag:.+)$/).optional().describe("tier (default), model, runtime, or tag:<key>"),
    }),
  }, (a) => guarded(() => {
    const c = getCtx();
    const o: Parameters<typeof costRows>[2] = { by: (a.by ?? "tier") as Parameters<typeof costRows>[2]["by"] };
    if (a.since !== undefined) o.since = a.since;
    if (a.tags !== undefined) o.tags = a.tags;
    return { rows: costRows(c.cfg, c.store, o) };
  }));

  const tuneSchema = z.object({ dry_run: z.boolean().optional(), set: z.record(z.string(), z.number()).optional(), clear: z.array(z.string()).optional() });
  const tuneHandler = (a: { dry_run?: boolean; set?: Record<string, number>; clear?: string[] }, deprecated: boolean) => guarded(async () => {
    const c = getCtx();
    const result = await tune(c.cfg, c.store, budgetRefresherFor(c), { dryRun: a.dry_run, set: a.set, clear: a.clear, now: c.now(), grok: "probe" });
    return deprecated ? { ...result, warning: "balance_agents is deprecated; use tune" } : result;
  });
  server.registerTool("tune", {
    description: "Refresh subscription runtime budgets and report current and proposed shares.",
    inputSchema: tuneSchema,
  }, (a) => tuneHandler(a, false));
  server.registerTool("balance_agents", {
    description: "Deprecated alias of tune. Refresh subscription runtime budgets and report current and proposed shares.",
    inputSchema: tuneSchema,
  }, (a) => tuneHandler(a, true));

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
    return { messages: presentInbox(readInbox(c.store, controller, c.now(), o)) };
  }));

  server.registerTool("answer", {
    description: "Answer a worker's open question; marks it answered and moves the run back to running.",
    inputSchema: z.object({ id: z.string().describe("The question id"), text: z.string() }),
  }, (a) => guarded(() => {
    const c = getCtx();
    return answer(c.store, controller, a.id, a.text, c.now(), runsDir(c.cfg));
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
    const out = send(c.store, controller, a.run_id, a.kind, a.text, c.now(), runsDir(c.cfg));
    if (a.kind === "stop") await stop(c, [a.run_id], a.text);
    return out;
  }));

  return server;
}
